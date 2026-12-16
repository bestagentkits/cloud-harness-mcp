#!/bin/bash
set -euo pipefail

# Read GitHub token from stdin (zero leakage in process args or disk). The identity-checked read below runs
# the action in a child of this script, which inherits the token through the environment instead.
if [ "${CHM_IDENTITY_CHILD:-}" != "1" ]; then read -r GH_TOKEN; fi
export GH_TOKEN

# The runner kills the helper container 60 seconds after it starts. batch_read keeps one deadline from the helper's
# own start, inherited by every child: no item starts after 40 seconds, item calls stop by 50, and the identity
# re-check must finish by 57, so a slow batch answers (or fails retryably) before the runner's kill.
export CHM_HELPER_STARTED="${CHM_HELPER_STARTED:-$EPOCHSECONDS}"
BATCH_ITEM_START_LIMIT=40
BATCH_ITEM_STOP=50
BATCH_RECHECK_STOP=57
helper_elapsed() { echo $((EPOCHSECONDS - CHM_HELPER_STARTED)); }
BATCH_OUT_OF_TIME="GitHub batch_read ran out of time; temporary failure, retry with fewer items"

# gh may spawn git. The runner mounts no checkout, and this pins Git to a fixed configuration
# anyway, so no repository, system, or global config can run a command while the token is held.
# GIT_CONFIG_COUNT entries outrank repository config, and GIT_CEILING_DIRECTORIES stops discovery.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_CEILING_DIRECTORIES=/
export GIT_CONFIG_COUNT=4
export GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false
export GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null
export GIT_CONFIG_KEY_2=credential.helper GIT_CONFIG_VALUE_2=
export GIT_CONFIG_KEY_3=http.followRedirects GIT_CONFIG_VALUE_3=false

require_number() {
  if ! [[ "${1:-}" =~ ^[0-9]+$ ]]; then
    echo "$2 must be a positive integer" >&2
    exit 1
  fi
}

# Revisions and refs are placed in REST paths, so traversal, range syntax, and option-like values are refused.
require_revision() {
  if ! [[ "${1:-}" =~ ^[A-Za-z0-9._/-]+$ ]] || [[ $1 == -* || $1 == /* || $1 == */ || $1 == *..* ]]; then
    echo "Revision must be a branch, tag, or commit SHA" >&2
    exit 1
  fi
}

require_ref() {
  require_revision "${1:-}"
  if ! [[ $1 =~ ^refs/(heads|tags)/. ]]; then
    echo "Ref must be a fully qualified refs/heads/... or refs/tags/... name" >&2
    exit 1
  fi
}

require_workflow() {
  if ! [[ "${1:-}" =~ ^([1-9][0-9]{0,18}|[A-Za-z0-9._-]{1,200}\.ya?ml)$ ]]; then
    echo "Workflow must be a numeric ID or a workflow file name such as ci.yml" >&2
    exit 1
  fi
}

# Prints a best-effort read only when it succeeds. On an API error gh skips --jq and copies the raw
# error body to stdout, so the output is captured first rather than streamed.
print_if_ok() {
  local out
  out=$("$@" 2>/dev/null) || return 1
  printf '%s\n' "$out"
}

# The fixed stderr marker the runner reads as "one GitHub response exceeded the download cap".
DOWNLOAD_CAP_MARKER=GITHUB_READ_DOWNLOAD_CAP_EXCEEDED

# Writes one GitHub API response to a file and reads at most `cap` bytes of it. Past the cap the pipe
# closes, so gh stops downloading, and the helper exits with the marker before anything parses the body.
bounded_api() {
  local out=$1 cap=$2
  shift 2
  local -a statuses
  set +e +o pipefail
  gh api "$@" | head -c "$((cap + 1))" > "$out"
  statuses=("${PIPESTATUS[@]}")
  set -e -o pipefail
  if (( $(wc -c < "$out") > cap )); then
    echo "$DOWNLOAD_CAP_MARKER: a GitHub response exceeded $cap bytes" >&2
    exit 3
  fi
  if (( statuses[0] != 0 )); then
    exit "${statuses[0]}"
  fi
}

# A review thread is addressed by a global node ID, so a mutation by ID alone would act on a thread of any
# repository the token can reach. The credential acts only on GH_REPO: the thread must belong to it.
require_thread_in_repo() {
  local thread_repo
  if ! thread_repo=$(gh api graphql -f thread="$1" \
    -f query='query($thread: ID!) { node(id: $thread) { ... on PullRequestReviewThread { pullRequest { repository { nameWithOwner } } } } }' \
    --jq '.data.node.pullRequest.repository.nameWithOwner // empty' 2>/dev/null); then
    echo "Review thread could not be verified against $GH_REPO" >&2
    exit 1
  fi
  if [ "$(printf '%s' "$thread_repo" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$GH_REPO" | tr '[:upper:]' '[:lower:]')" ]; then
    echo "Review thread does not belong to $GH_REPO" >&2
    exit 1
  fi
}

action="${1:-}"
if [ -z "$action" ]; then
  echo "GitHub action required" >&2
  exit 1
fi
shift

# The fixed stderr markers of the repository identity preflight. The runner reads only the first stderr line
# for the identity, and only exit 4 with the moved line as a rename or transfer.
IDENTITY_MARKER=GITHUB_REPOSITORY_IDENTITY
MOVED_MARKER=GITHUB_REPOSITORY_MOVED
ID_CHANGED_MARKER=GITHUB_REPOSITORY_ID_CHANGED

# A read that names its repository directly first resolves it to GitHub's immutable numeric ID. GitHub answers
# a renamed or transferred repository's old name by redirecting to the new one, and gh follows that redirect,
# so a full name that differs from GH_REPO means the name moved: the read is refused instead of following it.
if [ "${GH_REPOSITORY_IDENTITY:-}" = "required" ]; then
  # gh's stderr is held back on success, so a warning can never precede the identity line the runner reads.
  identity_errors=$(mktemp)
  set +e
  identity=$(gh api "repos/{owner}/{repo}" --jq '{ id, fullName: .full_name }' 2>"$identity_errors")
  status=$?
  set -e
  if (( status != 0 )); then
    cat "$identity_errors" >&2
    exit "$status"
  fi
  rm -f "$identity_errors"
  identity_id=$(jq -r '.id' <<<"$identity")
  identity_name=$(jq -r '.fullName' <<<"$identity")
  if ! [[ $identity_id =~ ^[1-9][0-9]{0,18}$ && $identity_name =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
    echo "GitHub returned no repository identity for $GH_REPO" >&2
    exit 1
  fi
  if [ "$(printf '%s' "$identity_name" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$GH_REPO" | tr '[:upper:]' '[:lower:]')" ]; then
    echo "$MOVED_MARKER: $GH_REPO now resolves to $identity_name (repository id $identity_id)" >&2
    exit 4
  fi
  echo "$IDENTITY_MARKER: {\"id\":$identity_id,\"fullName\":\"$identity_name\"}" >&2
  # The action runs in a child, and the name is resolved again once it succeeded. If the name came to mean another
  # repository during the read, the output is withheld and the helper exits 5, so no page carries a stale id.
  # Exit 5 is reserved for that: a child exiting 5 is reported as 1.
  action_out=$(mktemp)
  set +e
  CHM_IDENTITY_CHILD=1 GH_REPOSITORY_IDENTITY= bash "$0" "$action" "$@" > "$action_out"
  status=$?
  set -e
  if (( status == 5 )); then status=1; fi
  if (( status == 0 )); then
    # A batch's re-check runs within what is left of its deadline; without time for it the batch fails retryably
    # instead of returning output whose repository was never verified again.
    recheck=()
    if [ "$action" = "batch_read" ]; then
      recheck_budget=$((BATCH_RECHECK_STOP - $(helper_elapsed)))
      if (( recheck_budget < 1 )); then
        echo "$BATCH_OUT_OF_TIME" >&2
        exit 1
      fi
      recheck=(timeout "$recheck_budget")
    fi
    set +e
    after_id=$("${recheck[@]}" gh api "repos/{owner}/{repo}" --jq '.id' 2>/dev/null)
    after_status=$?
    set -e
    if (( after_status == 124 )) && [ "$action" = "batch_read" ]; then
      echo "$BATCH_OUT_OF_TIME" >&2
      exit 1
    fi
    if (( after_status != 0 )) || ! [[ $after_id =~ ^[1-9][0-9]{0,18}$ ]]; then
      echo "GitHub repository identity of $GH_REPO could not be verified again after the read" >&2
      exit 1
    fi
    if [ "$after_id" != "$identity_id" ]; then
      echo "$ID_CHANGED_MARKER: $GH_REPO resolved to repository id $after_id after the read, not $identity_id" >&2
      exit 5
    fi
  fi
  cat "$action_out"
  exit "$status"
fi

case "$action" in
  repository_info)
    revision="${1:-}"
    if [ -n "$revision" ]; then require_revision "$revision"; fi
    # Explicit fields only: the raw repository object is never passed through.
    repository=$(gh api "repos/{owner}/{repo}" --jq '{ id, fullName: .full_name, defaultBranch: .default_branch, visibility,
      private, archived, disabled, fork, isTemplate: .is_template, language, sizeKb: .size, pushedAt: .pushed_at, url: .html_url }')
    default_branch=$(jq -r '.defaultBranch // ""' <<<"$repository")
    revision="${revision:-$default_branch}"
    # A default branch name may hold characters the revision check refuses, so it is URI-encoded instead.
    if [[ $revision =~ ^[A-Za-z0-9._/-]+$ && $revision != -* && $revision != *..* ]]; then
      path_revision=$revision
    else
      path_revision=$(jq -rn --arg revision "$revision" '$revision | @uri')
    fi
    error_file=$(mktemp)
    head_sha=null
    if [ -n "$revision" ]; then
      if sha=$(gh api -H 'Accept: application/vnd.github.sha' "repos/{owner}/{repo}/commits/$path_revision" 2>"$error_file"); then
        if ! [[ $sha =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
          echo "GitHub returned no commit SHA for $revision" >&2
          exit 1
        fi
        head_sha="\"$sha\""
      elif ! grep -q 'HTTP 409' "$error_file"; then
        # 409 is an empty repository, which has no head; any other failure is GitHub's to classify.
        cat "$error_file" >&2
        exit 1
      fi
    fi
    rm -f "$error_file"
    jq -c --arg revision "$revision" --argjson head "$head_sha" '. + { revision: $revision, headSha: $head }' <<<"$repository"
    ;;
  tree_list)
    path="${1:-}"
    revision="${2:-}"
    limit="${3:-}"
    cap="${4:-}"
    require_revision "$revision"
    require_number "$limit" "Entry limit"
    require_number "$cap" "Download cap"
    if [ -n "$path" ] && ! jq -en --arg path "$path" '$path | split("/") | length > 0 and all(. != "" and . != "." and . != "..")' >/dev/null; then
      echo "Path must name a repository entry without empty, '.', or '..' segments" >&2
      exit 1
    fi
    # The directory is resolved at one commit, as file_read does, and then walked by its tree object ID.
    meta_json=$(mktemp)
    set +e
    if [ -z "$path" ]; then
      gh api graphql -f owner="${GH_REPO%%/*}" -f repo="${GH_REPO#*/}" -f expression="${revision}^{commit}" \
        -f query='query($owner: String!, $repo: String!, $expression: String!) { repository(owner: $owner, name: $repo) { object(expression: $expression) { ... on Commit { oid tree { oid } } } } }' \
        > "$meta_json"
    else
      gh api graphql -f owner="${GH_REPO%%/*}" -f repo="${GH_REPO#*/}" -f expression="${revision}^{commit}" -f path="$path" \
        -f query='query($owner: String!, $repo: String!, $expression: String!, $path: String!) { repository(owner: $owner, name: $repo) { object(expression: $expression) { ... on Commit { oid file(path: $path) { mode oid } } } } }' \
        > "$meta_json"
    fi
    status=$?
    set -e
    absent_path='(.errors // []) as $errors | ($errors | length) > 0
      and ($errors | all(.type == "NOT_FOUND" and .path == ["repository", "object", "file"]))
      and .data.repository.object.file == null'
    if [ -n "$path" ] && jq -e "$absent_path" "$meta_json" >/dev/null 2>&1; then
      jq -c '{ commitSha: .data.repository.object.oid, exists: false }' "$meta_json"
      exit 0
    fi
    if (( status != 0 )); then exit "$status"; fi
    if ! commit=$(jq -er '.data.repository.object.oid' "$meta_json" 2>/dev/null); then
      echo "Revision $revision was not found in $GH_REPO (HTTP 404)" >&2
      exit 1
    fi
    if [ -z "$path" ]; then
      tree=$(jq -r '.data.repository.object.tree.oid // ""' "$meta_json")
    else
      mode=$(jq -r '.data.repository.object.file.mode // ""' "$meta_json")
      if [ "$mode" != "16384" ]; then
        jq -cn --arg commit "$commit" '{ commitSha: $commit, exists: true, type: "not_directory" }'
        exit 0
      fi
      tree=$(jq -r '.data.repository.object.file.oid' "$meta_json")
    fi
    require_revision "$tree"
    tree_json=$(mktemp)
    bounded_api "$tree_json" "$cap" "repos/{owner}/{repo}/git/trees/$tree?recursive=1"
    # The entry cap applies here; the runner applies the byte budget to what remains.
    jq -c --arg commit "$commit" --arg tree "$tree" --arg dir "$path" --argjson limit "$limit" \
      '{ commitSha: $commit, exists: true, type: "dir", treeSha: $tree, truncatedUpstream: (.truncated // false),
        entriesListed: (.tree | length),
        entries: [.tree[:$limit][] | { path: (if $dir == "" then .path else $dir + "/" + .path end), sha, size,
          type: (if .type == "tree" then "dir" elif .type == "commit" then "submodule" elif .mode == "120000" then "symlink" else "file" end) }] }' \
      "$tree_json"
    ;;
  code_search)
    query="${1:-}"
    page="${2:-}"
    per_page="${3:-}"
    cap="${4:-}"
    require_number "$page" "Page"
    require_number "$per_page" "Page size"
    require_number "$cap" "Download cap"
    if (( page < 1 || per_page < 1 || per_page > 100 || page * per_page > 1000 )); then
      echo "Search page must lie within GitHub's first 1000 results, with at most 100 per page" >&2
      exit 1
    fi
    # The same rules as the runner's contract: only path:, language:, extension:, and filename: may narrow the
    # search, and no other qualifier, boolean operator, parenthesis, or backslash escape can widen it past the repo:
    # qualifier, which is placed first so no caller text can precede it.
    if ! jq -en --arg q "$query" '
      def tokens: [scan("\"[^\"]*\"|[^\\s\"]+")];
      def quoted: startswith("\"");
      ($q | length) <= 200 and ($q | test("[[:cntrl:]]") | not) and ($q | contains("\\") | not)
      and ($q | gsub("\"[^\"]*\"|[^\\s\"]+"; "") | test("^\\s*$"))
      and ($q | tokens | all(quoted or (
        . != "AND" and . != "OR" and . != "NOT" and (test("[()]") | not)
        and ((contains(":") | not) or test("^-?(path|language|extension|filename):[^\\s:\"()]+$")))))
      and ($q | tokens | any(if quoted then length > 2 else (contains(":") | not) end))' >/dev/null; then
      echo "Search query must be at most 200 characters of search text narrowed only by path:, language:, extension:, or filename:, without a backslash" >&2
      exit 1
    fi
    search_json=$(mktemp)
    bounded_api "$search_json" "$cap" -X GET -H 'Accept: application/vnd.github.text-match+json' search/code \
      -f q="repo:$GH_REPO $query" -f per_page="$per_page" -f page="$page"
    # GitHub applies the repo: qualifier; a result from any other repository is refused rather than filtered.
    if ! jq -e --arg repo "$GH_REPO" '[.items[] | .repository.full_name | ascii_downcase] | all(. == ($repo | ascii_downcase))' "$search_json" >/dev/null; then
      echo "GitHub code search returned a result outside $GH_REPO" >&2
      exit 1
    fi
    # Selected fields only; text-match fragments are the matched file content around each hit.
    jq -c '{ totalCount: .total_count, incompleteResults: (.incomplete_results // false),
      items: [.items[] | { path, name, sha, url: .html_url, repositoryId: .repository.id,
        fragments: [(.text_matches // [])[] | select(.property == "content") | .fragment] }] }' "$search_json"
    ;;
  pr_list)
    limit="${1:-20}"
    state="${2:-open}"
    exec gh pr list --limit "$limit" --state "$state" --json number,title,state,author,headRefName,headRefOid,baseRefName,isCrossRepository,url
    ;;
  pr_view)
    pr_number="${1:-}"
    if [ -z "$pr_number" ]; then
      echo "Pull request number required" >&2
      exit 1
    fi
    exec gh pr view "$pr_number" --json number,title,body,state,author,reviews,comments,url,isDraft,reviewDecision,reviewRequests,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,autoMergeRequest
    ;;
  pr_review_threads)
    pr_number="${1:-}"
    limit="${2:-50}"
    require_number "$pr_number" "Pull request number"
    require_number "$limit" "Thread limit"
    exec gh api graphql \
      -f owner="${GH_REPO%%/*}" -f repo="${GH_REPO#*/}" -F number="$pr_number" -F limit="$limit" \
      -f query='query($owner: String!, $repo: String!, $number: Int!, $limit: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: $limit) { totalCount nodes { id isResolved isOutdated path line startLine diffSide comments(first: 50) { totalCount nodes { databaseId author { login } body createdAt url } } } } } } }' \
      --jq '.data.repository.pullRequest.reviewThreads | { totalCount, threads: [.nodes[] | { id, isResolved, isOutdated, path, line, startLine, diffSide, commentsTotal: .comments.totalCount, comments: [.comments.nodes[] | { id: .databaseId, author: .author.login, body, createdAt, url }] }] }'
    ;;
  pr_create)
    title="${1:-}"
    body="${2:-}"
    head="${3:-}"
    base="${4:-main}"
    draft="${5:-false}"
    labels="${6:-}"
    if [ -z "$title" ] || [ -z "$head" ]; then
      echo "Title and head branch required for pull request creation" >&2
      exit 1
    fi
    cmd=(gh pr create --title "$title" --body "$body" --head "$head" --base "$base")
    if [ "$draft" = "true" ]; then
      cmd+=(--draft)
    fi
    if [ -n "$labels" ]; then
      cmd+=(--label "$labels")
    fi
    exec "${cmd[@]}"
    ;;
  pr_update)
    pr_number="${1:-}"
    title="${2:-}"
    body="${3:-}"
    base="${4:-}"
    state="${5:-}"
    if [ -z "$pr_number" ]; then
      echo "Pull request number required" >&2
      exit 1
    fi
    edit_needed=false
    cmd=(gh pr edit "$pr_number")
    if [ -n "$title" ]; then cmd+=(--title "$title"); edit_needed=true; fi
    if [ -n "$body" ]; then cmd+=(--body "$body"); edit_needed=true; fi
    if [ -n "$base" ]; then cmd+=(--base "$base"); edit_needed=true; fi
    if [ "$edit_needed" = "true" ]; then
      if ! "${cmd[@]}" >/dev/null; then
        echo "Failed to edit pull request $pr_number" >&2
        exit 1
      fi
    fi
    if [ -n "$state" ]; then
      if [ "$state" = "closed" ]; then
        if ! gh pr close "$pr_number" >/dev/null; then
          echo "Failed to close pull request $pr_number" >&2
          exit 1
        fi
      elif [ "$state" = "open" ]; then
        if ! gh pr reopen "$pr_number" >/dev/null; then
          echo "Failed to reopen pull request $pr_number" >&2
          exit 1
        fi
      fi
    fi
    exec gh pr view "$pr_number" --json number,title,body,state,author,reviews,comments,url
    ;;
  pr_comment)
    pr_number="${1:-}"
    body="${2:-}"
    if [ -z "$pr_number" ] || [ -z "$body" ]; then
      echo "Pull request number and comment body required" >&2
      exit 1
    fi
    exec gh pr comment "$pr_number" --body "$body"
    ;;
  pr_review)
    pr_number="${1:-}"
    event="${2:-}"
    body="${3:-}"
    require_number "$pr_number" "Pull request number"
    case "$event" in
      COMMENT|APPROVE|REQUEST_CHANGES) ;;
      *) echo "Review event must be COMMENT, APPROVE, or REQUEST_CHANGES" >&2; exit 1 ;;
    esac
    cmd=(gh api -X POST "repos/{owner}/{repo}/pulls/$pr_number/reviews" -f "event=$event")
    if [ -n "$body" ]; then cmd+=(-f "body=$body"); fi
    exec "${cmd[@]}" --jq '{ id, state, url: .html_url, author: .user.login, commitId: .commit_id }'
    ;;
  pr_review_comment)
    pr_number="${1:-}"
    body="${2:-}"
    path="${3:-}"
    line="${4:-}"
    start_line="${5:-}"
    side="${6:-RIGHT}"
    start_side="${7:-}"
    commit_id="${8:-}"
    require_number "$pr_number" "Pull request number"
    require_number "$line" "Line"
    if [ -z "$body" ] || [ -z "$path" ]; then
      echo "Comment body and file path required" >&2
      exit 1
    fi
    if [ -z "$commit_id" ]; then
      commit_id=$(gh api "repos/{owner}/{repo}/pulls/$pr_number" --jq .head.sha)
    fi
    cmd=(gh api -X POST "repos/{owner}/{repo}/pulls/$pr_number/comments" -f "body=$body" -f "commit_id=$commit_id" -f "path=$path" -F "line=$line" -f "side=$side")
    if [ -n "$start_line" ]; then
      require_number "$start_line" "Start line"
      cmd+=(-F "start_line=$start_line" -f "start_side=${start_side:-$side}")
    fi
    exec "${cmd[@]}" --jq '{ id, url: .html_url, path, line, side, commitId: .commit_id, author: .user.login }'
    ;;
  pr_review_reply)
    thread_id="${1:-}"
    body="${2:-}"
    if [ -z "$thread_id" ] || [ -z "$body" ]; then
      echo "Review thread ID and reply body required" >&2
      exit 1
    fi
    require_thread_in_repo "$thread_id"
    exec gh api graphql -f thread="$thread_id" -f body="$body" \
      -f query='mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id databaseId url } } }' \
      --jq '.data.addPullRequestReviewThreadReply.comment | { id, commentId: .databaseId, url }'
    ;;
  pr_review_thread_resolve|pr_review_thread_unresolve)
    thread_id="${1:-}"
    if [ -z "$thread_id" ]; then
      echo "Review thread ID required" >&2
      exit 1
    fi
    require_thread_in_repo "$thread_id"
    if [ "$action" = "pr_review_thread_resolve" ]; then mutation="resolveReviewThread"; else mutation="unresolveReviewThread"; fi
    exec gh api graphql -f thread="$thread_id" \
      -f query="mutation(\$thread: ID!) { ${mutation}(input: { threadId: \$thread }) { thread { id isResolved } } }" \
      --jq ".data.${mutation}.thread | { id, isResolved }"
    ;;
  pr_reviewers_request|pr_reviewers_remove)
    pr_number="${1:-}"
    reviewers="${2:-}"
    teams="${3:-}"
    require_number "$pr_number" "Pull request number"
    if [ -z "$reviewers" ] && [ -z "$teams" ]; then
      echo "At least one reviewer or team reviewer required" >&2
      exit 1
    fi
    if [ "$action" = "pr_reviewers_request" ]; then method="POST"; else method="DELETE"; fi
    # GitHub requires `reviewers` on DELETE even when only teams are removed, so the body always carries both arrays.
    jq -n --arg r "$reviewers" --arg t "$teams" \
      '{ reviewers: ($r | split(",") | map(select(. != ""))), team_reviewers: ($t | split(",") | map(select(. != ""))) }' \
      | exec gh api -X "$method" "repos/{owner}/{repo}/pulls/$pr_number/requested_reviewers" --input - --jq '{ number, url: .html_url, requestedReviewers: [.requested_reviewers[].login], requestedTeams: [.requested_teams[].slug] }'
    ;;
  pr_ready|pr_convert_to_draft)
    pr_number="${1:-}"
    require_number "$pr_number" "Pull request number"
    if [ "$action" = "pr_ready" ]; then
      if ! gh pr ready "$pr_number" >/dev/null; then echo "Failed to mark pull request $pr_number ready for review" >&2; exit 1; fi
    else
      if ! gh pr ready "$pr_number" --undo >/dev/null; then echo "Failed to convert pull request $pr_number to draft" >&2; exit 1; fi
    fi
    exec gh pr view "$pr_number" --json number,state,isDraft,url
    ;;
  pr_merge|pr_auto_merge_enable)
    pr_number="${1:-}"
    method="${2:-}"
    subject="${3:-}"
    body="${4:-}"
    match_head="${5:-}"
    require_number "$pr_number" "Pull request number"
    case "$method" in
      merge|squash|rebase) ;;
      *) echo "Merge method must be merge, squash, or rebase" >&2; exit 1 ;;
    esac
    cmd=(gh pr merge "$pr_number" "--$method")
    if [ -n "$subject" ]; then cmd+=(--subject "$subject"); fi
    if [ -n "$body" ]; then cmd+=(--body "$body"); fi
    if [ -n "$match_head" ]; then cmd+=(--match-head-commit "$match_head"); fi
    if [ "$action" = "pr_auto_merge_enable" ]; then
      # gh drops --auto and merges at once when the PR is already mergeable; refuse instead of merging unguarded.
      merge_state=$(gh pr view "$pr_number" --json mergeStateStatus --jq .mergeStateStatus)
      if [ "$merge_state" = "CLEAN" ]; then
        echo "Auto merge is not available: pull request $pr_number is in clean status; merge it directly with pr_merge" >&2
        exit 1
      fi
      cmd+=(--auto)
    fi
    if ! "${cmd[@]}" >/dev/null; then
      echo "Failed to ${action#pr_} pull request $pr_number" >&2
      exit 1
    fi
    # The merge already happened, so the status lookup must not turn it into a failure. GraphQL is
    # resolved by GitHub rather than by the local gh build, unlike `gh pr view --json`, whose field
    # allowlist lags new fields such as isInMergeQueue. REST covers hosts without that field and GraphQL outages.
    if print_if_ok gh api graphql \
      -f owner="${GH_REPO%%/*}" -f repo="${GH_REPO#*/}" -F number="$pr_number" \
      -f query='query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { number state mergedAt mergeCommit { oid } autoMergeRequest { enabledAt mergeMethod enabledBy { login } } isInMergeQueue url } } }' \
      --jq '.data.repository.pullRequest | { number, state, merged: (.state == "MERGED"), mergedAt, mergeCommit, autoMergeRequest, isInMergeQueue, url }'; then
      exit 0
    fi
    if print_if_ok gh api "repos/{owner}/{repo}/pulls/$pr_number" \
      --jq '{ number, state: (if .merged then "MERGED" else (.state | ascii_upcase) end), merged, mergedAt: .merged_at, mergeCommit: (if .merged and .merge_commit_sha then { oid: .merge_commit_sha } else null end), autoMergeRequest: (if .auto_merge then { mergeMethod: (.auto_merge.merge_method | ascii_upcase), enabledBy: { login: .auto_merge.enabled_by.login } } else null end), url: .html_url, warning: "Merge-queue state could not be read" }'; then
      exit 0
    fi
    jq -n --argjson number "$pr_number" --arg action "$action" \
      '{ number: $number, warning: ($action + " succeeded but the pull request status lookup failed; read the state with pr_view") }'
    ;;
  pr_auto_merge_disable)
    pr_number="${1:-}"
    require_number "$pr_number" "Pull request number"
    if ! gh pr merge "$pr_number" --disable-auto >/dev/null; then
      # Already disabled is the requested end state, so a retry after a lost response still succeeds.
      if [ "$(gh pr view "$pr_number" --json autoMergeRequest --jq '.autoMergeRequest == null' 2>/dev/null || true)" != "true" ]; then
        echo "Failed to disable auto-merge on pull request $pr_number" >&2
        exit 1
      fi
    fi
    exec gh pr view "$pr_number" --json number,state,autoMergeRequest,url
    ;;
  issue_list)
    limit="${1:-20}"
    state="${2:-open}"
    exec gh issue list --limit "$limit" --state "$state" --json number,title,state,author,labels,url
    ;;
  issue_view)
    issue_number="${1:-}"
    if [ -z "$issue_number" ]; then
      echo "Issue number required" >&2
      exit 1
    fi
    exec gh issue view "$issue_number" --json number,title,body,state,author,labels,comments,url
    ;;
  commit_list)
    limit="${1:-30}"
    sha="${2:-}"
    path="${3:-}"
    since="${4:-}"
    until="${5:-}"
    cmd=(gh api -X GET "repos/{owner}/{repo}/commits" -f "per_page=$limit")
    if [ -n "$sha" ]; then cmd+=(-f "sha=$sha"); fi
    if [ -n "$path" ]; then cmd+=(-f "path=$path"); fi
    if [ -n "$since" ]; then cmd+=(-f "since=$since"); fi
    if [ -n "$until" ]; then cmd+=(-f "until=$until"); fi
    exec "${cmd[@]}" --jq '[.[] | { sha, message: .commit.message, author: .commit.author.name, authorLogin: .author.login, date: .commit.author.date, url: .html_url }]'
    ;;
  compare)
    base="${1:-}"
    head="${2:-}"
    limit="${3:-100}"
    if [ -z "$base" ] || [ -z "$head" ]; then
      echo "Base and head revisions required for compare" >&2
      exit 1
    fi
    exec gh api "repos/{owner}/{repo}/compare/${base}...${head}" --jq "{ status, aheadBy: .ahead_by, behindBy: .behind_by, totalCommits: .total_commits, url: .html_url, commits: [.commits[:${limit}][] | { sha, message: .commit.message, author: .commit.author.name, date: .commit.author.date }], files: [(.files // [])[:${limit}][] | { filename, status, additions, deletions, changes }], filesTotal: ((.files // []) | length) }"
    ;;
  pr_diff)
    pr_number="${1:-}"
    page="${2:-}"
    per_page="${3:-}"
    cap="${4:-}"
    require_number "$pr_number" "Pull request number"
    require_number "$page" "Page"
    require_number "$per_page" "Page size"
    require_number "$cap" "Download cap"
    # The pull request is read before and after its files page, so the runner can refuse a page that
    # straddles a push. Only the files page can be large, so only it is read through the download cap.
    pull_request='{ baseSha: .base.sha, headSha: .head.sha, changedFiles: .changed_files }'
    before=$(gh api "repos/{owner}/{repo}/pulls/$pr_number" --jq "$pull_request")
    files_json=$(mktemp)
    bounded_api "$files_json" "$cap" -X GET "repos/{owner}/{repo}/pulls/$pr_number/files" -f "per_page=$per_page" -f "page=$page"
    after=$(gh api "repos/{owner}/{repo}/pulls/$pr_number" --jq "$pull_request")
    jq -c --argjson before "$before" --argjson after "$after" \
      '$before + { files: [.[] | { filename, previousFilename: .previous_filename, status, additions, deletions, changes, patch }],
        baseShaAfter: $after.baseSha, headShaAfter: $after.headSha }' "$files_json"
    ;;
  file_read)
    path="${1:-}"
    revision="${2:-}"
    max_bytes="${3:-}"
    cap="${4:-}"
    require_revision "$revision"
    require_number "$max_bytes" "Maximum file size"
    require_number "$cap" "Download cap"
    if ! jq -en --arg path "$path" '$path | split("/") | length > 0 and all(. != "" and . != "." and . != "..")' >/dev/null; then
      echo "Path must name a repository entry without empty, '.', or '..' segments" >&2
      exit 1
    fi
    # The entry is classified by its Git mode at the resolved commit, so a symlink is never read as the file
    # it points to. The path travels as a GraphQL variable, and a validated revision cannot change the
    # expression. Contents are read by object ID; no download_url or submodule URL is ever followed.
    meta_json=$(mktemp)
    set +e
    gh api graphql -f owner="${GH_REPO%%/*}" -f repo="${GH_REPO#*/}" -f expression="${revision}^{commit}" -f path="$path" \
      -f query='query($owner: String!, $repo: String!, $expression: String!, $path: String!) { repository(owner: $owner, name: $repo) { object(expression: $expression) { ... on Commit { oid file(path: $path) { mode oid object { ... on Blob { byteSize } } } } } } }' \
      > "$meta_json"
    status=$?
    set -e
    # GitHub answers a missing path with a partial response: data with file null and one NOT_FOUND error at
    # repository.object.file, and gh exits 1. Only exactly that is an absent path; every other error,
    # partial or not, fails with gh's status so the runner classifies it.
    absent_path='(.errors // []) as $errors | ($errors | length) > 0
      and ($errors | all(.type == "NOT_FOUND" and .path == ["repository", "object", "file"]))
      and .data.repository.object.file == null'
    if jq -e "$absent_path" "$meta_json" >/dev/null 2>&1; then
      jq -c '{ commitSha: .data.repository.object.oid, exists: false }' "$meta_json"
      exit 0
    fi
    if (( status != 0 )); then exit "$status"; fi
    if ! commit=$(jq -er '.data.repository.object.oid' "$meta_json" 2>/dev/null); then
      echo "Revision $revision was not found in $GH_REPO (HTTP 404)" >&2
      exit 1
    fi
    if ! entry=$(jq -ec '.data.repository.object.file' "$meta_json"); then
      echo "GitHub returned no entry for $path at $revision" >&2
      exit 1
    fi
    mode=$(jq -r '.mode' <<<"$entry")
    oid=$(jq -r '.oid' <<<"$entry")
    require_revision "$oid"
    object_json=$(mktemp)
    case "$mode" in
      16384)
        bounded_api "$object_json" "$cap" "repos/{owner}/{repo}/git/trees/$oid"
        jq -c --arg commit "$commit" --arg oid "$oid" --arg dir "$path" \
          '{ commitSha: $commit, exists: true, type: "dir", sha: $oid, entriesTruncatedUpstream: (.truncated // false),
            entries: [.tree[] | { name: .path, path: ($dir + "/" + .path), size, sha,
              type: (if .type == "tree" then "dir" elif .type == "commit" then "submodule" elif .mode == "120000" then "symlink" else "file" end) }] }' \
          "$object_json"
        ;;
      57344)
        jq -cn --arg commit "$commit" --arg oid "$oid" '{ commitSha: $commit, exists: true, type: "submodule", sha: $oid }'
        ;;
      40960)
        # The target is returned as the blob's base64; the runner decodes and checks it.
        bounded_api "$object_json" "$cap" "repos/{owner}/{repo}/git/blobs/$oid"
        jq -c --arg commit "$commit" --arg oid "$oid" '{ commitSha: $commit, exists: true, type: "symlink", sha: $oid, encoding, content }' "$object_json"
        ;;
      *)
        size=$(jq -r '.object.byteSize' <<<"$entry")
        require_number "$size" "File size"
        if (( size > max_bytes )); then
          jq -cn --arg commit "$commit" --arg oid "$oid" --argjson size "$size" '{ commitSha: $commit, exists: true, type: "file", sha: $oid, size: $size }'
        else
          # Content stays as GitHub's line-wrapped base64: rewriting a multi-megabyte string in jq is slow,
          # and the runner's base64 decoder skips the line breaks.
          bounded_api "$object_json" "$cap" "repos/{owner}/{repo}/git/blobs/$oid"
          jq -c --arg commit "$commit" --arg oid "$oid" --argjson size "$size" \
            '{ commitSha: $commit, exists: true, type: "file", sha: $oid, size: $size, encoding, content }' "$object_json"
        fi
        ;;
    esac
    ;;
  batch_read)
    revision="${1:-}"
    max_bytes="${2:-}"
    cap="${3:-}"
    items="${4:-}"
    if [ -n "$revision" ]; then require_revision "$revision"; fi
    require_number "$max_bytes" "Maximum file size"
    require_number "$cap" "Download cap"
    # Only file_read and tree_list items, each with a path the single actions would accept, are run.
    if ! jq -e 'type == "array" and length >= 1 and length <= 20 and all(.[];
        type == "object" and (.action == "file_read" or .action == "tree_list")
        and ((.path // "") | type == "string")
        and (.action == "tree_list" or ((.path // "") != ""))
        and (.action == "file_read" or ((.maxEntries // 1) | type == "number" and . >= 1 and . == floor)))' <<<"$items" >/dev/null 2>&1; then
      echo "Batch items must be 1 to 20 file_read or tree_list reads" >&2
      exit 1
    fi
    # The revision is resolved to one commit first, and every item reads that commit, so the results agree.
    # A failure here (a missing revision, a rejected token) fails the whole batch with GitHub's error.
    resolve_budget=$((BATCH_ITEM_STOP - $(helper_elapsed)))
    if (( resolve_budget < 1 )); then
      echo "$BATCH_OUT_OF_TIME" >&2
      exit 1
    fi
    set +e
    repository=$(CHM_IDENTITY_CHILD=1 GH_REPOSITORY_IDENTITY= timeout "$resolve_budget" bash "$0" repository_info "$revision")
    status=$?
    set -e
    if (( status == 124 )); then
      echo "$BATCH_OUT_OF_TIME" >&2
      exit 1
    fi
    if (( status != 0 )); then exit "$status"; fi
    commit=$(jq -r '.headSha // ""' <<<"$repository")
    if ! [[ $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
      echo "Revision ${revision:-of the default branch} has no commit to read in $GH_REPO (HTTP 404)" >&2
      exit 1
    fi
    results=$(mktemp)
    # Bytes downloaded from GitHub by the items so far, failed items included, against the batch's download cap.
    used=0
    count=$(jq 'length' <<<"$items")
    for ((index = 0; index < count; index++)); do
      item_action=$(jq -r --argjson i "$index" '.[$i].action' <<<"$items")
      # A trailing sentinel keeps any trailing newline of the path, which command substitution would drop.
      path=$(jq -j --argjson i "$index" '.[$i].path // ""' <<<"$items"; printf x)
      path=${path%x}
      remaining=$((cap - used))
      # Once the downloads reach the cap no further item starts.
      if (( remaining <= 0 )); then
        jq -cn '{ status: "skipped", reason: "download_cap" }' >> "$results"
        continue
      fi
      if (( $(helper_elapsed) >= BATCH_ITEM_START_LIMIT )); then
        jq -cn '{ status: "skipped", reason: "time" }' >> "$results"
        continue
      fi
      if [ "$item_action" = "file_read" ]; then
        item_args=(file_read "$path" "$commit" "$max_bytes" "$remaining")
      else
        item_args=(tree_list "$path" "$commit" "$(jq -r --argjson i "$index" '.[$i].maxEntries // 1000' <<<"$items")" "$remaining")
      fi
      # Each item runs in its own child, with its own temporary directory removed afterwards, so one item's
      # failure or download cap stays that item's result. Its stderr never reaches this helper's stderr.
      item_dir=$(mktemp -d)
      set +e
      # An item that runs past the item stop is killed, and reports timeout's exit 124.
      CHM_IDENTITY_CHILD=1 GH_REPOSITORY_IDENTITY= TMPDIR="$item_dir" timeout "$((BATCH_ITEM_STOP - $(helper_elapsed)))" \
        bash "$0" "${item_args[@]}" > "$item_dir/stdout" 2> "$item_dir/stderr"
      item_status=$?
      set -e
      # Every GitHub response an item reads goes to a file in its temporary directory (a capped one stops at the cap
      # plus one byte), so their sizes are the bytes it downloaded, whether or not the item succeeded.
      used=$((used + $(find "$item_dir" -type f ! -name stdout ! -name stderr -exec cat {} + | wc -c)))
      if (( item_status == 0 )) && jq -e . "$item_dir/stdout" >/dev/null 2>&1; then
        jq -c '{ status: "ok", output: . }' "$item_dir/stdout" >> "$results"
      else
        if (( item_status == 0 )); then item_status=1; fi
        jq -cn --argjson exit "$item_status" --rawfile stderr <(tail -c 2000 "$item_dir/stderr") --rawfile stdout <(head -c 2000 "$item_dir/stdout") \
          '{ status: "error", exitCode: $exit, stderr: $stderr, stdout: $stdout }' >> "$results"
      fi
      rm -rf "$item_dir"
    done
    jq -cs --argjson repository "$repository" '{ repository: $repository, commitSha: $repository.headSha, items: . }' "$results"
    ;;
  release_list)
    limit="${1:-20}"
    exec gh release list --limit "$limit" --json tagName,name,isDraft,isPrerelease,isLatest,publishedAt
    ;;
  tag_list)
    limit="${1:-30}"
    exec gh api -X GET "repos/{owner}/{repo}/tags" -f "per_page=$limit" --jq '[.[] | { name, sha: .commit.sha }]'
    ;;
  pr_reviews)
    pr_number="${1:-}"
    require_number "$pr_number" "Pull request number"
    # Reviews arrive oldest first, so every page is read before taking each reviewer's latest state.
    # A COMMENTED review never replaces an earlier verdict, matching how GitHub computes review state.
    gh api --paginate --slurp "repos/{owner}/{repo}/pulls/$pr_number/reviews?per_page=100" | jq '
      (add // []) | map({ id, author: .user.login, state, submittedAt: .submitted_at, commitId: .commit_id, url: .html_url }) as $reviews
      | ([$reviews[] | select(.author != null and .state != "PENDING")] | group_by(.author)
          | map({ key: .[0].author, value: ((map(select(.state != "COMMENTED")) | last | .state) // "COMMENTED") })
          | from_entries) as $latest
      | { totalCount: ($reviews | length), reviews: $reviews, latestByReviewer: $latest,
          changesRequestedBy: [$latest | to_entries[] | select(.value == "CHANGES_REQUESTED") | .key],
          approvedBy: [$latest | to_entries[] | select(.value == "APPROVED") | .key] }'
    ;;
  ref_get)
    ref="${1:-}"
    require_ref "$ref"
    error_file=$(mktemp)
    if output=$(gh api "repos/{owner}/{repo}/git/ref/${ref#refs/}" --jq '{ ref, oid: .object.sha, objectType: .object.type }' 2>"$error_file"); then
      rm -f "$error_file"
      printf '%s\n' "$output" | jq '. + { exists: true }'
      exit 0
    fi
    errors=$(cat "$error_file")
    rm -f "$error_file"
    # The singular ref endpoint matches exactly, so 404 means this ref does not exist.
    if [[ $errors == *"HTTP 404"* ]]; then
      jq -n --arg ref "$ref" '{ ref: $ref, exists: false }'
      exit 0
    fi
    printf '%s\n' "$errors" >&2
    exit 1
    ;;
  branch_protection_get)
    # Runner-internal: the auto-merge of a policy-governed run reads which checks the base branch
    # requires. Classic branch protection and repository rulesets both count. Any read that fails
    # exits non-zero, so the runner never mistakes an unreadable branch for an unprotected one.
    branch="${1:-}"
    require_revision "$branch"
    # Each required check carries the GitHub App that must report it (classic app_id, ruleset
    # integration_id); null, absent or -1 means any source may report it.
    if ! branch_json=$(gh api "repos/{owner}/{repo}/branches/${branch}" --jq '{
        protected: (.protected == true),
        checks: (if (.protection.required_status_checks.enforcement_level // "") == "off" then [] else
          ([(.protection.required_status_checks.contexts // [])[] | { context: ., appId: null }]
            + [(.protection.required_status_checks.checks // [])[] | { context, appId: .app_id }]) end)
      }'); then
      echo "Branch $branch could not be read" >&2
      exit 1
    fi
    if ! rules_json=$(gh api --paginate --slurp "repos/{owner}/{repo}/rules/branches/${branch}?per_page=100" | jq '(add // []) | {
        types: [.[] | .type] | unique,
        checks: [.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[]? | { context, appId: .integration_id }]
      }'); then
      echo "Rules of branch $branch could not be read" >&2
      exit 1
    fi
    jq -n --arg branch "$branch" --argjson classic "$branch_json" --argjson rules "$rules_json" '{
      branch: $branch,
      protected: ($classic.protected or ($rules.types | length > 0)),
      ruleTypes: $rules.types,
      requiredChecks: (($classic.checks + $rules.checks) | map(.context | select(type == "string" and length > 0)) | unique),
      checkSources: (($classic.checks + $rules.checks)
        | map(select((.context | type) == "string" and (.context | length) > 0)
          | { context, appId: (if (.appId | type) == "number" and .appId > 0 then .appId else null end) })
        | group_by(.context) | map({ context: .[0].context, appIds: (map(.appId) | unique) }))
    }'
    ;;
  commit_status_get)
    sha="${1:-}"
    limit="${2:-100}"
    require_revision "$sha"
    require_number "$limit" "Status limit"
    exec gh api -X GET "repos/{owner}/{repo}/commits/${sha}/status" -f "per_page=$limit" \
      --jq '{ sha, state, totalCount: .total_count, statuses: [.statuses[] | { context, state, description, targetUrl: .target_url, creator: .creator.login, createdAt: .created_at, updatedAt: .updated_at }] }'
    ;;
  check_runs_list)
    sha="${1:-}"
    limit="${2:-100}"
    check_name="${3:-}"
    require_revision "$sha"
    require_number "$limit" "Check run limit"
    cmd=(gh api -X GET "repos/{owner}/{repo}/commits/${sha}/check-runs" -f "per_page=$limit" -f "filter=latest")
    if [ -n "$check_name" ]; then cmd+=(-f "check_name=$check_name"); fi
    exec "${cmd[@]}" --jq '{ totalCount: .total_count, checkRuns: [.check_runs[] | { id, name, status, conclusion, headSha: .head_sha, startedAt: .started_at, completedAt: .completed_at, detailsUrl: .details_url, url: .html_url, app: .app.slug, appId: .app.id, externalId: .external_id }] }'
    ;;
  workflow_runs_list)
    limit="${1:-20}"
    workflow="${2:-}"
    head_sha="${3:-}"
    branch="${4:-}"
    event="${5:-}"
    status="${6:-}"
    require_number "$limit" "Run limit"
    if [ -n "$workflow" ]; then
      require_workflow "$workflow"
      path="repos/{owner}/{repo}/actions/workflows/${workflow}/runs"
    else
      path="repos/{owner}/{repo}/actions/runs"
    fi
    cmd=(gh api -X GET "$path" -f "per_page=$limit")
    if [ -n "$head_sha" ]; then cmd+=(-f "head_sha=$head_sha"); fi
    if [ -n "$branch" ]; then cmd+=(-f "branch=$branch"); fi
    if [ -n "$event" ]; then cmd+=(-f "event=$event"); fi
    if [ -n "$status" ]; then cmd+=(-f "status=$status"); fi
    exec "${cmd[@]}" --jq '{ totalCount: .total_count, runs: [.workflow_runs[] | { id, name, workflowId: .workflow_id, path, event, status, conclusion, headSha: .head_sha, headBranch: .head_branch, runNumber: .run_number, runAttempt: .run_attempt, createdAt: .created_at, updatedAt: .updated_at, url: .html_url }] }'
    ;;
  workflow_run_view)
    run_id="${1:-}"
    limit="${2:-100}"
    require_number "$run_id" "Workflow run ID"
    require_number "$limit" "Job limit"
    # Each response is reduced by gh first and the two are joined on stdin: raw run and job payloads can
    # exceed the per-argument size limit of a command line.
    {
      gh api "repos/{owner}/{repo}/actions/runs/$run_id" --jq '{ id, name, workflowId: .workflow_id, path, event,
        status, conclusion, headSha: .head_sha, headBranch: .head_branch, runNumber: .run_number, runAttempt: .run_attempt,
        createdAt: .created_at, updatedAt: .updated_at, url: .html_url }'
      gh api -X GET "repos/{owner}/{repo}/actions/runs/$run_id/jobs" -f "per_page=$limit" -f "filter=latest" --jq '{ jobsTotal: .total_count,
        jobs: [.jobs[] | { id, name, status, conclusion, startedAt: .started_at, completedAt: .completed_at, url: .html_url,
          failedSteps: [(.steps // [])[] | select(.conclusion == "failure") | .name] }] }'
    } | jq -s '.[0] + .[1]'
    ;;
  commit_status_create)
    sha="${1:-}"
    state="${2:-}"
    context="${3:-}"
    description="${4:-}"
    target_url="${5:-}"
    if ! [[ $sha =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
      echo "Commit status SHA must be a full lowercase commit ID" >&2
      exit 1
    fi
    case "$state" in
      error|failure|pending|success) ;;
      *) echo "Commit status state must be error, failure, pending, or success" >&2; exit 1 ;;
    esac
    if [ -z "$context" ]; then
      echo "Commit status context required" >&2
      exit 1
    fi
    cmd=(gh api -X POST "repos/{owner}/{repo}/statuses/$sha" -f "state=$state" -f "context=$context")
    if [ -n "$description" ]; then cmd+=(-f "description=$description"); fi
    if [ -n "$target_url" ]; then cmd+=(-f "target_url=$target_url"); fi
    "${cmd[@]}" | jq --arg sha "$sha" '{ id, sha: $sha, state, context, description, targetUrl: .target_url, creator: .creator.login, createdAt: .created_at }'
    ;;
  check_run_create|check_run_update)
    if [ "$action" = "check_run_create" ]; then
      sha="${1:-}"; name="${2:-}"; status="${3:-}"; conclusion="${4:-}"; external_id="${5:-}"; title="${6:-}"; summary="${7:-}"
      if ! [[ $sha =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
        echo "Check run SHA must be a full lowercase commit ID" >&2
        exit 1
      fi
      if [ -z "$name" ]; then
        echo "Check run name required" >&2
        exit 1
      fi
    else
      check_run_id="${1:-}"; status="${2:-}"; conclusion="${3:-}"; title="${4:-}"; summary="${5:-}"
      require_number "$check_run_id" "Check run ID"
    fi
    case "$status" in
      ''|queued|in_progress|completed) ;;
      *) echo "Check run status must be queued, in_progress, or completed" >&2; exit 1 ;;
    esac
    case "$conclusion" in
      ''|success|failure|neutral|cancelled|skipped|timed_out) ;;
      *) echo "Check run conclusion must be success, failure, neutral, cancelled, skipped, or timed_out" >&2; exit 1 ;;
    esac
    if { [ -n "$title" ] && [ -z "$summary" ]; } || { [ -z "$title" ] && [ -n "$summary" ]; }; then
      echo "Check run title and summary are set together" >&2
      exit 1
    fi
    # The body is built with jq so the untrusted summary is never interpolated into JSON or a path.
    payload=$(jq -n --arg sha "${sha:-}" --arg name "${name:-}" --arg status "$status" --arg conclusion "$conclusion" \
      --arg externalId "${external_id:-}" --arg title "$title" --arg summary "$summary" '
      ({} + (if $sha != "" then { head_sha: $sha } else {} end)
          + (if $name != "" then { name: $name } else {} end)
          + (if $status != "" then { status: $status } else {} end)
          + (if $conclusion != "" then { conclusion: $conclusion } else {} end)
          + (if $externalId != "" then { external_id: $externalId } else {} end)
          + (if $title != "" then { output: { title: $title, summary: $summary } } else {} end))')
    if [ "$action" = "check_run_create" ]; then
      method=POST; path="repos/{owner}/{repo}/check-runs"
    else
      method=PATCH; path="repos/{owner}/{repo}/check-runs/$check_run_id"
    fi
    printf '%s' "$payload" | gh api -X "$method" "$path" --input - \
      --jq '{ id, name, status, conclusion, headSha: .head_sha, externalId: .external_id, startedAt: .started_at, completedAt: .completed_at, url: .html_url }'
    ;;
  workflow_dispatch)
    workflow="${1:-}"
    ref="${2:-}"
    inputs="${3:-}"
    require_workflow "$workflow"
    require_revision "$ref"
    if [[ $ref =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
      echo "Workflow dispatch ref must be a branch or tag, not a commit SHA" >&2
      exit 1
    fi
    if [ -z "$inputs" ]; then inputs='{}'; fi
    # The dispatch API answers 204 without a run ID, so the ref's commit is resolved first and
    # returned for a workflow_runs_list lookup by headSha and event workflow_dispatch.
    # The commits endpoint takes heads/NAME or tags/NAME, so a fully qualified ref drops its refs/ prefix.
    if ! head_sha=$(gh api "repos/{owner}/{repo}/commits/${ref#refs/}" --jq .sha); then
      echo "Ref $ref could not be resolved to a commit" >&2
      exit 1
    fi
    dispatched_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    jq -n --arg ref "$ref" --argjson inputs "$inputs" '{ ref: $ref, inputs: $inputs }' \
      | gh api -X POST "repos/{owner}/{repo}/actions/workflows/${workflow}/dispatches" --input - >/dev/null
    jq -n --arg workflow "$workflow" --arg ref "$ref" --arg headSha "$head_sha" --arg dispatchedAt "$dispatched_at" \
      '{ dispatched: true, workflow: $workflow, ref: $ref, headSha: $headSha, dispatchedAt: $dispatchedAt,
         runLookup: { action: "workflow_runs_list", workflow: $workflow, headSha: $headSha, event: "workflow_dispatch" } }'
    ;;
  workflow_run_rerun_failed)
    run_id="${1:-}"
    require_number "$run_id" "Workflow run ID"
    gh api -X POST "repos/{owner}/{repo}/actions/runs/$run_id/rerun-failed-jobs" >/dev/null
    # The rerun has started once the POST succeeds, so a failed follow-up read must not report failure:
    # a retry would POST again and GitHub refuses to re-run a run that is already in progress.
    if ! print_if_ok gh api "repos/{owner}/{repo}/actions/runs/$run_id" --jq '{ id, status, conclusion, runAttempt: .run_attempt, url: .html_url, rerunRequested: true }'; then
      jq -n --argjson id "$run_id" '{ id: $id, rerunRequested: true }'
    fi
    ;;
  issue_create)
    title="${1:-}"
    body="${2:-}"
    labels="${3:-}"
    assignees="${4:-}"
    if [ -z "$title" ]; then
      echo "Title required for issue creation" >&2
      exit 1
    fi
    cmd=(gh issue create --title "$title" --body "$body")
    if [ -n "$labels" ]; then
      cmd+=(--label "$labels")
    fi
    if [ -n "$assignees" ]; then
      cmd+=(--assignee "$assignees")
    fi
    exec "${cmd[@]}"
    ;;
  issue_comment)
    issue_number="${1:-}"
    body="${2:-}"
    if [ -z "$issue_number" ] || [ -z "$body" ]; then
      echo "Issue number and comment body required" >&2
      exit 1
    fi
    exec gh issue comment "$issue_number" --body "$body"
    ;;
  issue_comment_update)
    comment_id="${1:-}"
    body="${2:-}"
    if [ -z "$comment_id" ] || [ -z "$body" ]; then
      echo "Comment ID and body required" >&2
      exit 1
    fi
    exec gh api -X PATCH "repos/{owner}/{repo}/issues/comments/$comment_id" -f body="$body"
    ;;
  label_create)
    name="${1:-}"
    color="${2:-0E8A16}"
    desc="${3:-}"
    if [ -z "$name" ]; then
      echo "Label name required" >&2
      exit 1
    fi
    exec gh label create "$name" --color "$color" --description "$desc" --force
    ;;
  issue_labels_add)
    issue_number="${1:-}"
    labels="${2:-}"
    create_missing="${3:-true}"
    if [ -z "$issue_number" ] || [ -z "$labels" ]; then
      echo "Issue number and labels required" >&2
      exit 1
    fi
    if [ "$create_missing" = "true" ]; then
      IFS=',' read -ra ADDR <<< "$labels"
      for label in "${ADDR[@]}"; do
        gh label create "$label" >/dev/null 2>&1 || true
      done
    fi
    exec gh issue edit "$issue_number" --add-label "$labels"
    ;;
  issue_labels_remove)
    issue_number="${1:-}"
    label="${2:-}"
    if [ -z "$issue_number" ] || [ -z "$label" ]; then
      echo "Issue number and label required" >&2
      exit 1
    fi
    exec gh issue edit "$issue_number" --remove-label "$label"
    ;;
  issue_update)
    issue_number="${1:-}"
    title="${2:-}"
    body="${3:-}"
    state="${4:-}"
    state_reason="${5:-}"
    if [ -z "$issue_number" ]; then
      echo "Issue number required" >&2
      exit 1
    fi
    edit_needed=false
    cmd=(gh issue edit "$issue_number")
    if [ -n "$title" ]; then cmd+=(--title "$title"); edit_needed=true; fi
    if [ -n "$body" ]; then cmd+=(--body "$body"); edit_needed=true; fi
    if [ "$edit_needed" = "true" ]; then
      if ! "${cmd[@]}" >/dev/null; then
        echo "Failed to edit issue $issue_number" >&2
        exit 1
      fi
    fi
    if [ -n "$state" ]; then
      if [ "$state" = "closed" ]; then
        close_cmd=(gh issue close "$issue_number")
        if [ -n "$state_reason" ]; then
          if [ "$state_reason" = "not_planned" ] || [ "$state_reason" = "not planned" ]; then
            close_cmd+=(--reason "not planned")
          elif [ "$state_reason" = "completed" ]; then
            close_cmd+=(--reason "completed")
          fi
        fi
        if ! "${close_cmd[@]}" >/dev/null; then
          echo "Failed to close issue $issue_number" >&2
          exit 1
        fi
      elif [ "$state" = "open" ]; then
        if ! gh issue reopen "$issue_number" >/dev/null; then
          echo "Failed to reopen issue $issue_number" >&2
          exit 1
        fi
      fi
    fi
    exec gh issue view "$issue_number" --json number,title,body,state,author,labels,comments,url
    ;;
  issue_publish)
    issue_number="${1:-}"
    comment="${2:-}"
    add_labels="${3:-}"
    remove_labels="${4:-}"
    create_missing="${5:-true}"
    if [ -z "$issue_number" ]; then
      echo "Issue number required" >&2
      exit 1
    fi
    labels_created=""
    labels_added=""
    labels_removed=""
    comment_posted=false
    if [ "$create_missing" = "true" ] && [ -n "$add_labels" ]; then
      IFS=',' read -ra ADDR <<< "$add_labels"
      for label in "${ADDR[@]}"; do
        if gh label create "$label" >/dev/null 2>&1; then
          labels_created="${labels_created:+$labels_created,}$label"
        fi
      done
    fi
    if [ -n "$add_labels" ]; then
      if ! add_output=$(gh issue edit "$issue_number" --add-label "$add_labels" 2>&1); then
        jq -n \
          --arg error "failed to add labels: $add_output" \
          --arg step "add_labels" \
          --arg labelsCreated "$labels_created" \
          --argjson issueNumber "$issue_number" \
          '{ error: $error, step: $step, labelsCreated: $labelsCreated, issueNumber: $issueNumber }' >&2
        exit 1
      fi
      labels_added="$add_labels"
    fi
    if [ -n "$remove_labels" ]; then
      if ! current_labels=$(gh issue view "$issue_number" --json labels --jq '.labels[].name' 2>&1); then
        jq -n \
          --arg error "failed to query issue labels: $current_labels" \
          --arg step "query_labels" \
          --arg labelsCreated "$labels_created" \
          --arg labelsAdded "$labels_added" \
          --argjson issueNumber "$issue_number" \
          '{ error: $error, step: $step, labelsCreated: $labelsCreated, labelsAdded: $labelsAdded, issueNumber: $issueNumber }' >&2
        exit 1
      fi
      IFS=',' read -ra RADDR <<< "$remove_labels"
      for rlabel in "${RADDR[@]}"; do
        if echo "$current_labels" | grep -Fxq "$rlabel"; then
          if ! remove_output=$(gh issue edit "$issue_number" --remove-label "$rlabel" 2>&1); then
            jq -n \
              --arg error "failed to remove label $rlabel: $remove_output" \
              --arg step "remove_labels" \
              --arg failedLabel "$rlabel" \
              --arg labelsCreated "$labels_created" \
              --arg labelsAdded "$labels_added" \
              --arg labelsRemoved "$labels_removed" \
              --argjson issueNumber "$issue_number" \
              '{ error: $error, step: $step, failedLabel: $failedLabel, labelsCreated: $labelsCreated, labelsAdded: $labelsAdded, labelsRemoved: $labelsRemoved, issueNumber: $issueNumber }' >&2
            exit 1
          fi
        fi
        labels_removed="${labels_removed:+$labels_removed,}$rlabel"
      done
    fi
    comment_url=""
    if [ -n "$comment" ]; then
      if ! comment_url=$(gh issue comment "$issue_number" --body "$comment" 2>&1); then
        jq -n \
          --arg error "failed to post comment: $comment_url" \
          --arg step "comment" \
          --arg labelsCreated "$labels_created" \
          --arg labelsAdded "$labels_added" \
          --arg labelsRemoved "$labels_removed" \
          --argjson issueNumber "$issue_number" \
          '{ error: $error, step: $step, labelsCreated: $labelsCreated, labelsAdded: $labelsAdded, labelsRemoved: $labelsRemoved, issueNumber: $issueNumber }' >&2
        exit 1
      fi
      comment_posted=true
    fi

    issue_url="https://github.com/${GH_REPO}/issues/${issue_number}"
    view_out=$(gh issue view "$issue_number" --json number,title,body,state,author,labels,comments,url 2>/dev/null || true)
    if [ -n "$view_out" ]; then
      echo "$view_out" | jq --arg commentUrl "$comment_url" --arg url "$issue_url" '. + (if $commentUrl != "" then { commentUrl: $commentUrl } else {} end) + (if .url == null or .url == "" then { url: $url } else {} end)'
    else
      jq -n \
        --argjson number "$issue_number" \
        --argjson commentPosted "$comment_posted" \
        --arg commentUrl "$comment_url" \
        --arg url "$issue_url" \
        --arg labelsCreated "$labels_created" \
        --arg labelsAdded "$labels_added" \
        --arg labelsRemoved "$labels_removed" \
        '{ number: $number, url: $url, published: true, commentPosted: $commentPosted, commentUrl: $commentUrl, labelsCreated: $labelsCreated, labelsAdded: $labelsAdded, labelsRemoved: $labelsRemoved }'
    fi
    ;;
  *)
    echo "Unsupported or forbidden GitHub action: $action" >&2
    exit 1
    ;;
esac

# Files and code search

Use these tools for bounded workspace inspection and mutation. Prefer them over
shell commands because their paths, sizes, concurrency checks, and results are
validated by Cloud Harness. In a
[multi-repository workspace](multi-repository-workspaces.md), paths start at the
tree root (`repos/<alias>/...`) unless `repositoryId` confines the call to one
checkout.

## File inspection

<!-- cloudharness-tool:files_list -->
### `files_list`

List one directory without recursively walking it.

- Input: `workspaceId`; `path` defaults to `.`; optional `cursor`; `limit`
  defaults to 100 and permits 1–500.
- Returns entries with `name` and `type`, plus a cursor when another page exists.
- A page can change between calls when another operation edits the directory.

<!-- cloudharness-tool:files_read -->
### `files_read`

Read a byte range from one file.

- Input: `workspaceId`, `path`; `offset` defaults to 0; `limit` defaults to
  65,536 bytes and permits 1–1,048,576. `readAll: true` returns up to
  1,048,576 bytes in one call, from `offset` or `cursor` like any other page.
  An offset past `totalBytes` fails with `INVALID_INPUT`; an offset equal to it
  returns an empty page with `eof: true`.
- Returns text `content`, `bytesReturned`, the file's `totalBytes`, `eof`,
  `binary`, and the lowercase `sha256` of the whole file, not of the returned
  window.
- `binary: true` means the file holds a NUL byte or invalid UTF-8. Treat
  `content` as a preview. Invalid bytes become replacement characters, so
  writing the preview back can corrupt the file even if the digest matches.
- When truncated (`eof` is false), pass the returned `cursor` as the next
  call's `cursor`; it carries the byte offset and fails with `CONFLICT` if the
  file changed. Text characters can occupy multiple bytes, so do not
  derive the next offset from the displayed character count. A text window never
  splits a character, so `bytesReturned` may differ slightly from `limit`.
- Never pass a partial window to `files_write`: the hash still matches, so the
  write is accepted and the file is cut short. Use `files_apply_patch`, or read
  every page first.

<!-- cloudharness-example:files_read
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","path":"src/config.ts","offset":0,"limit":65536}
-->

## File mutation

<!-- cloudharness-tool:files_write -->
### `files_write`

Atomically replace or create a file.

- Required: `workspaceId`, `path`, `content` (at most 1,048,576 characters).
- Optional: `expectedSha256`, exactly 64 characters. When supplied, the target
  must exist and match; otherwise the result is `CONFLICT`.
- Returns final byte count and SHA-256. Parent directories are not implied;
  create them first when needed.
- This replaces the complete file. Re-read and use the current hash before
  overwriting a file that another actor may edit.


<!-- cloudharness-tool:files_write_batch -->
### `files_write_batch`

Atomically create or update multiple workspace files in one operation with parent directory creation.

- Required: `files` array of 1–100 path/content objects.
- Optional: `workspaceId`, `createParents` (default true), `atomic` (default true), `idempotencyKey`.
- Per file: optional `expectedSha256` (refuse unless the file has that hash) or
  `createOnly: true` (refuse unless the path does not exist yet), not both.
  Either refusal is a `CONFLICT` that writes nothing. `expectedSha256` is
  checked before the write starts, so a change made after that check can still
  be replaced; only `createOnly` also refuses a path that appears mid-write.
  `createOnly` requires `atomic`.
- Two entries for the same path are refused with `INVALID_INPUT`.
- Returns created/updated counts, hashes, and per-file write details. An entry
  written create-only carries `createOnly: true`; if it is missing, the
  executor predates the flag and did not enforce it.
- With `idempotencyKey`, a successful batch is cached and a same-key retry
  replays that stored result instead of writing again — use it only to recover a
  lost response. This replay is not fingerprint-checked: reusing the key with
  different `files` returns the original result rather than a `CONFLICT`, so
  always use a fresh key for a changed batch.

<!-- cloudharness-example:files_write_batch
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","files":[{"path":"plans/plan.md","content":"# Plan"}],"createParents":true}
-->
<!-- cloudharness-tool:files_apply_patch -->
### `files_apply_patch`

Replace one unique exact text occurrence in a file.

- Required: `workspaceId`, `path`, `oldText`, `newText`; each text field permits
  at most 262,144 characters.
- Optional: `expectedSha256`, exactly 64 characters.
- `oldText` must occur exactly once. Missing, repeated, or stale content returns
  `CONFLICT`; this input is not a unified diff.
- `expectedSha256` is the raw file digest `files_read` returns. A binary file
  (`files_read` reports `binary: true`) returns `INVALID_INPUT` and is left
  unchanged.
- Returns the path and final SHA-256.

<!-- cloudharness-example:files_apply_patch
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","path":"src/config.ts","oldText":"const retries = 2;","newText":"const retries = 3;","expectedSha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
-->

<!-- cloudharness-tool:files_delete -->
### `files_delete`

Delete one file or directory below the workspace root.

- Required: `workspaceId`, entry `path`; `recursive` defaults to `false`.
- Optional `expectedSha256` protects file deletion only. It is invalid for a
  directory and returns `CONFLICT` when the file changed.
- A directory requires `recursive: true`. Review the exact path first; deleted
  uncommitted content is not recoverable from Cloud Harness.

<!-- cloudharness-tool:files_move -->
### `files_move`

Move or rename one entry below the workspace root.

- Required: `workspaceId`, `source`, `destination`; `overwrite` defaults to
  `false`.
- Existing destinations cause `CONFLICT` unless file overwrite is explicitly
  allowed. Directory overwrite is not supported. Without `overwrite`, an entry
  that appears at the destination during the move is never replaced; for a
  directory move this guard is POSIX-only (a worker on a Windows host renames
  straight onto the destination found free).
- A move without `overwrite` that is interrupted (for example by a runner
  restart) can leave both names; for a directory move the leftover at the
  destination can be an empty directory. A retry then returns `CONFLICT`, so
  check both paths before retrying (remove an empty leftover directory first
  with `files_delete` and `recursive: true`).
- Moving an entry to the same path succeeds without changing it.
- A case-only or Unicode-normalization-only rename (`Foo.txt` to `foo.txt`)
  renames the entry in place, also on a case-insensitive file system where both
  names resolve to it, and keeps any other hard link of the file.

<!-- cloudharness-tool:files_mkdir -->
### `files_mkdir`

Create a directory below the workspace root.

- Required: `workspaceId`, entry `path`; `recursive` defaults to `true`.
- Repeating a successful call is safe. With `recursive: false`, the parent must
  already exist.

## Search

<!-- cloudharness-tool:grep_search -->
### `grep_search`

Run bounded regular-expression text search.

- Required: `workspaceId`, `pattern` (1–4,096 characters).
- Optional: `path` defaults to `.`, `glob` permits at most 512 characters,
  `maxResults` defaults to 100 and permits 1–500.
- Results contain matching paths, line numbers, and bounded line text. The
  pattern uses ripgrep-compatible regular-expression behavior.
- If truncated, narrow `path`, `glob`, or pattern; a search of one tree does
  not provide a continuation cursor.
- In a multi-repository workspace, `repositoryId` searches one checkout and
  `scope: "all"` searches every checkout with attributed results and a
  cursor over repositories; see
  [multi-repository workspaces](multi-repository-workspaces.md#search-every-checkout).
  The same applies to `symbols_search` and `symbols_references`.

<!-- cloudharness-example:grep_search
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","pattern":"TODO|FIXME","path":"src","glob":"*.ts","maxResults":100}
-->

<!-- cloudharness-tool:symbols_search -->
### `symbols_search`

Find indexed symbol definitions.

- Required: `workspaceId`, `query` (1–256 characters).
- Optional: `path` defaults to `.`, `language` is a 1–40 character language
  label, `maxResults` defaults to 100 and permits 1–500.
- Matching is case-insensitive substring search over generated symbol data. It
  is not a language-server type or semantic query.

<!-- cloudharness-tool:symbols_references -->
### `symbols_references`

Find lexical whole-word occurrences of a symbol.

- Required: `workspaceId`, `symbol` (1–256 characters, no newline or NUL).
- Optional: `path` defaults to `.`, `glob` permits at most 512 characters,
  `maxResults` defaults to 100 and permits 1–500.
- This fixed-word search can include definitions, comments, and strings. Verify
  each result before editing; it does not prove a semantic reference.

## Safe edit loop

1. Read the current file and retain its SHA-256.
2. Make the smallest exact replacement with that hash.
3. On `CONFLICT`, re-read; never remove the hash merely to force the write.
4. Read or diff the result before executing or committing it.

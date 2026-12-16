import { createAppAuth } from '@octokit/auth-app';
import { HarnessError, isMultiPrincipal, type RunnerConfig } from '@cloud-harness/contracts';
import type { GitHubInstallationStore } from './github-installation-store.js';

export type GitHubPermissionScope = 'issues' | 'pull_requests' | 'contents' | 'statuses' | 'checks' | 'actions';

export type GitHubAuthorizationFailureReason = 'permission_not_granted' | 'repository_not_authorized';

type GitHubActionPermissions = {
  scope: GitHubPermissionScope;
  write: boolean;
  /** Further scopes the same token must hold at `write`, such as `contents` for merging a pull request. */
  alsoWrite?: readonly GitHubPermissionScope[];
  /**
   * A scope the token also carries at the action's level when the installation grants it.
   * Every pull request is also an issue and `gh` resolves the number through
   * `issueOrPullRequest`, so an issue action on a pull request number needs `pull_requests`.
   */
  optionalScope?: GitHubPermissionScope;
};

const GITHUB_ACTION_PERMISSIONS: Record<string, GitHubActionPermissions> = {
  issue_list: { scope: 'issues', write: false },
  issue_view: { scope: 'issues', write: false, optionalScope: 'pull_requests' },
  issue_create: { scope: 'issues', write: true },
  issue_comment: { scope: 'issues', write: true, optionalScope: 'pull_requests' },
  // A comment on a pull request is an issue comment, so editing it also needs `pull_requests`.
  issue_comment_update: { scope: 'issues', write: true, optionalScope: 'pull_requests' },
  issue_update: { scope: 'issues', write: true, optionalScope: 'pull_requests' },
  issue_publish: { scope: 'issues', write: true, optionalScope: 'pull_requests' },
  label_create: { scope: 'issues', write: true },
  issue_labels_add: { scope: 'issues', write: true, optionalScope: 'pull_requests' },
  issue_labels_remove: { scope: 'issues', write: true, optionalScope: 'pull_requests' },
  pr_list: { scope: 'pull_requests', write: false },
  pr_view: { scope: 'pull_requests', write: false },
  pr_create: { scope: 'pull_requests', write: true },
  pr_update: { scope: 'pull_requests', write: true },
  pr_comment: { scope: 'pull_requests', write: true },
  pr_review_threads: { scope: 'pull_requests', write: false },
  pr_reviews: { scope: 'pull_requests', write: false },
  pr_diff: { scope: 'pull_requests', write: false },
  pr_review: { scope: 'pull_requests', write: true },
  pr_review_comment: { scope: 'pull_requests', write: true },
  pr_review_reply: { scope: 'pull_requests', write: true },
  pr_review_thread_resolve: { scope: 'pull_requests', write: true },
  pr_review_thread_unresolve: { scope: 'pull_requests', write: true },
  pr_reviewers_request: { scope: 'pull_requests', write: true },
  pr_reviewers_remove: { scope: 'pull_requests', write: true },
  pr_ready: { scope: 'pull_requests', write: true },
  pr_convert_to_draft: { scope: 'pull_requests', write: true },
  pr_merge: { scope: 'pull_requests', write: true, alsoWrite: ['contents'] },
  pr_auto_merge_enable: { scope: 'pull_requests', write: true, alsoWrite: ['contents'] },
  pr_auto_merge_disable: { scope: 'pull_requests', write: true },
  commit_list: { scope: 'contents', write: false },
  compare: { scope: 'contents', write: false },
  file_read: { scope: 'contents', write: false },
  tree_list: { scope: 'contents', write: false },
  repository_info: { scope: 'contents', write: false },
  code_search: { scope: 'contents', write: false },
  batch_read: { scope: 'contents', write: false },
  release_list: { scope: 'contents', write: false },
  tag_list: { scope: 'contents', write: false },
  ref_get: { scope: 'contents', write: false },
  // Runner-internal (no tool serves it): the required checks of a base branch, read before an auto-merge.
  branch_protection_get: { scope: 'contents', write: false },
  commit_status_get: { scope: 'statuses', write: false },
  commit_status_create: { scope: 'statuses', write: true },
  check_runs_list: { scope: 'checks', write: false },
  check_run_create: { scope: 'checks', write: true },
  check_run_update: { scope: 'checks', write: true },
  workflow_runs_list: { scope: 'actions', write: false },
  workflow_run_view: { scope: 'actions', write: false },
  workflow_dispatch: { scope: 'actions', write: true },
  workflow_run_rerun_failed: { scope: 'actions', write: true }
};

export function requiredGitHubPermissions(
  action: string
): GitHubActionPermissions | undefined {
  return GITHUB_ACTION_PERMISSIONS[action];
}

export type MintedInstallationToken = {
  token: string;
  permissions: Record<string, string>;
};

export async function mintRepositoryToken(config: RunnerConfig, repositoryUrl: URL): Promise<string | undefined> {
  if (!config.githubApp || repositoryUrl.hostname.toLowerCase() !== 'github.com') return undefined;
  if (!config.githubApp.installationId) return undefined;
  const { repository } = parseGitHubRepository(repositoryUrl);
  return mintForInstallation(config.githubApp, config.githubApp.installationId, repository);
}

export async function mintPrincipalRepositoryToken(input: {
  config: RunnerConfig;
  principalId: string;
  repositoryUrl: URL;
  installations: GitHubInstallationStore;
  requiredPermission?: 'read' | 'write';
}): Promise<string | undefined> {
  if (!input.config.githubApp || input.repositoryUrl.hostname.toLowerCase() !== 'github.com') return undefined;
  const { owner, repository } = parseGitHubRepository(input.repositoryUrl);
  const grant = input.installations.getRepositoryGrant(input.principalId, owner, repository);
  const requiredPermission = input.requiredPermission ?? 'read';

  if (!grant || grant.status !== 'granted') {
    if (requiredPermission === 'write') {
      throw repositoryNotAuthorized();
    }
    return undefined;
  }

  if (requiredPermission === 'write' && grant.contents !== 'write') {
    throw repositoryNotAuthorized();
  }

  const installation = input.installations.getInstallation(input.principalId, grant.installationId);
  if (
    !installation ||
    installation.status !== 'active' ||
    String(input.config.githubApp.appId) !== installation.appId
  ) throw repositoryNotAuthorized();

  // A grant recorded before the installation's Contents level was tracked can outlive the permission
  // being revoked. Git refuses such a token with 403, so hand out none and let the caller fall back.
  if (installation.contents === 'none') {
    if (requiredPermission === 'write') throw repositoryNotAuthorized();
    return undefined;
  }

  return mintForInstallation(input.config.githubApp, installation.installationId, repository);
}

export async function mintPrincipalRepositoryScopedToken(input: {
  config: RunnerConfig;
  principalId: string;
  repositoryUrl: URL;
  installations?: GitHubInstallationStore | undefined;
  permissionScope: GitHubPermissionScope;
  requiredPermission: 'read' | 'write';
  /** Level of the `contents` permission to carry beside the action scope; `read` unless the action merges. */
  contentsPermission?: 'read' | 'write';
  /** Scope requested at the same level as the action scope and dropped when the installation does not grant it. */
  optionalScope?: GitHubPermissionScope | undefined;
}): Promise<MintedInstallationToken | undefined> {
  if (!input.config.githubApp || input.repositoryUrl.hostname.toLowerCase() !== 'github.com') return undefined;
  const { owner, repository } = parseGitHubRepository(input.repositoryUrl);
  if (isMultiPrincipal(input.config.authMode)) {
    if (!input.installations) {
      if (input.requiredPermission === 'write') {
        throw repositoryNotAuthorized();
      }
      return undefined;
    }
    const grant = input.installations.getRepositoryGrant(input.principalId, owner, repository);
    if (!grant || grant.status !== 'granted') {
      if (input.requiredPermission === 'write') {
        throw repositoryNotAuthorized();
      }
      return undefined;
    }

    const installation = input.installations.getInstallation(input.principalId, grant.installationId);
    if (
      !installation ||
      installation.status !== 'active' ||
      String(input.config.githubApp.appId) !== installation.appId
    ) {
      throw repositoryNotAuthorized();
    }

    return mintForInstallationScoped(
      input.config.githubApp,
      installation.installationId,
      repository,
      input.permissionScope,
      input.requiredPermission,
      input.contentsPermission,
      input.optionalScope
    );
  }

  if (input.config.githubApp.installationId) {
    return mintForInstallationScoped(
      input.config.githubApp,
      input.config.githubApp.installationId,
      repository,
      input.permissionScope,
      input.requiredPermission,
      input.contentsPermission,
      input.optionalScope
    );
  }

  if (input.requiredPermission === 'write') {
    throw repositoryNotAuthorized();
  }
  return undefined;
}

function repositoryNotAuthorized(): HarnessError {
  return new HarnessError('FORBIDDEN', 'GitHub repository access is not authorized', 403, false, {
    reason: 'repository_not_authorized'
  });
}

async function mintForInstallationScoped(
  githubApp: NonNullable<RunnerConfig['githubApp']>,
  installationId: string | number,
  repositoryName: string,
  permissionScope: GitHubPermissionScope,
  requiredPermission: 'read' | 'write',
  contentsPermission: 'read' | 'write' = 'read',
  optionalScope?: GitHubPermissionScope
): Promise<MintedInstallationToken> {
  if (optionalScope && optionalScope !== permissionScope && optionalScope !== 'contents') {
    try {
      return await mintScopedOnce(githubApp, installationId, repositoryName, permissionScope, requiredPermission, contentsPermission, {
        [optionalScope]: requiredPermission
      });
    } catch (error) {
      // GitHub refuses the whole token when one requested permission is not granted, so an
      // installation without the optional scope still gets the token the action itself needs.
      if (!(error instanceof HarnessError && error.code === 'FORBIDDEN')) throw error;
    }
  }
  return mintScopedOnce(githubApp, installationId, repositoryName, permissionScope, requiredPermission, contentsPermission, {});
}

async function mintScopedOnce(
  githubApp: NonNullable<RunnerConfig['githubApp']>,
  installationId: string | number,
  repositoryName: string,
  permissionScope: GitHubPermissionScope,
  requiredPermission: 'read' | 'write',
  contentsPermission: 'read' | 'write',
  extraPermissions: Record<string, 'read' | 'write'>
): Promise<MintedInstallationToken> {
  try {
    const auth = createAppAuth({
      appId: githubApp.appId,
      installationId,
      privateKey: githubApp.privateKey
    });
    const authentication = await auth({
      type: 'installation',
      repositoryNames: [repositoryName],
      // The action scope alone is not enough: `gh` resolves repository metadata (for
      // example `defaultBranchRef`) through the GraphQL API, and a token narrowed to a
      // single scope is refused with `Resource not accessible by integration`, which
      // breaks pr_view, pr_list, issue_view and pr_create. Always carry contents: read
      // beside the action scope; a contents-scoped token already asks for the level the
      // action needs.
      permissions: permissionScope === 'contents'
        ? { contents: requiredPermission, ...extraPermissions }
        : { [permissionScope]: requiredPermission, ...extraPermissions, contents: contentsPermission }
    });
    return { token: authentication.token, permissions: authentication.permissions };
  } catch (error) {
    if (installationTokenStatus(error) === 422) {
      // GitHub answers 422 both for permissions the installation does not grant and
      // for other validation failures, so keep its own message for diagnosis while
      // the type still tells the caller which remedy applies.
      const detail = error instanceof Error ? error.message : '';
      throw new HarnessError(
        'FORBIDDEN',
        `GitHub App installation cannot grant the requested permissions${detail ? `: ${detail.slice(0, 300)}` : ''}`,
        403,
        false,
        {
          reason: 'permission_not_granted',
          requiredScopes: [permissionScope]
        }
      );
    }
    throw new HarnessError('UNAVAILABLE', `GitHub App could not mint an installation token with ${permissionScope} permission`, 502, true);
  }
}

function installationTokenStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('status' in error && typeof error.status === 'number') return error.status;
  if ('response' in error) {
    const response = error.response;
    if (typeof response === 'object' && response !== null && 'status' in response && typeof response.status === 'number') {
      return response.status;
    }
  }
  return undefined;
}

function parseGitHubRepository(repositoryUrl: URL): { owner: string; repository: string } {
  const parts = repositoryUrl.pathname.replace(/^\//, '').replace(/\.git$/, '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HarnessError('INVALID_INPUT', 'GitHub repository URL must identify one owner and repository');
  }
  return { owner: parts[0].toLowerCase(), repository: parts[1].toLowerCase() };
}

async function mintForInstallation(
  githubApp: NonNullable<RunnerConfig['githubApp']>,
  installationId: string | number,
  repositoryName: string
): Promise<string> {
  try {
    const auth = createAppAuth({ appId: githubApp.appId, installationId, privateKey: githubApp.privateKey });
    const authentication = await auth({ type: 'installation', repositoryNames: [repositoryName] });
    return authentication.token;
  } catch {
    throw new HarnessError('UNAVAILABLE', 'GitHub App could not mint a repository-scoped installation token', 502, true);
  }
}

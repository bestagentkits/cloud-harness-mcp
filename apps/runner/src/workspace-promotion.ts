import { HarnessError, parseGitHubRepositoryReference, type RunnerResponse, type WorkspacePromotion } from '@cloud-harness/contracts';

/** The repository and commit a promoted workspace_open checks out, as the runner verified them. */
export type ResolvedWorkspacePromotion = {
  provider: 'github';
  fullName: string;
  repositoryUrl: string;
  githubRepositoryId: number;
  commitSha: string;
};

/** One brokered `repository_info` read with the identity preflight, at `sha`. */
export type PromotionRepositoryInfoRead = (repositoryUrl: string, sha: string) => Promise<{
  result: RunnerResponse;
  repositoryIdentity?: { id: number } | undefined;
}>;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function helperOutput(result: RunnerResponse): unknown {
  const data = result.data;
  if (!data || typeof data !== 'object' || !('output' in data) || typeof data.output !== 'string') return undefined;
  try {
    return JSON.parse(data.output) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a promotion before any workspace record, clone, or executor exists. The reference passes the same
 * host and address policy as a repository-context read, and the same brokered `repository_info` read re-checks
 * the principal's grant and the repository identity: the helper refuses a renamed or transferred name
 * (`REPOSITORY_MOVED`), and an id other than the one the caller read is refused here (`REPOSITORY_ID_CHANGED`).
 * The commit must resolve to itself, so the clone can be pinned to exactly what was read.
 */
export async function resolveWorkspacePromotion(
  promotion: WorkspacePromotion,
  validateUrl: (url: string) => Promise<URL>,
  readRepositoryInfo: PromotionRepositoryInfoRead
): Promise<ResolvedWorkspacePromotion> {
  const reference = parseGitHubRepositoryReference(promotion.repository);
  if (!reference) throw new HarnessError('INVALID_INPUT', 'promoteFrom.repository must be "owner/name" or https://github.com/owner/name');
  const repositoryUrl = (await validateUrl(reference.repositoryUrl)).toString();
  const { result, repositoryIdentity } = await readRepositoryInfo(repositoryUrl, promotion.commitSha);
  if (!result.ok) {
    const code = result.error?.code ?? 'UNAVAILABLE';
    throw new HarnessError(code, `promoteFrom: ${result.error?.message ?? result.message}`, code === 'NOT_FOUND' ? 404 : 502, result.error?.retryable ?? false, {
      operation: 'workspace_open', repository: reference.fullName
    });
  }
  if (!repositoryIdentity) {
    throw new HarnessError('UNAVAILABLE', 'promoteFrom: GitHub returned no repository identity; the executor image may predate repository reads', 502, true);
  }
  if (repositoryIdentity.id !== promotion.githubRepositoryId) {
    throw new HarnessError('CONFLICT', `REPOSITORY_ID_CHANGED: GitHub repository ${reference.fullName} now resolves to repository id ${repositoryIdentity.id}, not ${promotion.githubRepositoryId} as read; read it again before opening a workspace`, 409, false, {
      reason: 'REPOSITORY_ID_CHANGED', operation: 'workspace_open', repository: reference.fullName
    });
  }
  const info = helperOutput(result);
  const headSha = info && typeof info === 'object' && 'headSha' in info ? (info as { headSha: unknown }).headSha : undefined;
  if (headSha === null) {
    // GitHub reports no head only for an empty repository, which cannot hold the commit.
    throw new HarnessError('NOT_FOUND', `promoteFrom: GitHub repository ${reference.fullName} has no commit ${promotion.commitSha}`, 404, false, {
      operation: 'workspace_open', repository: reference.fullName
    });
  }
  if (typeof headSha !== 'string' || !FULL_SHA.test(headSha)) {
    throw new HarnessError('UNAVAILABLE', 'promoteFrom: GitHub did not report the commit; retry the open', 502, true);
  }
  if (headSha !== promotion.commitSha) {
    // GitHub resolved the requested full SHA to another commit, which only a malformed answer can do.
    throw new HarnessError('UNAVAILABLE', `promoteFrom: GitHub resolved commit ${promotion.commitSha} to ${headSha}; retry the open`, 502, true);
  }
  return { provider: 'github', fullName: reference.fullName, repositoryUrl, githubRepositoryId: repositoryIdentity.id, commitSha: headSha };
}

/**
 * Confirms the clone checked out the pinned commit. An executor image older than the pin, or a pin that did not
 * apply, fails the open closed instead of handing over a checkout of another commit.
 */
export function assertPinnedCheckout(head: { exitCode: number; stdout: string }, commitSha: string): void {
  const actual = head.exitCode === 0 ? head.stdout.trim() : '';
  if (actual !== commitSha) {
    throw new HarnessError('UNAVAILABLE', `the checkout is at ${actual === '' ? 'an unreadable HEAD' : actual}, not the pinned commit ${commitSha}; the executor image may predate pinned clones`, 503, true, {
      operation: 'workspace_open', currentHeadOid: actual === '' ? undefined : actual, expectedHeadOid: commitSha
    });
  }
}

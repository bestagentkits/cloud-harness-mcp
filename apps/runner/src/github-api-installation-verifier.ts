import { createAppAuth } from '@octokit/auth-app';
import { request as octokitRequest } from '@octokit/request';
import { HarnessError, type RunnerConfig } from '@cloud-harness/contracts';
import type { GitHubInstallationVerifier } from './github-binding-service.js';
import type { GitHubPermissionLevel, VerifiedGitHubInstallation } from './github-installation-store.js';

type InstallationPayload = {
  id?: number; app_id?: number; suspended_at?: string | null;
  account?: { id?: number; login?: string; type?: string };
  permissions?: { contents?: string; issues?: string; pull_requests?: string; administration?: string; [key: string]: string | undefined };
};
type RepositoriesPayload = {
  total_count?: number;
  repositories?: Array<{ name?: string; owner?: { login?: string }; permissions?: { contents?: string; push?: boolean; pull?: boolean } }>;
};

type VerificationLimits = {
  maxPages?: number;
  maxRepositories?: number;
  timeoutMs?: number;
};

const PAGE_SIZE = 100;

export class GitHubApiInstallationVerifier implements GitHubInstallationVerifier {
  readonly #maxPages: number;
  readonly #maxRepositories: number;
  readonly #timeoutMs: number;

  constructor(
    private readonly githubApp: NonNullable<RunnerConfig['githubApp']>,
    private readonly request: typeof fetch = fetch,
    limits: VerificationLimits = {},
    private readonly now: () => number = Date.now,
    private readonly authFactory: typeof createAppAuth = createAppAuth
  ) {
    this.#maxPages = positiveLimit(limits.maxPages, 10, 'page');
    this.#maxRepositories = positiveLimit(limits.maxRepositories, 1_000, 'repository');
    this.#timeoutMs = positiveLimit(limits.timeoutMs, 10_000, 'time');
  }

  /**
   * Verifies an installation and its complete repository set, for reconciliation: it fails closed
   * (`LIMIT_EXCEEDED`, or an invalid or incomplete page) rather than return a partial set, because a
   * missing repository would be written as a removed grant.
   */
  async verifyInstallation(installationId: string, options: { deadline?: number } = {}): Promise<VerifiedGitHubInstallation> {
    // A caller's end-to-end deadline, when sooner, bounds this verification too.
    const deadline = Math.min(this.now() + this.#timeoutMs, options.deadline ?? Number.POSITIVE_INFINITY);
    const { installation, token } = await this.authenticate(installationId, deadline);
    const repositories = await this.getAllRepositories(token, deadline);
    return installationFacts(installation, repositories);
  }

  /**
   * Reads an installation and at most `maxRepositories` of its repositories by `deadline`, for read-only
   * discovery. Unlike `verifyInstallation` it never fails for size: a bound, a later page that fails, or the
   * deadline returns the pages already read with `complete: false`. Nothing it returns may be stored as grants.
   */
  async discoverInstallation(installationId: string, limits: { maxRepositories: number; deadline: number }): Promise<DiscoveredGitHubInstallation> {
    const { installation, token } = await this.authenticate(installationId, limits.deadline);
    const { repositories, complete } = await this.someRepositories(token, limits.deadline, limits.maxRepositories);
    return { installation: installationFacts(installation, repositories), complete };
  }

  /** The App JWT, the installation record, and an installation token, all within `deadline`. */
  private async authenticate(installationId: string, deadline: number): Promise<{ installation: InstallationPayload; token: string }> {
    const boundedRequest = octokitRequest.defaults({
      request: {
        fetch: async (input: string | URL | Request, init?: RequestInit) => {
          const remainingMs = deadline - this.now();
          if (remainingMs <= 0) throw verificationTimedOut();
          return await this.request(input, { ...init, signal: AbortSignal.timeout(remainingMs) });
        }
      }
    });
    const auth = this.authFactory({
      appId: this.githubApp.appId, installationId: Number(installationId),
      privateKey: this.githubApp.privateKey, request: boundedRequest
    });
    let appAuthentication;
    try {
      appAuthentication = await this.withinDeadline(() => auth({ type: 'app' }), deadline);
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      const msg = error instanceof Error ? error.message : 'GitHub App authentication failed';
      throw new HarnessError('UNAVAILABLE', `GitHub App authentication failed: ${msg}`, 502, true);
    }
    const installation = await this.get<InstallationPayload>(
      `/app/installations/${encodeURIComponent(installationId)}`,
      appAuthentication.token,
      deadline
    );
    let installationAuthentication;
    try {
      installationAuthentication = await this.withinDeadline(
        () => auth({ type: 'installation', installationId: Number(installationId) }), deadline
      );
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      const msg = error instanceof Error ? error.message : 'GitHub installation token creation failed';
      throw new HarnessError('UNAVAILABLE', `GitHub installation token creation failed: ${msg}`, 502, true);
    }
    return { installation, token: installationAuthentication.token };
  }

  /**
   * Up to `maxRepositories` repositories. The first page must succeed; a later page that fails or is malformed ends
   * the read early and keeps the pages before it. The set is complete only when it holds exactly the total GitHub
   * declared, and that total stayed the same on every page.
   */
  private async someRepositories(token: string, deadline: number, maxRepositories: number): Promise<{ repositories: NonNullable<RepositoriesPayload['repositories']>; complete: boolean }> {
    const collected: NonNullable<RepositoriesPayload['repositories']> = [];
    const repositoryKeys = new Set<string>();
    const partial = () => ({ repositories: collected, complete: false });
    // GitHub's total as the first page declared it: a later page declaring another one means the set changed while
    // it was read, so offsets shifted and rows may be missing or stale.
    let declaredTotal: number | undefined;
    for (let page = 1; ; page += 1) {
      if (collected.length >= maxRepositories) return partial();
      let total: number;
      let rows: Array<{ owner: string; name: string; repository: NonNullable<RepositoriesPayload['repositories']>[number] }>;
      try {
        const payload = await this.get<RepositoriesPayload>(`/installation/repositories?per_page=${PAGE_SIZE}&page=${page}`, token, deadline);
        // The JSON value itself must be a count: coercion would read `null` as 0 and `true` as 1.
        if (typeof payload.total_count !== 'number' || !Number.isSafeInteger(payload.total_count) || payload.total_count < 0 || !Array.isArray(payload.repositories)) {
          throw invalidProviderResponse('GitHub returned an invalid repository page');
        }
        total = payload.total_count;
        // A page is taken whole or not at all: one malformed row makes the page unreadable.
        rows = payload.repositories.map((repository) => {
          if (!repository || typeof repository.owner?.login !== 'string' || !repository.owner.login || typeof repository.name !== 'string' || !repository.name) {
            throw invalidProviderResponse('GitHub returned an invalid repository record');
          }
          return { owner: repository.owner.login, name: repository.name, repository };
        });
      } catch (error) {
        if (page === 1) throw error;
        return partial();
      }
      declaredTotal ??= total;
      if (total !== declaredTotal) return partial();
      let read = 0;
      for (const row of rows) {
        if (collected.length >= maxRepositories) break;
        read += 1;
        const key = `${row.owner.toLowerCase()}\0${row.name.toLowerCase()}`;
        if (repositoryKeys.has(key)) continue;
        repositoryKeys.add(key);
        collected.push(row.repository);
      }
      // A page cut short by the bound leaves repositories unread, whatever page it was.
      if (read < rows.length) return partial();
      if (rows.length < PAGE_SIZE || collected.length >= total) {
        // Complete only when what was kept is exactly GitHub's declared total: a short last page, duplicates, or more
        // rows than declared all mean the pages did not describe one consistent set.
        return { repositories: collected, complete: collected.length === total };
      }
    }
  }

  private async getAllRepositories(token: string, deadline: number): Promise<NonNullable<RepositoriesPayload['repositories']>> {
    const collected: NonNullable<RepositoriesPayload['repositories']> = [];
    const repositoryKeys = new Set<string>();
    let expectedTotal: number | undefined;
    for (let page = 1; page <= this.#maxPages; page += 1) {
      const payload = await this.get<RepositoriesPayload>(
        `/installation/repositories?per_page=${PAGE_SIZE}&page=${page}`,
        token,
        deadline
      );
      const totalCount = payload.total_count;
      if (!Number.isSafeInteger(totalCount) || totalCount === undefined || totalCount < 0 || !Array.isArray(payload.repositories)) {
        throw invalidProviderResponse('GitHub returned an invalid repository page');
      }
      if (expectedTotal === undefined) {
        expectedTotal = totalCount;
        if (totalCount > this.#maxRepositories) throw repositoryLimitExceeded();
      } else if (totalCount !== expectedTotal) {
        throw invalidProviderResponse('GitHub repository pagination changed during verification');
      }
      for (const repository of payload.repositories) {
        if (!repository.owner?.login || !repository.name) {
          throw invalidProviderResponse('GitHub returned an invalid repository record');
        }
        const key = `${repository.owner.login.toLowerCase()}\0${repository.name.toLowerCase()}`;
        if (repositoryKeys.has(key)) throw invalidProviderResponse('GitHub returned a duplicate repository record');
        repositoryKeys.add(key);
        collected.push(repository);
        if (collected.length > this.#maxRepositories || collected.length > totalCount) throw repositoryLimitExceeded();
      }
      if (collected.length === totalCount) return collected;
      if (payload.repositories.length !== PAGE_SIZE) {
        throw invalidProviderResponse('GitHub returned an incomplete repository list');
      }
    }
    throw repositoryLimitExceeded();
  }

  private async get<T>(path: string, token: string, deadline: number): Promise<T> {
    const remainingMs = deadline - this.now();
    if (remainingMs <= 0) throw verificationTimedOut();
    let response: Response;
    try {
      response = await this.request(new URL(path, 'https://api.github.com'), {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
        signal: AbortSignal.timeout(remainingMs)
      });
    } catch (error) {
      if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw verificationTimedOut();
      }
      throw new HarnessError('UNAVAILABLE', 'GitHub installation verification failed', 502, true);
    }
    if (this.now() >= deadline) throw verificationTimedOut();
    if (!response.ok) {
      // Only the installation record's own 404 says the installation is gone. A 404 for a page of its repositories
      // says nothing about the installation, and reading it as "uninstalled" would remove every grant.
      if (response.status === 404 && /^\/app\/installations\/[^/]+$/.test(path)) {
        throw new HarnessError('NOT_FOUND', 'GitHub installation not found', 404, false);
      }
      throw new HarnessError('UNAVAILABLE', 'GitHub installation verification failed', 502, true);
    }
    const payload = await response.json() as T;
    if (this.now() >= deadline) throw verificationTimedOut();
    return payload;
  }

  /**
   * Runs `operation` only while time remains, and gives up on it at `deadline`. The operation's promise always has
   * a handler, so one that rejects after the deadline already answered never surfaces as an unhandled rejection.
   */
  private async withinDeadline<T>(operation: () => Promise<T>, deadline: number): Promise<T> {
    const remainingMs = deadline - this.now();
    if (remainingMs <= 0) throw verificationTimedOut();
    const running = operation();
    running.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(verificationTimedOut()), remainingMs);
          timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** What read-only discovery found: the installation, its repositories so far, and whether that is all of them. */
export type DiscoveredGitHubInstallation = { installation: VerifiedGitHubInstallation; complete: boolean };

/** The installation facts and the repositories git can read through it, as reconciliation and discovery share them. */
function installationFacts(installation: InstallationPayload, repositories: NonNullable<RepositoriesPayload['repositories']>): VerifiedGitHubInstallation {
  if (!installation.id || !installation.app_id || !installation.account?.id || !installation.account.login) {
    throw new HarnessError('UNAVAILABLE', 'GitHub returned an invalid installation record', 502, true);
  }
  // Real installation payloads always carry `permissions`; without them only repository-level facts exist.
  const installationContentsLevel = installation.permissions ? permissionLevel(installation.permissions.contents) : undefined;
  return {
    appId: installation.app_id,
    installationId: installation.id,
    accountId: installation.account.id,
    accountLogin: installation.account.login,
    issues: permissionLevel(installation.permissions?.issues),
    pullRequests: permissionLevel(installation.permissions?.pull_requests),
    administration: permissionLevel(installation.permissions?.administration),
    ...(installation.account.type === 'Organization' || installation.account.type === 'User' ? { accountType: installation.account.type } : {}),
    status: installation.suspended_at ? 'suspended' : 'active',
    ...(installationContentsLevel !== undefined ? { contents: installationContentsLevel } : {}),
    // A repository the installation cannot read through git gets no grant: a token minted for
    // it is refused with 403, so the runner must not report or hand out access it lacks.
    repositories: repositories.flatMap((repository) => {
      const permissions = repository.permissions;
      const repositoryWrite = permissions?.contents === 'write' || permissions?.push === true;
      // The installation level is authoritative when GitHub reported it: a token never exceeds it, whatever a
      // repository's own permissions say. Repository facts decide only without it.
      const contents: GitHubPermissionLevel = installationContentsLevel !== undefined
        ? installationContentsLevel
        : repositoryWrite
          ? 'write'
          : permissions?.contents === 'read'
            ? 'read'
            : 'none';
      return contents === 'none'
        ? []
        : [{ owner: repository.owner!.login!, repository: repository.name!, contents } as const];
    })
  };
}

export function permissionLevel(granted: string | undefined): GitHubPermissionLevel {
  return granted === 'write' || granted === 'read' ? granted : 'none';
}

function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new Error(`GitHub verification ${name} limit must be positive`);
  return resolved;
}

function invalidProviderResponse(message: string): HarnessError {
  return new HarnessError('UNAVAILABLE', message, 502, true);
}

function repositoryLimitExceeded(): HarnessError {
  return new HarnessError('LIMIT_EXCEEDED', 'GitHub repository verification exceeded its completeness bound', 413, false);
}

function verificationTimedOut(): HarnessError {
  return new HarnessError('TIMEOUT', 'GitHub installation verification timed out', 504, true);
}

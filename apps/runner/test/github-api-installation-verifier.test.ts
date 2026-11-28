import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunnerConfig } from '@cloud-harness/contracts';
import type { createAppAuth } from '@octokit/auth-app';
import { GitHubApiInstallationVerifier } from '../src/github-api-installation-verifier.js';

vi.mock('@octokit/auth-app', () => ({
  createAppAuth: () => async (input: { type: string }) => ({ token: input.type === 'app' ? 'app-token' : 'installation-token' })
}));

const githubApp = {
  appId: 123,
  privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----'
} as NonNullable<RunnerConfig['githubApp']>;

const installation = { id: 456, app_id: 123, suspended_at: null, account: { id: 789, login: 'acme' } };
const repository = (index: number) => ({
  name: `repo-${index}`,
  owner: { login: 'acme' },
  permissions: { contents: index % 2 === 0 ? 'write' : 'read' }
});

describe('GitHub API installation verifier', () => {
  beforeEach(() => vi.clearAllMocks());

  it('paginates until the declared repository set is complete', async () => {
    const requested: string[] = [];
    const request = vi.fn(async (input: URL | RequestInfo) => {
      const url = String(input); requested.push(url);
      if (url.includes('/app/installations/')) return Response.json(installation);
      if (url.includes('&page=1')) return Response.json({ total_count: 101, repositories: Array.from({ length: 100 }, (_, index) => repository(index)) });
      return Response.json({ total_count: 101, repositories: [repository(100)] });
    }) as typeof fetch;

    const verified = await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456');
    expect(verified.repositories).toHaveLength(101);
    expect(verified.repositories[0]).toMatchObject({ owner: 'acme', repository: 'repo-0', contents: 'write' });
    expect(requested.filter((url) => url.includes('/installation/repositories'))).toEqual([
      'https://api.github.com/installation/repositories?per_page=100&page=1',
      'https://api.github.com/installation/repositories?per_page=100&page=2'
    ]);
  });

  it('fails closed when the repository count exceeds the configured bound', async () => {
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(installation)
      : Response.json({ total_count: 101, repositories: Array.from({ length: 100 }, (_, index) => repository(index)) })) as typeof fetch;
    const verifier = new GitHubApiInstallationVerifier(githubApp, request, { maxRepositories: 100 });
    await expect(verifier.verifyInstallation('456')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('fails closed on an incomplete page instead of treating absent grants as removed', async () => {
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(installation)
      : Response.json({ total_count: 2, repositories: [repository(0)] })) as typeof fetch;
    await expect(new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456'))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('preserves provider 404 as an explicit not-found reconciliation signal', async () => {
    const request = vi.fn(async () => new Response('{}', { status: 404 })) as typeof fetch;
    await expect(new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456'))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('enforces one wall-clock deadline across installation and repository pages', async () => {
    let now = 0;
    const request = vi.fn(async (input: URL | RequestInfo) => {
      now += 3;
      return String(input).includes('/app/installations/')
        ? Response.json(installation)
        : Response.json({ total_count: 0, repositories: [] });
    }) as typeof fetch;
    const verifier = new GitHubApiInstallationVerifier(githubApp, request, { timeoutMs: 5 }, () => now);
    await expect(verifier.verifyInstallation('456')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('bounds installation-token acquisition within the same deadline', async () => {
    const request = vi.fn(async () => Response.json(installation)) as typeof fetch;
    const hangingAuth = (() => async (input: { type: string }) => {
      if (input.type === 'app') return { token: 'app-token' };
      return await new Promise<never>(() => undefined);
    }) as unknown as typeof createAppAuth;
    const verifier = new GitHubApiInstallationVerifier(
      githubApp, request, { timeoutMs: 10 }, Date.now, hangingAuth
    );
    await expect(verifier.verifyInstallation('456')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
  it('inherits contents: write from installation-level permissions when repository permissions omit contents', async () => {
    const writeInstallation = {
      id: 456, app_id: 123, suspended_at: null,
      account: { id: 789, login: 'acme' },
      permissions: { contents: 'write', metadata: 'read', workflows: 'write' }
    };
    const realGithubRepo = {
      name: 'cmai',
      owner: { login: 'mrgoonie' },
      permissions: { admin: false, maintain: false, push: false, triage: false, pull: true }
    };
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(writeInstallation)
      : Response.json({ total_count: 1, repositories: [realGithubRepo] })) as typeof fetch;

    const verified = await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456');
    expect(verified.repositories).toEqual([
      { owner: 'mrgoonie', repository: 'cmai', contents: 'write' }
    ]);
  });

  it('creates no repository grant when the installation lacks the Contents permission', async () => {
    const noContents = {
      id: 456, app_id: 123, suspended_at: null,
      account: { id: 789, login: 'acme' },
      permissions: { metadata: 'read', issues: 'write' }
    };
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(noContents)
      : Response.json({ total_count: 1, repositories: [{ name: 'agentkit', owner: { login: 'acme' }, permissions: { admin: false, push: false, pull: true } }] })) as typeof fetch;

    const verified = await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456');
    expect(verified.contents).toBe('none');
    expect(verified.repositories).toEqual([]);
  });

  it('records contents: read installations as read grants and keeps write unchanged', async () => {
    const readInstallation = {
      id: 456, app_id: 123, suspended_at: null,
      account: { id: 789, login: 'acme' },
      permissions: { contents: 'read', metadata: 'read' }
    };
    const repo = { name: 'agentkit', owner: { login: 'acme' }, permissions: { pull: true } };
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(readInstallation)
      : Response.json({ total_count: 1, repositories: [repo] })) as typeof fetch;
    const verified = await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456');
    expect(verified.contents).toBe('read');
    expect(verified.repositories).toEqual([{ owner: 'acme', repository: 'agentkit', contents: 'read' }]);
  });

  it('records the granted issue and pull-request levels reported by the installation', async () => {
    const permissionedInstallation = {
      id: 456, app_id: 123, suspended_at: null,
      account: { id: 789, login: 'acme' },
      permissions: { contents: 'write', issues: 'read', pull_requests: 'write' }
    };
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(permissionedInstallation)
      : Response.json({ total_count: 0, repositories: [] })) as typeof fetch;

    const verified = await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456');
    expect(verified).toMatchObject({ issues: 'read', pullRequests: 'write' });
  });

  it('maps an absent installation permission to none rather than read', async () => {
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(installation)
      : Response.json({ total_count: 1, repositories: [repository(0)] })) as typeof fetch;

    const verified = await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456');
    expect(verified).toMatchObject({ issues: 'none', pullRequests: 'none' });
  });

  it('records the administration level and account type that gate repository creation', async () => {
    const organization = {
      id: 456, app_id: 123, suspended_at: null,
      account: { id: 789, login: 'acme', type: 'Organization' },
      permissions: { contents: 'write', administration: 'write' }
    };
    const request = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json(organization)
      : Response.json({ total_count: 0, repositories: [] })) as typeof fetch;
    expect(await new GitHubApiInstallationVerifier(githubApp, request).verifyInstallation('456'))
      .toMatchObject({ administration: 'write', accountType: 'Organization' });

    const userRequest = vi.fn(async (input: URL | RequestInfo) => String(input).includes('/app/installations/')
      ? Response.json({ ...organization, account: { id: 1, login: 'octocat', type: 'User' }, permissions: {} })
      : Response.json({ total_count: 0, repositories: [] })) as typeof fetch;
    expect(await new GitHubApiInstallationVerifier(githubApp, userRequest).verifyInstallation('456'))
      .toMatchObject({ administration: 'none', accountType: 'User' });
  });
});

describe('GitHub API installation discovery', () => {
  const pages = (total: number, failPage?: number) => vi.fn(async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/app/installations/')) return Response.json({ ...installation, permissions: { contents: 'read' } });
    const page = Number(url.searchParams.get('page'));
    if (page === failPage) return Response.json({ message: 'Server Error' }, { status: 502 });
    const count = Math.max(0, Math.min(100, total - (page - 1) * 100));
    return Response.json({ total_count: total, repositories: Array.from({ length: count }, (_, index) => repository((page - 1) * 100 + index)) });
  }) as typeof fetch;
  const deadline = () => Date.now() + 10_000;

  it('reads an installation past the 1,000-repository reconciliation bound that verification refuses', async () => {
    const verifier = new GitHubApiInstallationVerifier(githubApp, pages(1_001));
    await expect(verifier.verifyInstallation('456')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    const discovered = await verifier.discoverInstallation('456', { maxRepositories: 10_000, deadline: deadline() });
    expect(discovered.complete).toBe(true);
    expect(discovered.installation.repositories).toHaveLength(1_001);
  });

  it('stops at its own bound, mid-page included, and says the set is partial', async () => {
    const discovered = await new GitHubApiInstallationVerifier(githubApp, pages(1_001)).discoverInstallation('456', { maxRepositories: 150, deadline: deadline() });
    expect(discovered.installation.repositories).toHaveLength(150);
    expect(discovered.complete).toBe(false);
  });

  it('keeps the pages already read when a later page fails, but fails when the first one does', async () => {
    const partial = await new GitHubApiInstallationVerifier(githubApp, pages(250, 2)).discoverInstallation('456', { maxRepositories: 10_000, deadline: deadline() });
    expect(partial.installation.repositories).toHaveLength(100);
    expect(partial.complete).toBe(false);
    await expect(new GitHubApiInstallationVerifier(githubApp, pages(250, 1)).discoverInstallation('456', { maxRepositories: 10_000, deadline: deadline() }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('honours the caller deadline instead of a budget of its own', async () => {
    await expect(new GitHubApiInstallationVerifier(githubApp, pages(10)).discoverInstallation('456', { maxRepositories: 10_000, deadline: Date.now() - 1 }))
      .rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('calls a set partial when a short last page leaves it below the declared total', async () => {
    const request = vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/app/installations/')) return Response.json({ ...installation, permissions: { contents: 'read' } });
      return url.searchParams.get('page') === '1'
        ? Response.json({ total_count: 101, repositories: Array.from({ length: 100 }, (_, index) => repository(index)) })
        : Response.json({ total_count: 101, repositories: [] });
    }) as typeof fetch;
    const discovered = await new GitHubApiInstallationVerifier(githubApp, request).discoverInstallation('456', { maxRepositories: 10_000, deadline: deadline() });
    expect(discovered.installation.repositories).toHaveLength(100);
    expect(discovered.complete).toBe(false);
  });

  it('bounds reconciliation verification by a sooner caller deadline too', async () => {
    await expect(new GitHubApiInstallationVerifier(githubApp, pages(10)).verifyInstallation('456', { deadline: Date.now() - 1 }))
      .rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('answers TIMEOUT without an unhandled rejection when installation authentication fails after the deadline', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', record);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let failLate!: (error: Error) => void;
      const installationAuth = vi.fn(() => new Promise<never>((_, reject) => { failLate = reject; }));
      const authFactory = (() => async (parameters: { type: string }) =>
        parameters.type === 'app' ? { token: 'app-token' } : await installationAuth()) as unknown as typeof createAppAuth;
      const verifier = new GitHubApiInstallationVerifier(githubApp, pages(10), {}, Date.now, authFactory);
      const pending = verifier.discoverInstallation('456', { maxRepositories: 10_000, deadline: Date.now() + 40 });
      const outcome = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
      await vi.waitFor(() => expect(installationAuth).toHaveBeenCalled());
      // The deadline passes while installation authentication is still running ...
      vi.advanceTimersByTime(40);
      await outcome;
      // ... and only then does that authentication fail.
      failLate(new Error('installation authentication failed late'));
      // Unhandled rejections are reported between macrotasks; let one pass.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', record);
    }
  });

  it('calls a set partial when GitHub declares another total partway through the pages', async () => {
    const request = vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/app/installations/')) return Response.json({ ...installation, permissions: { contents: 'read' } });
      return url.searchParams.get('page') === '1'
        ? Response.json({ total_count: 101, repositories: Array.from({ length: 100 }, (_, index) => repository(index)) })
        : Response.json({ total_count: 100, repositories: [] });
    }) as typeof fetch;
    const discovered = await new GitHubApiInstallationVerifier(githubApp, request).discoverInstallation('456', { maxRepositories: 10_000, deadline: deadline() });
    expect(discovered.installation.repositories).toHaveLength(100);
    expect(discovered.complete).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { TOOL_SCHEMA_BY_NAME } from '../src/index.js';

const COMMIT = 'a'.repeat(40);
const promoteFrom = (overrides: Record<string, unknown> = {}) => ({ repository: 'acme/widgets', githubRepositoryId: 4242, commitSha: COMMIT, ...overrides });
const parse = (input: Record<string, unknown>) => TOOL_SCHEMA_BY_NAME.workspace_open.safeParse(input);

describe('workspace_open promoteFrom', () => {
  it('accepts a promotion alone, with a branch, with a URL reference, and with a confirmed secret opt-in', () => {
    expect(parse({ promoteFrom: promoteFrom() }).success).toBe(true);
    expect(parse({ promoteFrom: promoteFrom(), ref: 'main' }).success).toBe(true);
    expect(parse({ promoteFrom: promoteFrom({ repository: 'https://github.com/acme/widgets.git', commitSha: 'b'.repeat(64) }) }).success).toBe(true);
    expect(parse({ promoteFrom: promoteFrom(), confirmEnvironmentInjection: true }).success).toBe(true);
    expect(parse({ promoteFrom: promoteFrom(), environmentId: `env_${'a'.repeat(24)}`, confirmEnvironmentInjection: true }).success).toBe(true);
  });

  it('refuses a promotion combined with another repository source', () => {
    expect(parse({ promoteFrom: promoteFrom(), repositoryUrl: 'https://github.com/acme/widgets.git' }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom(), repositories: [{ url: 'https://github.com/acme/widgets.git', alias: 'w' }] }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom(), projectId: `prj_${'a'.repeat(24)}` }).success).toBe(false);
  });

  it('refuses an abbreviated or uppercase commit, a non-github reference, a missing id, and unknown fields', () => {
    expect(parse({ promoteFrom: promoteFrom({ commitSha: 'abc1234' }) }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom({ commitSha: 'A'.repeat(40) }) }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom({ repository: 'https://gitlab.com/acme/widgets' }) }).success).toBe(false);
    expect(parse({ promoteFrom: { repository: 'acme/widgets', commitSha: COMMIT } }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom({ githubRepositoryId: 0 }) }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom({ token: 'x' }) }).success).toBe(false);
  });

  it('still requires an environment and its confirmation together outside a promotion', () => {
    expect(parse({ repositoryUrl: 'https://github.com/acme/widgets.git', confirmEnvironmentInjection: true }).success).toBe(false);
    expect(parse({ promoteFrom: promoteFrom(), environmentId: `env_${'a'.repeat(24)}` }).success).toBe(false);
  });
});

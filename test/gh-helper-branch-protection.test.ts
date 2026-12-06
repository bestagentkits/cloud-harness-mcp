import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runFixture } from './fixture-process.js';

const helper = resolve(import.meta.dirname, '../worker/gh-helper.sh');
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/**
 * A `gh api` stand-in for the branch protection read: it answers the branch and its rules from the
 * STUB_BRANCH and STUB_RULES environment values (a page list, as `--paginate --slurp` prints), applies
 * `--jq` like `gh` does, and fails a read whose value is FAIL.
 */
const STUB = String.raw`#!/bin/bash
dir=$(dirname "$0")
printf '%s\0' "$@" >> "$dir/calls.log"; printf '\n--\n' >> "$dir/calls.log"
path=; filter=
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter=$2; shift 2 ;;
    --paginate|--slurp) shift ;;
    -X|-f) shift 2 ;;
    *) path=$1; shift ;;
  esac
done
respond() { if [ -n "$filter" ]; then jq -rc "$filter"; else cat; fi; }
case "$path" in
  "repos/{owner}/{repo}/branches/"*)
    if [ "$STUB_BRANCH" = FAIL ]; then echo 'gh: Not Found (HTTP 404)' >&2; exit 1; fi
    printf '%s' "$STUB_BRANCH" | respond ;;
  "repos/{owner}/{repo}/rules/branches/"*)
    if [ "$STUB_RULES" = FAIL ]; then echo 'gh: Bad Gateway (HTTP 502)' >&2; exit 1; fi
    printf '%s' "$STUB_RULES" | respond ;;
  *) echo "unexpected gh call: $path" >&2; exit 64 ;;
esac
`;

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), 'gh-helper-protection-'));
  directories.push(directory);
  writeFileSync(join(directory, 'gh'), STUB);
  chmodSync(join(directory, 'gh'), 0o755);
  const run = (args: string[], branch: unknown, rules: unknown) => {
    const result = runFixture('bash', [helper, ...args], {
      input: 'dummy_token\n',
      encoding: 'utf8',
      env: {
        PATH: `${directory}:${process.env.PATH ?? ''}`, GH_REPO: 'acme/widgets', HOME: directory,
        STUB_BRANCH: typeof branch === 'string' ? branch : JSON.stringify(branch), STUB_RULES: typeof rules === 'string' ? rules : JSON.stringify(rules)
      }
    });
    expect(result.stdout + result.stderr).not.toContain('dummy_token');
    return result;
  };
  const calls = () => {
    try {
      return readFileSync(join(directory, 'calls.log'), 'utf8').split('\n--\n').filter(Boolean);
    } catch { return []; }
  };
  return { run, calls };
}

const classic = (checks: Record<string, unknown> | null) => ({ name: 'main', protected: checks !== null, protection: checks ? { required_status_checks: checks } : {} });

// gh-helper.sh and its stub binaries are POSIX shell scripts that run only inside the Linux executor container.
describe.skipIf(process.platform === 'win32')('gh-helper branch protection read', () => {
  it('joins the required checks of classic protection and repository rulesets', () => {
    const { run } = workspace();
    const result = run(['branch_protection_get', 'main'],
      classic({ enforcement_level: 'non_admins', contexts: ['build'], checks: [{ context: 'lint', app_id: null }] }),
      [[{ type: 'pull_request' }], [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e' }, { context: 'build' }] } }]]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      branch: 'main', protected: true, ruleTypes: ['pull_request', 'required_status_checks'], requiredChecks: ['build', 'e2e', 'lint'],
      checkSources: [{ context: 'build', appIds: [null] }, { context: 'e2e', appIds: [null] }, { context: 'lint', appIds: [null] }]
    });
  });

  it('carries the GitHub App each required check must come from, from classic protection and rulesets', () => {
    const { run } = workspace();
    const result = run(['branch_protection_get', 'main'],
      classic({ enforcement_level: 'everyone', contexts: [], checks: [{ context: 'build', app_id: 15368 }, { context: 'lint', app_id: -1 }, { context: 'docs', app_id: null }] }),
      [[{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build', integration_id: 15368 }, { context: 'e2e', integration_id: 99 }, { context: 'build', integration_id: 7 }] } }]]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).checkSources).toEqual([
      { context: 'build', appIds: [7, 15368] },
      { context: 'docs', appIds: [null] },
      { context: 'e2e', appIds: [99] },
      { context: 'lint', appIds: [null] }
    ]);
  });

  it('reports an unprotected branch with no required checks, and ignores classic checks that are switched off', () => {
    const { run } = workspace();
    expect(JSON.parse(run(['branch_protection_get', 'main'], classic(null), [[]]).stdout)).toEqual({ branch: 'main', protected: false, ruleTypes: [], requiredChecks: [], checkSources: [] });
    const off = run(['branch_protection_get', 'main'], classic({ enforcement_level: 'off', contexts: ['build'] }), [[]]);
    expect(JSON.parse(off.stdout)).toMatchObject({ protected: true, requiredChecks: [], checkSources: [] });
  });

  it('fails instead of answering when either read fails, so an unreadable branch never looks unprotected', () => {
    const { run } = workspace();
    const branch = run(['branch_protection_get', 'main'], 'FAIL', [[]]);
    expect(branch.status).not.toBe(0);
    expect(branch.stdout).toBe('');
    const rules = run(['branch_protection_get', 'main'], classic(null), 'FAIL');
    expect(rules.status).not.toBe(0);
    expect(rules.stdout).toBe('');
  });

  it('refuses a malformed branch name before calling GitHub', () => {
    const { run, calls } = workspace();
    expect(run(['branch_protection_get', '../../orgs'], classic(null), [[]]).stderr).toContain('Revision must be');
    expect(run(['branch_protection_get', ''], classic(null), [[]]).status).not.toBe(0);
    expect(calls()).toEqual([]);
  });
});

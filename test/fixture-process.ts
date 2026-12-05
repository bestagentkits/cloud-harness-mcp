import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';

/** Upper bound for one fixture script; a hung fixture fails instead of stalling the suite. */
export const FIXTURE_TIMEOUT_MS = 30_000;

export type FixtureOptions = Omit<SpawnSyncOptions, 'encoding' | 'killSignal'> & { encoding?: 'utf8' };

/**
 * Runs a fixture script synchronously with a hard SIGKILL deadline. A stub that
 * relies on host-specific tool behaviour (for example GNU-only flags under BSD
 * userland) then surfaces as an explicit failure rather than an endless wait.
 *
 * The deadline kills only the direct child. Node closes its pipe ends at the
 * deadline, so a grandchild cannot keep this call blocked, but such a
 * grandchild (a stubbed `sleep`, for example) can outlive the failed test.
 * macOS has no `setsid`, so the helper does not kill a process group.
 */
export function runFixture(command: string, args: readonly string[], options: FixtureOptions = {}): SpawnSyncReturns<string> {
  const timeout = options.timeout ?? FIXTURE_TIMEOUT_MS;
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    const script = args.find((arg) => !arg.startsWith('-')) ?? '';
    const label = script.includes('\n') ? 'inline script' : script;
    const stderr = (result.stderr ?? '').trim().split('\n').slice(-5).join('\n');
    throw new Error(
      `fixture script did not exit within ${Math.round(timeout / 1000)} s: ${command} ${label}` +
        (stderr ? `\nlast stderr lines:\n${stderr}` : '')
    );
  }
  return result;
}

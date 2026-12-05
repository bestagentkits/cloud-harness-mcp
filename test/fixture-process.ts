import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';

/** Upper bound for one fixture script; a hung fixture fails instead of stalling the suite. */
export const FIXTURE_TIMEOUT_MS = 30_000;

/**
 * Runs a fixture script synchronously with a hard SIGKILL deadline. A stub that
 * relies on host-specific tool behaviour (for example GNU-only flags under BSD
 * userland) then surfaces as an explicit failure rather than an endless wait.
 */
export function runFixture(
  command: string,
  args: readonly string[],
  options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> = {}
): SpawnSyncReturns<string> {
  const timeout = options.timeout ?? FIXTURE_TIMEOUT_MS;
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new Error(`fixture script did not exit within ${Math.round(timeout / 1000)} s: ${command} ${args[0] ?? ''}`);
  }
  return result;
}

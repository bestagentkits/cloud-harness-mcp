import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectNetwork } from '../src/docker-engine.js';
import { isWindows } from './platform-support.js';

const originalPath = process.env.PATH;
const temporaryDirectories: string[] = [];

afterEach(() => {
  process.env.PATH = originalPath;
  for (const path of temporaryDirectories.splice(0)) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* cleanup ignore */ }
  }
});

/** Puts a fake `docker` first on PATH that prints `stderr` and exits with `code`. */
function fakeDocker(code: number, stderr: string): void {
  const directory = mkdtempSync(join(tmpdir(), 'ch-fake-docker-'));
  temporaryDirectories.push(directory);
  const script = join(directory, 'docker');
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' '${stderr}' >&2\nexit ${code}\n`);
  chmodSync(script, 0o755);
  process.env.PATH = `${directory}${delimiter}${originalPath ?? ''}`;
}

// The fake docker is a POSIX shell script.
describe.skipIf(isWindows)('inspectNetwork', () => {
  it('returns undefined when Docker reports the network is absent', async () => {
    fakeDocker(1, 'Error response from daemon: network cloud-harness-dependency-access not found');
    expect(await inspectNetwork('cloud-harness-dependency-access')).toBeUndefined();
    fakeDocker(1, 'Error: No such network: cloud-harness-dependency-access');
    expect(await inspectNetwork('cloud-harness-dependency-access')).toBeUndefined();
  });

  it('throws when Docker could not answer, so it is never read as an absent network', async () => {
    fakeDocker(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
    await expect(inspectNetwork('cloud-harness-dependency-access')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

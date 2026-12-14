import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readVerifiedWorkspaceFile } from '../../apps/runner/src/bounded-workspace-file-reader.js';
import { runDocker } from '../../apps/runner/src/docker-engine.js';
import { ExecutorFileReader } from '../../apps/runner/src/executor-file-reader.js';
import { dockerPrerequisiteIssue, requireDockerPrerequisites } from '../agent-docker-test-support.js';
import { removeTreeAsRoot } from './package-registry-fixture.js';

/**
 * Host-side reads of checkout files the workspace tools wrote owner-only as the executor user, in a real
 * executor image. The files are created the way `files_write` creates them (mode 0600, uid 10001), so a
 * runner that is neither root nor that user cannot open them in place; the no-network helper reads them
 * as that user and still refuses links, directories, oversized files and paths that leave the checkout.
 */
const image = process.env.EXECUTOR_IMAGE ?? 'cloud-harness-executor:local';
const prerequisiteIssue = dockerPrerequisiteIssue([image]);
requireDockerPrerequisites(prerequisiteIssue);

let root: string | undefined;
let instanceId: string;

/** A workspace job directory whose checkout the executor user populated with `script` (run by node). */
function workspace(script: string): { workspaceId: string; workspacePath: string; repo: string } {
  const workspaceId = `ws_${randomBytes(12).toString('hex')}`;
  const workspacePath = join(root!, workspaceId);
  const repo = join(workspacePath, 'repo');
  mkdirSync(repo, { recursive: true });
  chmodSync(repo, 0o777);
  const written = spawnSync('docker', [
    'run', '--rm', '--pull', 'never', '--network', 'none', '--user', '10001:10001', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--mount', `type=bind,source=${repo},target=/workspace`, '--workdir', '/workspace',
    '--entrypoint', 'node', image, '-e', script
  ], { encoding: 'utf8', timeout: 60_000 });
  if (written.status !== 0) throw new Error(`could not populate the checkout: ${written.stderr}`);
  return { workspaceId, workspacePath, repo };
}

async function readContainers(): Promise<string[]> {
  const listed = await runDocker(['ps', '-a', '--filter', `label=cloud-harness.instance=${instanceId}`, '--format', '{{.Names}}'], { timeoutMs: 15_000 });
  expect(listed.exitCode).toBe(0);
  return listed.stdout.split('\n').filter(Boolean);
}

beforeAll(() => {
  if (prerequisiteIssue) return;
  instanceId = `readtest-${randomBytes(6).toString('hex')}`;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cloud-harness-executor-read-')));
});

afterAll(() => {
  if (root) removeTreeAsRoot(image, root);
}, 180_000);

describe.skipIf(prerequisiteIssue !== undefined)('reading owner-only checkout files as the executor user', { timeout: 180_000 }, () => {
  it('reads files written 0600 by the executor user and refuses links, directories, oversized and escaping paths', async () => {
    const target = workspace(`
      const fs = require("fs");
      fs.mkdirSync("dist");
      fs.writeFileSync("package.json", JSON.stringify({ scripts: { test: "vitest run" } }), { mode: 0o600 });
      fs.writeFileSync("dist/report.txt", "report", { mode: 0o600 });
      fs.writeFileSync("big.txt", "x".repeat(65), { mode: 0o600 });
      fs.mkdirSync("folder");
      fs.symlinkSync("package.json", "link.json");
      fs.symlinkSync("..", "escape");
    `);
    if (process.getuid?.() !== 0) {
      // The defect this helper exists for: the host reader cannot open the file, and says so honestly.
      await expect(readVerifiedWorkspaceFile(target.repo, 'dist/report.txt', 64)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    const reader = new ExecutorFileReader({ image, instanceId });
    const reads = await reader.read({
      workspaceId: target.workspaceId, workspacePath: target.workspacePath, checkoutPath: target.repo, maxBytes: 64,
      paths: ['package.json', 'dist/report.txt', 'big.txt', 'folder', 'link.json', 'escape/etc/hostname', 'absent.txt']
    });
    expect(reads.map((read) => [read.path, read.status])).toEqual([
      ['package.json', 'ok'], ['dist/report.txt', 'ok'], ['big.txt', 'too-large'], ['folder', 'not-regular'],
      ['link.json', 'link'], ['escape/etc/hostname', 'outside'], ['absent.txt', 'missing']
    ]);
    expect(reads[0]!.content!.toString('utf8')).toBe('{"scripts":{"test":"vitest run"}}');
    expect(reads[1]!.content!.toString('utf8')).toBe('report');
    expect(await readContainers()).toEqual([]);
    // The private stage beside the checkout is gone.
    expect(readdirSync(target.workspacePath)).toEqual(['repo']);
  });
});

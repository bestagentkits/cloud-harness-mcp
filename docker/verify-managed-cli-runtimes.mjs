// Build-time smoke check for the opt-in managed coding CLIs (ADR 0015). Runs in the agent image
// build stage without network: it executes each pinned CLI with `--version` only (no credentials,
// no model call) and fails the build unless the reported version lies inside the range of the
// checked-in compatibility manifest. Usage: node verify-managed-cli-runtimes.mjs <manifest> <prefix>
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManagedCliRuntimeManifestSchema, isManagedCliVersionSupported, parseManagedCliReportedVersion } from '@cloud-harness/contracts';

const [manifestPath, prefix] = process.argv.slice(2);
if (!manifestPath || !prefix) {
  console.error('usage: verify-managed-cli-runtimes.mjs <manifest> <install-prefix>');
  process.exit(2);
}

const manifest = ManagedCliRuntimeManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
let failed = false;
for (const runtime of manifest.runtimes) {
  const command = join(prefix, 'node_modules', '.bin', runtime.command);
  if (!existsSync(command)) {
    console.error(`${runtime.id}: ${command} is not installed`);
    failed = true;
    continue;
  }
  // An empty HOME and no inherited secrets: the version probe must not read or create any login.
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', DISABLE_AUTOUPDATER: '1', CI: '1' }
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const version = parseManagedCliReportedVersion(output);
  const range = `>=${runtime.supportedVersions.min} <${runtime.supportedVersions.maxExclusive}`;
  if (result.status !== 0 || version === undefined || !isManagedCliVersionSupported(runtime.supportedVersions, version)) {
    console.error(`${runtime.id}: --version exited ${result.status ?? result.signal ?? result.error?.message} and reported ${version ?? 'no exact version'}; manifest range is ${range}`);
    failed = true;
    continue;
  }
  console.log(`${runtime.id}: ${version} is inside ${range}`);
}
process.exit(failed ? 1 : 0);

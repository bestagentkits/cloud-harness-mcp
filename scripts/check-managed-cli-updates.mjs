// Upstream watcher for the pinned managed coding CLIs (ADR 0015, decision 9). It compares each pin
// in docker/managed-cli-runtimes/package.json with the npm `latest` dist-tag and reports newer
// stable releases. It never promotes anything: the scheduled workflow only opens or updates a
// tracking issue, and `--apply` edits the pin (and, when needed, widens the manifest range) on a
// local branch so the owner can open a pull request that runs the image-build guard and canary.
//
// Usage:
//   node scripts/check-managed-cli-updates.mjs [--root <dir>] [--body <file>]   report only
//   node scripts/check-managed-cli-updates.mjs [--root <dir>] --apply           edit pins locally
// With GITHUB_OUTPUT set, it appends `updates=true|false`. Only Node builtins are used, so the
// workflow job that holds an issues token never installs dependencies.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_PATH = 'docker/managed-cli-runtimes/package.json';
export const LOCKFILE_PATH = 'docker/managed-cli-runtimes/package-lock.json';
export const MANIFEST_PATH = 'apps/runner/managed-cli-runtimes.json';
export const ISSUE_TITLE = 'Managed CLI update available';
const REGISTRY = 'https://registry.npmjs.org';
const STRICT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;

/** Parses a strict `x.y.z` release version; prereleases, ranges and anything else are refused. */
export function parseStrictVersion(value) {
  const match = typeof value === 'string' ? STRICT_VERSION.exec(value) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function compareVersions(left, right) {
  const a = parseStrictVersion(left);
  const b = parseStrictVersion(right);
  if (!a || !b) throw new Error(`not a strict version: ${a ? right : left}`);
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

/** The exclusive upper bound that admits every patch of `version`'s minor line, as the manifest pins. */
export function nextMinorBound(version) {
  const parts = parseStrictVersion(version);
  if (!parts) throw new Error(`not a strict version: ${version}`);
  return `${parts[0]}.${parts[1] + 1}.0`;
}

/** Joins the package pins with their manifest entries; every pin must have exactly one entry. */
export function readPins(root) {
  const packageJson = JSON.parse(readFileSync(join(root, PACKAGE_PATH), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST_PATH), 'utf8'));
  const dependencies = packageJson.dependencies ?? {};
  return manifest.runtimes.map((runtime) => {
    const name = runtime.package?.name;
    const pinned = dependencies[name];
    if (!parseStrictVersion(pinned)) throw new Error(`${PACKAGE_PATH} must pin ${name} to an exact version, found ${String(pinned)}`);
    return { id: runtime.id, name, pinned, range: { ...runtime.supportedVersions } };
  });
}

/**
 * Classifies one runtime against the registry's `latest`. A value that is not a strict release
 * newer than the pin is ignored, so a lagging or prerelease tag never proposes a downgrade.
 * `pin-bump` stays inside the manifest range. `range-change` moves the range to exactly the new
 * release's minor line, so no untested version in between is admitted; the manifest holds one range,
 * so the old pin is not kept and rollback is a revert of the bump (docs/operations.md).
 */
export function classify(pin, latest) {
  if (!parseStrictVersion(latest) || compareVersions(latest, pin.pinned) <= 0) return { ...pin, latest, kind: 'current' };
  if (compareVersions(latest, pin.range.maxExclusive) < 0) return { ...pin, latest, kind: 'pin-bump', proposedRange: pin.range };
  return { ...pin, latest, kind: 'range-change', proposedRange: { min: latest, maxExclusive: nextMinorBound(latest) } };
}

/** Reads the `latest` dist-tag. Registry output is untrusted: only a strict version is returned. */
export async function fetchLatest(name, fetchImpl = fetch) {
  if (!PACKAGE_NAME.test(name)) throw new Error(`refusing unexpected package name ${name}`);
  const response = await fetchImpl(`${REGISTRY}/-/package/${name.replace('/', '%2F')}/dist-tags`, {
    headers: { accept: 'application/json' },
    signal: globalThis.AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${name}`);
  const latest = (await response.json())?.latest;
  if (!parseStrictVersion(latest)) throw new Error(`npm registry reported no strict latest version for ${name}`);
  return latest;
}

export async function checkUpdates(root, fetchImpl = fetch) {
  const findings = [];
  for (const pin of readPins(root)) findings.push(classify(pin, await fetchLatest(pin.name, fetchImpl)));
  return findings;
}

/** The tracking issue body. It lists versions and the owner's next steps, never a merge action. */
export function renderIssueBody(findings) {
  const pending = findings.filter((finding) => finding.kind !== 'current');
  const rows = findings.map((finding) => {
    const range = `>=${finding.range.min} <${finding.range.maxExclusive}`;
    const action = finding.kind === 'current' ? 'none' : finding.kind === 'pin-bump' ? 'pin bump inside the range' : `move range to >=${finding.proposedRange.min} <${finding.proposedRange.maxExclusive}`;
    return `| \`${finding.name}\` | ${finding.pinned} | ${finding.latest} | \`${range}\` | ${action} |`;
  });
  return [
    `The upstream watcher found ${pending.length === 0 ? 'no' : pending.length} newer stable release${pending.length === 1 ? '' : 's'} of the pinned managed coding CLIs (ADR 0015, decision 9). Nothing is promoted automatically.`,
    '',
    '| Package | Pinned | npm latest | Manifest range | Proposed |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'Next steps (docs/operations.md, "Managed CLI upgrade, canary and rollback"):',
    '',
    '1. On a branch from `dev`, run `node scripts/check-managed-cli-updates.mjs --apply`, then `npm install --package-lock-only --ignore-scripts --prefix docker/managed-cli-runtimes`.',
    '2. Open a pull request into `dev`. CI builds the agent image with the CLIs, checks registry signatures and runs the version and tool-lockdown guard against the new release.',
    '3. Canary the new image on a chosen workspace before merging, and keep the previous release for rollback.',
    '',
    `This issue is updated by \`.github/workflows/managed-cli-updates.yml\`; close it once the bump merges or is rejected.`
  ].join('\n');
}

/**
 * Rewrites only the `supportedVersions` object of one runtime, keeping the manifest's hand-written
 * layout so the reviewed diff is the one changed line. The result is parsed back and compared.
 */
export function replaceManifestRange(text, id, range) {
  const idAt = text.indexOf(`"id": ${JSON.stringify(id)}`);
  const pattern = /"supportedVersions":\s*\{[^{}]*\}/gu;
  pattern.lastIndex = idAt;
  const match = idAt < 0 ? null : pattern.exec(text);
  if (!match) throw new Error(`${MANIFEST_PATH} has no supportedVersions for ${id}`);
  const replacement = `"supportedVersions": { "min": ${JSON.stringify(range.min)}, "maxExclusive": ${JSON.stringify(range.maxExclusive)} }`;
  const updated = text.slice(0, match.index) + replacement + text.slice(match.index + match[0].length);
  const runtime = JSON.parse(updated).runtimes.find((entry) => entry.id === id);
  if (JSON.stringify(runtime?.supportedVersions) !== JSON.stringify(range)) throw new Error(`could not rewrite the ${id} range in ${MANIFEST_PATH}`);
  return updated;
}

/** Writes the proposed pins and ranges. The lockfile is regenerated separately with npm. */
export function applyUpdates(root, findings) {
  const pending = findings.filter((finding) => finding.kind !== 'current');
  if (pending.length === 0) return pending;
  const packagePath = join(root, PACKAGE_PATH);
  const manifestPath = join(root, MANIFEST_PATH);
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
  let manifestText = readFileSync(manifestPath, 'utf8');
  for (const finding of pending) {
    packageJson.dependencies[finding.name] = finding.latest;
    if (finding.kind === 'range-change') manifestText = replaceManifestRange(manifestText, finding.id, finding.proposedRange);
  }
  writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
  if (pending.some((finding) => finding.kind === 'range-change')) writeFileSync(manifestPath, manifestText);
  return pending;
}

function parseArgs(argv) {
  const options = { root: process.cwd(), body: undefined, apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--root' || arg === '--body') {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = resolve(options.root);
  const findings = await checkUpdates(root);
  const updates = findings.some((finding) => finding.kind !== 'current');
  for (const finding of findings) console.log(`${finding.name}: pinned ${finding.pinned}, latest ${finding.latest}, ${finding.kind}`);
  if (options.body) writeFileSync(options.body, `${renderIssueBody(findings)}\n`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `updates=${updates}\n`);
  if (options.apply) {
    const applied = applyUpdates(root, findings);
    if (applied.length > 0) console.log(`updated ${PACKAGE_PATH} and ${MANIFEST_PATH}; now run: npm install --package-lock-only --ignore-scripts --prefix docker/managed-cli-runtimes`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

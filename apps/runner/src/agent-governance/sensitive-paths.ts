/**
 * Paths whose change alters what runs or what gets installed outside the edited code itself. The broker
 * and the execution-risk advisor classify with these, so both read the same lists.
 */

/**
 * npm-family manifests, lockfiles and registry configuration. Changing one changes what an install would
 * fetch, so the broker treats an edit that touches one as a `package_install` action.
 */
export const PACKAGE_MANIFESTS: ReadonlySet<string> = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  '.npmrc', '.yarnrc', '.yarnrc.yml', 'bun.lock', 'bun.lockb'
]);

/** Dependency manifests, lockfiles and registry configuration across ecosystems, lower-case. A superset of `PACKAGE_MANIFESTS`. */
export const DEPENDENCY_MANIFESTS: ReadonlySet<string> = new Set([
  ...PACKAGE_MANIFESTS,
  'requirements.txt', 'constraints.txt', 'pyproject.toml', 'setup.py', 'setup.cfg', 'poetry.lock', 'uv.lock', 'pipfile', 'pipfile.lock', '.pypirc',
  'cargo.toml', 'cargo.lock', 'go.mod', 'go.sum', 'go.work', 'go.work.sum', 'gemfile', 'gemfile.lock', 'composer.json', 'composer.lock',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.lockfile', 'libs.versions.toml',
  'deno.json', 'deno.jsonc', 'deno.lock', 'packages.lock.json', 'directory.packages.props', 'nuget.config',
  'requirements.in', '.pnpmfile.cjs', 'bunfig.toml', 'gradle-wrapper.properties', 'directory.build.props', 'directory.build.targets',
  'package.swift', 'package.resolved', 'podfile', 'podfile.lock', 'pubspec.yaml', 'pubspec.lock', 'mix.exs', 'mix.lock'
]);

/** Root entries that hold CI or workflow definitions, lower-case. They run later with the repository's CI secrets. */
const CI_ROOT_ENTRIES: ReadonlySet<string> = new Set([
  '.github', '.gitlab-ci.yml', '.gitlab', '.circleci', 'azure-pipelines.yml', '.travis.yml', 'jenkinsfile', 'bitbucket-pipelines.yml',
  '.buildkite', '.drone.yml', '.gitea', '.forgejo', '.woodpecker', '.woodpecker.yml', '.woodpecker.yaml', '.gitlab-ci.yaml', '.azure-pipelines'
]);

/** Lower-case path segments; empty and `.` segments carry no meaning, so `./.github/x` classifies like `.github/x`. */
export const pathSegments = (path: string): string[] =>
  path.split('/').filter((segment) => segment !== '' && segment !== '.').map((segment) => segment.toLowerCase());

/**
 * A dependency manifest, lockfile or registry configuration at any depth: a supply-chain change. The
 * root `.yarn/` directory (vendored releases and plugins) and Cargo's `.cargo/config` run or redirect
 * what an install fetches, so they count too.
 */
export function isDependencyManifest(parts: readonly string[]): boolean {
  const name = parts.at(-1) ?? '';
  return DEPENDENCY_MANIFESTS.has(name)
    || /^requirements[-_.].*\.txt$/u.test(name) || (parts.at(-2) === 'requirements' && name.endsWith('.txt'))
    || /\.(?:cs|fs|vb)proj$/u.test(name) || name.endsWith('.gemspec')
    || parts[0] === '.yarn' || (parts.at(-2) === '.cargo' && (name === 'config' || name === 'config.toml'));
}

/** A CI or workflow definition at the repository root. */
export const isCiConfiguration = (parts: readonly string[]): boolean => CI_ROOT_ENTRIES.has(parts[0] ?? '');

/** True when any path is a CI/workflow definition or a dependency manifest: a change no model answer may clear. */
export function touchesSensitivePaths(paths: readonly string[] | undefined): boolean {
  return (paths ?? []).some((path) => {
    const parts = pathSegments(path);
    return isDependencyManifest(parts) || isCiConfiguration(parts);
  });
}

/** Directory segments that hold credentials, lower-case. */
const SECRET_DIRECTORIES: ReadonlySet<string> = new Set(['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure', '.config/gcloud']);
/** File names that hold credentials, lower-case. */
const SECRET_FILES: ReadonlySet<string> = new Set([
  '.netrc', '.pgpass', '.git-credentials', 'credentials', 'credentials.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.htpasswd', 'kubeconfig'
]);
/** Private keys, certificate and password stores, encrypted secrets and Terraform state (which holds resource secrets in clear). */
const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.asc', '.tfstate', '.tfstate.backup', '.kdbx', '.ppk', '.gpg'];
/** Cloud service-account key files (`service-account.json`, `service-account-prod.json`, `service_account_key.json`). */
const SERVICE_ACCOUNT_KEY = /^service[-_]?account.*\.json$/u;
/** Committed templates of an environment file carry no values. */
const ENV_TEMPLATE_SUFFIXES = ['.example', '.sample', '.template', '.dist'];

/**
 * A file that conventionally holds a credential: an environment file (`.env`, `.env.production`, not
 * `.env.example`), a private key or certificate store, or a file under a credential directory. A
 * capability preset never lets an agent change one.
 */
export function isSecretPath(parts: readonly string[]): boolean {
  const name = parts.at(-1) ?? '';
  if (parts.some((part, index) => SECRET_DIRECTORIES.has(part) || SECRET_DIRECTORIES.has(`${part}/${parts[index + 1] ?? ''}`))) return true;
  if (SECRET_FILES.has(name) || SECRET_EXTENSIONS.some((extension) => name.endsWith(extension)) || SERVICE_ACCOUNT_KEY.test(name)) return true;
  if (name.startsWith('kubeconfig')) return !ENV_TEMPLATE_SUFFIXES.some((suffix) => name.endsWith(suffix));
  if (name === '.env' || name.startsWith('.env.')) return !ENV_TEMPLATE_SUFFIXES.some((suffix) => name.endsWith(suffix));
  return name.endsWith('.env');
}

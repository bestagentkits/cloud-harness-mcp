import {
  isManagedCliVersionSupported,
  parseManagedCliReportedVersion,
  type ManagedCliRuntimeEntry
} from '@cloud-harness/contracts';

/** Raised when an installed managed CLI reports a version its adapter revision does not support. */
export class ManagedCliVersionRefusedError extends Error {
  override readonly name = 'ManagedCliVersionRefusedError';

  constructor(readonly runtimeId: ManagedCliRuntimeEntry['id'], readonly reportedVersion: string | undefined, message: string) {
    super(message);
  }
}

/**
 * The runner-side compatibility gate of ADR 0015: before a managed CLI session starts, the
 * version the installed executable reports must fall inside the manifest range. Output without a
 * single exact release version, or a version outside the range, is refused rather than run.
 * Returns the accepted version.
 */
export function assertManagedCliVersionSupported(entry: ManagedCliRuntimeEntry, versionOutput: string): string {
  const version = parseManagedCliReportedVersion(versionOutput);
  const range = `>=${entry.supportedVersions.min} <${entry.supportedVersions.maxExclusive}`;
  if (version === undefined) {
    throw new ManagedCliVersionRefusedError(entry.id, undefined, `${entry.displayName} did not report an exact release version; supported range is ${range}`);
  }
  if (!isManagedCliVersionSupported(entry.supportedVersions, version)) {
    throw new ManagedCliVersionRefusedError(entry.id, version, `${entry.displayName} ${version} is outside the supported range ${range}`);
  }
  return version;
}

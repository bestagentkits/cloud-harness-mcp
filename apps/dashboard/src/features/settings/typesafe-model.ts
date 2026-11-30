/**
 * The TypeSafe integration: `GET /typesafe/status` (configured, egress, endpoint, model), the
 * owner's TypeSafe credential metadata from `GET /integration-credentials` (never a value),
 * and the key writes with the bodies and fences the classic page sends.
 */

export type TypesafeStatus = { configured: boolean; enabled: boolean; endpoint: string | undefined; model: string | undefined };
/** `id` and `generation` are the write fence: sent back with a write, never rendered. */
export type TypesafeCredential = {
  label: string | undefined;
  activeVersion: number | string | undefined;
  id: string | undefined;
  generation: number | undefined;
};
type FencedCredential = TypesafeCredential & { id: string; generation: number };

export type TypesafeRequest = { method: 'POST' | 'PUT' | 'DELETE'; path: string; body: Record<string, unknown> };

/** The contract's limit for a stored value. */
export const TYPESAFE_KEY_MAX_LENGTH = 4_096;

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const text = (value: unknown, max = 300): string | undefined => (typeof value === 'string' && value ? value.slice(0, max) : undefined);
const CREDENTIAL_ID = /^icr_[A-Za-z0-9_-]{20,80}$/;

export function readTypesafeStatus(raw: unknown): TypesafeStatus {
  const status = record(raw) ?? {};
  return { configured: status.configured === true, enabled: status.enabled === true, endpoint: text(status.endpoint), model: text(status.model, 120) };
}

/** The owner's TypeSafe credential: its display fields, and its fence only when well formed. */
export function readTypesafeCredential(raw: unknown): TypesafeCredential | undefined {
  const list = record(raw)?.credentials;
  if (!Array.isArray(list)) return undefined;
  const credential = list.map(record).find((entry) => entry?.integration === 'typesafe');
  if (!credential) return undefined;
  const { activeVersion: version, id, generation } = credential;
  return {
    label: text(credential.label, 120),
    activeVersion: typeof version === 'number' && Number.isFinite(version) ? version : text(version, 40),
    id: typeof id === 'string' && CREDENTIAL_ID.test(id) ? id : undefined,
    generation: typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 1 ? generation : undefined
  };
}

const fenced = (credential: TypesafeCredential): credential is FencedCredential => credential.id !== undefined && credential.generation !== undefined;

/**
 * Save or replace the key, as the classic page does: the first save creates the credential
 * fenced on generation 0, and a stored key is rotated fenced on the generation that was
 * loaded. The value is sent exactly as entered. `undefined` when the stored credential has
 * no usable fence, so nothing can be sent that does not name what it replaces.
 */
export function typesafeSaveRequest(credential: TypesafeCredential | undefined, value: string): TypesafeRequest | undefined {
  if (!credential) return { method: 'POST', path: '/integration-credentials', body: { integration: 'typesafe', label: 'TypeSafe', value, expectedGeneration: 0 } };
  if (!fenced(credential)) return undefined;
  return { method: 'PUT', path: `/integration-credentials/${encodeURIComponent(credential.id)}/rotate`, body: { value, expectedGeneration: credential.generation } };
}

/** Remove the stored key, fenced on the generation that was loaded. */
export function typesafeRemoveRequest(credential: TypesafeCredential): TypesafeRequest | undefined {
  if (!fenced(credential)) return undefined;
  return { method: 'DELETE', path: `/integration-credentials/${encodeURIComponent(credential.id)}`, body: { expectedGeneration: credential.generation } };
}

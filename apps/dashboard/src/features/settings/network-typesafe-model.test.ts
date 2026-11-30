import { describe, expect, it } from 'vitest';
import { networkSelection, readinessMessage, readNetworkProfile, readReadiness } from './network-model';
import { readTypesafeCredential, readTypesafeStatus, typesafeRemoveRequest, typesafeSaveRequest } from './typesafe-model';

describe('default network profile', () => {
  it('selects the stored profile and falls back to the runner default', () => {
    const stored = readNetworkProfile({ value: 'network-none', source: 'setting' });
    expect(stored).toEqual({ value: 'network-none', stored: true });
    expect(networkSelection(stored)).toBe('network-none');
    const runner = readNetworkProfile({ value: 'dependency-access', source: 'environment' });
    expect(networkSelection(runner)).toBe('');
    // Anything unknown reads as the shipped default; a raw bridge is never selectable.
    expect(readNetworkProfile({ value: 'bridge', source: 'setting' }).value).toBe('dependency-access');
    expect(readNetworkProfile(undefined)).toEqual({ value: 'dependency-access', stored: false });
  });

  it('words the readiness probe result', () => {
    expect(readinessMessage(readReadiness({ ready: true, reason: null }))).toBe('Egress readiness confirmed.');
    expect(readinessMessage(readReadiness({ ready: false, reason: 'proxy down' }))).toBe('Egress is not ready: proxy down');
    expect(readinessMessage(readReadiness({}))).toBe('Egress is not ready: the readiness probe reported no reason');
  });
});

const ID = 'icr_12345678901234567890';

describe('TypeSafe read side', () => {
  it('keeps the display fields and the fence of status and credential', () => {
    expect(readTypesafeStatus({ configured: true, enabled: false, endpoint: 'https://api.typesafe.example', model: 'm1', extra: 1 }))
      .toEqual({ configured: true, enabled: false, endpoint: 'https://api.typesafe.example', model: 'm1' });
    const credential = readTypesafeCredential({ credentials: [{ id: 'icr_other', integration: 'other' }, { id: ID, integration: 'typesafe', label: 'TypeSafe', activeVersion: 2, generation: 4, value: 'never' }] });
    expect(credential).toEqual({ label: 'TypeSafe', activeVersion: 2, id: ID, generation: 4 });
    expect(readTypesafeCredential({ credentials: [] })).toBeUndefined();
    expect(readTypesafeCredential(null)).toBeUndefined();
  });

  it('drops a malformed fence', () => {
    expect(readTypesafeCredential({ credentials: [{ id: '../x', integration: 'typesafe', generation: 0 }] }))
      .toEqual({ label: undefined, activeVersion: undefined, id: undefined, generation: undefined });
    expect(readTypesafeCredential({ credentials: [{ id: ID, integration: 'typesafe', generation: 1.5 }] })?.generation).toBeUndefined();
  });
});

describe('TypeSafe key writes', () => {
  const stored = { label: 'TypeSafe', activeVersion: 3, id: ID, generation: 3 };

  it('creates the first key fenced on generation 0, sending the value as entered', () => {
    expect(typesafeSaveRequest(undefined, ' key ')).toEqual({
      method: 'POST', path: '/integration-credentials', body: { integration: 'typesafe', label: 'TypeSafe', value: ' key ', expectedGeneration: 0 }
    });
  });

  it('rotates and removes a stored key fenced on its loaded generation', () => {
    expect(typesafeSaveRequest(stored, 'next')).toEqual({ method: 'PUT', path: `/integration-credentials/${ID}/rotate`, body: { value: 'next', expectedGeneration: 3 } });
    expect(typesafeRemoveRequest(stored)).toEqual({ method: 'DELETE', path: `/integration-credentials/${ID}`, body: { expectedGeneration: 3 } });
  });

  it('sends nothing for a stored key without a usable fence', () => {
    const unfenced = { ...stored, generation: undefined };
    expect(typesafeSaveRequest(unfenced, 'next')).toBeUndefined();
    expect(typesafeRemoveRequest(unfenced)).toBeUndefined();
    expect(typesafeRemoveRequest({ ...stored, id: undefined })).toBeUndefined();
  });
});

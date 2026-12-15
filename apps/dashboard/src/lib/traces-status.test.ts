import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from './api-client';
import { ConflictError, ServerError } from './api-client';
import { readTracesStatus, tracesAvailabilityFrom, tracesShown } from './traces-status';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('./api-client', async (importOriginal) => ({ ...await importOriginal<typeof ApiClientModule>(), apiClient: api }));

beforeEach(() => api.get.mockReset());

describe('traces status', () => {
  it('reads an explicit answer, and anything unreadable as unavailable', () => {
    expect(tracesAvailabilityFrom({ data: { enabled: true } })).toBe('enabled');
    expect(tracesAvailabilityFrom({ data: { enabled: false } })).toBe('disabled');
    expect(tracesAvailabilityFrom({ data: { items: [] } })).toBe('unavailable');
    expect(tracesAvailabilityFrom(null)).toBe('unavailable');
  });

  it('hides the views only when the server says traces are off', async () => {
    api.get.mockRejectedValueOnce(new ConflictError(409, 'off', 'feature_disabled'));
    await expect(readTracesStatus()).resolves.toBe('disabled');
    api.get.mockRejectedValueOnce(new ServerError(503, 'down', 'runner_unavailable'));
    await expect(readTracesStatus()).resolves.toBe('unavailable');
    api.get.mockResolvedValueOnce({ data: { enabled: true } });
    await expect(readTracesStatus()).resolves.toBe('enabled');
    expect(tracesShown(undefined)).toBe(false);
    expect(tracesShown('disabled')).toBe(false);
    expect(tracesShown('unavailable')).toBe(true);
    expect(tracesShown('enabled')).toBe(true);
  });

  it('lets an aborted read stay aborted', async () => {
    api.get.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(readTracesStatus()).rejects.toThrow('aborted');
  });
});

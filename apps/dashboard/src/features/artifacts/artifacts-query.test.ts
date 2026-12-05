import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';
import { RESTORE_TARGET_MAX_PAGES, restoreTargetsFailed, restoreTargetsQuery } from './artifacts-query';

const ws = (id: string, status = 'ACTIVE') => ({ workspaceId: id, status });

describe('restore targets query', () => {
  it('follows the cursor across pages, keeps only active workspaces and drops repeats', async () => {
    // Offset paging can hand back a workspace again when the list shifts between page reads.
    const get = vi.spyOn(apiClient, 'get')
      .mockResolvedValueOnce({ data: { workspaces: [ws('ws_a'), ws('ws_closed', 'CLOSED')] }, cursor: '100' })
      .mockResolvedValueOnce({ data: { workspaces: [ws('ws_a'), ws('ws_b')] } });
    const result = await new QueryClient().fetchQuery(restoreTargetsQuery());
    expect(result).toEqual({ workspaces: [ws('ws_a'), ws('ws_b')], incomplete: false });
    expect(get.mock.calls.map(([path, options]) => [path, options?.query])).toEqual([
      ['/workspaces', { limit: 100 }],
      ['/workspaces', { limit: 100, cursor: '100' }]
    ]);
  });

  it('stops at its page bound and reports the list as incomplete', async () => {
    const get = vi.spyOn(apiClient, 'get').mockResolvedValue({ data: { workspaces: [ws('ws_a')] }, cursor: 'more' });
    const result = await new QueryClient().fetchQuery(restoreTargetsQuery());
    expect(result.incomplete).toBe(true);
    expect(get).toHaveBeenCalledTimes(RESTORE_TARGET_MAX_PAGES);
  });

  it('blocks a restore only when no list was ever loaded', () => {
    const loaded = { workspaces: [ws('ws_a')], incomplete: false } as never;
    expect(restoreTargetsFailed({ isError: true, data: undefined })).toBe(true);
    // A failed background refetch keeps the cached list usable.
    expect(restoreTargetsFailed({ isError: true, data: loaded })).toBe(false);
    expect(restoreTargetsFailed({ isError: false, data: undefined })).toBe(false);
  });
});

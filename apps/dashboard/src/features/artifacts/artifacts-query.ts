import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { type Workspace } from '@/features/workspaces/workspace-model';
import { apiClient } from '@/lib/api-client';
import { type BffEnvelope, bffQuery } from '@/lib/bff-query';
import { ARTIFACTS_PAGE_SIZE } from './artifacts-model';

/**
 * One artifacts page read. Without a cursor its key equals the registry read
 * (`/artifacts` with `limit: 50`), so the route loader's warm prefetch is reused; the
 * current page stays on screen while the next one loads.
 */
export function artifactsPageQuery(cursor: string | undefined) {
  return { ...bffQuery<unknown>('/artifacts', { limit: ARTIFACTS_PAGE_SIZE, cursor }), placeholderData: keepPreviousData };
}

const WORKSPACE_PAGE_SIZE = 100;
/** A bound on the pages one dialog open reads (2000 workspaces); past it the list says it is incomplete. */
export const RESTORE_TARGET_MAX_PAGES = 20;

export type RestoreTargets = { workspaces: Workspace[]; incomplete: boolean };

/**
 * The active workspaces a restore can target: every `/workspaces` page, followed by its
 * cursor, filtered to ACTIVE (the runner accepts only an active workspace) and deduplicated by id. The key sits
 * under the `/workspaces` prefix, so a workspace change elsewhere refetches it.
 */
export function restoreTargetsQuery() {
  return queryOptions({
    queryKey: ['bff', '/workspaces', 'restore-targets'] as const,
    queryFn: async ({ signal }): Promise<RestoreTargets> => {
      const workspaces: Workspace[] = [];
      let cursor: string | undefined;
      let incomplete = false;
      for (let page = 0; ; page += 1) {
        if (page === RESTORE_TARGET_MAX_PAGES) { incomplete = true; break; }
        const body = await apiClient.get<BffEnvelope<{ workspaces?: Workspace[] }>>('/workspaces', { query: { limit: WORKSPACE_PAGE_SIZE, ...(cursor ? { cursor } : {}) }, signal });
        workspaces.push(...(body.data?.workspaces ?? []).filter((workspace) => workspace.status === 'ACTIVE'));
        if (body.truncated) incomplete = true;
        cursor = typeof body.cursor === 'string' && body.cursor ? body.cursor : undefined;
        if (!cursor) break;
      }
      // Offset paging can repeat a workspace across pages when the list shifts between reads.
      const unique = [...new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace])).values()];
      return { workspaces: unique, incomplete };
    }
  });
}

/**
 * Whether the restore targets are unusable: the read failed and no list was ever loaded. A
 * failed background refetch keeps the cached list on screen, so it must not block a restore.
 */
export function restoreTargetsFailed(read: { isError: boolean; data: RestoreTargets | undefined }): boolean {
  return read.isError && read.data === undefined;
}

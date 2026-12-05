import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { apiClient, ConflictError } from '@/lib/api-client';
import { useBffMutation } from '@/lib/bff-mutation';
import { type BffEnvelope, bffQuery } from '@/lib/bff-query';
import { pageReadQuery } from '@/lib/page-read';
import type { LifecycleUpdate } from './lifecycle-model';
import type { NetworkProfile } from './network-model';
import type { OAuthUpdate } from './oauth-model';
import type { RedirectUrisUpdate } from './oauth-redirect-model';
import type { TypesafeRequest } from './typesafe-model';

/**
 * The Settings page reads exactly what the classic page reads, once each: `/settings` (the
 * registry read the route loader warms), `/settings/oauth`, `/typesafe/status` and
 * `/integration-credentials`. Nothing polls. A write's answer is the runner's read-back, so
 * it replaces the cached read instead of costing another GET.
 */
export const settingsRead = () => pageReadQuery('settings', {});
export const oauthRead = () => bffQuery<unknown>('/settings/oauth');
const TYPESAFE_STATUS_PATH = '/typesafe/status';
const INTEGRATION_CREDENTIALS_PATH = '/integration-credentials';
export const typesafeStatusRead = () => bffQuery<unknown>(TYPESAFE_STATUS_PATH);
export const integrationCredentialsRead = () => bffQuery<unknown>(INTEGRATION_CREDENTIALS_PATH);

/** `POST /settings`: exactly one of the two schema fields per save, as the classic page sends. */
export type SettingsUpdate = { defaultNetworkProfile: NetworkProfile | null } | { workspaceLifecycle: LifecycleUpdate };

function useReadBackWrite<TBody>(path: string, key: QueryKey, errorTitle: string) {
  const queryClient = useQueryClient();
  return useBffMutation<TBody, BffEnvelope<unknown>>({
    mutationFn: (body) => apiClient.request<BffEnvelope<unknown>>(path, { method: 'POST', body }),
    onSuccess: (result) => { queryClient.setQueryData(key, result); },
    errorTitle
  });
}

export function useSettingsWrite(errorTitle: string) {
  return useReadBackWrite<SettingsUpdate>('/settings', settingsRead().queryKey, errorTitle);
}

export function useOAuthWrite() {
  return useReadBackWrite<OAuthUpdate>('/settings/oauth', oauthRead().queryKey, 'The OAuth settings were not saved');
}

/** The answer is the whole OAuth view, so it replaces the `/settings/oauth` read like a grant save. */
export function useRedirectUrisWrite() {
  // Neutral: a failed answer can also mean "may or may not have been applied"; the status line says which.
  return useReadBackWrite<RedirectUrisUpdate>('/settings/oauth/redirect-uris', oauthRead().queryKey, 'The redirect URI save did not complete');
}

/**
 * A TypeSafe key save, rotation or removal. The answer is metadata, not the panel's view, so
 * both TypeSafe reads refetch after success and after a 409 (the panel then shows the
 * current generation). Nothing keeps the request after the call, so the value in a save
 * body lives only as long as the request.
 */
export function useTypesafeWrite() {
  return useBffMutation<TypesafeRequest>({
    mutationFn: ({ method, path, body }) => apiClient.request(path, { method, body }),
    invalidate: [TYPESAFE_STATUS_PATH, INTEGRATION_CREDENTIALS_PATH]
  });
}

/** A stale revision (409): the panel reloads the current values instead of retrying the write. */
export function useConflictReload(key: QueryKey) {
  const queryClient = useQueryClient();
  return async (error: unknown): Promise<boolean> => {
    if (!(error instanceof ConflictError)) return false;
    await queryClient.invalidateQueries({ queryKey: key });
    return true;
  };
}

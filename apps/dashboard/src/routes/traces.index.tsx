import { createFileRoute } from '@tanstack/react-router';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { PROFILE_FILTER_MAX, TRACE_STATES, TRACE_WINDOWS, traceFilterKey } from '@/features/traces/trace-search';
import { TracesPage } from '@/features/traces/traces-page';
import { pageReadQuery } from '@/lib/page-read';
import { compact, exact, matching, oneOf, text } from '@/lib/search-params';

/** The classic page's URL filters (`traceFiltersFromSearch`); anything malformed is dropped. */
function tracesSearch(raw: Record<string, unknown>) {
  return exact({
    state: oneOf(raw, 'state', TRACE_STATES),
    profileId: text(raw, 'profileId', PROFILE_FILTER_MAX),
    agentId: matching(raw, 'agentId', RESOURCE_ID_PATTERNS.agentId),
    workspaceId: matching(raw, 'workspaceId', RESOURCE_ID_PATTERNS.workspaceId),
    window: oneOf(raw, 'window', TRACE_WINDOWS)
  });
}

export const Route = createFileRoute('/traces/')({
  staticData: { pageId: 'traces' },
  validateSearch: tracesSearch,
  // Preload warms the unfiltered first page: its key is the registry read the page starts
  // from (`/traces`, `limit: 50`). A filtered list is read when it opens; a windowed one could
  // not be warmed anyway, since its bound is computed when the page mounts.
  loader: ({ context, location, preload }) => {
    if (preload && Object.values(tracesSearch(location.search)).every((value) => value === undefined)) {
      void context.queryClient.prefetchQuery(pageReadQuery('traces', {}));
    }
  },
  component: TracesRoute
});

/** A filter change replaces the history entry and starts a fresh list (new window bound, no loaded pages). */
function TracesRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return <TracesPage key={traceFilterKey(search)} search={search} onSearch={(next) => { void navigate({ search: compact(next), replace: true }); }} />;
}

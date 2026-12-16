import { createFileRoute, notFound } from '@tanstack/react-router';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { TraceDetailPage } from '@/features/traces/trace-detail-page';
import { warmPageRead } from '@/lib/page-read';
import { noSearch } from '@/lib/search-params';

/** One trace. A malformed id is refused before any read, as the classic loader did. */
export const Route = createFileRoute('/traces/$traceId')({
  staticData: { pageId: 'trace' },
  validateSearch: noSearch,
  beforeLoad: ({ params }) => { if (!RESOURCE_ID_PATTERNS.traceId.test(params.traceId)) throw notFound(); },
  // Warms the trace read the page renders (`traceDetailQuery` has the registry read's key).
  loader: ({ context, params, preload }) => warmPageRead('trace', { context, params, preload }),
  component: TraceRoute
});

function TraceRoute() {
  const { traceId } = Route.useParams();
  return <TraceDetailPage key={traceId} traceId={traceId} />;
}

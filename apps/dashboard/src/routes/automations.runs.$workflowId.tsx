import { createFileRoute, notFound } from '@tanstack/react-router';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { AutomationRunDetailPage } from '@/features/automations/run-detail-page';
import { noSearch } from '@/lib/search-params';

/**
 * One run. Runner notifications link here (`/dashboard/automations/runs/<workflowId>`), so a
 * malformed id is a not-found page rather than a read.
 */
export const Route = createFileRoute('/automations/runs/$workflowId')({
  staticData: { pageId: 'automation-run' },
  validateSearch: noSearch,
  beforeLoad: ({ params }) => { if (!RESOURCE_ID_PATTERNS.workflowId.test(params.workflowId)) throw notFound(); },
  component: AutomationRunRoute
});

function AutomationRunRoute() {
  const { workflowId } = Route.useParams();
  return <AutomationRunDetailPage key={workflowId} workflowId={workflowId} />;
}

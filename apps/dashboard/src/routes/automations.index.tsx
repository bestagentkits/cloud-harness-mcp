import { createFileRoute } from '@tanstack/react-router';
import { runsSearch } from '@/features/automations/automations-search';
import { AutomationRunsPage } from '@/features/automations/runs-page';
import { warmPageRead } from '@/lib/page-read';
import { compact } from '@/lib/search-params';

/** Runs, the Automations landing section; `state`, `ruleId` and `publishState` are the classic filters. */
export const Route = createFileRoute('/automations/')({
  staticData: { pageId: 'automations' },
  validateSearch: runsSearch,
  loader: (match) => warmPageRead('automations', match),
  component: AutomationRunsRoute
});

function AutomationRunsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return <AutomationRunsPage search={search} onSearch={(next) => { void navigate({ search: compact(next), replace: true }); }} />;
}

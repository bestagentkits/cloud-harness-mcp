import { createFileRoute } from '@tanstack/react-router';
import { metricsSearch } from '@/features/automations/automations-search';
import { AutomationMetricsPage } from '@/features/automations/metrics-page';

export const Route = createFileRoute('/automations/metrics')({
  staticData: { pageId: 'automations' },
  validateSearch: metricsSearch,
  component: AutomationMetricsRoute
});

function AutomationMetricsRoute() {
  const { windowDays } = Route.useSearch();
  const navigate = Route.useNavigate();
  // The default week stays off the URL, as in the classic page.
  return <AutomationMetricsPage windowDays={windowDays ?? 7} onWindowDays={(next) => { void navigate({ search: next === 7 ? {} : { windowDays: next }, replace: true }); }} />;
}

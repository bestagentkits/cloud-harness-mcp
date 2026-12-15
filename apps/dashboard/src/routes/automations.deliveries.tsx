import { createFileRoute } from '@tanstack/react-router';
import { deliveriesSearch } from '@/features/automations/automations-search';
import { AutomationDeliveriesPage } from '@/features/automations/deliveries-page';
import { compact } from '@/lib/search-params';

/** `connectionId` and `state` are the classic filters; each connection card links here with its id. */
export const Route = createFileRoute('/automations/deliveries')({
  staticData: { pageId: 'automations' },
  validateSearch: deliveriesSearch,
  component: AutomationDeliveriesRoute
});

function AutomationDeliveriesRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return <AutomationDeliveriesPage search={search} onSearch={(next) => { void navigate({ search: compact(next), replace: true }); }} />;
}

import { createFileRoute } from '@tanstack/react-router';
import { AutomationConnectionsPage } from '@/features/automations/connections-page';
import { noSearch } from '@/lib/search-params';

export const Route = createFileRoute('/automations/connections')({
  staticData: { pageId: 'automations' },
  validateSearch: noSearch,
  component: AutomationConnectionsPage
});

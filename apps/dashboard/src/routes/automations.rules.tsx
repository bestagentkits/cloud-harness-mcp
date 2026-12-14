import { createFileRoute } from '@tanstack/react-router';
import { AutomationRulesPage } from '@/features/automations/rules-page';
import { noSearch } from '@/lib/search-params';

export const Route = createFileRoute('/automations/rules')({
  staticData: { pageId: 'automations' },
  validateSearch: noSearch,
  component: AutomationRulesPage
});

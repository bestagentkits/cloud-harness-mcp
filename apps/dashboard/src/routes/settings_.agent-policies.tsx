import { createFileRoute } from '@tanstack/react-router';
import { AgentPoliciesPage } from '@/features/agent-policies/agent-policies-page';
import { warmPageRead } from '@/lib/page-read';
import { noSearch } from '@/lib/search-params';

export const Route = createFileRoute('/settings_/agent-policies')({
  staticData: { pageId: 'agent-policies' },
  validateSearch: noSearch,
  loader: (match) => warmPageRead('agent-policies', match),
  component: GlobalPolicyRoute
});

function GlobalPolicyRoute() {
  return <AgentPoliciesPage scope="global" />;
}

import { createFileRoute, notFound } from '@tanstack/react-router';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { AgentPoliciesPage } from '@/features/agent-policies/agent-policies-page';
import { warmPageRead } from '@/lib/page-read';
import { noSearch } from '@/lib/search-params';

export const Route = createFileRoute('/projects/$projectId_/agent-policies')({
  staticData: { pageId: 'project-agent-policies' },
  validateSearch: noSearch,
  beforeLoad: ({ params }) => { if (!RESOURCE_ID_PATTERNS.projectId.test(params.projectId)) throw notFound(); },
  loader: (match) => warmPageRead('project-agent-policies', match),
  component: ProjectPolicyRoute
});

function ProjectPolicyRoute() {
  const { projectId } = Route.useParams();
  // Keyed by id so a draft, confirmation or conflict notice never carries over to another project.
  return <AgentPoliciesPage key={projectId} scope="project" projectId={projectId} />;
}

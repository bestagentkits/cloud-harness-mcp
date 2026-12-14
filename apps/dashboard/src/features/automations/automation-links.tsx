import { Link } from '@tanstack/react-router';
import { type AutomationWorkflow, httpsHref, links, resourceText } from './automations-model';

/** The run's source issue, pull request or ticket: an external link only when its URL is https. */
export function ResourceLink({ workflow }: { workflow: Pick<AutomationWorkflow, 'repository' | 'resourceRef' | 'resourceNumber' | 'resourceUrl'> }) {
  const text = resourceText(workflow);
  const href = httpsHref(workflow.resourceUrl);
  return href
    ? <a className="font-mono text-xs break-all underline-offset-2 hover:underline" href={href} target="_blank" rel="noopener noreferrer">{text}</a>
    : <span className="font-mono text-xs break-all">{text}</span>;
}

/** Tables show a short id; the link's accessible name and the detail view carry the full one. */
const shortId = (value: string, full: boolean) => (full ? value : `${value.slice(0, 14)}…`);

/** The workspace and agent a run opened, as cockpit links built only from well-formed ids. */
export function WorkspaceLinks({ workflow, full = false }: { workflow: Pick<AutomationWorkflow, 'workspaceId' | 'agentId'>; full?: boolean }) {
  const workspaceId = links.workspace(workflow.workspaceId);
  if (!workspaceId) return <span className="text-muted-foreground">Not opened</span>;
  const agentId = links.agent(workflow.agentId);
  return (
    <span className="grid gap-0.5">
      <Link to="/workspaces/$workspaceId/$tab" params={{ workspaceId, tab: 'agents' }} className="font-mono text-xs break-all underline-offset-2 hover:underline" aria-label={`Open workspace ${workspaceId}`}>
        {shortId(workspaceId, full)}
      </Link>
      {agentId ? (
        <Link to="/agents/$agentId" params={{ agentId }} search={{ workspaceId }} className="font-mono text-xs break-all underline-offset-2 hover:underline" aria-label={`Open agent ${agentId}`}>
          {shortId(agentId, full)}
        </Link>
      ) : null}
    </span>
  );
}

/** A run detail link, or the bare id when it is not a run id. */
export function RunLink({ id, label }: { id: string; label?: string }) {
  const workflowId = links.run(id);
  if (!workflowId) return <span className="font-mono text-xs">{id}</span>;
  return (
    <Link to="/automations/runs/$workflowId" params={{ workflowId }} className="font-mono text-xs underline-offset-2 hover:underline" aria-label={`Open run ${workflowId}`}>
      {label ?? workflowId.slice(0, 12)}
    </Link>
  );
}

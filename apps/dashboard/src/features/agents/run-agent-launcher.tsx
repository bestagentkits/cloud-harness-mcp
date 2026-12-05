import { useNavigate } from '@tanstack/react-router';
import { RunAgentDialog } from './run-agent-dialog';

/** The "Run Pi agent" dialog wired to open the new agent's detail page once the runner accepted it. */
export function RunAgentLauncher({ open, onOpenChange, workspaceId }: { open: boolean; onOpenChange: (open: boolean) => void; workspaceId?: string | undefined }) {
  const navigate = useNavigate();
  // Mounted only while open, so a closed dialog keeps no draft (task text included) in memory.
  if (!open) return null;
  return (
    <RunAgentDialog
      open={open}
      onOpenChange={onOpenChange}
      workspaceId={workspaceId}
      onSpawned={(agentId, spawnedIn) => { void navigate({ to: '/agents/$agentId', params: { agentId }, search: { workspaceId: spawnedIn } }); }}
    />
  );
}

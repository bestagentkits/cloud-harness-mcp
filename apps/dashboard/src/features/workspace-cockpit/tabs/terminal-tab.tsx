import { TerminalPanel } from '@/features/terminal/terminal-panel';
import type { CockpitTabProps } from '../cockpit-tab-registry';
import { RepositoryScoped } from '../repository-selector';

/**
 * The workspace's interactive terminal; the session outlives this tab (see `TerminalPanel`). In a
 * multi-repository workspace a new session opens in the `?repository=` checkout.
 */
export default function TerminalTab({ workspaceId, search }: CockpitTabProps) {
  return (
    <RepositoryScoped workspaceId={workspaceId} tab="terminal" requested={search.repository}>
      {({ repository }) => <TerminalPanel workspaceId={workspaceId} repositoryId={repository} />}
    </RepositoryScoped>
  );
}

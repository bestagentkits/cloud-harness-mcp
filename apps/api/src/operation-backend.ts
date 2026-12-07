import type { McpToolProfile, RunnerOperation, RunnerResponse, WorkspaceId } from '@cloud-harness/contracts';
import type { EventsBackend } from './events/events-extension.js';
import type { AutomationsBackend } from './automations/automation-tools.js';

/** Read-only runner operations behind the Skills over MCP extension. */
export type SkillsExtensionOperation = 'skills_ext_list' | 'skills_ext_get' | 'skills_ext_read';

export interface OperationBackend {
  call(
    operation: RunnerOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RunnerResponse>;
  /**
   * Serves the Skills over MCP extension for the backend's bound principal.
   * Backends without it (the local stdio backend) do not advertise the extension.
   */
  callSkillsExtension?(
    operation: SkillsExtensionOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RunnerResponse>;
  /** MCP Events for the backend's bound principal; backends without it do not advertise `events`. */
  readonly events?: EventsBackend | undefined;
  /** Owner automation management for the backend's bound principal; backends without it list no automation tools. */
  readonly automations?: AutomationsBackend | undefined;
  /**
   * Serves the MCP Apps views and their render tools (`APP_TOOL_SPECS`). The remote endpoints do;
   * backends without it (the local stdio backend) list neither.
   */
  readonly apps?: boolean | undefined;
  /**
   * The workspace named by a workspace-bound endpoint's URL path. It binds the Skills extension and is
   * the render tool's default workspace; it does not constrain other tool calls.
   */
  readonly boundWorkspaceId?: WorkspaceId | undefined;
  /** The instance serves the operator Dashboard, so error remediation may link to its pages. */
  readonly dashboard?: boolean | undefined;
  /** What `tools/list` presents; absent means `full`. Every registered tool stays callable either way. */
  readonly toolProfile?: McpToolProfile | undefined;
  getInstructions?(): string;
  close?(): Promise<void>;
}

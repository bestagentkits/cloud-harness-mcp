import { z } from 'zod';
import { ManagedCliRuntimeIdSchema, ManagedCliVersionRangeSchema, type ManagedCliRuntimeId } from './managed-cli-runtime.js';
import { AgentRuntimeKindSchema } from './runner-api.js';

/**
 * What the Dashboard's agent launch dialog may offer (ADR 0015, ADR 0016): which engines this
 * instance runs now, the CLI version a managed engine found against its supported range, and the
 * instance switches that decide which runtime accounts a spawn may name. It holds no credential,
 * path, image name or owner id, and a probe failure is a code, never the probe's own text.
 * Everything here only narrows what the dialog offers; `agent_spawn` re-checks each rule.
 */

/** Why an engine cannot start a run now, as the runner's probe classified it. */
export const AgentLaunchUnavailableCodeSchema = z.enum(['disabled', 'unsupported-version', 'unavailable']);

/** The Model Gateway wire APIs an engine can drive; absent from a view means any API a profile may name. */
export const AgentModelGatewayApiSchema = z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']);

export const AgentLaunchRuntimeViewSchema = z.strictObject({
  runtime: AgentRuntimeKindSchema,
  /** The instance switch: off, a spawn on this engine is refused whatever the probe says. */
  enabled: z.boolean(),
  /** Whether the engine can start a run now: enabled and, for a managed CLI, its installed version in range. */
  available: z.boolean(),
  unavailableReason: AgentLaunchUnavailableCodeSchema.nullable(),
  /** The installed CLI version a managed engine reported; null for a Pi engine or when none was read. */
  cliVersion: z.string().max(80).nullable(),
  supportedVersions: ManagedCliVersionRangeSchema.nullable(),
  adapterRevision: z.number().int().min(1).max(1_000_000).nullable(),
  modelApis: z.array(AgentModelGatewayApiSchema).max(3).nullable()
});
export type AgentLaunchRuntimeView = z.infer<typeof AgentLaunchRuntimeViewSchema>;

export const AgentLaunchOptionsSchema = z.strictObject({
  runtimes: z.array(AgentLaunchRuntimeViewSchema).max(AgentRuntimeKindSchema.options.length),
  /** Whether the owner enabled runs on a native subscription login, per managed CLI. */
  nativeLogin: z.strictObject(
    Object.fromEntries(ManagedCliRuntimeIdSchema.options.map((id) => [id, z.boolean()])) as Record<ManagedCliRuntimeId, z.ZodBoolean>
  ),
  /** Whether runtime account admission is on, so a spawn may also name an API-key account. */
  accountAdmission: z.boolean()
});
export type AgentLaunchOptions = z.infer<typeof AgentLaunchOptionsSchema>;

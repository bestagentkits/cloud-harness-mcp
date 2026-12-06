import { z } from 'zod';

/**
 * Capability presets. An owner binds one to the Global or a Project execution policy; it is a ceiling
 * the policy gate applies on top of the policy's own rules, never a grant. A caller (an `agent_spawn`)
 * may ask for a preset at or below the bound one and is refused above it. Prompts, repository files
 * and webhook payloads cannot name a preset at all: only the owner's policy document and the caller's
 * explicit spawn argument are read.
 *
 * - `research`: read the repository and run read-only commands.
 * - `safe-coding`: edit, build and test the checkout and inspect it with Git; CI and secret paths stay protected.
 * - `ship-pr`: `safe-coding`, plus the runner-owned verify, commit, `agent/` branch push and pull request.
 * - `full-autonomy`: `ship-pr`, plus a fail-closed auto-merge that needs its own Project policy opt-in.
 */
export const CAPABILITY_PRESETS = ['research', 'safe-coding', 'ship-pr', 'full-autonomy'] as const;
export const CapabilityPresetSchema = z.enum(CAPABILITY_PRESETS);
export type CapabilityPreset = z.infer<typeof CapabilityPresetSchema>;

/** Presets are totally ordered by authority: a higher rank permits everything a lower one does. */
export const CAPABILITY_PRESET_RANK: Readonly<Record<CapabilityPreset, number>> = Object.freeze({
  research: 0, 'safe-coding': 1, 'ship-pr': 2, 'full-autonomy': 3
});

/** Whether `requested` is narrower than or equal to `bound`. */
export function presetWithin(requested: CapabilityPreset, bound: CapabilityPreset): boolean {
  return CAPABILITY_PRESET_RANK[requested] <= CAPABILITY_PRESET_RANK[bound];
}

/** The narrower of two presets; `null` stands for "no preset" and never narrows. */
export function narrowerPreset(left: CapabilityPreset | null | undefined, right: CapabilityPreset | null | undefined): CapabilityPreset | null {
  if (!left) return right ?? null;
  if (!right) return left;
  return presetWithin(left, right) ? left : right;
}

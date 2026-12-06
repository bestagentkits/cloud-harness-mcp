import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_PRESETS,
  DEFAULT_GLOBAL_EXECUTION_POLICY,
  narrowerPreset,
  presetWithin,
  type CapabilityPreset,
  type GlobalExecutionPolicy
} from '@cloud-harness/contracts';
import { policyWeakenings, resolveEffectivePolicy } from '../src/agent-governance/policy-merge.js';

const globalWith = (preset?: CapabilityPreset): GlobalExecutionPolicy => ({ ...DEFAULT_GLOBAL_EXECUTION_POLICY, ...(preset ? { preset } : {}) });

describe('capability preset order', () => {
  it('is a total order in which a preset covers exactly the presets at or below it', () => {
    for (const [index, preset] of CAPABILITY_PRESETS.entries()) {
      for (const [other, candidate] of CAPABILITY_PRESETS.entries()) {
        expect(presetWithin(candidate, preset)).toBe(other <= index);
        expect(narrowerPreset(candidate, preset)).toBe(other <= index ? candidate : preset);
      }
    }
    expect(narrowerPreset(null, 'ship-pr')).toBe('ship-pr');
    expect(narrowerPreset('research', undefined)).toBe('research');
    expect(narrowerPreset(null, null)).toBeNull();
  });
});

describe('preset merge', () => {
  it('binds the global preset, or a project preset that narrows it', () => {
    expect(resolveEffectivePolicy(globalWith(), null).preset).toBeNull();
    expect(resolveEffectivePolicy(globalWith('ship-pr'), null).preset).toBe('ship-pr');
    expect(resolveEffectivePolicy(globalWith('ship-pr'), { version: 1, preset: 'research' }).preset).toBe('research');
    // A project may bind a preset where the global policy binds none.
    expect(resolveEffectivePolicy(globalWith(), { version: 1, preset: 'safe-coding' }).preset).toBe('safe-coding');
  });

  it('ignores a project preset above the global one and lists it', () => {
    const effective = resolveEffectivePolicy(globalWith('research'), { version: 1, preset: 'full-autonomy' });
    expect(effective.preset).toBe('research');
    expect(effective.ignoredProjectFields).toContain('preset: full-autonomy is wider than the global research');
  });

  it('counts binding, raising and removing a preset as weakenings, and lowering one as none', () => {
    const effective = (preset?: CapabilityPreset) => resolveEffectivePolicy(globalWith(preset), null);
    expect(policyWeakenings(effective(), effective('research'))).toEqual(['preset: binds research, which interactive agents may now spawn under']);
    expect(policyWeakenings(effective('safe-coding'), effective('ship-pr'))).toEqual(['preset: safe-coding becomes ship-pr']);
    expect(policyWeakenings(effective('ship-pr'), effective())).toEqual(['preset: no longer bounds agents by ship-pr']);
    expect(policyWeakenings(effective('ship-pr'), effective('research'))).toEqual([]);
    expect(policyWeakenings(effective('ship-pr'), effective('ship-pr'))).toEqual([]);
  });
});

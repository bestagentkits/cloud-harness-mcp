import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentRuntimeKindSchema, ManagedCliRuntimeManifestSchema } from '@cloud-harness/contracts';
import { AGENT_RUNTIME_ADAPTER_VERSION } from '../src/agent-runtime-adapter.js';

const manifestPath = fileURLToPath(new URL('../managed-cli-runtimes.json', import.meta.url));

describe('checked-in managed CLI compatibility manifest', () => {
  const parsed = ManagedCliRuntimeManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  it('matches the contract schema', () => {
    expect(parsed.error?.issues ?? []).toEqual([]);
  });

  it('targets the engine port version this runner implements', () => {
    for (const runtime of parsed.data?.runtimes ?? []) {
      expect(runtime.agentRuntimePortVersion).toBe(AGENT_RUNTIME_ADAPTER_VERSION);
    }
  });

  it('keeps every managed CLI off and outside the public agent runtime kinds until its adapter ships', () => {
    for (const runtime of parsed.data?.runtimes ?? []) {
      expect(runtime.enabledByDefault).toBe(false);
      expect(AgentRuntimeKindSchema.safeParse(runtime.id).success).toBe(false);
    }
  });
});

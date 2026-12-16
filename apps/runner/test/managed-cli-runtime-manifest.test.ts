import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentRuntimeKindSchema, ManagedCliRuntimeManifestSchema } from '@cloud-harness/contracts';
import { AGENT_RUNTIME_ADAPTER_VERSION } from '../src/agent-runtime-adapter.js';
import { piRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../src/durable-session-store.js';
import { loadManagedCliRuntimeManifest } from '../src/managed-cli-runtime-adapter.js';

/** The production registry with every optional engine off, as a default instance builds it. */
function managedCliTestRegistry() {
  return piRuntimeRegistry(new DurableSessionStore({ stateDir: '/nonexistent', enabled: false }), { sessionPersistenceEnabled: false, durableRuntimeEnabled: false });
}

const manifestPath = fileURLToPath(new URL('../managed-cli-runtimes.json', import.meta.url));

describe('checked-in managed CLI compatibility manifest', () => {
  const parsed = ManagedCliRuntimeManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const runtimes = () => {
    if (!parsed.success) throw new Error(`manifest is invalid: ${JSON.stringify(parsed.error.issues)}`);
    expect(parsed.data.runtimes.length).toBeGreaterThan(0);
    return parsed.data.runtimes;
  };

  it('matches the contract schema', () => {
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(parsed.success).toBe(true);
  });

  it('targets the engine port version this runner implements', () => {
    for (const runtime of runtimes()) {
      expect(runtime.agentRuntimePortVersion).toBe(AGENT_RUNTIME_ADAPTER_VERSION);
    }
  });

  it('keeps every managed CLI off by default and public only as a kind with a registered adapter', () => {
    const registry = managedCliTestRegistry();
    for (const runtime of runtimes()) {
      expect(runtime.enabledByDefault).toBe(false);
      expect(AgentRuntimeKindSchema.safeParse(runtime.id).success).toBe(true);
      expect(registry.get(runtime.id).kind).toBe(runtime.id);
      expect(registry.get(runtime.id).capabilities.enabled).toBe(false);
    }
  });

  it('is what the runner loads', () => {
    expect(loadManagedCliRuntimeManifest()).toEqual(parsed.data);
  });
});

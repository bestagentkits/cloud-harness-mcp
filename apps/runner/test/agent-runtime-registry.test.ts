import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { AgentRuntimeKindSchema, type ManagedCliRuntimeEntry } from '@cloud-harness/contracts';
import { AGENT_RUNTIME_ADAPTER_VERSION, piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry, piRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../src/durable-session-store.js';
import { loadManagedCliRuntimeManifest, MANAGED_CLI_REFUSAL_TTL_MS, MANAGED_CLI_RUNTIMES_OFF, managedCliAdapter, managedCliAdapters } from '../src/managed-cli-runtime-adapter.js';

describe('managed CLI engines', () => {
  const entry = (kind: 'codex' | 'claude-code') => loadManagedCliRuntimeManifest().runtimes.find((runtime) => runtime.id === kind)!;
  const registryWith = (readVersion: (runtime: ManagedCliRuntimeEntry) => Promise<string>, enabled = true) =>
    piRuntimeRegistry(new DurableSessionStore({ stateDir: undefined, enabled: false }), { sessionPersistenceEnabled: false, durableRuntimeEnabled: false }, {
      enabled: { codex: enabled, 'claude-code': enabled }, readVersion
    });

  it('stays off by default, refused with NOT_SUPPORTED before any version probe', async () => {
    const readVersion = vi.fn(async () => 'codex-cli 0.178.0');
    const registry = registryWith(readVersion, false);
    for (const kind of ['codex', 'claude-code'] as const) {
      expect(registry.get(kind).capabilities).toMatchObject({ enabled: false, continuable: false, resumesUnfinishedWork: false, sessionHost: 'runner-log' });
      await expect(registry.admitReady(kind)).rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: `the ${kind} agent runtime is off on this instance` });
    }
    expect(readVersion).not.toHaveBeenCalled();
  });

  it('admits Codex once the agent image reports a supported version', async () => {
    const readVersion = vi.fn(async (runtime: ManagedCliRuntimeEntry) => `codex-cli ${runtime.supportedVersions.min}\n`);
    const registry = registryWith(readVersion);
    expect((await registry.admitReady('codex')).kind).toBe('codex');
    expect(await registry.get('codex').probe()).toEqual({ kind: 'codex', available: true, version: entry('codex').supportedVersions.min });
    expect(registry.get('codex').capabilities.modelApis).toEqual(['openai-responses']);
  });

  it('shares one version check among concurrent probes and reuses a refusal until it expires', async () => {
    let clock = 0;
    let release: (output: string) => void = () => undefined;
    const readVersion = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const adapter = managedCliAdapter('codex', true, entry('codex'), readVersion, { now: () => clock });
    const probes = Promise.all(Array.from({ length: 8 }, () => adapter.probe()));
    await vi.waitFor(() => expect(readVersion).toHaveBeenCalledTimes(1));
    release('codex-cli 9.0.0');
    for (const probe of await probes) expect(probe).toMatchObject({ available: false, reasonCode: 'unsupported-version' });
    expect(readVersion).toHaveBeenCalledTimes(1);
    // Within the TTL the refusal is reused without starting another check.
    clock = MANAGED_CLI_REFUSAL_TTL_MS - 1;
    expect(await adapter.probe()).toMatchObject({ reasonCode: 'unsupported-version' });
    expect(readVersion).toHaveBeenCalledTimes(1);
    // After it, the image is checked again and a fixed image is admitted.
    clock = MANAGED_CLI_REFUSAL_TTL_MS + 1;
    readVersion.mockImplementation(async () => `codex-cli ${entry('codex').supportedVersions.min}`);
    expect(await adapter.probe()).toMatchObject({ available: true });
    expect(readVersion).toHaveBeenCalledTimes(2);
  });

  it('refuses a version outside the manifest range and an image without the CLI, with fixed reasons', async () => {
    const outside = registryWith(async (runtime) => runtime.supportedVersions.maxExclusive);
    await expect(outside.admitReady('codex')).rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: expect.stringMatching(/outside the supported range/) });
    expect(await outside.get('codex').probe()).toMatchObject({ available: false, reasonCode: 'unsupported-version', version: entry('codex').supportedVersions.maxExclusive });
    const prerelease = registryWith(async () => 'codex-cli 0.178.0-alpha.1');
    expect(await prerelease.get('codex').probe()).toMatchObject({ available: false, reasonCode: 'unsupported-version' });
    const missing = registryWith(async (runtime) => {
      throw new Error(`${runtime.displayName} is not installed in the agent image; rebuild it with INCLUDE_MANAGED_CLI_RUNTIMES=true`);
    });
    await expect(missing.admitReady('codex')).rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: expect.stringMatching(/not installed in the agent image/) });
    const broken = registryWith(async () => {
      throw new Error('docker: daemon unreachable at /var/run/docker.sock');
    });
    // No host detail reaches the caller.
    expect(await broken.get('codex').probe()).toMatchObject({ available: false, reasonCode: 'unavailable', reason: 'Codex CLI could not be checked in the agent image' });
  });

  it('admits Claude Code on the Anthropic Messages API once the agent image reports a supported version', async () => {
    const registry = registryWith(async (runtime) => `${runtime.supportedVersions.min} (Claude Code)`);
    expect((await registry.admitReady('claude-code')).kind).toBe('claude-code');
    expect(await registry.get('claude-code').probe()).toEqual({ kind: 'claude-code', available: true, version: entry('claude-code').supportedVersions.min });
    expect(registry.get('claude-code').capabilities.modelApis).toEqual(['anthropic-messages']);
  });

  it('limits both Pi engines to the OpenAI APIs', () => {
    const registry = registryWith(async () => '');
    for (const kind of ['pi-coding', 'pi-durable'] as const) {
      expect(registry.get(kind).capabilities.modelApis).toEqual(['openai-completions', 'openai-responses']);
    }
  });

  it('refuses a manifest entry for another port version or runtime, and an enabled engine without one', () => {
    const codex = entry('codex');
    expect(() => managedCliAdapter('codex', true, { ...codex, agentRuntimePortVersion: AGENT_RUNTIME_ADAPTER_VERSION + 1 }, async () => '')).toThrow(/port version/);
    expect(() => managedCliAdapter('claude-code', true, codex, async () => '')).toThrow(/does not describe/);
    expect(() => managedCliAdapter('codex', true, undefined, undefined)).toThrow(/without a manifest entry/);
  });
});

const store = () => new DurableSessionStore({ stateDir: undefined, enabled: false });
const coding = (sessionPersistenceEnabled = false) => piCodingAdapter({ sessionPersistenceEnabled });
const durable = (durableRuntimeEnabled = false) => piDurableAdapter(store(), { durableRuntimeEnabled });
/** The managed CLI engines, off as on a default instance; every registry needs an adapter per public kind. */
const cli = () => managedCliAdapters(MANAGED_CLI_RUNTIMES_OFF);

describe('AgentRuntimeRegistry', () => {
  it('registers both Pi engines with the coding runtime as the production default', () => {
    const registry = piRuntimeRegistry(store(), { sessionPersistenceEnabled: false, durableRuntimeEnabled: false });
    expect(registry.defaultKind).toBe('pi-coding');
    expect(registry.kinds().sort()).toEqual([...AgentRuntimeKindSchema.options].sort());
    expect(registry.isDefault('pi-coding')).toBe(true);
    expect(registry.isDefault('pi-durable')).toBe(false);
  });

  it('passes the instance switches to the engines it builds', () => {
    const off = piRuntimeRegistry(store(), { sessionPersistenceEnabled: false, durableRuntimeEnabled: false });
    expect(off.get('pi-coding').capabilities.continuable).toBe(false);
    expect(off.get('pi-durable').capabilities.enabled).toBe(false);
    const on = piRuntimeRegistry(store(), { sessionPersistenceEnabled: true, durableRuntimeEnabled: true });
    expect(on.get('pi-coding').capabilities.continuable).toBe(true);
    expect(on.get('pi-durable').capabilities.enabled).toBe(true);
  });

  it('admits an enabled engine and refuses one this instance has turned off', () => {
    const registry = new AgentRuntimeRegistry([coding(), durable(false), ...cli()], 'pi-coding');
    expect(registry.admit('pi-coding').kind).toBe('pi-coding');
    expect(() => registry.admit('pi-durable')).toThrow(expect.objectContaining({
      code: 'NOT_SUPPORTED', message: 'the pi-durable agent runtime is off on this instance'
    }));
    // A record of a turned-off engine is still served, so its existing agents stay readable and sealable.
    expect(registry.get('pi-durable').kind).toBe('pi-durable');
  });

  it('refuses an engine registered twice', () => {
    expect(() => new AgentRuntimeRegistry([coding(), durable(), coding(), ...cli()], 'pi-coding')).toThrow(/registered twice/);
  });

  it('refuses to start without an adapter for every known runtime kind', () => {
    expect(() => new AgentRuntimeRegistry([coding(), ...cli()], 'pi-coding')).toThrow(/without an adapter: pi-durable/);
    expect(() => new AgentRuntimeRegistry([coding(), durable()], 'pi-coding')).toThrow(/without an adapter: codex, claude-code/);
  });

  it('refuses an adapter of an unknown kind or another port version', () => {
    // The casts build adapters the type system rejects on purpose: the registry must refuse them at runtime too.
    const unknownKind = { ...coding(), kind: 'other-runtime' } as unknown as AgentRuntimeAdapter;
    expect(() => new AgentRuntimeRegistry([coding(), durable(), unknownKind, ...cli()], 'pi-coding')).toThrow(/not a known agent runtime/);
    const nextVersion = { ...coding(), contractVersion: AGENT_RUNTIME_ADAPTER_VERSION + 1 } as unknown as AgentRuntimeAdapter;
    expect(() => new AgentRuntimeRegistry([nextVersion, durable(), ...cli()], 'pi-coding')).toThrow(`port version ${AGENT_RUNTIME_ADAPTER_VERSION + 1}`);
    // An adapter built against the previous port, without the run-lifecycle methods, is refused too.
    const previousVersion = { ...coding(), contractVersion: AGENT_RUNTIME_ADAPTER_VERSION - 1 } as unknown as AgentRuntimeAdapter;
    expect(() => new AgentRuntimeRegistry([previousVersion, durable(), ...cli()], 'pi-coding')).toThrow(`port version ${AGENT_RUNTIME_ADAPTER_VERSION - 1}`);
  });

  it('lists the kinds hosting their sessions in each place by capability', () => {
    const registry = new AgentRuntimeRegistry([coding(), durable(), ...cli()], 'pi-coding');
    expect(registry.kindsWithSessionHost('runtime-store')).toEqual(['pi-durable']);
    expect(registry.kindsWithSessionHost('runner-log')).toEqual(['pi-coding', 'codex', 'claude-code']);
  });

  it('refuses a default engine that is turned off', () => {
    expect(() => new AgentRuntimeRegistry([coding(), durable(false), ...cli()], 'pi-durable')).toThrow(/must be registered and enabled/);
  });

  it('reports a runtime kind with no adapter as a runner fault rather than guessing an engine', () => {
    const registry = new AgentRuntimeRegistry([coding(), durable(), ...cli()], 'pi-coding');
    expect(() => registry.get('missing' as never)).toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }));
  });
});

describe('runtime-neutral agent manager', () => {
  /**
   * Walks the manager's syntax tree, so comments are ignored and every literal form counts: a
   * quoted or template string naming an engine, or picking a kind out of the runtime enum by
   * position, is a name branch in disguise.
   */
  function engineNameBranches(): string[] {
    const path = fileURLToPath(new URL('../src/agent-manager.ts', import.meta.url));
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const kinds: readonly string[] = AgentRuntimeKindSchema.options;
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      const at = () => `${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText()}`;
      if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && kinds.some((kind) => node.text.includes(kind))) found.push(at());
      if (ts.isIdentifier(node) && /^pi(Coding|Durable)/i.test(node.text)) found.push(at());
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        && node.expression.getText().endsWith('AgentRuntimeKindSchema')) found.push(at());
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }

  it('decides engine behaviour by capability, never by naming an engine in code', () => {
    expect(engineNameBranches()).toEqual([]);
  });
});
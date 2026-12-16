import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { AgentRuntimeKindSchema } from '@cloud-harness/contracts';
import { AGENT_RUNTIME_ADAPTER_VERSION, piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry, piRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../src/durable-session-store.js';

const store = () => new DurableSessionStore({ stateDir: undefined, enabled: false });
const coding = (sessionPersistenceEnabled = false) => piCodingAdapter({ sessionPersistenceEnabled });
const durable = (durableRuntimeEnabled = false) => piDurableAdapter(store(), { durableRuntimeEnabled });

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
    const registry = new AgentRuntimeRegistry([coding(), durable(false)], 'pi-coding');
    expect(registry.admit('pi-coding').kind).toBe('pi-coding');
    expect(() => registry.admit('pi-durable')).toThrow(expect.objectContaining({
      code: 'NOT_SUPPORTED', message: 'the pi-durable agent runtime is off on this instance'
    }));
    // A record of a turned-off engine is still served, so its existing agents stay readable and sealable.
    expect(registry.get('pi-durable').kind).toBe('pi-durable');
  });

  it('refuses an engine registered twice', () => {
    expect(() => new AgentRuntimeRegistry([coding(), durable(), coding()], 'pi-coding')).toThrow(/registered twice/);
  });

  it('refuses to start without an adapter for every known runtime kind', () => {
    expect(() => new AgentRuntimeRegistry([coding()], 'pi-coding')).toThrow(/without an adapter: pi-durable/);
  });

  it('refuses an adapter of an unknown kind or another port version', () => {
    // The casts build adapters the type system rejects on purpose: the registry must refuse them at runtime too.
    const unknownKind = { ...coding(), kind: 'other-runtime' } as unknown as AgentRuntimeAdapter;
    expect(() => new AgentRuntimeRegistry([coding(), durable(), unknownKind], 'pi-coding')).toThrow(/not a known agent runtime/);
    const nextVersion = { ...coding(), contractVersion: AGENT_RUNTIME_ADAPTER_VERSION + 1 } as unknown as AgentRuntimeAdapter;
    expect(() => new AgentRuntimeRegistry([nextVersion, durable()], 'pi-coding')).toThrow(`port version ${AGENT_RUNTIME_ADAPTER_VERSION + 1}`);
    // An adapter built against the previous port, without the run-lifecycle methods, is refused too.
    const previousVersion = { ...coding(), contractVersion: AGENT_RUNTIME_ADAPTER_VERSION - 1 } as unknown as AgentRuntimeAdapter;
    expect(() => new AgentRuntimeRegistry([previousVersion, durable()], 'pi-coding')).toThrow(`port version ${AGENT_RUNTIME_ADAPTER_VERSION - 1}`);
  });

  it('lists the kinds hosting their sessions in each place by capability', () => {
    const registry = new AgentRuntimeRegistry([coding(), durable()], 'pi-coding');
    expect(registry.kindsWithSessionHost('runtime-store')).toEqual(['pi-durable']);
    expect(registry.kindsWithSessionHost('runner-log')).toEqual(['pi-coding']);
  });

  it('refuses a default engine that is turned off', () => {
    expect(() => new AgentRuntimeRegistry([coding(), durable(false)], 'pi-durable')).toThrow(/must be registered and enabled/);
  });

  it('reports a runtime kind with no adapter as a runner fault rather than guessing an engine', () => {
    const registry = new AgentRuntimeRegistry([coding(), durable()], 'pi-coding');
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
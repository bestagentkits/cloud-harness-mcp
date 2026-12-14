import { describe, expect, it } from 'vitest';
// The agent runtime ships without the contracts package, so it keeps its own copy of the proxy
// operation list. This test is the guard that keeps the two copies identical.
import { AgentProxyOperationSchema as ContractProxyOperationSchema } from '../../../packages/contracts/src/runner-api.js';
import { AgentProxyOperationSchema as RuntimeProxyOperationSchema } from '../src/protocol-schemas.js';
import { ProxyToolBroker } from '../src/proxy-tools.js';
import { createRedactor } from '../src/redaction.js';

describe('agent proxy operation parity', () => {
  it('keeps the runtime proxy operation list identical to the runner contract, in order', () => {
    expect(RuntimeProxyOperationSchema.options).toEqual(ContractProxyOperationSchema.options);
  });

  it('defines a strict tool for every proxy operation', () => {
    const broker = new ProxyToolBroker(() => undefined, createRedactor([]), 1_048_576);
    const definitions = broker.createDefinitions(RuntimeProxyOperationSchema.options);
    expect(definitions.map((definition) => definition.name)).toEqual(RuntimeProxyOperationSchema.options);
    for (const definition of definitions) {
      expect((definition.parameters as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    }
  });

  it('offers exec_run a structured argv bounded like the policy descriptor command', () => {
    const broker = new ProxyToolBroker(() => undefined, createRedactor([]), 1_048_576);
    const [execRun] = broker.createDefinitions(['exec_run']);
    const parameters = execRun?.parameters as { properties: Record<string, { minItems?: number; maxItems?: number }>; required?: string[] };
    expect(parameters.properties.argv).toMatchObject({ minItems: 1, maxItems: 64 });
    expect(parameters.required ?? []).not.toContain('command');
  });

  it('offers exec_run an env bounded like the platform allowlist', async () => {
    const { EXEC_ENV_KEY_PATTERN, EXEC_ENV_LIMITS } = await import('../../../packages/contracts/src/exec-env.js');
    const broker = new ProxyToolBroker(() => undefined, createRedactor([]), 1_048_576);
    const [execRun] = broker.createDefinitions(['exec_run']);
    const env = (execRun?.parameters as { properties: Record<string, { maxProperties?: number; patternProperties?: Record<string, { maxLength?: number }> }> }).properties.env;
    expect(env?.maxProperties).toBe(EXEC_ENV_LIMITS.maxEntries);
    expect(Object.keys(env?.patternProperties ?? {})).toEqual([EXEC_ENV_KEY_PATTERN.source]);
    expect(Object.values(env?.patternProperties ?? {})[0]?.maxLength).toBe(EXEC_ENV_LIMITS.maxValueLength);
  });

  it('offers exec_run exactly the project recipe names', async () => {
    const { TASK_RECIPE_NAMES } = await import('../../../packages/contracts/src/task-recipes.js');
    const broker = new ProxyToolBroker(() => undefined, createRedactor([]), 1_048_576);
    const [execRun] = broker.createDefinitions(['exec_run']);
    const recipe = (execRun?.parameters as { properties: Record<string, { enum?: string[] }> }).properties.recipe;
    expect(recipe?.enum).toEqual([...TASK_RECIPE_NAMES]);
  });
});

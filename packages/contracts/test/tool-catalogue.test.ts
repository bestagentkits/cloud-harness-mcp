import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_TOOL_SPECS, AUTOMATION_TOOL_SPECS, TOOL_SPECS } from '../src/index.js';

/**
 * The client-visible MCP tool catalogue is a public contract: a client decides auto-approval from the
 * annotations, and a tool that appears, disappears, is renamed or is re-annotated changes what an
 * integration may do without a prompt. #728 asks for CI to detect that drift instead of discovering
 * it from a deployed endpoint.
 *
 * The fixture pins name, title and the four annotations for every tool. Descriptions are deliberately
 * not pinned: they are reviewed prose, and pinning them would turn every wording fix into a fixture
 * change with no contract meaning.
 *
 * Regenerate deliberately after an intended catalogue change:
 *
 *   npm run build -w @cloud-harness/contracts && node -e "import('./packages/contracts/dist/index.js').then(m => {
 *     const pick = (s) => ({ name: s.name, title: s.title, readOnly: s.readOnly, destructive: s.destructive, idempotent: s.idempotent, openWorld: s.openWorld });
 *     const out = { note: require('node:fs').readFileSync('packages/contracts/test/fixtures/tool-catalogue.json', 'utf8').match(/\"note\": \"([^\"]*)\"/)[1], tools: m.TOOL_SPECS.map(pick), automationTools: m.AUTOMATION_TOOL_SPECS.map(pick), appTools: m.APP_TOOL_SPECS.map(pick) };
 *     require('node:fs').writeFileSync('packages/contracts/test/fixtures/tool-catalogue.json', JSON.stringify(out, null, 2) + '\n');
 *   })"
 */

type CatalogueEntry = {
  name: string;
  title: string;
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
};

type Catalogue = { note: string; tools: CatalogueEntry[]; automationTools: CatalogueEntry[]; appTools: CatalogueEntry[] };

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/tool-catalogue.json', import.meta.url)), 'utf8')
) as Catalogue;

const project = (spec: { name: string; title: string; readOnly: boolean; destructive: boolean; idempotent: boolean; openWorld: boolean }): CatalogueEntry => ({
  name: spec.name,
  title: spec.title,
  readOnly: spec.readOnly,
  destructive: spec.destructive,
  idempotent: spec.idempotent,
  openWorld: spec.openWorld
});

describe('MCP tool catalogue', () => {
  it('matches the committed catalogue fixture, so any drift fails CI', () => {
    expect({
      tools: TOOL_SPECS.map(project),
      automationTools: AUTOMATION_TOOL_SPECS.map(project),
      appTools: APP_TOOL_SPECS.map(project)
    }).toEqual({ tools: fixture.tools, automationTools: fixture.automationTools, appTools: fixture.appTools });
  });

  it('keeps every tool name unique across both catalogues', () => {
    const names = [...TOOL_SPECS, ...AUTOMATION_TOOL_SPECS, ...APP_TOOL_SPECS].map((spec) => spec.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('never marks one tool both read-only and destructive', () => {
    // A client that auto-approves read-only tools and always prompts on destructive ones has no safe
    // reading of a tool claiming both.
    for (const spec of [...TOOL_SPECS, ...AUTOMATION_TOOL_SPECS, ...APP_TOOL_SPECS]) {
      expect(spec.readOnly && spec.destructive, `${spec.name} claims readOnly and destructive`).toBe(false);
    }
  });

  it('gives every tool a non-empty title, which a client shows before the call', () => {
    for (const spec of [...TOOL_SPECS, ...AUTOMATION_TOOL_SPECS, ...APP_TOOL_SPECS]) {
      expect(spec.title.trim(), `${spec.name} has no title`).not.toBe('');
    }
  });
});

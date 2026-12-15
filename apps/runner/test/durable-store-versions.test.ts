import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySqliteMigrations, SQLITE_MIGRATIONS } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase, openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DURABLE_STORE_FORMAT,
  DURABLE_STORE_MARKER,
  DURABLE_STORE_VERSION,
  DurableSessionStore,
  DurableStoreVersionError,
  type DurableStorageBackendLoader
} from '../src/durable-session-store.js';

const LINEAGE = `agent_${'l'.repeat(24)}`;
const OWNER = `agent_${'o'.repeat(24)}`;
const SUCCESSOR = `agent_${'s'.repeat(24)}`;
const FRESH = `agent_${'f'.repeat(24)}`;

const dirs: string[] = [];
const stores: DurableSessionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function parent(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'durable-versions-'));
  dirs.push(dir);
  return dir;
}

function store(options: ConstructorParameters<typeof DurableSessionStore>[0]): DurableSessionStore {
  const created = new DurableSessionStore(options);
  stores.push(created);
  return created;
}

/** A backend loader that records every open and serves a minimal store. */
function recordingLoader(): { loader: DurableStorageBackendLoader; opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    loader: {
      isRequestError: () => false,
      async open(path: string) {
        opened.push(path);
        let minted = 0;
        return {
          async mintId() { minted += 1; return minted; },
          async scanTasks() { return { items: [] }; },
          async close() { return undefined; }
        } as never;
      }
    }
  };
}

function request(id: string, method: string, args: unknown[] = []): unknown {
  return { type: 'storage_request', id, method, args };
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/**
 * Writes a lineage database exactly as Pi Durable 1.3.0 left it: SQLite schema version 1, which
 * is the first of the engine's migrations (1.3.0 had no other), with one conversation in it.
 */
async function writeVersionOneStore(path: string): Promise<void> {
  const database = await openNodeSqliteDatabase(path);
  try {
    await applySqliteMigrations(database, SQLITE_MIGRATIONS.slice(0, 1));
    await database.run('INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, NULL, ?)', 1, JSON.stringify({ id: 1 }));
  } finally {
    await database.close();
  }
}

async function schemaVersion(path: string): Promise<number | undefined> {
  const database = await openNodeSqliteDatabase(path);
  try {
    return (await database.get<{ version: number }>('SELECT version FROM durable_schema WHERE singleton = 1'))?.version;
  } finally {
    await database.close();
  }
}

describe('durable session store versions', () => {
  it('marks a new store with its version on first claim and keeps its databases there', async () => {
    const root = await parent();
    const current = join(root, 'agent-sessions-v2');
    const legacy = join(root, 'agent-sessions');
    const { loader, opened } = recordingLoader();
    const sessions = store({ stateDir: current, legacyStateDir: legacy, enabled: true, loader });
    await sessions.claim(LINEAGE, OWNER, 1, 0);
    expect(JSON.parse(await readFile(join(current, DURABLE_STORE_MARKER), 'utf8')))
      .toEqual({ format: DURABLE_STORE_FORMAT, version: DURABLE_STORE_VERSION, engine: '@earendil-works/pi-durable@1.7' });
    expect(opened).toEqual([join(current, `${LINEAGE}.sqlite`)]);
    // The previous engine's directory is never created or written.
    expect(existsSync(legacy)).toBe(false);
  });

  it.each([
    ['an older version', JSON.stringify({ format: DURABLE_STORE_FORMAT, version: 1 }), 'has store version 1'],
    ['a newer version', JSON.stringify({ format: DURABLE_STORE_FORMAT, version: 3 }), 'has store version 3'],
    ['another format', JSON.stringify({ format: 'something-else', version: DURABLE_STORE_VERSION }), `has store version ${DURABLE_STORE_VERSION}`],
    ['an unreadable marker', 'not json', 'has store version unknown']
  ])('refuses a store marked with %s and never loads the engine', async (_name, marker, message) => {
    const root = await parent();
    const current = join(root, 'agent-sessions-v2');
    await mkdir(current, { recursive: true });
    await writeFile(join(current, DURABLE_STORE_MARKER), marker);
    const { loader, opened } = recordingLoader();
    const on = store({ stateDir: current, enabled: true, loader });
    const refusal = await on.claim(LINEAGE, OWNER, 1, 0).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(DurableStoreVersionError);
    expect(refusal).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
    expect((refusal as Error).message).toContain(message);
    await expect(on.measure()).rejects.toBeInstanceOf(DurableStoreVersionError);
    expect(await on.inspectPending(LINEAGE)).toEqual({ pendingTasks: false, overCap: false });
    expect(opened).toEqual([]);
    // With the engine off, nothing is opened, so the store is only measured and the runner starts.
    await expect(store({ stateDir: current, enabled: false, loader }).measure()).resolves.toBeUndefined();
    expect(await readFile(join(current, DURABLE_STORE_MARKER), 'utf8')).toBe(marker);
  });

  it('refuses databases that carry no version marker', async () => {
    const root = await parent();
    const current = join(root, 'agent-sessions-v2');
    await mkdir(current, { recursive: true });
    await writeFile(join(current, `${LINEAGE}.sqlite`), 'x'.repeat(32));
    const { loader, opened } = recordingLoader();
    const on = store({ stateDir: current, enabled: true, loader });
    await expect(on.claim(FRESH, OWNER, 1, 0)).rejects.toThrow(/holds session databases but no version marker/u);
    expect(opened).toEqual([]);
    expect(existsSync(join(current, DURABLE_STORE_MARKER))).toBe(false);
  });

  it('refuses a commit in the previous engine\'s flat shape and passes a refusal back with the batches stored before it', async () => {
    const root = await parent();
    const calls: unknown[][] = [];
    const loader: DurableStorageBackendLoader = {
      isRequestError: () => false,
      async open() {
        return {
          async commit(batches: unknown[], receive: (index: number, seq: number) => void) {
            calls.push(batches);
            receive(0, 7);
            return { kind: 'refused', stored: 1, refused: new Error('document action refused') };
          },
          async close() { return undefined; }
        } as never;
      }
    };
    const sessions = store({ stateDir: join(root, 'agent-sessions-v2'), enabled: true, loader });
    const claim = await sessions.claim(LINEAGE, OWNER, 1, 0);
    // A worker of the previous engine sends one flat list of writes; it is refused, never run.
    expect(await sessions.handle(claim, request('c-0', 'commit', [[{ kind: 'write' }]]))).toMatchObject({ ok: false, error: { code: 'request' } });
    expect(await sessions.handle(claim, request('c-1', 'commit', [[[]]]))).toMatchObject({ ok: false, error: { code: 'request' } });
    expect(calls).toEqual([]);
    const response = await sessions.handle(claim, request('c-2', 'commit', [[[{ kind: 'a' }], [{ kind: 'b' }]]]));
    expect(response).toEqual({ type: 'storage_response', id: 'c-2', ok: true, result: { seqs: [7], refused: 'document action refused' } });
    expect(calls).toEqual([[[{ kind: 'a' }], [{ kind: 'b' }]]]);
  });

  it('seals a lineage the previous engine wrote: it is counted and deleted, never opened or continued, and its files stay byte for byte', async () => {
    const root = await parent();
    const current = join(root, 'agent-sessions-v2');
    const legacy = join(root, 'agent-sessions');
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    const legacyDatabase = join(legacy, `${LINEAGE}.sqlite`);
    await writeVersionOneStore(legacyDatabase);
    await writeFile(join(legacy, `${LINEAGE}.owner.json`), JSON.stringify({ agentId: OWNER, epoch: 1, generation: 0 }));
    const before = new Map<string, string>();
    for (const name of await readdir(legacy)) before.set(name, await sha256(join(legacy, name)));

    // The new runner on the real engine: it starts, runs a fresh lineage, and meets the sealed one.
    const sessions = store({ stateDir: current, legacyStateDir: legacy, enabled: true });
    await sessions.measure();
    expect(sessions.lineages()).toEqual([LINEAGE]);
    expect(sessions.lineageBytes(LINEAGE)).toBeGreaterThan(0);
    expect(sessions.sealedLineage(LINEAGE)).toBe(true);
    expect(await sessions.isSealed(LINEAGE)).toBe(true);
    await expect(sessions.claim(LINEAGE, SUCCESSOR, 2, 1)).rejects.toMatchObject({ code: 'NOT_SUPPORTED', status: 400 });
    expect(await sessions.inspectPending(LINEAGE)).toEqual({ pendingTasks: false, overCap: false });
    const fresh = await sessions.claim(FRESH, OWNER, 2, 0);
    expect(await sessions.handle(fresh, request('m-1', 'mintId'))).toMatchObject({ ok: true });
    expect(await sessions.seal(fresh)).toEqual({ pendingTasks: false, overCap: false });
    expect(sessions.sealedLineage(FRESH)).toBe(false);
    await sessions.measure();
    expect(sessions.lineages().sort()).toEqual([FRESH, LINEAGE].sort());

    // Rollback safety: the previous engine finds exactly the files it wrote, still at schema version 1.
    expect(new Set(await readdir(legacy))).toEqual(new Set(before.keys()));
    for (const [name, digest] of before) expect(await sha256(join(legacy, name))).toBe(digest);
    expect(existsSync(join(current, `${LINEAGE}.sqlite`))).toBe(false);
    const probe = join(root, 'probe.sqlite');
    await copyFile(legacyDatabase, probe);
    expect(await schemaVersion(probe)).toBe(1);
    // What opening it in place would have done: this engine migrates it to a version 1.3.0 refuses.
    await (await openNodeSqliteStorage(probe)).close(undefined as never);
    expect(await schemaVersion(probe)).toBe(2);

    // Its workspace closing, or its retention ending, still removes it.
    await sessions.delete(LINEAGE);
    expect(existsSync(legacyDatabase)).toBe(false);
    expect(existsSync(join(legacy, `${LINEAGE}.owner.json`))).toBe(false);
    expect(sessions.lineages()).toEqual([FRESH]);
    expect(sessions.sealedLineage(LINEAGE)).toBe(false);
  });
});

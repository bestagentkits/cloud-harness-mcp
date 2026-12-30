import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { SecretKeyring } from '../secret-keyring.js';
import { ChatGptPlanError } from './errors.js';
import type { AuthorizedSession } from './oauth.js';

/** `session` is absent once the account is disconnected or its refresh token stops working. */
export type ChatGptAccount = {
  clientId: string;
  subject: string;
  email: string | undefined;
  session: AuthorizedSession | undefined;
};

const LOCK_ATTEMPTS = 600;
const LOCK_RETRY_MS = 100;

const context = (principalId: string) => ({ principalId, environmentId: 'chatgpt_oauth', name: 'account', version: 1 });

/**
 * Runner-owned storage, apart from the model credential tables so these tokens never enter a
 * gateway snapshot. Each account is one keyring envelope bound to its principal.
 */
export class ChatGptCredentialStore {
  private readonly database: DatabaseSync;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(path: string, private readonly keyring: SecretKeyring) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(path);
    chmodSync(path, 0o600);
    // WAL lets a status read proceed while another process holds the refresh lock.
    this.database.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY CHECK (id = 1), host_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts (principal_id TEXT PRIMARY KEY, key_version INTEGER NOT NULL,
        nonce BLOB NOT NULL, ciphertext BLOB NOT NULL, auth_tag BLOB NOT NULL);
      PRAGMA busy_timeout = 0;`);
  }

  close(): void {
    this.database.close();
  }

  /** The stable, opaque `ext_agent_host_id` of this installation. */
  hostId(): string {
    this.database.prepare('INSERT OR IGNORE INTO host (id, host_id) VALUES (1, ?)').run(`urn:uuid:${randomUUID()}`);
    return String((this.database.prepare('SELECT host_id FROM host WHERE id = 1').get() as { host_id: string }).host_id);
  }

  read(principalId: string): ChatGptAccount | undefined {
    const row = this.database.prepare('SELECT key_version, nonce, ciphertext, auth_tag FROM accounts WHERE principal_id = ?')
      .get(principalId) as { key_version: number; nonce: Uint8Array; ciphertext: Uint8Array; auth_tag: Uint8Array } | undefined;
    if (!row) return undefined;
    return JSON.parse(this.keyring.decrypt({
      keyVersion: Number(row.key_version),
      nonce: Buffer.from(row.nonce),
      ciphertext: Buffer.from(row.ciphertext),
      authTag: Buffer.from(row.auth_tag)
    }, context(principalId))) as ChatGptAccount;
  }

  /**
   * Runs `task` with the store locked against every other caller and process, so two refreshes
   * never race one rotating refresh token. SQLite releases the lock if the process dies.
   * What `task` passes to `write` is committed even when `task` then throws.
   */
  async exclusive<T>(principalId: string, task: (current: ChatGptAccount | undefined, write: (account: ChatGptAccount) => void) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      await this.lock();
      try {
        return await task(this.read(principalId), (account) => this.write(principalId, account));
      } finally {
        this.database.exec('COMMIT');
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return await result;
  }

  private async lock(): Promise<void> {
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
      try {
        this.database.exec('BEGIN IMMEDIATE');
        return;
      } catch {
        await delay(LOCK_RETRY_MS);
      }
    }
    throw new ChatGptPlanError('provider_unavailable', 'Another ChatGPT credential operation is still running.');
  }

  private write(principalId: string, account: ChatGptAccount): void {
    const encrypted = this.keyring.encrypt(JSON.stringify(account), context(principalId));
    this.database.prepare(`INSERT INTO accounts (principal_id, key_version, nonce, ciphertext, auth_tag) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (principal_id) DO UPDATE SET key_version = excluded.key_version, nonce = excluded.nonce,
      ciphertext = excluded.ciphertext, auth_tag = excluded.auth_tag`)
      .run(principalId, encrypted.keyVersion, encrypted.nonce, encrypted.ciphertext, encrypted.authTag);
  }
}

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateMetadataSchema } from './metadata-schema.js';
import {
  appendAudit, auditView, environmentView, opaqueId, projectView, transaction,
  secretView, type AuditView, type EnvironmentView, type ProjectView, type SecretView
} from './metadata-records.js';
import type { ProjectDefaults, SecretPurpose } from '@cloud-harness/contracts';
import { ProjectDefaultsStore, type ProjectDefaultsRecord } from './project-defaults-store.js';
import { McpGatewayStore } from './mcp-gateway-store.js';
import { McpOAuthStore } from './mcp-oauth-store.js';
import { GitHubUserAuthorizationStore, readGitHubUserAuthorization, type GitHubUserAuthorizationRecord } from './github-user-authorization-store.js';
import { SecretMetadataStore } from './secret-metadata-store.js';
import type { EncryptedSecret, SecretKeyring } from './secret-keyring.js';

const normalizedName = (name: string): string => {
  const value = name.trim();
  if (!value || value.length > 100) throw new Error('metadata name must contain 1 to 100 characters');
  return value;
};

export class MetadataStore {
  readonly database: DatabaseSync;
  private readonly availableMcpGateway: McpGatewayStore;
  /** Owner-set Project launch defaults, project-bound workspaces, and knowledge suggestions. */
  readonly projectDefaults: ProjectDefaultsStore;
  private readonly availableSecretStore?: SecretMetadataStore;
  private readonly availableMcpOAuth?: McpOAuthStore;
  private readonly availableGitHubUserAuthorizations?: GitHubUserAuthorizationStore;
  private readonly secretReadinessError?: Error;

  constructor(path: string, keyring?: SecretKeyring, secretReadinessError?: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(path);
    this.database.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    migrateMetadataSchema(this.database);
    this.availableMcpGateway = new McpGatewayStore(this.database);
    this.projectDefaults = new ProjectDefaultsStore(this.database);
    if (!keyring) {
      this.secretReadinessError = new Error(secretReadinessError ?? 'secret keyring is unavailable');
      return;
    }
    try {
      // First, so a key version this keyring lacks disables every secret surface together: a
      // principal whose GitHub user token cannot be opened must not silently fall back to a
      // global-secret credential that still decrypts.
      const githubUserAuthorizations = new GitHubUserAuthorizationStore(this.database, keyring);
      this.availableSecretStore = new SecretMetadataStore(this.database, keyring);
      this.availableMcpOAuth = new McpOAuthStore(this.database, keyring);
      this.availableGitHubUserAuthorizations = githubUserAuthorizations;
    } catch (error) {
      this.secretReadinessError = error instanceof Error ? error : new Error('secret store is unavailable');
    }
  }

  get mcpGateway(): McpGatewayStore {
    return this.availableMcpGateway;
  }

  /** Encrypted downstream OAuth state; unavailable, like secrets, without a keyring. */
  get mcpOAuth(): McpOAuthStore {
    if (!this.availableMcpOAuth) throw this.secretReadinessError ?? new Error('secret store is unavailable');
    return this.availableMcpOAuth;
  }

  /** Encrypted GitHub App user access tokens; unavailable, like secrets, without a keyring. */
  get githubUserAuthorizations(): GitHubUserAuthorizationStore {
    if (!this.availableGitHubUserAuthorizations) throw this.secretReadinessError ?? new Error('secret store is unavailable');
    return this.availableGitHubUserAuthorizations;
  }

  /**
   * The non-secret GitHub user authorization of a principal. It reads no token and needs no keyring, so it
   * answers whatever the OAuth or secret configuration is.
   */
  githubUserAuthorization(principalId: string): GitHubUserAuthorizationRecord | undefined {
    return readGitHubUserAuthorization(this.database, principalId);
  }

  get secrets(): SecretMetadataStore {
    if (!this.availableSecretStore) throw this.secretReadinessError ?? new Error('secret store is unavailable');
    return this.availableSecretStore;
  }

  secretReadiness(): { ready: true } | { ready: false; error: string } {
    return this.secretReadinessError ? { ready: false, error: this.secretReadinessError.message } : { ready: true };
  }

  listProjects(principalId: string): ProjectView[] {
    const rows = this.database.prepare("SELECT * FROM projects WHERE principal_id = ? AND state = 'ACTIVE' ORDER BY updated_at DESC, id").all(principalId);
    return (rows as Parameters<typeof projectView>[0][]).map(projectView);
  }

  /** The ids of the principal's active projects, without loading their rows. */
  activeProjectIds(principalId: string): Set<string> {
    const rows = this.database.prepare("SELECT id FROM projects WHERE principal_id = ? AND state = 'ACTIVE'").all(principalId) as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  createProject(principalId: string, name: string, expectedGeneration: 0): ProjectView | undefined {
    if (expectedGeneration !== 0) return undefined;
    return transaction(this.database, () => {
      const projectName = normalizedName(name);
      if (this.database.prepare('SELECT 1 FROM projects WHERE principal_id = ? AND name = ?').get(principalId, projectName)) return undefined;
      const id = opaqueId('prj');
      const now = Date.now();
      this.database.prepare(`INSERT INTO projects
        (id, principal_id, name, state, generation, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, 'ACTIVE', 1, ?, ?, NULL)`).run(id, principalId, projectName, now, now);
      appendAudit(this.database, principalId, 'project.created', 'project', id, 1, {}, now);
      return this.project(principalId, id)!;
    });
  }

  updateProject(principalId: string, id: string, expectedGeneration: number, name: string): ProjectView | undefined {
    return transaction(this.database, () => {
      const now = Date.now();
      const result = this.database.prepare(`UPDATE projects SET name = ?, generation = generation + 1, updated_at = ?
        WHERE principal_id = ? AND id = ? AND generation = ? AND state = 'ACTIVE'`)
        .run(normalizedName(name), now, principalId, id, expectedGeneration);
      if (result.changes !== 1) return undefined;
      const value = this.project(principalId, id)!;
      appendAudit(this.database, principalId, 'project.updated', 'project', id, value.generation, {}, now);
      return value;
    });
  }

  deleteProject(principalId: string, id: string, expectedGeneration: number): ProjectView | undefined {
    return transaction(this.database, () => {
      const current = this.project(principalId, id);
      if (!current || current.state !== 'ACTIVE' || current.generation !== expectedGeneration) return undefined;
      const now = Date.now();
      const environmentIds = this.database.prepare(`SELECT id FROM environments
        WHERE principal_id = ? AND project_id = ?`).all(principalId, id) as { id: string }[];
      for (const environment of environmentIds) this.removeEnvironmentRecords(principalId, environment.id);
      const result = this.database.prepare(`DELETE FROM projects
        WHERE principal_id = ? AND id = ? AND generation = ? AND state = 'ACTIVE'`)
        .run(principalId, id, expectedGeneration);
      if (result.changes !== 1) throw new Error('project generation changed during deletion');
      this.projectDefaults.removeProject(principalId, id);
      const value: ProjectView = { ...current, state: 'DELETED', generation: current.generation + 1, updatedAt: now, deletedAt: now };
      appendAudit(this.database, principalId, 'project.deleted', 'project', id, value.generation, {}, now);
      return value;
    });
  }

  /**
   * Replaces a project's launch defaults under compare-and-set. Pinning an environment is an
   * explicit owner authorization: it must name an active environment of this same project, and
   * setting or changing it requires `confirmEnvironmentInjection`, recorded with the audit event.
   * Returns `environment_confirmation_required` or `environment_not_in_project` for those
   * refusals, `not_found` for a project that is missing or another principal's, and undefined for
   * a stale generation.
   */
  setProjectDefaults(
    principalId: string,
    projectId: string,
    expectedGeneration: number,
    defaults: ProjectDefaults | null,
    confirmEnvironmentInjection: boolean
  ): ProjectDefaultsRecord | 'environment_confirmation_required' | 'environment_not_in_project' | 'not_found' | undefined {
    return transaction(this.database, () => {
      const current = this.projectDefaults.get(principalId, projectId);
      if (!current) return 'not_found';
      if (current.generation !== expectedGeneration) return undefined;
      const environmentId = defaults?.environmentId;
      let confirmedAt: number | null = null;
      const now = Date.now();
      if (environmentId !== undefined) {
        const environment = this.activeEnvironment(principalId, environmentId);
        if (!environment || environment.projectId !== projectId) return 'environment_not_in_project';
        const unchanged = current.defaults?.environmentId === environmentId && current.environmentConfirmedAt !== null;
        if (!unchanged && !confirmEnvironmentInjection) return 'environment_confirmation_required';
        confirmedAt = unchanged && !confirmEnvironmentInjection ? current.environmentConfirmedAt : now;
      }
      const value = this.projectDefaults.put(principalId, projectId, expectedGeneration, defaults, confirmedAt, now);
      if (!value) return undefined;
      appendAudit(this.database, principalId, 'project.defaults_updated', 'project', projectId, value.generation, {
        cleared: defaults === null,
        environmentPinned: environmentId !== undefined,
        repositoryCount: defaults?.repositories?.length ?? (defaults?.repositoryUrl ? 1 : 0),
        preset: defaults?.preset ?? 'none',
        recipeCount: defaults?.recipes.length ?? 0
      }, now);
      return value;
    });
  }

  listEnvironments(principalId: string, projectId: string): EnvironmentView[] {
    const rows = this.database.prepare(`SELECT environments.* FROM environments
      JOIN projects ON projects.principal_id = environments.principal_id AND projects.id = environments.project_id
      WHERE environments.principal_id = ? AND environments.project_id = ?
        AND environments.state = 'ACTIVE' AND projects.state = 'ACTIVE'
      ORDER BY environments.updated_at DESC, environments.id`).all(principalId, projectId);
    return (rows as Parameters<typeof environmentView>[0][]).map(environmentView);
  }

  listSecretReferences(principalId: string, environmentId: string): SecretView[] {
    const rows = this.database.prepare(`SELECT refs.* FROM secret_references refs
      JOIN environments env ON env.principal_id = refs.principal_id AND env.id = refs.environment_id
      JOIN projects ON projects.principal_id = env.principal_id AND projects.id = env.project_id
      WHERE refs.principal_id = ? AND refs.environment_id = ? AND refs.state = 'ACTIVE'
        AND env.state = 'ACTIVE' AND projects.state = 'ACTIVE'
      ORDER BY refs.updated_at DESC, refs.id`).all(principalId, environmentId);
    return (rows as Parameters<typeof secretView>[0][]).map(secretView);
  }

  /** The active project an active environment belongs to; null when either is gone or archived. */
  activeProjectOfEnvironment(principalId: string, environmentId: string): string | null {
    const row = this.database.prepare(`SELECT env.project_id FROM environments env
      JOIN projects ON projects.principal_id = env.principal_id AND projects.id = env.project_id
      WHERE env.principal_id = ? AND env.id = ? AND env.state = 'ACTIVE' AND projects.state = 'ACTIVE'`)
      .get(principalId, environmentId) as { project_id: string } | undefined;
    return row?.project_id ?? null;
  }

  validateArtifactProvenance(
    principalId: string,
    provenance: { projectId?: string; environmentId?: string }
  ): boolean {
    if (!provenance.projectId && !provenance.environmentId) return true;
    if (provenance.environmentId) {
      const row = this.database.prepare(`SELECT env.project_id FROM environments env
        JOIN projects ON projects.principal_id = env.principal_id AND projects.id = env.project_id
        WHERE env.principal_id = ? AND env.id = ? AND env.state = 'ACTIVE' AND projects.state = 'ACTIVE'`)
        .get(principalId, provenance.environmentId) as { project_id: string } | undefined;
      if (!row || (provenance.projectId && row.project_id !== provenance.projectId)) return false;
      return true;
    }
    const projectId = provenance.projectId;
    if (!projectId) return false;
    return Boolean(this.database.prepare("SELECT 1 FROM projects WHERE principal_id = ? AND id = ? AND state = 'ACTIVE'")
      .get(principalId, projectId));
  }

  environmentValues(principalId: string, environmentId: string): Record<string, string> | undefined {
    const environment = this.database.prepare(`SELECT 1 FROM environments env
      JOIN projects ON projects.principal_id = env.principal_id AND projects.id = env.project_id
      WHERE env.principal_id = ? AND env.id = ? AND env.state = 'ACTIVE' AND projects.state = 'ACTIVE'`)
      .get(principalId, environmentId);
    return environment ? this.secrets.environmentValues(principalId, environmentId) : undefined;
  }

  createSecret(
    principalId: string,
    environmentId: string,
    name: string,
    value: string,
    expectedGeneration: 0 = 0,
    description: string | null = null,
    purpose: SecretPurpose = 'runtime'
  ): SecretView | undefined {
    return this.secrets.create(principalId, environmentId, name, value, expectedGeneration, description, purpose);
  }
  environmentSecretEnvelopes(principalId: string, environmentId: string): Array<{ name: string; version: number; envelope: EncryptedSecret }> | undefined {
    const environment = this.database.prepare(`SELECT 1 FROM environments env
      JOIN projects ON projects.principal_id = env.principal_id AND projects.id = env.project_id
      WHERE env.principal_id = ? AND env.id = ? AND env.state = 'ACTIVE' AND projects.state = 'ACTIVE'`)
      .get(principalId, environmentId);
    return environment ? this.secrets.environmentSecretEnvelopes(principalId, environmentId) : undefined;
  }

  decryptEnvelope(principalId: string, environmentId: string, name: string, version: number, encrypted: EncryptedSecret): string {
    return this.secrets.decryptEnvelope(principalId, environmentId, name, version, encrypted);
  }

  snapshotValues(
    principalId: string,
    environmentId: string,
    snapshot: Array<{ secretReferenceId: string; name: string; version: number }>
  ): Record<string, string> | undefined {
    return this.secrets.snapshotValues(principalId, environmentId, snapshot);
  }

  updateSecretMetadata(
    principalId: string,
    environmentId: string,
    name: string,
    description: string | null,
    expectedGeneration: number
  ): SecretView | undefined {
    return this.secrets.updateMetadata(principalId, environmentId, name, description, expectedGeneration);
  }

  hasActiveGlobalSecrets(principalId: string): boolean {
    return Boolean(this.database.prepare("SELECT 1 FROM global_secret_references WHERE principal_id = ? AND state = 'ACTIVE' AND purpose = 'runtime' LIMIT 1").get(principalId));
  }

  listGlobalSecrets(principalId: string): SecretView[] {
    const rows = this.database.prepare(`SELECT refs.*, 'global' as environment_id FROM global_secret_references refs
      WHERE refs.principal_id = ? AND refs.state = 'ACTIVE'
      ORDER BY refs.updated_at DESC, refs.id`).all(principalId);
    return (rows as Parameters<typeof secretView>[0][]).map(secretView);
  }

  createGlobalSecret(
    principalId: string,
    name: string,
    value: string,
    expectedGeneration: 0 = 0,
    description: string | null = null,
    purpose: SecretPurpose = 'runtime'
  ): SecretView | undefined {
    return this.secrets.globalCreate(principalId, name, value, expectedGeneration, description, purpose);
  }

  rotateGlobalSecret(
    principalId: string,
    name: string,
    value: string,
    expectedGeneration: number,
    description?: string | null
  ): SecretView | undefined {
    return this.secrets.globalRotate(principalId, name, value, expectedGeneration, description);
  }

  updateGlobalSecretMetadata(
    principalId: string,
    name: string,
    description: string | null,
    expectedGeneration: number
  ): SecretView | undefined {
    return this.secrets.globalUpdateMetadata(principalId, name, description, expectedGeneration);
  }

  deleteGlobalSecret(
    principalId: string,
    name: string,
    expectedGeneration: number
  ): SecretView | undefined {
    return this.secrets.globalDelete(principalId, name, expectedGeneration);
  }

  bulkApplyGlobalSecrets(
    principalId: string,
    items: Array<{
      name: string;
      value: string;
      description?: string | null | undefined;
      action: 'create' | 'rotate';
      expectedGeneration: number;
    }>
  ): SecretView[] {
    return this.secrets.globalBulkApply(principalId, items);
  }

  globalSecretEnvelopes(principalId: string): Array<{ name: string; version: number; envelope: EncryptedSecret }> {
    return this.secrets.globalSecretEnvelopes(principalId);
  }

  /** Resolve one active global secret to plaintext for gateway credential injection. */
  globalSecretValue(principalId: string, name: string): string | undefined {
    return this.secrets.globalValue(principalId, name);
  }

  createEnvironment(principalId: string, projectId: string, name: string, expectedGeneration: 0): EnvironmentView | undefined {
    if (expectedGeneration !== 0) return undefined;
    return transaction(this.database, () => {
      if (!this.database.prepare("SELECT 1 FROM projects WHERE principal_id = ? AND id = ? AND state = 'ACTIVE'").get(principalId, projectId)) return undefined;
      const environmentName = normalizedName(name);
      if (this.database.prepare('SELECT 1 FROM environments WHERE principal_id = ? AND project_id = ? AND name = ?').get(principalId, projectId, environmentName)) return undefined;
      const id = opaqueId('env');
      const now = Date.now();
      this.database.prepare(`INSERT INTO environments
        (id, principal_id, project_id, name, state, generation, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, ?, 'ACTIVE', 1, ?, ?, NULL)`).run(id, principalId, projectId, environmentName, now, now);
      appendAudit(this.database, principalId, 'environment.created', 'environment', id, 1, { projectId }, now);
      return this.environment(principalId, id)!;
    });
  }

  updateEnvironment(principalId: string, id: string, expectedGeneration: number, name: string): EnvironmentView | undefined {
    return transaction(this.database, () => {
      if (!this.activeEnvironment(principalId, id)) return undefined;
      const now = Date.now();
      const result = this.database.prepare(`UPDATE environments SET name = ?, generation = generation + 1, updated_at = ?
        WHERE principal_id = ? AND id = ? AND generation = ? AND state = 'ACTIVE'`)
        .run(normalizedName(name), now, principalId, id, expectedGeneration);
      if (result.changes !== 1) return undefined;
      const value = this.environment(principalId, id)!;
      appendAudit(this.database, principalId, 'environment.updated', 'environment', id, value.generation, {}, now);
      return value;
    });
  }

  deleteEnvironment(principalId: string, id: string, expectedGeneration: number): EnvironmentView | undefined {
    return transaction(this.database, () => {
      const current = this.activeEnvironment(principalId, id);
      if (!current || current.generation !== expectedGeneration) return undefined;
      const now = Date.now();
      this.removeEnvironmentRecords(principalId, id);
      const value: EnvironmentView = { ...current, state: 'DELETED', generation: current.generation + 1, updatedAt: now, deletedAt: now };
      appendAudit(this.database, principalId, 'environment.deleted', 'environment', id, value.generation, {}, now);
      return value;
    });
  }

  listAudit(principalId: string, limit = 50, cursor?: string): AuditView[] {
    const bounded = Math.max(1, Math.min(100, limit));
    if (!cursor) {
      const rows = this.database.prepare('SELECT * FROM audit_events WHERE principal_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(principalId, bounded);
      return (rows as Parameters<typeof auditView>[0][]).map(auditView);
    }
    const boundary = this.database.prepare('SELECT created_at, rowid AS sequence FROM audit_events WHERE principal_id = ? AND id = ?')
      .get(principalId, cursor) as { created_at: number; sequence: number } | undefined;
    if (!boundary) return [];
    const rows = this.database.prepare(`SELECT * FROM audit_events WHERE principal_id = ?
      AND (created_at < ? OR (created_at = ? AND rowid < ?)) ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(principalId, boundary.created_at, boundary.created_at, boundary.sequence, bounded);
    return (rows as Parameters<typeof auditView>[0][]).map(auditView);
  }

  recordAudit(principalId: string, action: string, subjectType: string, subjectId: string, generation: number, details: Record<string, string | number | boolean> = {}): void {
    transaction(this.database, () => appendAudit(this.database, principalId, action, subjectType, subjectId, generation, details, Date.now()));
  }

  recordAuditInTransaction(
    database: DatabaseSync,
    principalId: string,
    action: string,
    subjectType: string,
    subjectId: string,
    generation: number,
    details: Record<string, string | number | boolean> = {}
  ): void {
    appendAudit(database, principalId, action, subjectType, subjectId, generation, details, Date.now());
  }

  close(): void {
    this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.database.close();
  }

  private project(principalId: string, id: string): ProjectView | undefined {
    const row = this.database.prepare('SELECT * FROM projects WHERE principal_id = ? AND id = ?').get(principalId, id);
    return row ? projectView(row as Parameters<typeof projectView>[0]) : undefined;
  }

  private environment(principalId: string, id: string): EnvironmentView | undefined {
    const row = this.database.prepare('SELECT * FROM environments WHERE principal_id = ? AND id = ?').get(principalId, id);
    return row ? environmentView(row as Parameters<typeof environmentView>[0]) : undefined;
  }

  private activeEnvironment(principalId: string, id: string): EnvironmentView | undefined {
    const row = this.database.prepare(`SELECT env.* FROM environments env
      JOIN projects ON projects.principal_id = env.principal_id AND projects.id = env.project_id
      WHERE env.principal_id = ? AND env.id = ? AND env.state = 'ACTIVE' AND projects.state = 'ACTIVE'`)
      .get(principalId, id);
    return row ? environmentView(row as Parameters<typeof environmentView>[0]) : undefined;
  }

  private removeEnvironmentRecords(principalId: string, environmentId: string): void {
    this.database.prepare(`DELETE FROM secret_versions WHERE principal_id = ? AND secret_reference_id IN
      (SELECT id FROM secret_references WHERE principal_id = ? AND environment_id = ?)`)
      .run(principalId, principalId, environmentId);
    this.database.prepare('DELETE FROM secret_references WHERE principal_id = ? AND environment_id = ?')
      .run(principalId, environmentId);
    this.database.prepare('DELETE FROM environments WHERE principal_id = ? AND id = ?')
      .run(principalId, environmentId);
  }
}

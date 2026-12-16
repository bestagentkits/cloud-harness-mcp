import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  AgentModelPriceProvenanceSchema,
  AgentProxyOperationSchema,
  AgentThinkingLevelSchema,
  DEFAULT_USER_PRICE_PROVENANCE,
  HarnessError,
  MAX_MODEL_PRICE_TIERS,
  ModelCredentialIdSchema,
  ModelPriceTierSchema,
  ModelProfileIdSchema,
  ModelProviderKindSchema,
  ModelRevisionIdSchema,
  assertProviderAuthMode,
  findResolvedPriceTierIssues,
  getModelProvider,
  resolveEffectivePricing,
  routePriceBasis,
  resolveProviderUpstreamUrl,
  type AgentModelApiMode,
  type AgentModelDefaultProfile,
  type AgentModelPriceProvenance,
  type AgentModelPricing,
  type AgentModelProfileInput,
  type AgentModelProfileMetadata,
  type AgentModelProfileRevision,
  type AgentThinkingLevel,
  type AgentModelProfileStatus,
  type AgentModelProfileUpdateInput,
  type ModelLastVerification,
  type ModelProviderKind,
  type ModelVerificationOutcome,
  type ProviderAuthMode,
  type ProviderCredentialInput,
  type ProviderCredentialMetadata,
  type ProviderCredentialRotateInput
} from '@cloud-harness/contracts';
import { canonicalJson } from './cloudflare-access-oauth-provider.js';
import type { SecretKeyring, EncryptedSecret } from './secret-keyring.js';

/** Hashes every revision field, nested pricing, price provenance, and limits included, in canonical key order. */
function computeRevisionDigest(fields: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(canonicalJson(fields), 'utf8').digest('hex')}`;
}

// Unknown (null) and absent cache prices mean the same thing, so they are stored
// as NULL and returned absent; a revision without them keeps the legacy shape.
function normalizePricing(pricing: AgentModelPricing): AgentModelPricing {
  const normalized: AgentModelPricing = {
    inputMicrosPerMillionTokens: pricing.inputMicrosPerMillionTokens,
    outputMicrosPerMillionTokens: pricing.outputMicrosPerMillionTokens
  };
  if (typeof pricing.cacheReadMicrosPerMillionTokens === 'number') {
    normalized.cacheReadMicrosPerMillionTokens = pricing.cacheReadMicrosPerMillionTokens;
  }
  if (typeof pricing.cacheWriteMicrosPerMillionTokens === 'number') {
    normalized.cacheWriteMicrosPerMillionTokens = pricing.cacheWriteMicrosPerMillionTokens;
  }
  if (pricing.tiers && pricing.tiers.length > 0) {
    normalized.tiers = pricing.tiers.map((tier) => ({
      minPromptTokens: tier.minPromptTokens,
      inputMicrosPerMillionTokens: tier.inputMicrosPerMillionTokens,
      outputMicrosPerMillionTokens: tier.outputMicrosPerMillionTokens,
      ...(typeof tier.cacheReadMicrosPerMillionTokens === 'number' ? { cacheReadMicrosPerMillionTokens: tier.cacheReadMicrosPerMillionTokens } : {}),
      ...(typeof tier.cacheWriteMicrosPerMillionTokens === 'number' ? { cacheWriteMicrosPerMillionTokens: tier.cacheWriteMicrosPerMillionTokens } : {})
    }));
  }
  return normalized;
}

/**
 * Refuses pricing the model gateway would refuse once unknown cache prices resolve
 * for `provider`, so a saved revision never breaks the snapshot the gateway applies.
 */
function assertResolvedPriceTiers(pricing: AgentModelPricing, provider: ModelProviderKind, apiMode: AgentModelApiMode): void {
  const issues = findResolvedPriceTierIssues(pricing, routePriceBasis(provider, apiMode));
  if (issues.length > 0) {
    throw new HarnessError('INVALID_INPUT', `pricing tiers must not charge less than the level below for ${provider}: ${issues.join('; ')}`);
  }
}

/**
 * True when submitted pricing is the legacy two-price shape and repeats the stored
 * input and output prices: a client that knows only those two prices (an older
 * dashboard or API caller) is not changing the price, so the stored cache prices,
 * tiers, and provenance stay.
 */
function restatesStoredPrices(pricing: AgentModelPricing, row: RevisionRow): boolean {
  return pricing.cacheReadMicrosPerMillionTokens === undefined
    && pricing.cacheWriteMicrosPerMillionTokens === undefined
    && pricing.tiers === undefined
    && pricing.inputMicrosPerMillionTokens === row.input_micros_per_million
    && pricing.outputMicrosPerMillionTokens === row.output_micros_per_million;
}

// Stored tiers were validated on write. Reading drops keys this runner does not
// know, so a revision written by a newer runner still reads after a rollback.
const StoredPriceTiersSchema = z.array(z.object(ModelPriceTierSchema.shape)).max(MAX_MODEL_PRICE_TIERS);

/** One `agent_model_profile_revisions` row, including the additive pricing columns. */
interface RevisionRow {
  id: string;
  profile_id: string;
  principal_id: string;
  credential_id: string;
  model: string;
  api_mode: 'chat-completions' | 'responses';
  downstream_path: string;
  upstream_url: string;
  input_micros_per_million: number;
  output_micros_per_million: number;
  cache_read_micros_per_million: number | null;
  cache_write_micros_per_million: number | null;
  price_tiers_json: string | null;
  price_source: string;
  price_source_model_id: string | null;
  price_retrieved_at: number | null;
  price_confidence: string;
  price_is_override: number;
  max_input_tokens: number;
  max_output_tokens: number;
  max_cost_micros: number;
  max_proxy_operations_json: string;
  thinking_level: string | null;
  image_input: number | null;
  digest: string;
  created_at: number;
}

const REVISION_COLUMNS = `id, profile_id, principal_id, credential_id, model, api_mode, downstream_path, upstream_url,
  input_micros_per_million, output_micros_per_million, cache_read_micros_per_million, cache_write_micros_per_million,
  price_tiers_json, price_source, price_source_model_id, price_retrieved_at, price_confidence, price_is_override,
  max_input_tokens, max_output_tokens, max_cost_micros, max_proxy_operations_json, thinking_level, image_input, digest, created_at`;

function pricingFromRow(row: RevisionRow): AgentModelPricing {
  const pricing: AgentModelPricing = {
    inputMicrosPerMillionTokens: row.input_micros_per_million,
    outputMicrosPerMillionTokens: row.output_micros_per_million
  };
  if (row.cache_read_micros_per_million !== null) pricing.cacheReadMicrosPerMillionTokens = row.cache_read_micros_per_million;
  if (row.cache_write_micros_per_million !== null) pricing.cacheWriteMicrosPerMillionTokens = row.cache_write_micros_per_million;
  if (row.price_tiers_json !== null) {
    const tiers = StoredPriceTiersSchema.parse(JSON.parse(row.price_tiers_json));
    if (tiers.length > 0) pricing.tiers = tiers;
  }
  return pricing;
}

function provenanceFromRow(row: RevisionRow): AgentModelPriceProvenance {
  return AgentModelPriceProvenanceSchema.parse({
    source: row.price_source,
    sourceModelId: row.price_source_model_id,
    retrievedAt: row.price_retrieved_at,
    confidence: row.price_confidence,
    isOverride: row.price_is_override === 1
  });
}

function revisionFromRow(row: RevisionRow): AgentModelProfileRevision {
  return {
    id: ModelRevisionIdSchema.parse(row.id),
    profileId: ModelProfileIdSchema.parse(row.profile_id),
    principalId: row.principal_id,
    credentialId: ModelCredentialIdSchema.parse(row.credential_id),
    model: row.model,
    apiMode: row.api_mode,
    downstreamPath: row.downstream_path,
    upstreamUrl: row.upstream_url,
    pricing: pricingFromRow(row),
    priceProvenance: provenanceFromRow(row),
    limits: {
      maxInputTokens: row.max_input_tokens,
      maxOutputTokens: row.max_output_tokens,
      maxCostMicros: row.max_cost_micros
    },
    maxProxyOperations: AgentProxyOperationSchema.array().parse(JSON.parse(row.max_proxy_operations_json)),
    ...modelOptions(thinkingLevelFromRow(row), row.image_input === 1),
    digest: row.digest,
    createdAt: row.created_at
  };
}

function thinkingLevelFromRow(row: RevisionRow): AgentThinkingLevel {
  return row.thinking_level === null ? 'off' : AgentThinkingLevelSchema.parse(row.thinking_level);
}

/**
 * The opt-in model options as revision fields: present only when opted in, so a revision
 * without them keeps its earlier shape and digest.
 */
function modelOptions(thinkingLevel: AgentThinkingLevel, imageInput: boolean): Pick<AgentModelProfileRevision, 'thinkingLevel' | 'imageInput'> {
  return {
    ...(thinkingLevel === 'off' ? {} : { thinkingLevel }),
    ...(imageInput ? { imageInput: true as const } : {})
  };
}

/** Internal, service-supplied revision inputs that never come from the client schema. */
export interface ProfileRevisionOptions {
  // Where submitted prices came from. Absent means the operator typed them.
  priceProvenance?: AgentModelPriceProvenance;
}

/**
 * Called inside the write transaction, on the database handle that holds it, with
 * the profile as it will be committed, so a change and its audit row land
 * together or not at all.
 */
export type ProfileChangeRecorder = (database: DatabaseSync, profile: AgentModelProfileMetadata) => void;

/**
 * Called inside the write transaction with the exact plan the save then commits:
 * the same revision id, timestamp, and prices, read under the write lock. Throwing
 * refuses the save and writes nothing.
 */
export type ProfileChangeGuard = (plan: ProfileRevisionPlan) => void;

export interface CreateProfileOptions extends ProfileRevisionOptions {
  // The status a new profile starts in. The Dashboard creates ACTIVE profiles; a
  // caller that is not the owner's input channel creates DISABLED ones.
  initialStatus?: 'ACTIVE' | 'DISABLED';
  guard?: ProfileChangeGuard;
  record?: ProfileChangeRecorder;
}

export interface UpdateProfileOptions extends ProfileRevisionOptions {
  guard?: ProfileChangeGuard;
  record?: ProfileChangeRecorder;
}

/** The profile a planned update replaces. */
export interface PlannedProfileCurrent {
  generation: number;
  status: AgentModelProfileStatus;
  activeRevision: AgentModelProfileRevision | null;
  createdAt: number;
}

/**
 * The revision a save would write right now, with nothing written. A save and a
 * dry run use the same plan, so they cannot disagree about the route or prices.
 */
export interface ProfileRevisionPlan {
  revision: AgentModelProfileRevision;
  displayName: string;
  // The provider of the revision's credential.
  provider: ModelProviderKind;
  // Null for a create.
  current: PlannedProfileCurrent | null;
}

/**
 * The upstream a revision routes to. A custom URL is refused for a provider whose
 * endpoints are fixed, with the same refusal as a connection check, rather than
 * silently ignored.
 */
function resolveRevisionUpstreamUrl(provider: ModelProviderKind, apiMode: AgentModelApiMode, customUrl: string | undefined): string {
  if (customUrl !== undefined && !getModelProvider(provider).requiresCustomUpstream) {
    throw new HarnessError('INVALID_INPUT', 'customUpstreamUrl applies only to the custom provider', 400, false);
  }
  return resolveProviderUpstreamUrl(provider, apiMode, customUrl);
}

function resolveDownstreamPath(apiMode: string): string {
  if (apiMode === 'chat-completions') return '/v1/chat/completions';
  if (apiMode === 'responses') return '/v1/responses';
  if (apiMode === 'messages') return '/v1/messages';
  throw new HarnessError('INVALID_INPUT', `unsupported apiMode ${apiMode}`);
}

// A credential stored before its provider narrowed the accepted auth modes would
// fail every upstream call, so binding a profile to it is refused with the fix.
function assertCredentialUsable(cred: { provider: ModelProviderKind; auth_mode: ProviderAuthMode }): void {
  const definition = getModelProvider(cred.provider);
  if (!definition.authModes.includes(cred.auth_mode)) {
    throw new HarnessError('INVALID_INPUT', `This credential uses the ${cred.auth_mode} auth mode, which ${definition.displayName} does not accept; add a new credential with ${definition.authModes.join(' or ')} auth and select it`);
  }
}

/**
 * The latest connection check per credential and per saved profile. Additive and
 * idempotent like the package tables: an older release ignores it, so a code-only
 * rollback needs no data change. Rows are removed with the credential or profile
 * they describe; there is no foreign key so schema downgrades never trip on it.
 */
export function initializeModelVerificationSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS model_verification_results (
      principal_id TEXT NOT NULL,
      target_kind TEXT NOT NULL CHECK(target_kind IN ('profile', 'credential')),
      target_id TEXT NOT NULL,
      revision_id TEXT,
      credential_version INTEGER,
      outcome TEXT NOT NULL CHECK(outcome IN ('verified', 'limited', 'failed', 'not_tested')),
      result_json TEXT NOT NULL,
      checked_at INTEGER NOT NULL,
      PRIMARY KEY(principal_id, target_kind, target_id)
    );
  `);
}

const PRICING_COLUMNS: ReadonlyArray<readonly [name: string, definition: string]> = [
  ['cache_read_micros_per_million', 'INTEGER'],
  ['cache_write_micros_per_million', 'INTEGER'],
  ['price_tiers_json', 'TEXT'],
  ['price_source', "TEXT NOT NULL DEFAULT 'user' CHECK(price_source IN ('provider', 'openrouter', 'user', 'none'))"],
  ['price_source_model_id', 'TEXT'],
  ['price_retrieved_at', 'INTEGER'],
  ['price_confidence', "TEXT NOT NULL DEFAULT 'unknown' CHECK(price_confidence IN ('exact', 'estimate', 'unknown'))"],
  ['price_is_override', 'INTEGER NOT NULL DEFAULT 1 CHECK(price_is_override IN (0, 1))'],
  // Opt-in model options; NULL is off.
  ['thinking_level', "TEXT CHECK(thinking_level IS NULL OR thinking_level IN ('minimal', 'low', 'medium', 'high'))"],
  ['image_input', 'INTEGER CHECK(image_input IS NULL OR image_input = 1)']
];

/**
 * Cache prices, long-prompt tiers, and price provenance on profile revisions.
 * Added in place without a schema version bump: every column is nullable or
 * defaulted, so existing revisions read back as user-entered overrides of
 * unknown confidence, and older code, which reads columns by name and inserts
 * with explicit column lists, keeps working after a rollback. Idempotent, and
 * all-or-nothing: the columns are checked and added under one write transaction,
 * so a failure or a concurrent runner never leaves a partial set.
 */
export function initializeModelProfilePricingColumns(database: DatabaseSync): void {
  database.exec('BEGIN IMMEDIATE');
  try {
    const existing = new Set((database.prepare('PRAGMA table_info(agent_model_profile_revisions)').all() as Array<{ name: string }>)
      .map((column) => column.name));
    // The state schema creates the table; without it there is nothing to extend.
    if (existing.size > 0) {
      for (const [name, definition] of PRICING_COLUMNS) {
        if (!existing.has(name)) {
          database.exec(`ALTER TABLE agent_model_profile_revisions ADD COLUMN ${name} ${definition};`);
        }
      }
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/** A decrypted ACTIVE credential, handed only to the runner-side connection check. */
export interface VerificationCredential {
  id: string;
  provider: ModelProviderKind;
  authMode: ProviderAuthMode;
  activeVersion: number;
  // The credential record's generation, which audit entries refer to.
  generation: number;
  secret: string;
}

export interface VerificationRecord {
  targetKind: 'profile' | 'credential';
  targetId: string;
  revisionId: string | null;
  credentialVersion: number | null;
  outcome: ModelVerificationOutcome;
  resultJson: string;
  checkedAt: number;
}

/** A profile result counts only for the revision it checked, so a new revision reads as not verified. */
function lastProfileVerification(
  verification: { revision_id: string | null; outcome: ModelVerificationOutcome; checked_at: number } | undefined,
  activeRevisionId: string | null
): { lastVerification?: ModelLastVerification } {
  if (!verification || activeRevisionId === null || verification.revision_id !== activeRevisionId) return {};
  return {
    lastVerification: {
      outcome: verification.outcome,
      checkedAt: verification.checked_at,
      revisionId: ModelRevisionIdSchema.parse(activeRevisionId)
    }
  };
}

/** Records a default model profile change inside the transaction that makes it. */
export type DefaultProfileChangeRecorder = (database: DatabaseSync, change: AgentModelDefaultProfile, previousProfileId: string | null) => void;

/** One row per principal; the row stays when the default is cleared so its generation keeps rising. */
export function initializeDefaultModelProfileSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_model_default_profiles (
      principal_id TEXT PRIMARY KEY,
      profile_id TEXT,
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

export class ModelProfileStateRepository {
  constructor(
    private readonly database: DatabaseSync,
    private readonly keyring: SecretKeyring
  ) {
    initializeModelVerificationSchema(database);
    initializeModelProfilePricingColumns(database);
    initializeDefaultModelProfileSchema(database);
  }

  getDefaultProfile(principalId: string): AgentModelDefaultProfile {
    const row = this.database.prepare(
      'SELECT profile_id, generation, updated_at FROM agent_model_default_profiles WHERE principal_id = ?'
    ).get(principalId) as { profile_id: string | null; generation: number; updated_at: number } | undefined;
    if (!row) return { profileId: null, generation: 0, updatedAt: null };
    return {
      profileId: row.profile_id === null ? null : ModelProfileIdSchema.parse(row.profile_id),
      generation: row.generation,
      updatedAt: row.updated_at
    };
  }

  /**
   * Sets or clears the default profile, guarded by its generation. The default may name only one of
   * the principal's saved profiles while it is active, so it never points at a static or foreign one.
   */
  setDefaultProfile(
    principalId: string,
    profileId: string | null,
    expectedGeneration: number,
    record?: DefaultProfileChangeRecorder
  ): AgentModelDefaultProfile {
    return this.inTransaction(() => {
      const current = this.getDefaultProfile(principalId);
      if (current.generation !== expectedGeneration) {
        throw new HarnessError('CONFLICT', 'default model profile generation conflict: it changed since you read it; re-read it and retry', 409, false);
      }
      if (profileId !== null) {
        const profile = this.database.prepare(
          'SELECT status FROM agent_model_profiles WHERE id = ? AND principal_id = ?'
        ).get(profileId, principalId) as { status: string } | undefined;
        if (!profile) throw new HarnessError('NOT_FOUND', 'model profile was not found', 404, false);
        if (profile.status !== 'ACTIVE') {
          throw new HarnessError('INVALID_INPUT', 'only an active model profile can be the default; activate it first', 400, false);
        }
      }
      const now = Date.now();
      this.database.prepare(`
        INSERT INTO agent_model_default_profiles (principal_id, profile_id, generation, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(principal_id) DO UPDATE SET profile_id = excluded.profile_id, generation = excluded.generation, updated_at = excluded.updated_at
      `).run(principalId, profileId, current.generation + 1, now);
      const updated = this.getDefaultProfile(principalId);
      record?.(this.database, updated, current.profileId);
      return updated;
    });
  }

  private inTransaction<T>(write: () => T): T {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private insertRevision(revision: AgentModelProfileRevision): void {
    const { pricing, priceProvenance: provenance, limits } = revision;
    this.database.prepare(`
      INSERT INTO agent_model_profile_revisions (${REVISION_COLUMNS})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      revision.id,
      revision.profileId,
      revision.principalId,
      revision.credentialId,
      revision.model,
      revision.apiMode,
      revision.downstreamPath,
      revision.upstreamUrl,
      pricing.inputMicrosPerMillionTokens,
      pricing.outputMicrosPerMillionTokens,
      pricing.cacheReadMicrosPerMillionTokens ?? null,
      pricing.cacheWriteMicrosPerMillionTokens ?? null,
      pricing.tiers ? JSON.stringify(pricing.tiers) : null,
      provenance.source,
      provenance.sourceModelId,
      provenance.retrievedAt,
      provenance.confidence,
      provenance.isOverride ? 1 : 0,
      limits.maxInputTokens,
      limits.maxOutputTokens,
      limits.maxCostMicros,
      JSON.stringify(revision.maxProxyOperations),
      revision.thinkingLevel ?? null,
      revision.imageInput ? 1 : null,
      revision.digest,
      revision.createdAt
    );
  }

  /**
   * Decrypts the active key of one credential the principal owns. A disabled or
   * revoked credential is refused so a check can never exercise a key the operator
   * switched off.
   */
  getActiveCredentialForVerification(principalId: string, credentialId: string): VerificationCredential {
    const row = this.database.prepare(`
      SELECT id, provider, auth_mode, active_version, status, generation FROM model_provider_credentials
      WHERE id = ? AND principal_id = ?
    `).get(credentialId, principalId) as {
      id: string; provider: ModelProviderKind; auth_mode: ProviderAuthMode; active_version: number; status: string; generation: number;
    } | undefined;
    if (!row) throw new HarnessError('NOT_FOUND', 'model provider credential was not found', 404, false);
    if (row.status !== 'ACTIVE') {
      throw new HarnessError('INVALID_INPUT', `model provider credential is ${row.status.toLowerCase()} and cannot be verified`, 400, false);
    }
    const ver = this.database.prepare(`
      SELECT key_version, nonce, ciphertext, auth_tag FROM model_provider_credential_versions
      WHERE credential_id = ? AND principal_id = ? AND version = ?
    `).get(row.id, principalId, row.active_version) as {
      key_version: number; nonce: string; ciphertext: string; auth_tag: string;
    } | undefined;
    if (!ver) throw new HarnessError('NOT_FOUND', 'model provider credential has no active key version', 404, false);
    const secret = this.keyring.decrypt({
      keyVersion: ver.key_version,
      nonce: Buffer.from(ver.nonce, 'hex'),
      ciphertext: Buffer.from(ver.ciphertext, 'hex'),
      authTag: Buffer.from(ver.auth_tag, 'hex')
    }, {
      principalId,
      environmentId: 'model_provider_credential',
      name: row.id,
      version: row.active_version
    });
    return { id: row.id, provider: row.provider, authMode: row.auth_mode, activeVersion: row.active_version, generation: row.generation, secret };
  }

  /**
   * Stores the latest check for a target. A check that finished earlier than
   * the stored one never replaces it, and nothing is written once the target
   * credential or profile has been deleted, so a slow check cannot resurrect a
   * row that the delete removed. Returns whether the row was written.
   */
  recordVerification(principalId: string, record: VerificationRecord): boolean {
    const targetTable = record.targetKind === 'profile' ? 'agent_model_profiles' : 'model_provider_credentials';
    const result = this.database.prepare(`
      INSERT INTO model_verification_results (
        principal_id, target_kind, target_id, revision_id, credential_version, outcome, result_json, checked_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM ${targetTable} WHERE id = ? AND principal_id = ?)
      ON CONFLICT(principal_id, target_kind, target_id) DO UPDATE SET
        revision_id = excluded.revision_id,
        credential_version = excluded.credential_version,
        outcome = excluded.outcome,
        result_json = excluded.result_json,
        checked_at = excluded.checked_at
      WHERE CASE
        -- Across key versions only the credential's active version wins, so a slow
        -- check of a rotated-out key never replaces the current key's result.
        WHEN excluded.target_kind = 'credential'
          THEN CASE
            WHEN excluded.credential_version IS model_verification_results.credential_version
              THEN excluded.checked_at >= model_verification_results.checked_at
            ELSE excluded.credential_version = (SELECT active_version FROM model_provider_credentials WHERE id = excluded.target_id)
          END
        WHEN excluded.revision_id IS model_verification_results.revision_id
          THEN excluded.checked_at >= model_verification_results.checked_at
        -- Across revisions only the profile's active revision wins, whatever the
        -- timestamps: a draft check attached to a new revision replaces a newer
        -- result for the old one, and a late result for an old revision never
        -- replaces the active revision's.
        ELSE excluded.target_kind = 'profile'
          AND excluded.revision_id = (SELECT active_revision_id FROM agent_model_profiles WHERE id = excluded.target_id)
      END
    `).run(
      principalId, record.targetKind, record.targetId, record.revisionId, record.credentialVersion, record.outcome, record.resultJson, record.checkedAt,
      record.targetId, principalId
    );
    return Number(result.changes) > 0;
  }

  private latestVerifications(principalId: string, targetKind: 'profile' | 'credential'): Map<string, {
    revision_id: string | null; credential_version: number | null; outcome: ModelVerificationOutcome; checked_at: number;
  }> {
    const rows = this.database.prepare(`
      SELECT target_id, revision_id, credential_version, outcome, checked_at FROM model_verification_results
      WHERE principal_id = ? AND target_kind = ?
    `).all(principalId, targetKind) as Array<{
      target_id: string; revision_id: string | null; credential_version: number | null; outcome: ModelVerificationOutcome; checked_at: number;
    }>;
    return new Map(rows.map((row) => [row.target_id, row]));
  }

  private deleteVerification(principalId: string, targetKind: 'profile' | 'credential', targetId: string): void {
    this.database.prepare('DELETE FROM model_verification_results WHERE principal_id = ? AND target_kind = ? AND target_id = ?')
      .run(principalId, targetKind, targetId);
  }

  createCredential(principalId: string, input: ProviderCredentialInput): ProviderCredentialMetadata {
    const id = ModelCredentialIdSchema.parse(`cred_${randomBytes(16).toString('hex')}`);
    const now = Date.now();
    const authMode: ProviderAuthMode = input.authMode ?? getModelProvider(input.provider).defaultAuthMode;
    assertProviderAuthMode(input.provider, authMode);

    const encrypted = this.keyring.encrypt(input.apiKey, {
      principalId,
      environmentId: 'model_provider_credential',
      name: id,
      version: 1
    });

    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database.prepare(`
        INSERT INTO model_provider_credentials (
          id, principal_id, label, provider, auth_mode, active_version, status, generation, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, 'ACTIVE', 1, ?, ?)
      `).run(id, principalId, input.label, input.provider, authMode, now, now);

      this.database.prepare(`
        INSERT INTO model_provider_credential_versions (
          principal_id, credential_id, version, key_version, nonce, ciphertext, auth_tag, created_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
      `).run(
        principalId,
        id,
        encrypted.keyVersion,
        encrypted.nonce.toString('hex'),
        encrypted.ciphertext.toString('hex'),
        encrypted.authTag.toString('hex'),
        now
      );

      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }

    return {
      id,
      principalId,
      label: input.label,
      provider: input.provider,
      authMode,
      activeVersion: 1,
      generation: 1,
      status: 'ACTIVE',
      syncStatus: 'SYNCED',
      createdAt: now,
      updatedAt: now
    };
  }

  listCredentials(principalId: string): ProviderCredentialMetadata[] {
    const rows = this.database.prepare(`
      SELECT id, principal_id, label, provider, auth_mode, active_version, generation, status, created_at, updated_at
      FROM model_provider_credentials
      WHERE principal_id = ?
      ORDER BY created_at DESC
    `).all(principalId) as Array<{
      id: string;
      principal_id: string;
      label: string;
      provider: ModelProviderKind;
      auth_mode: ProviderAuthMode;
      active_version: number;
      generation: number;
      status: 'ACTIVE' | 'DISABLED' | 'REVOKED';
      created_at: number;
      updated_at: number;
    }>;

    const verifications = this.latestVerifications(principalId, 'credential');
    return rows.map((row) => {
      // A rotated key has not been checked yet, so an older result is not shown for it.
      const verification = verifications.get(row.id);
      const lastVerification: ModelLastVerification | undefined = verification && verification.credential_version === row.active_version
        ? { outcome: verification.outcome, checkedAt: verification.checked_at, revisionId: null }
        : undefined;
      return {
        id: ModelCredentialIdSchema.parse(row.id),
        principalId: row.principal_id,
        label: row.label,
        provider: row.provider,
        authMode: row.auth_mode,
        activeVersion: row.active_version,
        generation: row.generation,
        status: row.status,
        syncStatus: 'SYNCED' as const,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(lastVerification ? { lastVerification } : {})
      };
    });
  }

  rotateCredential(principalId: string, credentialId: string, input: ProviderCredentialRotateInput): ProviderCredentialMetadata {
    const cred = this.database.prepare(`
      SELECT id, principal_id, label, provider, auth_mode, active_version, status, generation, created_at, updated_at
      FROM model_provider_credentials
      WHERE id = ? AND principal_id = ?
    `).get(credentialId, principalId) as {
      id: string;
      principal_id: string;
      label: string;
      provider: ModelProviderKind;
      auth_mode: ProviderAuthMode;
      active_version: number;
      status: 'ACTIVE' | 'DISABLED' | 'REVOKED';
      generation: number;
      created_at: number;
      updated_at: number;
    } | undefined;

    if (!cred) throw new HarnessError('NOT_FOUND', 'model provider credential was not found', 404, false);
    if (cred.generation !== input.expectedGeneration) {
      throw new HarnessError('CONFLICT', 'credential generation conflict', 409, false);
    }

    const nextVersion = cred.active_version + 1;
    const now = Date.now();
    const encrypted = this.keyring.encrypt(input.apiKey, {
      principalId,
      environmentId: 'model_provider_credential',
      name: cred.id,
      version: nextVersion
    });

    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database.prepare(`
        INSERT INTO model_provider_credential_versions (
          principal_id, credential_id, version, key_version, nonce, ciphertext, auth_tag, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        principalId,
        cred.id,
        nextVersion,
        encrypted.keyVersion,
        encrypted.nonce.toString('hex'),
        encrypted.ciphertext.toString('hex'),
        encrypted.authTag.toString('hex'),
        now
      );

      this.database.prepare(`
        UPDATE model_provider_credentials
        SET active_version = ?, generation = generation + 1, updated_at = ?
        WHERE id = ? AND principal_id = ?
      `).run(nextVersion, now, cred.id, principalId);

      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }

    return {
      id: ModelCredentialIdSchema.parse(cred.id),
      principalId,
      label: cred.label,
      provider: cred.provider,
      authMode: cred.auth_mode,
      activeVersion: nextVersion,
      generation: cred.generation + 1,
      status: cred.status,
      syncStatus: 'SYNCED',
      createdAt: cred.created_at,
      updatedAt: now
    };
  }

  deleteCredential(principalId: string, credentialId: string, expectedGeneration: number): void {
    const cred = this.database.prepare(`
      SELECT id, generation FROM model_provider_credentials WHERE id = ? AND principal_id = ?
    `).get(credentialId, principalId) as { id: string; generation: number } | undefined;

    if (!cred) throw new HarnessError('NOT_FOUND', 'model provider credential was not found', 404, false);
    if (cred.generation !== expectedGeneration) {
      throw new HarnessError('CONFLICT', 'credential generation conflict', 409, false);
    }

    const dependentProfiles = this.database.prepare(`
      SELECT count(*) as count FROM agent_model_profiles WHERE credential_id = ? AND principal_id = ?
    `).get(credentialId, principalId) as { count: number };

    if (dependentProfiles.count > 0) {
      throw new HarnessError('CONFLICT', 'cannot delete credential referenced by model profiles', 409, false);
    }

    try {
      const activeAgents = this.database.prepare(`
        SELECT count(*) as count FROM agents
        WHERE profile_id IN (SELECT r.id FROM agent_model_profile_revisions r JOIN agent_model_profiles p ON p.id = r.profile_id WHERE p.credential_id = ?)
          AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED')
      `).get(credentialId) as { count: number };

      if (activeAgents.count > 0) {
        throw new HarnessError('CONFLICT', 'cannot delete credential while active subagent leases exist', 409, false);
      }
    } catch (err) {
      if (err instanceof HarnessError) throw err;
      // agents table may not exist in isolated repository tests
    }

    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database.prepare('DELETE FROM model_provider_credentials WHERE id = ? AND principal_id = ?').run(credentialId, principalId);
      this.deleteVerification(principalId, 'credential', credentialId);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /** The revision a create would write, refusing exactly what the create refuses. Writes nothing. */
  planCreateRevision(principalId: string, input: AgentModelProfileInput, options: ProfileRevisionOptions = {}): ProfileRevisionPlan {
    const cred = this.database.prepare(`
      SELECT id, provider, auth_mode FROM model_provider_credentials WHERE id = ? AND principal_id = ?
    `).get(input.credentialId, principalId) as { id: string; provider: ModelProviderKind; auth_mode: ProviderAuthMode } | undefined;

    if (!cred) throw new HarnessError('NOT_FOUND', 'referenced credential was not found', 404, false);
    assertCredentialUsable(cred);
    // Profile ids are unique across the instance, so a taken id is refused here
    // rather than failing the insert.
    if (this.database.prepare('SELECT 1 FROM agent_model_profiles WHERE id = ?').get(input.profileId)) {
      throw new HarnessError('CONFLICT', 'a model profile with this id already exists; choose another profileId', 409, false);
    }

    const downstreamPath = resolveDownstreamPath(input.apiMode);
    const upstreamUrl = resolveRevisionUpstreamUrl(cred.provider, input.apiMode, input.customUpstreamUrl);
    const revId = ModelRevisionIdSchema.parse(`rev_${randomBytes(16).toString('hex')}`);
    const now = Date.now();
    const pricing = normalizePricing(input.pricing);
    assertResolvedPriceTiers(pricing, cred.provider, input.apiMode);
    const priceProvenance = AgentModelPriceProvenanceSchema.parse(options.priceProvenance ?? DEFAULT_USER_PRICE_PROVENANCE);

    const modelOptionFields = modelOptions(input.thinkingLevel ?? 'off', input.imageInput ?? false);
    const digest = computeRevisionDigest({
      profileId: input.profileId,
      credentialId: input.credentialId,
      model: input.model,
      apiMode: input.apiMode,
      downstreamPath,
      upstreamUrl,
      pricing,
      priceProvenance,
      limits: input.limits,
      maxProxyOperations: input.maxProxyOperations,
      ...modelOptionFields
    });

    const revision: AgentModelProfileRevision = {
      id: revId,
      profileId: input.profileId,
      principalId,
      credentialId: input.credentialId,
      model: input.model,
      apiMode: input.apiMode,
      downstreamPath,
      upstreamUrl,
      pricing,
      priceProvenance,
      limits: input.limits,
      maxProxyOperations: input.maxProxyOperations,
      ...modelOptionFields,
      digest,
      createdAt: now
    };

    return { revision, displayName: input.displayName, provider: cred.provider, current: null };
  }

  createProfile(principalId: string, input: AgentModelProfileInput, options: CreateProfileOptions = {}): AgentModelProfileMetadata {
    // Planning under the write lock means the guard sees, and the insert commits,
    // one plan against one state.
    return this.inTransaction(() => {
      const plan = this.planCreateRevision(principalId, input, options);
      options.guard?.(plan);
      const { revision, displayName } = plan;
      const status = options.initialStatus ?? 'ACTIVE';
      const now = revision.createdAt;
      const profile: AgentModelProfileMetadata = {
        id: input.profileId,
        principalId,
        displayName,
        credentialId: input.credentialId,
        desiredRevisionId: revision.id,
        activeRevisionId: revision.id,
        generation: 1,
        status,
        activeRevision: revision,
        createdAt: now,
        updatedAt: now
      };

      this.database.prepare(`
        INSERT INTO agent_model_profiles (
          id, principal_id, display_name, credential_id, desired_revision_id, active_revision_id, generation, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(input.profileId, principalId, displayName, input.credentialId, revision.id, revision.id, status, now, now);

      this.insertRevision(revision);
      options.record?.(this.database, profile);
      return profile;
    });
  }

  /**
   * The distinct upstream URLs of the principal's saved revisions on one credential,
   * of profiles that still exist. A custom upstream in this list has already been
   * approved by the owner for that key.
   */
  listBoundCustomUpstreams(principalId: string, credentialId: string): string[] {
    const rows = this.database.prepare(`
      SELECT DISTINCT r.upstream_url
      FROM agent_model_profile_revisions r
      JOIN agent_model_profiles p ON p.id = r.profile_id AND p.principal_id = r.principal_id
      WHERE r.principal_id = ? AND r.credential_id = ?
      ORDER BY r.upstream_url
    `).all(principalId, credentialId) as Array<{ upstream_url: string }>;
    return rows.map((row) => row.upstream_url);
  }

  listProfiles(principalId: string): AgentModelProfileMetadata[] {
    const profiles = this.database.prepare(`
      SELECT id, principal_id, display_name, credential_id, desired_revision_id, active_revision_id, generation, status, created_at, updated_at
      FROM agent_model_profiles
      WHERE principal_id = ?
      ORDER BY created_at DESC
    `).all(principalId) as Array<{
      id: string;
      principal_id: string;
      display_name: string;
      credential_id: string;
      desired_revision_id: string | null;
      active_revision_id: string | null;
      generation: number;
      status: 'ACTIVE' | 'DISABLED' | 'SYNC_PENDING' | 'SYNC_FAILED';
      created_at: number;
      updated_at: number;
    }>;

    const verifications = this.latestVerifications(principalId, 'profile');
    return profiles.map((p) => {
      let activeRevision: AgentModelProfileRevision | null = null;
      if (p.active_revision_id) {
        const rev = this.database.prepare(`
          SELECT ${REVISION_COLUMNS}
          FROM agent_model_profile_revisions
          WHERE id = ? AND principal_id = ?
        `).get(p.active_revision_id, principalId) as RevisionRow | undefined;

        if (rev) activeRevision = revisionFromRow(rev);
      }

      return {
        id: ModelProfileIdSchema.parse(p.id),
        principalId: p.principal_id,
        displayName: p.display_name,
        credentialId: ModelCredentialIdSchema.parse(p.credential_id),
        desiredRevisionId: p.desired_revision_id ? ModelRevisionIdSchema.parse(p.desired_revision_id) : null,
        activeRevisionId: p.active_revision_id ? ModelRevisionIdSchema.parse(p.active_revision_id) : null,
        generation: p.generation,
        status: p.status,
        activeRevision,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
        ...lastProfileVerification(verifications.get(p.id), p.active_revision_id)
      };
    });
  }

  /** The credential and active revision model of one profile, without loading the profile list. */
  getProfileRoute(principalId: string, profileId: string): { credentialId: string; model: string | null } | undefined {
    const row = this.database.prepare(`
      SELECT p.credential_id, r.model
      FROM agent_model_profiles p
      LEFT JOIN agent_model_profile_revisions r ON r.id = p.active_revision_id AND r.principal_id = p.principal_id
      WHERE p.id = ? AND p.principal_id = ?
    `).get(profileId, principalId) as { credential_id: string; model: string | null } | undefined;
    return row ? { credentialId: row.credential_id, model: row.model } : undefined;
  }

  /** The revision an update would write, refusing exactly what the update refuses. Writes nothing. */
  planUpdateRevision(
    principalId: string,
    profileId: string,
    input: AgentModelProfileUpdateInput,
    options: ProfileRevisionOptions = {}
  ): ProfileRevisionPlan {
    const profile = this.database.prepare(`
      SELECT id, principal_id, display_name, credential_id, active_revision_id, generation, status, created_at
      FROM agent_model_profiles
      WHERE id = ? AND principal_id = ?
    `).get(profileId, principalId) as {
      id: string;
      principal_id: string;
      display_name: string;
      credential_id: string;
      active_revision_id: string | null;
      generation: number;
      status: AgentModelProfileStatus;
      created_at: number;
    } | undefined;

    if (!profile) throw new HarnessError('NOT_FOUND', 'model profile was not found', 404, false);
    if (profile.generation !== input.expectedGeneration) {
      throw new HarnessError('CONFLICT', 'profile generation conflict', 409, false);
    }

    const currentRev = profile.active_revision_id ? this.database.prepare(`
      SELECT ${REVISION_COLUMNS} FROM agent_model_profile_revisions WHERE id = ?
    `).get(profile.active_revision_id) as RevisionRow | undefined : undefined;

    const credentialId = input.credentialId ?? profile.credential_id;
    const cred = this.database.prepare(`
      SELECT id, provider, auth_mode FROM model_provider_credentials WHERE id = ? AND principal_id = ?
    `).get(credentialId, principalId) as { id: string; provider: ModelProviderKind; auth_mode: ProviderAuthMode } | undefined;
    if (!cred) throw new HarnessError('NOT_FOUND', 'referenced credential was not found', 404, false);
    assertCredentialUsable(cred);

    const model = input.model ?? currentRev?.model ?? 'default';
    const apiMode = input.apiMode ?? currentRev?.api_mode ?? 'chat-completions';
    // Prices and their provenance travel together. An edit that omits pricing, or
    // only repeats the stored input and output prices, keeps the current revision's
    // prices, cache prices, tiers, and provenance; kept prices that now serve another
    // model or credential are the operator's carry-over of unknown confidence. An
    // edit with new pricing is the operator's unless the service names its source.
    let pricing: AgentModelPricing;
    let priceProvenance: AgentModelPriceProvenance;
    if (currentRev && (!input.pricing || restatesStoredPrices(input.pricing, currentRev))) {
      pricing = pricingFromRow(currentRev);
      // Another credential or API mode can resolve unknown cache prices differently, so
      // kept tiers must still satisfy the gateway's ordering for the new route.
      if (credentialId !== currentRev.credential_id || apiMode !== currentRev.api_mode) assertResolvedPriceTiers(pricing, cred.provider, apiMode);
      const stored = provenanceFromRow(currentRev);
      const servesSameModel = model === currentRev.model && credentialId === currentRev.credential_id;
      priceProvenance = servesSameModel ? stored : { ...stored, isOverride: true, confidence: 'unknown' };
    } else if (input.pricing) {
      pricing = normalizePricing(input.pricing);
      assertResolvedPriceTiers(pricing, cred.provider, apiMode);
      priceProvenance = AgentModelPriceProvenanceSchema.parse(options.priceProvenance ?? DEFAULT_USER_PRICE_PROVENANCE);
    } else {
      // Never invent prices: an unknown price would be charged as free.
      throw new HarnessError('INVALID_INPUT', 'pricing is required: the profile has no current revision to copy prices from');
    }
    const limits = input.limits ?? {
      maxInputTokens: currentRev?.max_input_tokens ?? 100000,
      maxOutputTokens: currentRev?.max_output_tokens ?? 10000,
      maxCostMicros: currentRev?.max_cost_micros ?? 1000000
    };
    const maxProxyOperations = input.maxProxyOperations
      ?? (currentRev ? AgentProxyOperationSchema.array().parse(JSON.parse(currentRev.max_proxy_operations_json)) : ['files_read' as const]);

    const downstreamPath = resolveDownstreamPath(apiMode);
    // A custom endpoint is part of the profile, so an edit that keeps the same
    // credential and API mode keeps the current URL unless a new one is
    // submitted. A different mode needs its own endpoint path.
    const keptCustomUrl = cred.provider === 'custom' && credentialId === profile.credential_id && apiMode === currentRev?.api_mode
      ? currentRev.upstream_url
      : undefined;
    const upstreamUrl = resolveRevisionUpstreamUrl(cred.provider, apiMode, input.customUpstreamUrl ?? keptCustomUrl);
    const revId = ModelRevisionIdSchema.parse(`rev_${randomBytes(16).toString('hex')}`);
    const now = Date.now();

    const modelOptionFields = modelOptions(
      input.thinkingLevel ?? (currentRev ? thinkingLevelFromRow(currentRev) : 'off'),
      input.imageInput ?? currentRev?.image_input === 1
    );
    const digest = computeRevisionDigest({
      profileId,
      credentialId,
      model,
      apiMode,
      downstreamPath,
      upstreamUrl,
      pricing,
      priceProvenance,
      limits,
      maxProxyOperations,
      ...modelOptionFields
    });

    const revision: AgentModelProfileRevision = {
      id: revId,
      profileId: ModelProfileIdSchema.parse(profileId),
      principalId,
      credentialId: ModelCredentialIdSchema.parse(credentialId),
      model,
      apiMode,
      downstreamPath,
      upstreamUrl,
      pricing,
      priceProvenance,
      limits,
      maxProxyOperations,
      ...modelOptionFields,
      digest,
      createdAt: now
    };

    const displayName = input.displayName ?? profile.display_name;

    return {
      revision,
      displayName,
      provider: cred.provider,
      current: {
        generation: profile.generation,
        status: profile.status,
        activeRevision: currentRev ? revisionFromRow(currentRev) : null,
        createdAt: profile.created_at
      }
    };
  }

  updateProfile(
    principalId: string,
    profileId: string,
    input: AgentModelProfileUpdateInput,
    options: UpdateProfileOptions = {}
  ): AgentModelProfileMetadata {
    // Planning under the write lock means the guard sees, and the update commits,
    // one plan against one state.
    return this.inTransaction(() => {
      const plan = this.planUpdateRevision(principalId, profileId, input, options);
      options.guard?.(plan);
      const { revision, displayName, current } = plan;
      // An update plan always describes the profile it replaces.
      const { generation, status, createdAt } = current!;
      const now = revision.createdAt;
      const profile: AgentModelProfileMetadata = {
        id: revision.profileId,
        principalId,
        displayName,
        credentialId: revision.credentialId,
        desiredRevisionId: revision.id,
        activeRevisionId: revision.id,
        generation: generation + 1,
        status,
        activeRevision: revision,
        createdAt,
        updatedAt: now
      };

      this.insertRevision(revision);
      this.database.prepare(`
        UPDATE agent_model_profiles
        SET display_name = ?, credential_id = ?, desired_revision_id = ?, active_revision_id = ?, generation = generation + 1, updated_at = ?
        WHERE id = ? AND principal_id = ?
      `).run(displayName, revision.credentialId, revision.id, revision.id, now, profileId, principalId);
      options.record?.(this.database, profile);
      return profile;
    });
  }

  activateProfile(principalId: string, profileId: string, expectedGeneration: number, record?: ProfileChangeRecorder): AgentModelProfileMetadata {
    return this.setProfileStatus(principalId, profileId, expectedGeneration, 'ACTIVE', record);
  }

  disableProfile(principalId: string, profileId: string, expectedGeneration: number, record?: ProfileChangeRecorder): AgentModelProfileMetadata {
    return this.setProfileStatus(principalId, profileId, expectedGeneration, 'DISABLED', record);
  }

  private setProfileStatus(
    principalId: string,
    profileId: string,
    expectedGeneration: number,
    status: 'ACTIVE' | 'DISABLED',
    record: ProfileChangeRecorder | undefined
  ): AgentModelProfileMetadata {
    const profile = this.database.prepare(`
      SELECT id, generation FROM agent_model_profiles WHERE id = ? AND principal_id = ?
    `).get(profileId, principalId) as { id: string; generation: number } | undefined;

    if (!profile) throw new HarnessError('NOT_FOUND', 'model profile was not found', 404, false);
    if (profile.generation !== expectedGeneration) {
      throw new HarnessError('CONFLICT', 'profile generation conflict', 409, false);
    }

    return this.inTransaction(() => {
      this.database.prepare(`
        UPDATE agent_model_profiles SET status = ?, generation = generation + 1, updated_at = ?
        WHERE id = ? AND principal_id = ?
      `).run(status, Date.now(), profileId, principalId);

      const updated = this.listProfiles(principalId).find((p) => p.id === profileId)!;
      record?.(this.database, updated);
      return updated;
    });
  }

  deleteProfile(
    principalId: string,
    profileId: string,
    expectedGeneration: number,
    record?: ProfileChangeRecorder,
    recordDefault?: DefaultProfileChangeRecorder
  ): void {
    const profile = this.database.prepare(`
      SELECT id, generation FROM agent_model_profiles WHERE id = ? AND principal_id = ?
    `).get(profileId, principalId) as { id: string; generation: number } | undefined;

    if (!profile) throw new HarnessError('NOT_FOUND', 'model profile was not found', 404, false);
    if (profile.generation !== expectedGeneration) {
      throw new HarnessError('CONFLICT', 'profile generation conflict', 409, false);
    }

    try {
      const activeAgents = this.database.prepare(`
        SELECT count(*) as count FROM agents
        WHERE (profile_id = ? OR profile_id IN (SELECT id FROM agent_model_profile_revisions WHERE profile_id = ?))
          AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED')
      `).get(profileId, profileId) as { count: number };

      if (activeAgents.count > 0) {
        throw new HarnessError('CONFLICT', 'cannot delete model profile while active subagent leases exist', 409, false);
      }
    } catch (err) {
      if (err instanceof HarnessError) throw err;
      // agents table may not exist in isolated repository tests
    }

    this.inTransaction(() => {
      // The profile as it was, so the record names what was deleted.
      const deleted = record ? this.listProfiles(principalId).find((p) => p.id === profileId) : undefined;
      this.database.prepare('DELETE FROM agent_model_profiles WHERE id = ? AND principal_id = ?').run(profileId, principalId);
      // A deleted profile stops being the default; a spawn without profileId then fails closed.
      const cleared = this.database.prepare(`
        UPDATE agent_model_default_profiles SET profile_id = NULL, generation = generation + 1, updated_at = ?
        WHERE principal_id = ? AND profile_id = ?
      `).run(Date.now(), principalId, profileId);
      this.deleteVerification(principalId, 'profile', profileId);
      if (deleted) record?.(this.database, deleted);
      // The cleared default is audited as its own change, in the same transaction as the delete.
      if (Number(cleared.changes) > 0) recordDefault?.(this.database, this.getDefaultProfile(principalId), profileId);
    });
  }

  /**
   * The gateway snapshot. Every query is ordered by id so that the same state always
   * serializes to the same record, and therefore to the same gateway snapshot digest.
   */
  getExportSnapshot(principalId?: string): {
    credentials: Record<string, { provider: ModelProviderKind; authMode: ProviderAuthMode; secret: string; sessionHeader?: string }>;
    profiles: Record<string, AgentModelProfileRevision>;
  } {
    const profileRows = (principalId
      ? this.database.prepare("SELECT * FROM agent_model_profiles WHERE principal_id = ? AND status = 'ACTIVE' ORDER BY id").all(principalId)
      : this.database.prepare("SELECT * FROM agent_model_profiles WHERE status = 'ACTIVE' ORDER BY id").all()) as Array<{
        id: string;
        principal_id: string;
        active_revision_id: string | null;
      }>;

    const revisionIdsToExport = new Set<string>();
    for (const p of profileRows) {
      if (p.active_revision_id) revisionIdsToExport.add(p.active_revision_id);
    }

    try {
      const activeAgentRows = (principalId
        ? this.database.prepare(`
            SELECT DISTINCT profile_id FROM agents
            WHERE owner_id = ? AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED')
            ORDER BY profile_id
          `).all(principalId)
        : this.database.prepare(`
            SELECT DISTINCT profile_id FROM agents
            WHERE status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED')
            ORDER BY profile_id
          `).all()) as Array<{ profile_id: string }>;

      for (const row of activeAgentRows) {
        if (row.profile_id.startsWith('rev_')) {
          revisionIdsToExport.add(row.profile_id);
        }
      }
    } catch {
      // agents table may not exist in isolated repository tests
    }

    const profiles: Record<string, AgentModelProfileRevision> = {};
    const credentialIdsToExport = new Set<string>();

    const revisionStatement = this.database.prepare(`
      SELECT ${REVISION_COLUMNS},
        (SELECT provider FROM model_provider_credentials
          WHERE model_provider_credentials.id = agent_model_profile_revisions.credential_id) AS credential_provider
      FROM agent_model_profile_revisions
      WHERE id = ?
    `);
    for (const revId of revisionIdsToExport) {
      const rev = revisionStatement.get(revId) as (RevisionRow & { credential_provider: string | null }) | undefined;

      if (rev) {
        const revision = revisionFromRow(rev);
        // The gateway charges concrete prices: unknown cache prices resolve to the
        // conservative defaults for the credential's provider. A revision whose
        // provider cannot be read resolves as `custom`, the most conservative case.
        const provider = ModelProviderKindSchema.safeParse(rev.credential_provider);
        revision.pricing = resolveEffectivePricing(revision.pricing, routePriceBasis(provider.success ? provider.data : 'custom', revision.apiMode));
        profiles[rev.id] = revision;

        credentialIdsToExport.add(revision.credentialId);
      }
    }

    const credRows = (principalId
      ? this.database.prepare('SELECT * FROM model_provider_credentials WHERE principal_id = ? ORDER BY id').all(principalId)
      : this.database.prepare('SELECT * FROM model_provider_credentials ORDER BY id').all()) as Array<{
        id: string;
        principal_id: string;
        provider: ModelProviderKind;
        auth_mode: ProviderAuthMode;
        active_version: number;
        status: string;
      }>;

    const credentials: Record<string, { provider: ModelProviderKind; authMode: ProviderAuthMode; secret: string; sessionHeader?: string }> = {};
    for (const row of credRows) {
      if (row.status !== 'ACTIVE' && !credentialIdsToExport.has(row.id)) continue;

      const ver = this.database.prepare(`
        SELECT key_version, nonce, ciphertext, auth_tag FROM model_provider_credential_versions
        WHERE credential_id = ? AND principal_id = ? AND version = ?
      `).get(row.id, row.principal_id, row.active_version) as {
        key_version: number;
        nonce: string;
        ciphertext: string;
        auth_tag: string;
      } | undefined;

      if (ver) {
        // A provider this release cannot read sends no session header rather than failing the whole snapshot.
        const knownProvider = ModelProviderKindSchema.safeParse(row.provider);
        const sessionHeader = knownProvider.success ? getModelProvider(knownProvider.data).sessionHeader : null;
        credentials[row.id] = {
          provider: row.provider,
          authMode: row.auth_mode,
          secret: this.decryptVersion(row.principal_id, row.id, row.active_version, ver),
          ...(sessionHeader === null ? {} : { sessionHeader })
        };
      }
    }

    return { credentials, profiles };
  }

  /** The provider of one credential owned by `principalId`, or undefined for another principal's or a missing one. */
  getCredentialProvider(principalId: string, credentialId: string): ModelProviderKind | undefined {
    const row = this.database.prepare('SELECT provider FROM model_provider_credentials WHERE id = ? AND principal_id = ?')
      .get(credentialId, principalId) as { provider: string } | undefined;
    const provider = ModelProviderKindSchema.safeParse(row?.provider);
    return provider.success ? provider.data : undefined;
  }

  /** Metadata of one credential owned by `principalId`, or undefined for another principal's or a missing one. */
  getCredential(principalId: string, credentialId: string): ProviderCredentialMetadata | undefined {
    return this.listCredentials(principalId).find((credential) => credential.id === credentialId);
  }

  /**
   * Decrypts the active version of one ACTIVE credential owned by `principalId`, for a
   * runner-side provider request such as catalog discovery. The plaintext must
   * stay inside the runner and never be returned to a caller of an operation.
   */
  decryptCredentialSecret(principalId: string, credentialId: string): { activeVersion: number; secret: string } {
    const row = this.database.prepare(`
      SELECT c.active_version, v.key_version, v.nonce, v.ciphertext, v.auth_tag
      FROM model_provider_credentials c
      JOIN model_provider_credential_versions v
        ON v.credential_id = c.id AND v.principal_id = c.principal_id AND v.version = c.active_version
      WHERE c.id = ? AND c.principal_id = ? AND c.status = 'ACTIVE'
    `).get(credentialId, principalId) as {
      active_version: number; key_version: number; nonce: string; ciphertext: string; auth_tag: string;
    } | undefined;
    if (!row) throw new HarnessError('NOT_FOUND', 'model provider credential was not found', 404, false);
    return { activeVersion: row.active_version, secret: this.decryptVersion(principalId, credentialId, row.active_version, row) };
  }

  private decryptVersion(
    principalId: string,
    credentialId: string,
    version: number,
    stored: { key_version: number; nonce: string; ciphertext: string; auth_tag: string }
  ): string {
    const encrypted: EncryptedSecret = {
      keyVersion: stored.key_version,
      nonce: Buffer.from(stored.nonce, 'hex'),
      ciphertext: Buffer.from(stored.ciphertext, 'hex'),
      authTag: Buffer.from(stored.auth_tag, 'hex')
    };
    return this.keyring.decrypt(encrypted, {
      principalId,
      environmentId: 'model_provider_credential',
      name: credentialId,
      version
    });
  }
}

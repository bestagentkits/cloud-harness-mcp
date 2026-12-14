import {
  ApprovalFeedRunnerDataSchemas,
  ApprovalFeedRunnerRequestSchema,
  approvalKindOfId,
  type ApprovalDecision,
  type ApprovalFeedRunnerErrorCode,
  type ApprovalFeedRunnerRequest,
  type ApprovalFeedRunnerResponse,
  type ApprovalItem,
  type ApprovalItemState,
  type ApprovalKind,
  type ApprovalRememberConfirmation,
  type ApprovalRememberPreview,
  type RunnerPrincipalSelector
} from '@cloud-harness/contracts';
import { ApprovalFeedError, type FeedSource } from './feed-sources.js';

/**
 * Approve & Remember: previews the narrow policy rule an approval could become, and decides the approval
 * together with writing that rule. Absent until the policy service provides it; the feed then refuses
 * every remember request as REMEMBER_NOT_ALLOWED.
 */
export type ApprovalRememberPort = {
  preview(principalId: string, item: ApprovalItem): ApprovalRememberPreview;
  /** Writes the remembered change and decides the approval in one savepoint; revisionId is null for a recipe pin. */
  decide(principalId: string, item: ApprovalItem, digest: string, confirmation: ApprovalRememberConfirmation): { revisionId: string | null };
};

export type ApprovalFeedServiceOptions = {
  resolvePrincipal: (selector: RunnerPrincipalSelector) => string;
  sources: readonly FeedSource[];
  remember?: ApprovalRememberPort | undefined;
  now?: () => number;
};

type Position = { rank: number; createdAt: string; id: string };

/** Open items first, then newest first; the id breaks ties so the order (and every cursor) is stable. */
function position(item: ApprovalItem): Position {
  return { rank: item.state === 'PENDING' ? 0 : 1, createdAt: item.createdAt, id: item.approvalId };
}

function compare(a: Position, b: Position): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function encodeCursor(value: Position): string {
  return Buffer.from(JSON.stringify([value.rank, value.createdAt, value.id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): Position {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === 3 && (parsed[0] === 0 || parsed[0] === 1)
      && typeof parsed[1] === 'string' && parsed[1].length <= 64 && typeof parsed[2] === 'string' && parsed[2].length <= 200) {
      return { rank: parsed[0], createdAt: parsed[1], id: parsed[2] };
    }
  } catch {
    // Falls through to the refusal below.
  }
  throw new FeedInputError('the cursor is not one this feed issued');
}

class FeedInputError extends Error {}

const PASSTHROUGH_CODES = new Set<ApprovalFeedRunnerErrorCode>([
  'APPROVAL_NOT_FOUND', 'APPROVAL_EXPIRED', 'APPROVAL_STALE', 'APPROVAL_ALREADY_DECIDED', 'APPROVAL_NOT_DECIDABLE',
  'REMEMBER_NOT_ALLOWED', 'CONFLICT', 'CONFIRMATION_REQUIRED', 'FEATURE_DISABLED', 'UNAVAILABLE'
]);

/**
 * The typed refusal of a source's decider as a feed error code. An approval of another principal reads
 * as not found, and a feature switched off reads as FEATURE_DISABLED; anything else is not a refusal.
 */
function refusalOf(error: unknown): { code: ApprovalFeedRunnerErrorCode; message: string } | null {
  if (error instanceof ApprovalFeedError) return { code: error.code, message: error.message };
  if (error instanceof FeedInputError) return { code: 'INVALID_INPUT', message: error.message };
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : 'approval refused';
  if (code === 'APPROVAL_FORBIDDEN' || code === 'NOT_FOUND') return { code: 'APPROVAL_NOT_FOUND', message: 'approval not found' };
  if (code === 'FORBIDDEN') return { code: 'FEATURE_DISABLED', message };
  if (typeof code === 'string' && PASSTHROUGH_CODES.has(code as ApprovalFeedRunnerErrorCode)) return { code: code as ApprovalFeedRunnerErrorCode, message };
  return null;
}

/**
 * One principal-scoped feed over every decision that waits on the owner. Each source stays the source of
 * truth for its own state and compare-and-set decision; the feed only reads them at request time, merges
 * them into one order and dispatches a decision to the source the id belongs to. Nothing is mirrored, so
 * nothing can diverge.
 */
export class ApprovalFeedService {
  private readonly sources = new Map<ApprovalKind, FeedSource>();
  private readonly now: () => number;

  constructor(private readonly options: ApprovalFeedServiceOptions) {
    for (const source of options.sources) this.sources.set(source.kind, source);
    this.now = options.now ?? Date.now;
  }

  execute(request: unknown): ApprovalFeedRunnerResponse {
    const parsed = ApprovalFeedRunnerRequestSchema.safeParse(request);
    if (!parsed.success) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: (parsed.error.issues[0]?.message ?? 'invalid approvals request').slice(0, 500) } };
    }
    try {
      const data = this.dispatch(parsed.data);
      return { ok: true, data: ApprovalFeedRunnerDataSchemas[parsed.data.operation].parse(data) };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal) return { ok: false, error: { code: refusal.code, message: refusal.message.slice(0, 500) } };
      throw error;
    }
  }

  private dispatch(request: ApprovalFeedRunnerRequest): unknown {
    const principalId = this.options.resolvePrincipal(request.principal);
    switch (request.operation) {
      case 'approval_feed_list':
        return this.list(principalId, request.input);
      case 'approval_feed_get': {
        const item = this.require(principalId, request.input.approvalId);
        // The detail names argv tokens and paths, so only the owner's own Dashboard session reads it.
        const detail = request.principal.kind === 'owner' ? this.sourceOf(item.approvalId)?.detail?.(principalId, item.approvalId) : null;
        return detail ? { item, detail } : { item };
      }
      case 'approval_feed_decide':
        return this.decide(principalId, request.input.approvalId, request.input.decision, request.input.digest, request.input.remember);
      case 'approval_remember_preview':
        return this.preview(principalId, request.input.approvalId);
    }
  }

  list(principalId: string, input: { state?: ApprovalItemState | undefined; kind?: ApprovalKind | undefined; cursor?: string | undefined; limit: number }) {
    const after = input.cursor === undefined ? null : decodeCursor(input.cursor);
    const now = this.now();
    const items: ApprovalItem[] = [];
    for (const source of this.sources.values()) {
      if (input.kind !== undefined && source.kind !== input.kind) continue;
      for (const item of source.list(principalId, now)) {
        if (input.state !== undefined && item.state !== input.state) continue;
        if (after && compare(position(item), after) <= 0) continue;
        items.push(item);
      }
    }
    items.sort((a, b) => compare(position(a), position(b)));
    const page = items.slice(0, input.limit);
    const last = page.at(-1);
    return { items: page, nextCursor: items.length > input.limit && last ? encodeCursor(position(last)) : null };
  }

  /** One item of the principal; an unknown id and another principal's id are both APPROVAL_NOT_FOUND. */
  get(principalId: string, approvalId: string): ApprovalItem | null {
    const source = this.sourceOf(approvalId);
    return source ? source.get(principalId, approvalId, this.now()) : null;
  }

  private require(principalId: string, approvalId: string): ApprovalItem {
    const item = this.get(principalId, approvalId);
    if (!item) throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
    return item;
  }

  decide(principalId: string, approvalId: string, decision: ApprovalDecision, digest: string, remember?: ApprovalRememberConfirmation) {
    const item = this.require(principalId, approvalId);
    const source = this.sourceOf(approvalId)!;
    if (!source.decide) throw new ApprovalFeedError('APPROVAL_NOT_DECIDABLE', 'this item is acted on from its settings page');
    if (remember !== undefined) {
      if (decision !== 'approve') throw new ApprovalFeedError('REMEMBER_NOT_ALLOWED', 'only an approval can be remembered');
      if (!this.options.remember || !item.rememberable) throw new ApprovalFeedError('REMEMBER_NOT_ALLOWED', 'this approval cannot become a policy rule');
      const remembered = this.options.remember.decide(principalId, item, digest, remember);
      return { item: this.require(principalId, approvalId), rememberedRevisionId: remembered.revisionId };
    }
    return { item: source.decide(principalId, approvalId, decision, digest, this.now()), rememberedRevisionId: null };
  }

  preview(principalId: string, approvalId: string): ApprovalRememberPreview {
    const item = this.require(principalId, approvalId);
    if (!this.options.remember || !item.rememberable) throw new ApprovalFeedError('REMEMBER_NOT_ALLOWED', 'this approval cannot become a policy rule');
    return this.options.remember.preview(principalId, item);
  }

  private sourceOf(approvalId: string): FeedSource | undefined {
    const kind = approvalKindOfId(approvalId);
    return kind ? this.sources.get(kind) : undefined;
  }
}

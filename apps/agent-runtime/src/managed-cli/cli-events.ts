import type { SafeEvent, StartRecord, TurnErrorClassSchema, Usage } from '../protocol-schemas.js';
import type { z } from 'zod';

/** Token counts a CLI reported for its run so far; cost is derived from the start record's prices. */
export type CliTokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** What one line of a CLI's machine-readable event stream means for the run. */
export type CliTranslation =
  | { readonly kind: 'event'; readonly event: SafeEvent }
  /** Replaces the run's usage with the CLI's cumulative report. */
  | { readonly kind: 'usage'; readonly usage: CliTokenUsage }
  /** The CLI's own verdict on the run; its exit status is checked as well. */
  | { readonly kind: 'result'; readonly ok: boolean; readonly error?: string | undefined; readonly errorClass?: z.infer<typeof TurnErrorClassSchema> | undefined };

/**
 * Translates a CLI's JSON event stream into runner records. Unknown or malformed lines are dropped,
 * never forwarded, so a CLI release that adds events cannot leak unvalidated content. The CLI's own
 * tool calls are not projected here: every workspace tool call reaches the runner through the
 * harness tool bridge, which reports it.
 */
export interface CliEventTranslator {
  translate(line: unknown): CliTranslation[];
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)) : 0;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A bounded class for a CLI-reported failure, from its message only; the message itself stays in the runtime. */
export function classifyCliError(message: string): z.infer<typeof TurnErrorClassSchema> {
  // The gateway answers a spent budget with 429 and a model_*_budget_exhausted code, which
  // the CLI quotes; it is a budget stop, not a transient rate limit.
  if (/\b(?:budget_exceeded|model_(?:(?:input|output|cost)_)?budget_exhausted)\b/u.test(message)) return 'budget';
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid_gateway_lease|authentication/iu.test(message)) return 'auth';
  if (/\b429\b|rate.?limit|too many requests/iu.test(message)) return 'rate_limit';
  if (/budget|quota|limit_exceeded|insufficient/iu.test(message)) return 'budget';
  if (/context.{0,20}(length|window)|too long/iu.test(message)) return 'context_length';
  if (/timed? ?out|timeout/iu.test(message)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|network|connection|disconnect/iu.test(message)) return 'network';
  if (/\b5\d\d\b|server error|overloaded/iu.test(message)) return 'server';
  return 'other';
}

/**
 * Codex CLI `codex exec --json` (pinned range in apps/runner/managed-cli-runtimes.json): one JSON
 * object per line, `thread.started`, `turn.started`, `item.*` with typed items, `turn.completed`
 * with cumulative usage, `turn.failed` and `error`.
 */
export function codexEventTranslator(): CliEventTranslator {
  return {
    translate(line) {
      const record = object(line);
      switch (record?.type) {
        case 'thread.started':
          return [{ kind: 'event', event: { kind: 'lifecycle', phase: 'started' } }];
        case 'turn.started':
          return [{ kind: 'event', event: { kind: 'lifecycle', phase: 'turn_started' } }];
        case 'item.completed': {
          const item = object(record.item);
          const message = text(item?.text);
          if (item?.type === 'agent_message' && message) return [{ kind: 'event', event: { kind: 'text_delta', text: message } }];
          if (item?.type === 'error' && text(item.message)) return [{ kind: 'event', event: { kind: 'notice', message: 'the CLI reported a recoverable error' } }];
          return [];
        }
        case 'turn.completed': {
          const usage = object(record.usage);
          const cached = count(usage?.cached_input_tokens);
          return [
            // Codex counts cached input inside input_tokens; the runner counts it separately. Its
            // cache_write_input_tokens is left out: the Model Gateway's own accounting is what bills.
            { kind: 'usage', usage: { input: Math.max(0, count(usage?.input_tokens) - cached), output: count(usage?.output_tokens), cacheRead: cached, cacheWrite: 0 } },
            { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'stop' } },
            { kind: 'result', ok: true }
          ];
        }
        case 'turn.failed': {
          const message = text(object(record.error)?.message) ?? 'the CLI turn failed';
          const errorClass = classifyCliError(message);
          return [
            { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass } },
            { kind: 'result', ok: false, error: message, errorClass }
          ];
        }
        case 'error': {
          const message = text(record.message) ?? 'the CLI reported an error';
          return [{ kind: 'result', ok: false, error: message, errorClass: classifyCliError(message) }];
        }
        default:
          return [];
      }
    }
  };
}

/**
 * Claude Code's documented `rate_limit_event` (`SDKRateLimitEvent` in the Agent SDK TypeScript
 * reference, Claude Code 2.1.181 or later). Only `errorCode: "credits_required"` is documented as a
 * subscription whose included usage is exhausted; any other rejection cannot be told apart from a
 * short rate limit, so it is backoff. `allowed` and `allowed_warning` change nothing. `resetsAt` is
 * not read: its unit is not documented.
 */
function claudeCodeRateLimit(record: JsonObject): CliTranslation[] {
  const info = object(record.rate_limit_info);
  if (info?.status !== 'rejected') return [];
  const errorClass = info.errorCode === 'credits_required' ? 'quota_exhausted' : 'rate_limit';
  return [{ kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass } }];
}

/**
 * Claude Code `claude -p --output-format stream-json --verbose`: a `system`/`init` record, one
 * `assistant` record per model message with its content blocks and usage, `user` records carrying
 * tool results, `rate_limit_event` records, and a final `result` record with cumulative usage.
 * `rate_limit_event` is read only on a native subscription login: in API-key mode the Model Gateway
 * owns provider limits, and its records are dropped like any other unhandled line.
 */
export function claudeCodeEventTranslator(options: { readonly nativeLogin: boolean } = { nativeLogin: false }): CliEventTranslator {
  return {
    translate(line) {
      const record = object(line);
      switch (record?.type) {
        case 'rate_limit_event':
          return options.nativeLogin ? claudeCodeRateLimit(record) : [];
        case 'system':
          return record.subtype === 'init' ? [{ kind: 'event', event: { kind: 'lifecycle', phase: 'started' } }] : [];
        case 'assistant': {
          const message = object(record.message);
          const content = Array.isArray(message?.content) ? message.content : [];
          const out: CliTranslation[] = [{ kind: 'event', event: { kind: 'lifecycle', phase: 'turn_started' } }];
          for (const block of content) {
            const entry = object(block);
            const value = text(entry?.text);
            if (entry?.type === 'text' && value) out.push({ kind: 'event', event: { kind: 'text_delta', text: value } });
          }
          const stop = message?.stop_reason;
          out.push({ kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: stop === 'tool_use' ? 'toolUse' : stop === 'max_tokens' ? 'length' : stop === 'end_turn' ? 'stop' : 'unknown' } });
          return out;
        }
        case 'result': {
          const usage = object(record.usage);
          const out: CliTranslation[] = [{
            kind: 'usage',
            usage: {
              input: count(usage?.input_tokens),
              output: count(usage?.output_tokens),
              cacheRead: count(usage?.cache_read_input_tokens),
              cacheWrite: count(usage?.cache_creation_input_tokens)
            }
          }];
          if (record.subtype === 'success' && record.is_error !== true) {
            out.push({ kind: 'result', ok: true });
          } else {
            const message = text(record.result) ?? (typeof record.subtype === 'string' ? `the CLI run ended with ${record.subtype}` : 'the CLI run failed');
            out.push({ kind: 'result', ok: false, error: message, errorClass: classifyCliError(message) });
          }
          return out;
        }
        default:
          return [];
      }
    }
  };
}

/** Runner usage from CLI token counts, priced with the start record's per-million-token costs. */
export function usageFromCliTokens(tokens: CliTokenUsage, cost: StartRecord['model']['cost']): Usage {
  const priced = (tokens.input * cost.input + tokens.output * cost.output + tokens.cacheRead * cost.cacheRead + tokens.cacheWrite * cost.cacheWrite) / 1_000_000;
  const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return {
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
    total: Math.min(Number.MAX_SAFE_INTEGER, total),
    cost: Number.isFinite(priced) ? Math.min(1_000_000_000, Math.max(0, priced)) : 0
  };
}

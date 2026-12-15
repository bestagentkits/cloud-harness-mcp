import { createHash } from 'node:crypto';
import type { Message } from '@earendil-works/pi-ai';
import type { ConversationView, EntryRecord, InboxState, LiveState, ToolSlot, UsageState } from '@earendil-works/pi-durable';
import { PROXY_OPERATIONS, type DurableRedactor, type ProxyOperation, type SafeEvent, type Usage } from './protocol.js';

const OPERATIONS: ReadonlySet<string> = new Set(PROXY_OPERATIONS);
/** Kinds of the built-in conversation documents the view carries. */
const LIVE_DOC = 'pi.live';
const INBOX_DOC = 'pi.inbox';

function proxyOperation(name: string): ProxyOperation | undefined {
  return OPERATIONS.has(name) ? name as ProxyOperation : undefined;
}

function boundedEventId(value: unknown): string {
  const candidate = String(value ?? 'unknown');
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(candidate)) return candidate;
  return `id_${createHash('sha256').update(candidate).digest('hex').slice(0, 32)}`;
}

function assistantText(message: { readonly role?: unknown; readonly content?: unknown } | undefined): string | undefined {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return undefined;
  return (message.content as Array<{ type?: unknown; text?: unknown }>)
    .flatMap((block) => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('');
}

function liveState(view: ConversationView): LiveState {
  return (view.docs[LIVE_DOC] ?? {}) as LiveState;
}

function queueCounts(view: ConversationView): { steering: number; followUp: number } {
  const items = ((view.docs[INBOX_DOC] ?? { items: [] }) as InboxState).items ?? [];
  return {
    steering: items.filter((item) => item.mode === 'steer').length,
    followUp: items.filter((item) => item.mode === 'followUp').length
  };
}

/**
 * How many leading appended entries belong to the turn that just ended. The run task changes only
 * after a turn's tool round, so that round's results are appended under their tool tasks while the
 * old run task still runs, and the next turn's answer is appended under the new run task, together
 * with that answer's own tool round. The new turn therefore begins at the first entry the new run
 * task wrote; when it has written none, every appended entry closes the previous turn.
 */
function closingEntries(entries: readonly EntryRecord[], runTask: number): number {
  const index = entries.findIndex((entry) => entry.byTaskId === runTask);
  return index === -1 ? entries.length : index;
}

/** What the projector has already reported of one tool call. */
interface ToolProgress {
  readonly name: ProxyOperation;
  output: string;
  ended: boolean;
}

/**
 * What one view revision projected to: caller-safe events, and, when a turn or the run ended, how
 * many of them come before the usage record. The usage of an ended turn goes right after its
 * `turn_ended`, before the next `turn_started` or `settled`, so a reader that charges usage to the
 * model call that just ended (the trace recorder) sees it before the next call opens.
 */
export interface ViewProjection {
  readonly events: SafeEvent[];
  readonly usageAfter: number | undefined;
}

/**
 * Projects revisions of the root conversation's view (`Conversation.watch()`) onto the caller-safe
 * event vocabulary, by comparing each revision with the last one it saw. Revisions committed while
 * the listener runs arrive folded, so the projector reads what changed rather than relying on every
 * step being shown: a run that started and ended between two revisions still reports its start, a
 * tool call that ran entirely between two revisions still reports its start and end from its result
 * entry, and an answer that was never shown streaming arrives whole when its entry is appended.
 *
 * The first revision is a baseline: what a continued session already holds is history, not news.
 * Text is redacted and bounded; tools outside the proxy allowlist are never reported.
 */
export class DurableViewProjector {
  readonly #redactor: DurableRedactor;
  readonly #maxEventBytes: number;
  #initialized = false;
  #lastEntry = -1;
  #runTask: number | undefined;
  #streamed = '';
  #tools = new Map<string, ToolProgress>();
  #queue = { steering: 0, followUp: 0 };
  #retryAt: number | undefined;

  constructor(redactor: DurableRedactor, maxEventBytes: number) {
    this.#redactor = redactor;
    this.#maxEventBytes = maxEventBytes;
  }

  project(view: ConversationView): ViewProjection {
    const live = liveState(view);
    if (!this.#initialized) {
      this.#initialized = true;
      this.#lastEntry = view.entries.at(-1)?.id ?? -1;
      this.#runTask = live.run?.taskId;
      this.#queue = queueCounts(view);
      this.#retryAt = live.generation?.retry?.at;
      for (const slot of live.tools ?? []) this.#trackSlot(slot, []);
      this.#streamed = assistantText(live.generation?.message as Message | undefined) ?? '';
      return { events: [], usageAfter: undefined };
    }
    const events: SafeEvent[] = [];
    const appended = view.entries.filter((entry) => entry.id > this.#lastEntry);
    if (appended.length > 0) this.#lastEntry = appended.at(-1)!.id;
    const running = live.run?.taskId;
    const listed = new Set((live.tools ?? []).map((slot) => slot.callId));
    const answered = appended.some((entry) => entry.model?.some((message) => message.role === 'assistant'));
    let usageAfter: number | undefined;
    if (this.#runTask === undefined && (running !== undefined || answered)) {
      events.push({ kind: 'lifecycle', phase: 'started' }, { kind: 'lifecycle', phase: 'turn_started' });
    } else if (this.#runTask !== undefined && running !== undefined && running !== this.#runTask) {
      // A folded revision can carry the end of the previous turn: its answer, its tool round's result
      // entries, and calls that left the round without one. They close inside the turn that ran them.
      const split = closingEntries(appended, running);
      for (const entry of appended.slice(0, split)) events.push(...this.#entry(entry));
      this.#endUnlisted(listed, events);
      events.push({ kind: 'lifecycle', phase: 'turn_ended' });
      usageAfter = events.length;
      events.push({ kind: 'lifecycle', phase: 'turn_started' });
      appended.splice(0, split);
    }
    for (const entry of appended) events.push(...this.#entry(entry));
    for (const slot of live.tools ?? []) this.#trackSlot(slot, events);
    // A call whose slot left the round without a result (an aborted run) still ends for the caller.
    this.#endUnlisted(listed, events);
    events.push(...this.#partial(live.generation?.message as Message | undefined));
    const retry = live.generation?.retry;
    if (retry && retry.at !== this.#retryAt) events.push({ kind: 'notice', message: this.#redactor.text(retry.error, this.#maxEventBytes) });
    this.#retryAt = retry?.at;
    const queue = queueCounts(view);
    if (queue.steering !== this.#queue.steering || queue.followUp !== this.#queue.followUp) events.push({ kind: 'queue', ...queue });
    this.#queue = queue;
    if ((this.#runTask !== undefined || events.some((event) => event.kind === 'lifecycle' && event.phase === 'started')) && running === undefined) {
      events.push({ kind: 'lifecycle', phase: 'turn_ended' });
      usageAfter = events.length;
      events.push({ kind: 'lifecycle', phase: 'settled' });
    }
    this.#runTask = running;
    return { events, usageAfter };
  }

  /** Ends every reported call whose slot is no longer in the round. */
  #endUnlisted(listed: ReadonlySet<string>, events: SafeEvent[]): void {
    for (const [callId, progress] of this.#tools) {
      if (listed.has(callId)) continue;
      if (!progress.ended) events.push({ kind: 'tool', phase: 'ended', toolCallId: boundedEventId(callId), name: progress.name });
      this.#tools.delete(callId);
    }
  }

  /** An appended entry: an answer's text not streamed yet, and the end of the tool call a result settles. */
  #entry(entry: EntryRecord): SafeEvent[] {
    const events: SafeEvent[] = [];
    for (const message of entry.model ?? []) {
      if (message.role === 'assistant') {
        events.push(...this.#catchUp(assistantText(message)));
        this.#streamed = '';
      } else if (message.role === 'toolResult') {
        const name = proxyOperation(message.toolName);
        if (!name) continue;
        let progress = this.#tools.get(message.toolCallId);
        if (!progress) {
          progress = { name, output: '', ended: false };
          this.#tools.set(message.toolCallId, progress);
          events.push({ kind: 'tool', phase: 'started', toolCallId: boundedEventId(message.toolCallId), name });
        }
        if (!progress.ended) {
          progress.ended = true;
          events.push({ kind: 'tool', phase: 'ended', toolCallId: boundedEventId(message.toolCallId), name, isError: message.isError });
        }
      }
    }
    return events;
  }

  /** A slot of the current tool round: its start, and running output not reported yet. */
  #trackSlot(slot: ToolSlot, events: SafeEvent[]): void {
    const name = proxyOperation(slot.name);
    if (!name) return;
    let progress = this.#tools.get(slot.callId);
    if (!progress) {
      progress = { name, output: '', ended: false };
      this.#tools.set(slot.callId, progress);
      events.push({ kind: 'tool', phase: 'started', toolCallId: boundedEventId(slot.callId), name });
    }
    const output = slot.output ?? '';
    if (!progress.ended && output !== progress.output && output.length > 0) {
      const text = output.startsWith(progress.output) ? output.slice(progress.output.length) : output;
      events.push({ kind: 'tool', phase: 'updated', toolCallId: boundedEventId(slot.callId), name, text: this.#redactor.text(text, this.#maxEventBytes) });
    }
    progress.output = output;
    if (slot.status === 'done' && !progress.ended && slot.entry === undefined) {
      // Done without a result entry: the tool task faulted or was orphaned.
      progress.ended = true;
      events.push({ kind: 'tool', phase: 'ended', toolCallId: boundedEventId(slot.callId), name });
    }
  }

  /** The streamed part of the answer being generated. A partial that does not extend what was sent is a new attempt. */
  #partial(message: Message | undefined): SafeEvent[] {
    const text = assistantText(message);
    if (text === undefined) return [];
    if (!text.startsWith(this.#streamed)) this.#streamed = '';
    return this.#catchUp(text);
  }

  #catchUp(text: string | undefined): SafeEvent[] {
    if (!text || !text.startsWith(this.#streamed) || text.length === this.#streamed.length) return [];
    const missing = text.slice(this.#streamed.length);
    this.#streamed = text;
    return [{ kind: 'text_delta', text: this.#redactor.text(missing, this.#maxEventBytes) }];
  }
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value))) : 0;
}

/** Sums every model and tool usage bucket of the session into the wire usage shape. */
export function usageFromState(state: UsageState): Usage {
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
  for (const usage of [...Object.values(state.models), ...Object.values(state.tools)]) {
    total.input += safeCount(usage.input);
    total.output += safeCount(usage.output);
    total.cacheRead += safeCount(usage.cacheRead);
    total.cacheWrite += safeCount(usage.cacheWrite);
    total.total += safeCount(usage.totalTokens);
    const cost = usage.cost.total;
    if (Number.isFinite(cost) && cost > 0) total.cost += cost;
  }
  return total;
}

/** The usage of this run alone: the session total minus what the session held when the run opened it. */
export function usageSince(current: Usage, baseline: Usage): Usage {
  const own = (value: number, base: number) => safeCount(value - base);
  const cost = current.cost - baseline.cost;
  return {
    input: own(current.input, baseline.input),
    output: own(current.output, baseline.output),
    cacheRead: own(current.cacheRead, baseline.cacheRead),
    cacheWrite: own(current.cacheWrite, baseline.cacheWrite),
    total: own(current.total, baseline.total),
    cost: Number.isFinite(cost) ? Math.min(1_000_000_000, Math.max(0, cost)) : 0
  };
}

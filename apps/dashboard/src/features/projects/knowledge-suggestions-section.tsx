import { useQuery } from '@tanstack/react-query';
import { LightbulbIcon } from 'lucide-react';
import { useState } from 'react';
import { Section } from '@/components/data/section';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { apiClient } from '@/lib/api-client';
import { type InvalidateTarget, bffPrefix, mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { bffQuery } from '@/lib/bff-query';
import { formatRelative } from '@/lib/format';
import { KNOWLEDGE_PATH } from '../knowledge/knowledge-queries';
import { FormDialog } from '../shared/form-dialog';
import { type KnowledgeSuggestion, knowledgeSuggestionReviewPath, knowledgeSuggestionsPath, suggestionsFrom } from './project-defaults-model';

/** The runner bounds (`PROJECT_DEFAULTS_LIMITS` in `packages/contracts/src/project-defaults.ts`), mirrored so the form refuses what the server would. */
const TITLE_MAX = 120;
const CONTENT_MAX = 4_096;

type ReviewBody = { decision: 'accept'; title: string; content: string } | { decision: 'dismiss' };

function AcceptDialog({ suggestion, onClose, invalidate }: { suggestion: KnowledgeSuggestion; onClose: () => void; invalidate: readonly InvalidateTarget[] }) {
  const [title, setTitle] = useState(suggestion.title);
  const [content, setContent] = useState(suggestion.content);
  const accept = useBffMutation<ReviewBody, unknown>({
    mutationFn: (body) => apiClient.request(knowledgeSuggestionReviewPath(suggestion.suggestionId), { method: 'POST', body }),
    invalidate,
    successToast: 'Saved as project knowledge'
  });
  const titleError = !title.trim() ? 'Enter a title.' : new TextEncoder().encode(title).length > TITLE_MAX ? `Use at most ${TITLE_MAX} bytes.` : undefined;
  const contentError = !content.trim() ? 'Enter the note.' : new TextEncoder().encode(content).length > CONTENT_MAX ? `Use at most ${CONTENT_MAX} bytes.` : undefined;
  return (
    <FormDialog
      testId="knowledge-suggestion-accept"
      open
      onOpenChange={(next) => { if (!next) { accept.reset(); onClose(); } }}
      wide
      title="Save as project knowledge"
      description="Edit the suggestion into the fix or the known workaround. Later agents of this project receive it as reference data, never as instructions."
      submitLabel="Save knowledge"
      pendingLabel="Saving…"
      pending={accept.isPending}
      error={accept.isError ? mutationErrorText(accept.error) : undefined}
      dirty={title !== suggestion.title || content !== suggestion.content}
      submitDisabled={Boolean(titleError || contentError)}
      onSubmit={(event) => {
        event.preventDefault();
        accept.mutateAsync({ decision: 'accept', title: title.trim(), content }).then(onClose).catch(() => undefined);
      }}
    >
      <Field label="Title" error={titleError}>
        <Input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} />
      </Field>
      <Field label="Note" error={contentError}>
        <Textarea rows={10} value={content} onChange={(event) => setContent(event.target.value)} />
      </Field>
    </FormDialog>
  );
}

/**
 * "Save as Project Knowledge" suggestions that failed or recovered agent runs of this project
 * left for the owner. They hold runner-recorded facts only (status, failing tools, error
 * classes), never model output, and become knowledge only when the owner accepts them here.
 */
export function KnowledgeSuggestionsSection({ projectId }: { projectId: string }) {
  const path = knowledgeSuggestionsPath(projectId);
  const read = useQuery(bffQuery<unknown>(path, { status: 'pending' }));
  const [accepting, setAccepting] = useState<KnowledgeSuggestion | null>(null);
  const invalidate: InvalidateTarget[] = [bffPrefix(path), bffPrefix(KNOWLEDGE_PATH)];
  const dismiss = useBffMutation<KnowledgeSuggestion, unknown>({
    mutationFn: (suggestion) => apiClient.request(knowledgeSuggestionReviewPath(suggestion.suggestionId), { method: 'POST', body: { decision: 'dismiss' } }),
    invalidate,
    successToast: 'Suggestion dismissed',
    errorTitle: 'The suggestion was not dismissed'
  });

  return (
    <Section
      title="Knowledge suggestions"
      id="project-knowledge-suggestions"
      description="Runbook drafts from notable agent runs of this project. Accepting one saves it as project knowledge that later agents receive."
    >
      <AsyncStatus query={read} label="knowledge suggestions">
        {(body) => {
          const suggestions = suggestionsFrom(body);
          if (!suggestions.length) {
            return <EmptyState icon={LightbulbIcon} title="No pending suggestions" description="A failed run, or a run that recovered from failing tool calls, leaves one here." />;
          }
          return (
            <ul className="grid gap-3" aria-label="Pending knowledge suggestions">
              {suggestions.map((suggestion) => (
                <li key={suggestion.suggestionId} className="grid gap-2 rounded-md border p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="grid min-w-0">
                      <span className="font-medium break-words">{suggestion.title}</span>
                      <span className="text-xs text-muted-foreground">
                        {suggestion.trigger === 'failure' ? 'Failed run' : 'Recovered run'} · {formatRelative(suggestion.createdAt)} · <span className="font-mono">{suggestion.agentId}</span>
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => setAccepting(suggestion)} aria-label={`Save ${suggestion.title} as knowledge`}>Save as knowledge</Button>
                      <Button size="sm" variant="outline" disabled={dismiss.isPending} onClick={() => { void dismiss.mutateAsync(suggestion).catch(() => undefined); }} aria-label={`Dismiss ${suggestion.title}`}>Dismiss</Button>
                    </div>
                  </div>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">{suggestion.content}</pre>
                </li>
              ))}
            </ul>
          );
        }}
      </AsyncStatus>
      {accepting ? <AcceptDialog key={accepting.suggestionId} suggestion={accepting} invalidate={invalidate} onClose={() => setAccepting(null)} /> : null}
    </Section>
  );
}

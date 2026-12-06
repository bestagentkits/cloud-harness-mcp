import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Section } from '@/components/data/section';
import { ErrorState } from '@/components/feedback/error-state';
import { PageSkeleton } from '@/components/feedback/page-skeleton';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { type BadgeTone, StatusBadge } from '@/features/shared/status-badge';
import { apiClient } from '@/lib/api-client';
import { mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { type BffEnvelope, bffQuery } from '@/lib/bff-query';
import { arr, formatDateTime, rec, text } from '@/lib/format';
import { PolicyTable, Row } from './policy-views';

export const RECIPES_PATH = '/agent-policies/recipes';

/** What the owner reviews before approving: the script with its hooks, or the Makefile rules, and the commit. */
type Review = { scripts: Array<{ name: string; command: string }>; npmrc: boolean; makeRule: string; truncated: boolean };
type Pin = { argv: string[]; source: string; manifestDigest: string; at: string; commit: string; review: Review | null };
export type TaskRecipe = { repository: string; name: string; state: string; detected: Pin | null; approved: Pin | null };

const STATE: Record<string, { label: string; tone: BadgeTone }> = {
  approved: { label: 'Approved', tone: 'success' },
  changed: { label: 'Changed since approval', tone: 'warning' },
  suggested: { label: 'Suggested', tone: 'neutral' },
  missing: { label: 'No longer defined', tone: 'danger' }
};

function review(value: unknown): Review | null {
  if (value === null || typeof value !== 'object') return null;
  const entry = rec(value);
  const scripts = arr<unknown>(entry.scripts).flatMap((script) => {
    const item = rec(script);
    return text(item.name) ? [{ name: text(item.name), command: text(item.command) }] : [];
  });
  return { scripts, npmrc: entry.npmrc === true, makeRule: text(entry.makeRule), truncated: entry.truncated === true };
}

function pin(value: unknown, at: 'detectedAt' | 'approvedAt'): Pin | null {
  if (value === null || typeof value !== 'object') return null;
  const entry = rec(value);
  return {
    argv: arr<unknown>(entry.argv).map(String), source: text(entry.source), manifestDigest: text(entry.manifestDigest), at: text(entry[at]),
    commit: text(entry.commit), review: review(entry.review)
  };
}

/** The pinned material in the approval dialog, so the owner approves content rather than a digest. */
function ReviewDetails({ value }: { value: Pin }) {
  const material = value.review;
  return (
    <div className="grid gap-2 text-sm" data-testid="task-recipe-review">
      <p className="text-muted-foreground">
        {value.commit
          ? <>Detected at commit <code className="font-mono text-xs break-all">{value.commit}</code> in the workspace clone. That commit may have been made by an agent, not pushed by you.</>
          : 'The detection commit was not recorded.'}
      </p>
      {material?.scripts.length ? (
        <dl className="grid gap-1">
          {material.scripts.map((script) => (
            <div key={script.name} className="grid gap-0.5">
              <dt className="font-mono text-xs">{script.name}</dt>
              <dd><pre className="max-h-40 overflow-auto rounded-md bg-muted px-2 py-1 font-mono text-xs whitespace-pre-wrap break-all">{script.command}</pre></dd>
            </div>
          ))}
        </dl>
      ) : null}
      {material?.makeRule ? <pre className="max-h-40 overflow-auto rounded-md bg-muted px-2 py-1 font-mono text-xs whitespace-pre-wrap break-all">{material.makeRule}</pre> : null}
      {material?.npmrc ? <p className="text-muted-foreground">The repository's .npmrc is pinned with the scripts. It sets no key that changes how scripts start (such as script-shell or node-options); one that does offers no recipe.</p> : null}
      {material?.truncated ? <p className="text-muted-foreground">Long text is cut here; the approval still pins all of it.</p> : null}
      {!material ? <p className="text-muted-foreground">No script text was recorded for this detection; list the recipes again to see it.</p> : null}
      <p className="text-muted-foreground">The approval does not cover files these commands call, such as test scripts or configuration.</p>
    </div>
  );
}

/** The runner's recipe views; anything malformed is dropped rather than shown with guessed fields. */
export function readTaskRecipes(body: unknown): { recipes: TaskRecipe[]; truncated: boolean } {
  const data = rec((body as BffEnvelope<unknown> | undefined)?.data);
  const recipes = arr<unknown>(data.recipes).flatMap((value) => {
    const entry = rec(value);
    const repository = text(entry.repository);
    const name = text(entry.name);
    if (!repository || !name || !STATE[text(entry.state)]) return [];
    return [{ repository, name, state: text(entry.state), detected: pin(entry.detected, 'detectedAt'), approved: pin(entry.approved, 'approvedAt') }];
  });
  return { recipes, truncated: data.truncated === true };
}

const shortDigest = (digest: string) => digest.slice(0, 12);

function PinCell({ value }: { value: Pin | null }) {
  if (!value) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="grid gap-0.5">
      <code className="font-mono text-xs break-all">{value.argv.join(' ')}</code>
      <span className="text-xs text-muted-foreground">{value.source} · <span className="font-mono" title={value.manifestDigest}>{shortDigest(value.manifestDigest)}</span>{value.at ? ` · ${formatDateTime(value.at)}` : ''}</span>
    </span>
  );
}

type Pending = { kind: 'approve' | 'revoke'; recipe: TaskRecipe };

/**
 * Project recipes detected from repository manifests. A detected recipe is only a suggestion: the
 * owner approves its exact argv and manifest digest here, and an agent's or MCP caller's recipe runs
 * without a further approval only while the manifest still matches. Approving is never available over MCP.
 */
export function TaskRecipesPanel() {
  const read = useQuery(bffQuery<unknown>(RECIPES_PATH));
  const [pending, setPending] = useState<Pending | null>(null);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const write = useBffMutation<{ path: string; body: Record<string, unknown> }>({
    mutationFn: ({ path, body }) => apiClient.request(path, { method: 'POST', body }),
    invalidate: [RECIPES_PATH]
  });
  const { recipes, truncated } = readTaskRecipes(read.data);

  function ask(next: Pending) {
    setMessage(null);
    setPending(next);
    setOpen(true);
  }

  async function confirm(current: Pending) {
    const { recipe } = current;
    if (current.kind === 'approve') {
      if (!recipe.detected) return;
      await write.mutateAsync({
        path: `${RECIPES_PATH}/approve`,
        body: { repository: recipe.repository, name: recipe.name, argv: recipe.detected.argv, manifestDigest: recipe.detected.manifestDigest }
      });
      setMessage({ text: `Approved ${recipe.name} for ${recipe.repository}.`, tone: 'info' });
    } else {
      await write.mutateAsync({ path: `${RECIPES_PATH}/revoke`, body: { repository: recipe.repository, name: recipe.name } });
      setMessage({ text: `Revoked the ${recipe.name} approval for ${recipe.repository}.`, tone: 'info' });
    }
  }

  return (
    <Section
      id="task-recipes"
      title="Task recipes"
      description="Recipes (test, lint, typecheck, build) detected from package.json scripts and the Makefile when an agent or task_recipe lists or runs them. Approve a recipe to let it run without a further approval while its manifest stays the same; any change to the scripts, .npmrc or Makefile needs a new approval."
    >
      {read.isPending ? <PageSkeleton label="Loading task recipes" /> : read.isError ? <ErrorState error={read.error} onRetry={() => read.refetch()} /> : recipes.length ? (
        <div className="grid gap-2">
          {truncated ? <p className="text-sm text-muted-foreground">Showing the first {recipes.length} recipes.</p> : null}
          <PolicyTable caption="Task recipes" head={['Recipe', 'Repository', 'State', 'Detected', 'Approved', '']} testId="task-recipes-table">
            {recipes.map((recipe) => {
              const state = STATE[recipe.state] ?? STATE.suggested!;
              const approvable = recipe.detected !== null && recipe.state !== 'approved';
              return (
                <Row key={`${recipe.repository}:${recipe.name}`} name={recipe.name} cells={[
                  <span className="font-mono text-xs break-all">{recipe.repository}</span>,
                  <StatusBadge tone={state.tone}>{state.label}</StatusBadge>,
                  <PinCell value={recipe.detected} />,
                  <PinCell value={recipe.approved} />,
                  <span className="flex flex-wrap justify-end gap-2">
                    {approvable ? <Button size="sm" variant="outline" onClick={() => ask({ kind: 'approve', recipe })}>Approve {recipe.name}</Button> : null}
                    {recipe.approved ? <Button size="sm" variant="outline" onClick={() => ask({ kind: 'revoke', recipe })}>Revoke {recipe.name}</Button> : null}
                  </span>
                ]} />
              );
            })}
          </PolicyTable>
        </div>
      ) : <p className="text-sm text-muted-foreground">No recipes detected yet. They appear after task_recipe lists them or an agent runs one.</p>}
      <p role="status" aria-live="polite" data-testid="task-recipes-status" className={message?.tone === 'error' ? 'min-h-5 text-sm text-destructive' : 'min-h-5 text-sm text-muted-foreground'}>{message?.text ?? ''}</p>
      {pending ? (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={pending.kind === 'approve' ? `Approve the ${pending.recipe.name} recipe?` : `Revoke the ${pending.recipe.name} approval?`}
          description={pending.kind === 'approve'
            ? `Agents working on ${pending.recipe.repository} may then run this command without asking, until its manifest changes. It runs the committed content below.`
            : 'The recipe then needs approval again before it runs.'}
          target={pending.kind === 'approve' && pending.recipe.detected
            ? `${pending.recipe.detected.argv.join(' ')} (${pending.recipe.detected.source}, manifest ${pending.recipe.detected.manifestDigest})`
            : `${pending.recipe.repository} ${pending.recipe.name}`}
          details={pending.kind === 'approve' && pending.recipe.detected ? <ReviewDetails value={pending.recipe.detected} /> : undefined}
          confirmLabel={pending.kind === 'approve' ? 'Approve recipe' : 'Revoke approval'}
          pendingLabel={pending.kind === 'approve' ? 'Approving…' : 'Revoking…'}
          destructive={pending.kind === 'approve'}
          onConfirm={() => confirm(pending)}
          onError={(error) => setMessage({ text: mutationErrorText(error), tone: 'error' })}
        />
      ) : null}
    </Section>
  );
}

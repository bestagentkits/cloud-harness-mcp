import { useQuery } from '@tanstack/react-query';
import { RocketIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { Section } from '@/components/data/section';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ConflictError, apiClient } from '@/lib/api-client';
import { mutationErrorText } from '@/lib/bff-mutation';
import { bffKey, bffQuery } from '@/lib/bff-query';
import { formatDateTime } from '@/lib/format';
import { FormDialog } from '../shared/form-dialog';
import {
  DEFAULTS_TEMPLATE, defaultsBody, defaultsFrom, draftText, parseDefaultsDraft, pinNeedsConfirmation,
  type ProjectDefaultsRecord, projectDefaultsPath, recipeSummary, repositorySummary
} from './project-defaults-model';
import { ProjectRecipesPicker } from './project-recipes-picker';
import { displayName, type Environment } from './project-model';
import { useFencedMutation } from './use-fenced-mutation';

const MAX_EDITOR_CHARACTERS = 64_000;

function DefaultsEditor({ record, environments, open, onOpenChange }: {
  record: ProjectDefaultsRecord;
  environments: Environment[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const initial = draftText(record.defaults);
  const [text, setText] = useState(initial || DEFAULTS_TEMPLATE);
  const [confirmed, setConfirmed] = useState(false);
  const [parseError, setParseError] = useState<string | undefined>(undefined);
  const confirmId = useId();
  const path = projectDefaultsPath(record.projectId);
  const draft = parseDefaultsDraft(text);
  const needsConfirmation = draft.ok && pinNeedsConfirmation(record, draft.defaults);
  const pinned = draft.ok ? environments.find((environment) => environment.id === draft.defaults?.environmentId) : undefined;
  const save = useFencedMutation<ReturnType<typeof defaultsBody>, unknown>({
    mutationFn: (body) => apiClient.request(path, { method: 'PUT', body }),
    invalidate: [bffKey(path)],
    refresh: [bffKey(path)],
    successToast: 'Project defaults saved'
  });

  function changeOpen(next: boolean) {
    if (!next) { save.reset(); setParseError(undefined); }
    onOpenChange(next);
  }

  return (
    <FormDialog
      testId="project-defaults-dialog"
      open={open}
      onOpenChange={changeOpen}
      wide
      title="Edit project defaults"
      description={<>Launch defaults for <code>workspace_open</code> and <code>agent_spawn</code> called with this project. A call may only narrow them. Leave the editor empty to clear every default.</>}
      submitLabel="Save defaults"
      pendingLabel="Saving…"
      pending={save.isPending}
      error={parseError ?? (save.isError ? mutationErrorText(save.error) : undefined)}
      dirty={text !== (initial || DEFAULTS_TEMPLATE)}
      submitDisabled={needsConfirmation && !confirmed}
      onSubmit={(event) => {
        event.preventDefault();
        if (!draft.ok) { setParseError(draft.error); return; }
        setParseError(undefined);
        save.mutateAsync(defaultsBody(record, draft.defaults, confirmed))
          .then(() => changeOpen(false))
          .catch((error: unknown) => { if (error instanceof ConflictError) setConfirmed(false); });
      }}
    >
      <Field label="Defaults (JSON)" description="Fields: repositoryUrl and ref, or repositories with primaryRepositoryAlias; environmentId; networkProfile; skillSets; toolkits; preset; profileId; ship; recipes; knowledge.">
        <Textarea
          rows={16}
          spellCheck={false}
          className="font-mono text-xs"
          maxLength={MAX_EDITOR_CHARACTERS}
          value={text}
          onChange={(event) => { setText(event.target.value); setParseError(undefined); }}
        />
      </Field>
      <ProjectRecipesPicker open={open} draft={draft} onChange={(next) => { setText(JSON.stringify(next, null, 2)); setParseError(undefined); }} />
      {needsConfirmation ? (
        <div className="grid gap-2 rounded-md border border-warning/50 bg-warning/10 p-3" data-testid="environment-pin-confirmation">
          <p className="text-sm">
            Pinning {pinned ? <strong>{displayName(pinned)}</strong> : 'this environment'} injects its secrets into every workspace opened from this project, including workspaces an agent opens with <code>agent_spawn</code>.
          </p>
          <div className="flex items-center gap-2">
            <Checkbox id={confirmId} checked={confirmed} onCheckedChange={(checked) => setConfirmed(checked === true)} />
            <Label htmlFor={confirmId} className="font-normal">I authorize injecting this environment into project workspaces</Label>
          </div>
        </div>
      ) : null}
    </FormDialog>
  );
}

/**
 * The owner-set launch defaults of a project. Saving is fenced on the generation read here, and
 * pinning or changing the environment asks for an explicit authorization first, which the runner
 * records with the audit event. The runner validates the document and refuses what it rejects.
 */
export function ProjectDefaultsSection({ projectId, environments }: { projectId: string; environments: Environment[] }) {
  const read = useQuery(bffQuery<unknown>(projectDefaultsPath(projectId)));
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const record = read.isSuccess ? defaultsFrom(read.data, projectId) : undefined;

  return (
    <Section
      title="Launch defaults"
      id="project-defaults"
      description={<>One call — <code>workspace_open</code> or <code>agent_spawn</code> with this project's ID — opens a workspace from these defaults. Per-call fields may only narrow them.</>}
      actions={record ? <Button size="sm" variant="outline" onClick={() => { setEditorKey((key) => key + 1); setEditorOpen(true); }}><RocketIcon aria-hidden="true" />Edit defaults</Button> : null}
    >
      <AsyncStatus query={read} label="project defaults">
        {() => {
          if (!record) return null;
          const defaults = record.defaults;
          if (!defaults) {
            return <EmptyState icon={RocketIcon} title="No launch defaults" description="Set repositories, an environment, a preset and knowledge settings so one call can launch work in this project." />;
          }
          const environment = environments.find((candidate) => candidate.id === defaults.environmentId);
          const repositories = repositorySummary(defaults);
          const recipes = recipeSummary(defaults);
          return (
            <DetailList
              items={[
                { label: 'Repositories', value: repositories.length ? <ul className="grid gap-0.5 break-all">{repositories.map((line) => <li key={line}>{line}</li>)}</ul> : 'From each call' },
                { label: 'Environment', value: defaults.environmentId ? `${environment ? displayName(environment) : defaults.environmentId}${record.environmentConfirmedAt ? ` (authorized ${formatDateTime(record.environmentConfirmedAt)})` : ' (authorization missing)'}` : 'None' },
                { label: 'Network', value: defaults.networkProfile ?? 'Instance default' },
                { label: 'Preset', value: defaults.preset ?? 'None (owner policy)' },
                { label: 'Model profile', value: defaults.profileId ?? 'Instance default' },
                { label: 'Skill sets', value: defaults.skillSets?.length ? defaults.skillSets.map((entry) => `${entry.skillSetId} (generation ${entry.expectedGeneration})`).join(', ') : 'None' },
                { label: 'Toolkits', value: defaults.toolkits?.length ? `${defaults.toolkits.length} pinned` : 'None' },
                { label: 'Ship recipe', value: defaults.ship?.verifyCommand ? `${defaults.ship.verifyCommand} → ${defaults.ship.baseBranch ?? 'default branch'}` : 'None' },
                { label: 'Task recipes', value: recipes.length ? <ul className="grid gap-0.5 break-all">{recipes.map((line) => <li key={line}>{line}</li>)}</ul> : 'None listed (your approvals decide)' },
                { label: 'Knowledge', value: defaults.knowledge?.inject === false ? 'Not injected' : `Injected, up to ${defaults.knowledge?.maxBytes ?? 8192} bytes${defaults.knowledge?.suggestAfterRuns === false ? '' : '; suggestions after notable runs'}` },
                { label: 'Generation', value: record.generation }
              ]}
            />
          );
        }}
      </AsyncStatus>
      {record ? <DefaultsEditor key={editorKey} record={record} environments={environments} open={editorOpen} onOpenChange={setEditorOpen} /> : null}
    </Section>
  );
}

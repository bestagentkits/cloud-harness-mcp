import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionButton } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { NativeSelect } from '@/components/ui/select';
import { toast } from '@/components/ui/toast-store';
import { bffPrefix } from '@/lib/bff-mutation';
import { reportActionError } from '../shared/report-error';
import { StatusBadge } from '../shared/status-badge';
import { DEFAULT_PROFILE_READ, MODELS_READS, modelsApi } from './models-api';
import type { ModelProfile } from './models-types';

const NONE = '';

/**
 * The default model profile: what a subagent spawn runs on when the caller names no profile. Only an
 * active saved profile can be chosen; without a default such a spawn is refused, never routed
 * elsewhere. A read failure shows "unavailable" and offers no change.
 */
export function DefaultProfilePanel({ profiles }: { profiles: ModelProfile[] }) {
  const queryClient = useQueryClient();
  const current = useQuery({ queryKey: ['bff', DEFAULT_PROFILE_READ, {}], queryFn: () => modelsApi.defaultProfile(), retry: false });
  // Only the operator's unsaved choice is local; otherwise the select follows the saved value.
  const [draft, setDraft] = useState<string | null>(null);
  const savedId = current.data?.profileId ?? NONE;
  const selected = draft ?? savedId;

  if (current.isError) return <p className="text-sm text-muted-foreground" data-testid="default-profile">Default model profile unavailable.</p>;
  if (!current.data) return null;

  const active = profiles.filter((profile) => profile.status === 'ACTIVE' && profile.activeRevision);
  const saved = profiles.find((profile) => profile.id === savedId);
  const usable = saved !== undefined && active.includes(saved);

  const save = async () => {
    try {
      const updated = await modelsApi.setDefaultProfile(selected === NONE ? null : selected, current.data.generation);
      toast({ title: updated.profileId === null ? 'Default model profile cleared.' : 'Default model profile saved.', variant: 'success' });
    } catch (error) {
      reportActionError('The default model profile could not be saved', error);
    } finally {
      setDraft(null);
      await Promise.all(MODELS_READS.map((path) => queryClient.invalidateQueries({ queryKey: bffPrefix(path) })));
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-3" data-testid="default-profile">
      <Field
        label="Default for subagent spawns"
        description="Used when agent_spawn names no profileId. Without one, such a spawn is refused and points here."
      >
        <NativeSelect value={selected} onChange={(event) => setDraft(event.target.value)}>
          <option value={NONE}>No default (profileId required)</option>
          {active.map((profile) => <option key={profile.id} value={profile.id}>{`${profile.displayName} (${profile.id})`}</option>)}
        </NativeSelect>
      </Field>
      <ActionButton size="sm" pendingLabel="Saving…" disabled={selected === savedId} onAction={save}>Save default</ActionButton>
      {savedId !== NONE && !usable
        ? <StatusBadge tone="warning">{`Default ${savedId} is not active; spawns without profileId are refused`}</StatusBadge>
        : null}
    </div>
  );
}

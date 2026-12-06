import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { RECIPES_PATH, readTaskRecipes } from '@/features/agent-policies/task-recipes-panel';
import { bffQuery } from '@/lib/bff-query';
import { type DefaultsDraft, type ProjectDefaultsDocument, type ProjectRecipeDefault, projectRecipes, staleRecipes, withRecipe } from './project-defaults-model';

function RecipeOption({ recipe, checked, changed, disabled, onToggle }: {
  recipe: ProjectRecipeDefault;
  checked: boolean;
  changed: boolean;
  disabled: boolean;
  onToggle: (listed: boolean) => void;
}) {
  const id = useId();
  return (
    <li className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={(value) => onToggle(value === true)} />
      <Label htmlFor={id} className="font-normal">
        <span className="font-mono text-xs">{recipe.repository}</span> · {recipe.name}
        {changed ? <span className="text-muted-foreground"> (manifest changed since approval; runs ask again until re-approved)</span> : null}
      </Label>
    </li>
  );
}

/**
 * Lists the owner's approved task recipes so the project can offer them to preset agents. Ticking one
 * writes it into the editor's JSON with the digest of the approval; the runner checks that approval
 * again on save and at every launch. It reads the recipes only while the editor is open.
 */
export function ProjectRecipesPicker({ open, draft, onChange }: {
  open: boolean;
  draft: DefaultsDraft;
  onChange: (next: ProjectDefaultsDocument) => void;
}) {
  const read = useQuery({ ...bffQuery<unknown>(RECIPES_PATH), enabled: open });
  const recipes = read.isSuccess ? readTaskRecipes(read.data).recipes : [];
  const approved = recipes.flatMap((recipe) => recipe.approved
    ? [{ recipe: { repository: recipe.repository, name: recipe.name, manifestDigest: recipe.approved.manifestDigest }, changed: recipe.state === 'changed' }]
    : []);
  const defaults = draft.ok ? draft.defaults : null;
  const listed = projectRecipes(defaults);
  const stale = read.isSuccess ? staleRecipes(defaults, approved.map((entry) => entry.recipe)) : [];

  return (
    <fieldset className="grid gap-2" data-testid="project-recipes-picker">
      <legend className="text-sm font-medium">Task recipes</legend>
      <p className="text-xs text-muted-foreground">
        Preset agents launched from this project run only the ticked recipes without asking, and only while your approval still pins the same manifest. Ticking never approves a recipe; it only restricts your approvals. A repository with nothing ticked keeps your approvals alone. Approve recipes under Agent policies.
      </p>
      {read.isPending ? <p className="text-sm text-muted-foreground">Loading approved recipes…</p> : null}
      {read.isError ? <p className="text-sm text-destructive" role="alert">The approved recipes could not be read; you can still edit the JSON.</p> : null}
      {read.isSuccess && approved.length === 0 ? <p className="text-sm text-muted-foreground">No approved recipes yet.</p> : null}
      {approved.length ? (
        <ul className="grid gap-1.5" aria-label="Approved task recipes">
          {approved.map(({ recipe, changed }) => (
            <RecipeOption
              key={`${recipe.repository}:${recipe.name}`}
              recipe={recipe}
              changed={changed}
              disabled={!draft.ok}
              checked={listed.some((entry) => entry.repository === recipe.repository && entry.name === recipe.name && entry.manifestDigest === recipe.manifestDigest)}
              onToggle={(on) => onChange(withRecipe(defaults, recipe, on))}
            />
          ))}
        </ul>
      ) : null}
      {stale.length ? (
        <p className="rounded-md border border-warning/50 bg-warning/10 p-2 text-sm" data-testid="stale-project-recipes">
          No longer approved at the listed manifest: {stale.map((entry) => `${entry.repository} · ${entry.name}`).join(', ')}. Saving is refused until you untick or re-pick them.
        </p>
      ) : null}
    </fieldset>
  );
}

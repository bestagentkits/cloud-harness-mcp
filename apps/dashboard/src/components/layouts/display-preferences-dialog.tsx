import { type RefObject, useId } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  ASSISTANT_LAYOUTS,
  CONTRASTS,
  DEFAULT_PREFERENCES,
  DENSITIES,
  FONT_SCALES,
  usePreferences,
  type Preferences
} from '@/lib/preferences';

const LABELS: Record<string, string> = {
  sm: 'Small', md: 'Default', lg: 'Large', xl: 'Extra large',
  comfortable: 'Comfortable', compact: 'Compact',
  standard: 'Standard', high: 'High',
  floating: 'Floating', docked: 'Docked pane'
};

function Choice<K extends keyof Preferences>({ field, legend, options }: { field: K; legend: string; options: readonly Preferences[K][] }) {
  const [preferences, update] = usePreferences();
  const name = useId();
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => (
          <label
            key={option}
            className="flex h-control cursor-pointer items-center rounded-md border px-3 text-sm has-checked:border-primary has-checked:bg-accent has-focus-visible:outline-2 has-focus-visible:outline-ring"
          >
            <input
              className="sr-only"
              type="radio"
              name={name}
              value={option}
              checked={preferences[field] === option}
              onChange={() => update({ [field]: option } as Partial<Preferences>)}
            />
            {LABELS[option] ?? option}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Text size, density, contrast and the assistant layout, loaded the first time the dialog opens. Changes apply immediately and persist per browser. */
export default function DisplayPreferencesDialog({ open, onOpenChange, returnFocus }: { open: boolean; onOpenChange: (open: boolean) => void; returnFocus: RefObject<HTMLButtonElement | null> }) {
  const [, update] = usePreferences();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>Display preferences</DialogTitle>
          <DialogDescription>Saved in this browser only.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-5">
          <Choice field="fontScale" legend="Text size" options={FONT_SCALES} />
          <Choice field="density" legend="Density" options={DENSITIES} />
          <Choice field="contrast" legend="Contrast" options={CONTRASTS} />
          <Choice field="assistantLayout" legend="Assistant" options={ASSISTANT_LAYOUTS} />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => update({ fontScale: DEFAULT_PREFERENCES.fontScale, density: DEFAULT_PREFERENCES.density, contrast: DEFAULT_PREFERENCES.contrast, assistantLayout: DEFAULT_PREFERENCES.assistantLayout })}
          >
            Reset
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

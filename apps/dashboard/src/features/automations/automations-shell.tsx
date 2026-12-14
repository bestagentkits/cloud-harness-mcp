import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { ActionButton } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Callout } from '../shared/callout';
import { AUTOMATION_SECTIONS, type AutomationSection, AUTOMATIONS_DISABLED_COPY, type BlockedState, blockedState } from './automations-model';

/** Section links: each section is its own route, so a tab is linkable and survives a reload. */
export function AutomationTabs({ current }: { current: AutomationSection }) {
  return (
    <nav aria-label="Automation sections" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1" data-testid="automation-tabs">
      {AUTOMATION_SECTIONS.map((section) => (
        <Link
          key={section.id}
          to={section.to}
          aria-current={section.id === current ? 'page' : undefined}
          className={cn(
            'inline-flex h-8 shrink-0 items-center rounded-md border px-3 text-sm transition-colors duration-(--motion-fast) outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50',
            'aria-[current=page]:border-foreground/40 aria-[current=page]:bg-accent aria-[current=page]:font-medium aria-[current=page]:text-foreground'
          )}
        >
          {section.label}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The page-wide disabled, denied and unavailable states. Disabled and denied are configuration
 * and permission, so they offer no retry; an unreachable runner does.
 */
export function AutomationBlocked({ state, onRetry }: { state: BlockedState; onRetry: () => Promise<unknown> }) {
  if (state === 'disabled') {
    return (
      <Callout tone="warning" title="Automations are disabled on this instance" testId="automations-blocked">
        <p>{AUTOMATIONS_DISABLED_COPY}</p>
        <p className="mt-1">Set <code>AUTOMATIONS_ENABLED=true</code> for both the api and runner services and restart them to create connections and rules.</p>
      </Callout>
    );
  }
  if (state === 'denied') {
    return (
      <Callout tone="warning" title="You cannot manage automations" testId="automations-blocked">
        Your signed-in identity does not have permission to view or change webhook automations on this instance.
      </Callout>
    );
  }
  return (
    <Callout tone="warning" title="Automations are temporarily unavailable" testId="automations-blocked">
      <p>The runner did not answer. Try again in a moment.</p>
      <ActionButton className="mt-2" size="sm" variant="outline" pendingLabel="Retrying…" onAction={onRetry}>Try again</ActionButton>
    </Callout>
  );
}

/** The part of a query (plain or paged) the frame reads. */
type ReadState = { isError: boolean; error: unknown; refetch: () => Promise<unknown> };

/**
 * Frames one section: the section links, then either the page-wide blocked state (when any of
 * the section's own reads says automations are off, denied or unreachable) or the section body.
 * Secondary reads (health, profiles) are not passed here: their failure never hides the page.
 */
export function AutomationsFrame({ section, reads, children, testId }: { section: AutomationSection; reads: readonly ReadState[]; children: ReactNode; testId: string }) {
  const blocked = reads.map((read) => (read.isError ? blockedState(read.error) : undefined)).find(Boolean);
  return (
    <div className="grid gap-(--stack-gap)" data-testid={testId}>
      <AutomationTabs current={section} />
      {blocked ? <AutomationBlocked state={blocked} onRetry={() => Promise.all(reads.map((read) => read.refetch()))} /> : children}
    </div>
  );
}

import { useQueryClient } from '@tanstack/react-query';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { type ActionEventDetail, defineDeweeChat, type DeweeChatElement } from 'dewee-webchat';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCurrentPage } from '@/app/route-identity';
import { StatusBadge, type StatusTone } from '@/components/data/status-badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { apiClient } from '@/lib/api-client';
import { usePageActionsVersion } from '@/lib/page-actions';
import { type AssistantLayout, usePreferences } from '@/lib/preferences';
import { markSessionEnded } from '@/lib/session-state';
import { applyActionEvent, TIMELINE_STATUS_LABELS, type TimelineEntry, type TimelineStatus } from './action-timeline';
import { AssistantApprovals } from './assistant-approvals';
import { AssistantMission } from './assistant-mission-panel';
import { createAssistantController, type PendingRequest } from './assistant-controller';
import { PreparedRequestCard } from './prepared-request-card';
import { adoptWidgetStyles, createWidgetFetch, DEWEE_ENDPOINT, scrubWidgetSession } from './widget-host-setup';

function createWidgetElement(): DeweeChatElement {
  defineDeweeChat();
  const element = document.createElement('dewee-chat') as DeweeChatElement;
  adoptWidgetStyles(element);
  return element;
}

const TIMELINE_TONES: Record<TimelineStatus, StatusTone> = { running: 'info', ok: 'success', error: 'danger', denied: 'neutral', unknown: 'neutral' };

/** The page actions the agent called in this tab: names and outcomes only. */
function ActionTimeline({ entries }: { entries: readonly TimelineEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <section aria-label="Assistant steps" className="max-h-40 shrink-0 overflow-auto border-t px-3 py-2" data-testid="assistant-timeline">
      <h2 className="mb-1 text-xs font-medium text-muted-foreground">Steps</h2>
      <ol className="grid gap-1">
        {entries.map((entry) => (
          <li key={entry.id} className="flex items-center justify-between gap-2 text-xs">
            <span className="truncate font-mono">{entry.name}</span>
            <StatusBadge status={entry.status} tone={TIMELINE_TONES[entry.status]} label={TIMELINE_STATUS_LABELS[entry.status]} />
          </li>
        ))}
      </ol>
    </section>
  );
}

export type DeweeAssistantProps = {
  /** Increments on every trigger click; toggles the floating popup (the shell owns the docked pane). */
  openSignal: number;
  layout: AssistantLayout;
  /** The shell's docked pane; `null` until it renders. */
  paneHost: HTMLElement | null;
  /** Whether the docked pane is shown; it stays mounted while hidden. */
  paneOpen: boolean;
};

/**
 * The embedded Dewee assistant (lazy chunk: the widget and zod load only when the owner first
 * opens it). It mounts `<dewee-chat>` against the BFF with the in-memory CSRF header,
 * advertises the page actions for the current route, and renders the confirmation card
 * through which every prepared request must pass (`assistant-controller.ts`).
 *
 * One widget element lives for the whole session. `floating` keeps it in the launcher popup;
 * `docked` moves it, in inline mode, into the shell's pane beside the page, which stays mounted
 * across routes so an agent-driven navigation never interrupts a turn. Switching layout moves
 * the element, which stops a reply still streaming; the conversation itself is kept. The docked
 * pane also lists pending approvals (`assistant-approvals.tsx`) as host-rendered cards the owner
 * decides; no page action reaches them.
 */
export default function DeweeAssistant({ openSignal, layout, paneHost, paneOpen }: DeweeAssistantProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const current = useCurrentPage();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const search = useRouterState({ select: (state) => state.location.search as Record<string, unknown> });
  const registryVersion = usePageActionsVersion();
  const [preferences] = usePreferences();
  const hostRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<PendingRequest | undefined>();
  const [controller] = useState(() => createAssistantController({ queryClient, onPending: setPending }));
  // Created detached so its styles can be lifted before it ever connects.
  const [element] = useState(createWidgetElement);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [timeline, setTimeline] = useState<readonly TimelineEntry[]>([]);
  const docked = layout === 'docked' && paneHost !== null;
  const previousDocked = useRef<boolean | undefined>(undefined);

  // Configure once; the layout effect below attaches the element.
  useEffect(() => {
    element.configure({
      endpoint: DEWEE_ENDPOINT,
      title: 'Assistant',
      subtitle: 'Cloud Harness operator',
      placeholder: 'Ask about this page, or what to do next',
      hideBranding: true,
      allowAgentSwitch: false,
      showReasoning: false,
      headers: () => apiClient.csrfHeaders(),
      fetch: createWidgetFetch(undefined, { csrfHeaders: apiClient.csrfHeaders, clearSession: apiClient.clearSession, onSessionEnded: markSessionEnded }),
      getPageContext: () => controller.pageContext(),
      confirm: (action, args) => controller.confirm(action.name, action.callId, args)
    });
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<ActionEventDetail>).detail;
      if (detail.phase === 'result') controller.callEnded(detail.id, detail.status);
      setTimeline((entries) => applyActionEvent(entries, detail));
    };
    element.addEventListener('dewee:action', onAction);
    scrubWidgetSession();
    window.addEventListener('pagehide', scrubWidgetSession);
    return () => {
      element.removeEventListener('dewee:action', onAction);
      window.removeEventListener('pagehide', scrubWidgetSession);
      controller.dispose();
      element.remove();
      scrubWidgetSession();
    };
  }, [controller, element]);

  // Keep the catalog's view of the page current, and re-advertise on every route change.
  useEffect(() => {
    controller.setDeps({
      current,
      location: { pathname, search },
      queryClient,
      navigate: async ({ to, params, search: nextSearch, replace }) => {
        await router.navigate({ to: to as never, params: (params ?? {}) as never, search: (nextSearch ?? {}) as never, ...(replace ? { replace } : {}) });
      }
    });
    element.configure({ actions: controller.actions() });
  }, [controller, element, current, pathname, search, queryClient, router, registryVersion]);

  useEffect(() => {
    element.configure({ theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light' });
  }, [element, preferences.theme]);

  // Place the element: the floating host, or the docked pane's slot in inline mode.
  useLayoutEffect(() => {
    const target = docked ? slot : hostRef.current;
    if (!target) return;
    element.configure(docked ? { mode: 'inline', height: '100%' } : { mode: 'floating', height: '' });
    if (element.parentElement !== target) target.append(element);
    // Undocking keeps the conversation in view instead of collapsing it to the launcher.
    if (previousDocked.current === true && !docked) element.open();
    previousDocked.current = docked;
  }, [element, docked, slot]);

  // React to trigger clicks only, not to a layout change re-running this effect.
  const handledSignal = useRef(0);
  useEffect(() => {
    if (openSignal === handledSignal.current) return;
    handledSignal.current = openSignal;
    if (!docked) {
      element.toggle();
      return;
    }
    element.shadowRoot?.querySelector<HTMLElement>('textarea, input')?.focus();
  }, [element, openSignal, docked]);

  return (
    <>
      <div ref={hostRef} data-testid="dewee-assistant-host" />
      {docked && paneHost ? createPortal(
        <div className="flex min-h-0 flex-1 flex-col">
          <div ref={setSlot} className="min-h-0 flex-1" data-testid="dewee-assistant-pane-slot" />
          {/* Rendered by the host, outside the widget: the owner decides here, the model cannot. */}
          <AssistantApprovals active={paneOpen} />
          <AssistantMission active={paneOpen} />
          <ActionTimeline entries={timeline} />
        </div>,
        paneHost
      ) : null}
      {pending ? (
        <ConfirmDialog
          // A new request gets a fresh dialog, never the busy state of one still sending.
          key={pending.ticket}
          open
          onOpenChange={(open) => { if (!open) controller.deny(pending); }}
          title={pending.mutation.title}
          description={`${pending.mutation.description} The assistant prepared this request; nothing is sent until you confirm.${pending.mutation.irreversible ? ' This cannot be undone.' : ''}`}
          {...(pending.mutation.target ? { target: pending.mutation.target } : {})}
          details={<PreparedRequestCard mutation={pending.mutation} />}
          confirmLabel={pending.mutation.confirmLabel}
          destructive={pending.mutation.destructive}
          onConfirm={() => controller.approve(pending)}
        />
      ) : null}
    </>
  );
}

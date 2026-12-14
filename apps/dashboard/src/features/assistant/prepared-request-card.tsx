import { StatusBadge, type StatusTone } from '@/components/data/status-badge';
import { API_BASE_PATH } from '@/lib/api-client';
import type { PreparedMutation } from '@/lib/page-actions';
import { type RequestRisk, summarizePreparedRequest } from './prepared-request-summary';

const RISK_TONES: Record<RequestRisk, StatusTone> = { change: 'info', destructive: 'warning', irreversible: 'danger' };

/**
 * The confirmation body for an assistant-prepared request: a plain-language summary, the
 * fields it sets and a risk badge, with the exact method, path and JSON body that will be sent
 * behind "Inspect raw payload". The raw view is the authority; the summary only reads it.
 */
export function PreparedRequestCard({ mutation }: { mutation: PreparedMutation }) {
  const summary = summarizePreparedRequest(mutation);
  return (
    <div className="grid gap-3" data-testid="prepared-request-card">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge status={summary.risk} tone={RISK_TONES[summary.risk]} label={summary.riskLabel} />
        <span className="text-muted-foreground">{summary.effect}</span>
      </div>
      {summary.fields.length > 0 ? (
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border p-2 text-sm" aria-label="What this request sets">
          {summary.fields.map((field, index) => (
            <div key={`${index}:${field.label}`} className="contents">
              <dt className="text-muted-foreground">{field.label}</dt>
              <dd className="font-mono text-xs break-all">{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">This request sends no settings.</p>
      )}
      <details className="group rounded-md border">
        <summary className="cursor-pointer rounded-md px-2 py-1.5 text-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-ring">
          Inspect raw payload
        </summary>
        <div className="grid gap-1 border-t p-2" data-testid="prepared-request">
          <p className="font-mono text-xs break-all"><span className="font-semibold">{mutation.method}</span> {API_BASE_PATH}{mutation.path}</p>
          <pre className="max-h-48 overflow-auto rounded-md border bg-muted p-2 font-mono text-xs" aria-label="Request body" tabIndex={0}>
            {mutation.body === undefined ? '(no body)' : JSON.stringify(mutation.body, null, 2)}
          </pre>
        </div>
      </details>
    </div>
  );
}

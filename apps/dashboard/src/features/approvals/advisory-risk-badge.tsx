import { type BadgeTone, StatusBadge } from '../shared/status-badge';
import { advisoryRiskOf } from './approvals-model';

const RISK_TONES: Record<string, BadgeTone> = { low: 'neutral', medium: 'info', high: 'warning', critical: 'danger' };

/**
 * The Decision Plane's advisory risk on an approval card: a level and, in the title, the advisor's
 * confidence. It is advice for the owner, never a decision; the policy gate alone decides. Renders
 * nothing when the item carries no assessment, so a missing value never reads as "low".
 */
export function AdvisoryRiskBadge({ risk }: { risk: unknown }) {
  const projection = advisoryRiskOf(risk);
  if (!projection) return null;
  const confidence = projection.confidence === null ? 'confidence not reported' : `confidence ${Math.round(projection.confidence * 100)}%`;
  return (
    <StatusBadge tone={RISK_TONES[projection.level] ?? 'neutral'} className="cursor-help">
      <span data-testid="advisory-risk" data-level={projection.level} title={`Advisory risk from the Decision Plane, ${confidence}. The policy gate decides; this does not.`}>
        Risk: {projection.level} · advisory
      </span>
    </StatusBadge>
  );
}

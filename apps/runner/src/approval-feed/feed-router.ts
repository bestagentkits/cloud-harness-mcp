import type { Express, Request, RequestHandler, Response } from 'express';
import type { ApprovalFeedService } from './feed-service.js';

type Logger = { error: (record: Record<string, unknown>, message: string) => void };

/**
 * `POST /v1/internal/approvals`: the unified approval feed. The API's owner-authenticated Dashboard BFF is
 * the only caller; no MCP tool reaches it. The service token is checked before the body is used, and the
 * principal travels as a selector the runner resolves itself, so every item is read and decided only for
 * that principal.
 */
export function registerApprovalFeedRoutes(app: Express, auth: RequestHandler, service: ApprovalFeedService | undefined, logger: Logger): void {
  app.post('/v1/internal/approvals', auth, (request: Request, response: Response) => {
    if (!service) {
      response.status(503).json({ ok: false, error: { code: 'UNAVAILABLE', message: 'approval feed unavailable' } });
      return;
    }
    try {
      response.status(200).json(service.execute(request.body));
    } catch (error) {
      logger.error({ err: error instanceof Error ? error.name : 'unknown' }, 'approval feed operation failed');
      response.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'approval feed operation failed' } });
    }
  });
}

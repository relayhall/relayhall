import express, { Router, type Request, type Response } from 'express';
import {
  forgeSecurityAlertService,
  type ForgeAlertKind,
  type ForgeAlertUpstreamState,
} from '../services/ForgeSecurityAlertService';
import type { AuthRequest } from '../middleware/auth';
import { auditActorFromRequest } from '../utils/auditActor';
import { RequestFaultError } from '../utils/httpErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';

const router = Router();

router.get('/sources', async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const sources = await forgeSecurityAlertService.listSources();
    res.json({ success: true, sources });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] list sources failed', err);
    res.status(500).json({ success: false, code: 'FORGE_SOURCES_LIST_FAILED', error: 'Forge alert sources could not be listed', errorId });
  }
});

router.get('/sources/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const source = await forgeSecurityAlertService.getSource(String(req.params.id ?? ''));
    res.json({ success: true, source });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] get source failed', err);
    res.status(500).json({ success: false, code: 'FORGE_SOURCE_GET_FAILED', error: 'Forge alert source could not be read', errorId });
  }
});

router.post('/sources', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = req.body ?? {};
    const source = await forgeSecurityAlertService.createSource(body, auditActorFromRequest(req));
    res.status(201).json({ success: true, source });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] create source failed', err);
    res.status(500).json({ success: false, code: 'FORGE_SOURCE_CREATE_FAILED', error: 'Forge alert source could not be created', errorId });
  }
});

router.patch('/sources/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = req.body ?? {};
    const source = await forgeSecurityAlertService.updateSource(
      String(req.params.id ?? ''),
      body,
      auditActorFromRequest(req),
    );
    res.json({ success: true, source });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] update source failed', err);
    res.status(500).json({ success: false, code: 'FORGE_SOURCE_UPDATE_FAILED', error: 'Forge alert source could not be updated', errorId });
  }
});

router.delete('/sources/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await forgeSecurityAlertService.deleteSource(String(req.params.id ?? ''), auditActorFromRequest(req));
    res.json({ success: true, deleted: true });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] delete source failed', err);
    res.status(500).json({ success: false, code: 'FORGE_SOURCE_DELETE_FAILED', error: 'Forge alert source could not be deleted', errorId });
  }
});

router.post('/sources/:id/poll', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await forgeSecurityAlertService.pollSource(String(req.params.id ?? ''));
    res.json({ success: true, result });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] manual poll failed', err);
    res.status(500).json({ success: false, code: 'FORGE_SOURCE_POLL_FAILED', error: 'Forge alert source poll failed', errorId });
  }
});

router.get('/alerts', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 250)) {
      res.status(400).json({ success: false, code: 'INVALID_ALERT_FILTER', error: 'limit must be an integer between 1 and 250' });
      return;
    }
    const alerts = await forgeSecurityAlertService.listAlerts({
      sourceId: typeof req.query.sourceId === 'string' ? req.query.sourceId : undefined,
      upstreamState: typeof req.query.upstreamState === 'string' ? (req.query.upstreamState as ForgeAlertUpstreamState) : undefined,
      alertKind: typeof req.query.alertKind === 'string' ? (req.query.alertKind as ForgeAlertKind) : undefined,
      limit: rawLimit,
    });
    res.json({ success: true, alerts });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[ForgeSecurityAlerts] list alerts failed', err);
    res.status(500).json({ success: false, code: 'FORGE_ALERTS_LIST_FAILED', error: 'Forge security alerts could not be listed', errorId });
  }
});

export const forgeSecurityAlertsWebhookRouter = Router();

forgeSecurityAlertsWebhookRouter.post(
  '/:sourceId',
  express.raw({ type: '*/*', limit: 1048576 }),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.isBuffer((req as unknown as { rawBody?: unknown }).rawBody)
          ? ((req as unknown as { rawBody: Buffer }).rawBody)
          : null;
      if (!rawBody) {
        res.status(400).json({ success: false, code: 'RAW_BODY_REQUIRED', error: 'Webhook request must include a raw JSON payload' });
        return;
      }
      const outcome = await forgeSecurityAlertService.handleInboundWebhook(
        String(req.params.sourceId ?? ''),
        req.header('x-hub-signature-256'),
        req.header('x-github-event'),
        rawBody,
      );
      res.status(outcome.handled ? 200 : 202).json({ success: true, ...outcome });
    } catch (err) {
      if (err instanceof RequestFaultError) {
        res.status(err.status).json({ success: false, code: err.code, error: err.message });
        return;
      }
      const errorId = logCaughtFailure('[ForgeSecurityAlerts] webhook intake failed', err);
      res.status(500).json({ success: false, code: 'FORGE_WEBHOOK_FAILED', error: 'Forge security alert webhook could not be processed', errorId });
    }
  },
);

export default router;

/**
 * Public, rate-limited connector client distribution routes (E1324 §5.1, §6.1, §6.4, E1309).
 *
 * Mounted at `/connectors/client` BEFORE the protected funnel in `server.ts`
 * so a fresh machine without a credential can download verified client bundles
 * and board-signed served-set statements. `GET /connectors/client/status` has
 * a single segment (`/status`) that matches none of these paths and falls
 * through into the protected `/connectors` router (`services:read`).
 */
import fs from 'node:fs';
import { Router, Request, Response, NextFunction } from 'express';
import { ApiRateLimiter } from '../middleware/apiRateLimit';
import { loginClientKey } from '../middleware/loginRateLimit';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import {
  connectorClientDistributionService,
  ConnectorClientDistributionService,
} from '../services/ConnectorClientDistributionService';
import { RequestFaultError } from '../utils/httpErrors';

function requestOriginOf(req: Request): string {
  const configured = (process.env.RELAYHALL_PUBLIC_URL ?? '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const proto = (req.protocol || 'http').split(',')[0].trim();
  const host = req.get('host') || '127.0.0.1';
  return `${proto}://${host}`;
}

export function createConnectorsClientPublicRouter(
  service: ConnectorClientDistributionService = connectorClientDistributionService,
  limiters?: {
    manifest?: ApiRateLimiter;
    download?: ApiRateLimiter;
    global?: ApiRateLimiter;
  },
): Router {
  const router = Router();
  const manifestLimiter = limiters?.manifest ?? new ApiRateLimiter(30, 60_000);
  const downloadLimiter = limiters?.download ?? new ApiRateLimiter(15, 60_000);
  const globalLimiter = limiters?.global ?? new ApiRateLimiter(120, 60_000);

  const enforceLimits = (perIpLimiter: ApiRateLimiter) => (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const g = globalLimiter.check('global');
    if (!g.allowed) {
      res.setHeader('Retry-After', String(g.retryAfterSeconds));
      sendApiError(res, 429, 'RATE_LIMITED', 'Connector client distribution global rate limit exceeded', 'Retry shortly.');
      return;
    }
    const p = perIpLimiter.check(loginClientKey(req));
    if (!p.allowed) {
      res.setHeader('Retry-After', String(p.retryAfterSeconds));
      sendApiError(res, 429, 'RATE_LIMITED', 'Too many connector client requests from this source', 'Wait before retrying.');
      return;
    }
    next();
  };



  router.get('/served-set', enforceLimits(manifestLimiter), (req: Request, res: Response): void => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(service.getServedSet(requestOriginOf(req)));
    } catch (err) {
      if (err instanceof RequestFaultError) { sendApiError(res, err.status, err.code, err.message); return; }
      const errorId = logCaughtFailure('[ConnectorsClient] served-set failed:', err);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to serve connector client artefact', undefined, { errorId });
    }
  });

  router.get('/manifest', enforceLimits(manifestLimiter), (req: Request, res: Response): void => {
    try {
      const platform = typeof req.query.platform === 'string' ? req.query.platform : 'windows-x64';
      const result = service.getManifest(platform);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', result.contentType);
      res.send(result.bytes);
    } catch (err) {
      if (err instanceof RequestFaultError) { sendApiError(res, err.status, err.code, err.message); return; }
      const errorId = logCaughtFailure('[ConnectorsClient] manifest query failed:', err);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to serve connector client artefact', undefined, { errorId });
    }
  });

  router.get('/:platform/manifest', enforceLimits(manifestLimiter), (req: Request, res: Response): void => {
    try {
      const result = service.getManifest(req.params.platform);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', result.contentType);
      res.send(result.bytes);
    } catch (err) {
      if (err instanceof RequestFaultError) { sendApiError(res, err.status, err.code, err.message); return; }
      const errorId = logCaughtFailure('[ConnectorsClient] platform manifest failed:', err);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to serve connector client artefact', undefined, { errorId });
    }
  });

  router.get('/:platform/app/:filename', enforceLimits(downloadLimiter), (req: Request, res: Response): void => {
    try {
      const item = service.resolveAppPyz(req.params.platform, req.params.filename);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(item.size));
      res.setHeader('Content-Disposition', `attachment; filename="${item.downloadName}"`);
      res.setHeader('ETag', `"${item.sha256}"`);
      fs.createReadStream(item.filePath).pipe(res);
    } catch (err) {
      if (err instanceof RequestFaultError) { sendApiError(res, err.status, err.code, err.message); return; }
      const errorId = logCaughtFailure('[ConnectorsClient] pyz download failed:', err);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to serve connector client artefact', undefined, { errorId });
    }
  });

  router.get('/:platform/:filename', enforceLimits(downloadLimiter), (req: Request, res: Response): void => {
    try {
      const item = service.resolveArtefact(req.params.platform, req.params.filename);
      res.setHeader('Content-Type', item.contentType);
      if (item.isDownload) {
        res.setHeader('Content-Disposition', `attachment; filename="${item.downloadName}"`);
      }
      if (item.kind === 'buffer') {
        res.setHeader('Content-Length', String(item.bytes.length));
        res.send(item.bytes);
        return;
      }
      res.setHeader('Content-Length', String(item.size));
      res.setHeader('ETag', `"${item.sha256}"`);
      fs.createReadStream(item.filePath).pipe(res);
    } catch (err) {
      if (err instanceof RequestFaultError) { sendApiError(res, err.status, err.code, err.message); return; }
      const errorId = logCaughtFailure('[ConnectorsClient] artefact download failed:', err);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to serve connector client artefact', undefined, { errorId });
    }
  });

  return router;
}

export const connectorsClientPublicRouter = createConnectorsClientPublicRouter();
export default connectorsClientPublicRouter;

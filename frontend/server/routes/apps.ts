import Busboy from 'busboy';
import { Router } from 'express';
import { AppCenterService } from '../appCenterService.ts';
import { sanitizePublicError } from '../errorSanitizer.ts';
import {
  createAuthMiddleware,
  getClientIp,
  requireMasterAdmin,
  type AppServices,
  type AuthedRequest,
} from '../middleware.ts';

export function createAppsRouter(services: AppServices): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(services);
  const appCenter =
    services.appCenterService || new AppCenterService(services.paths, services.db);

  router.use(requireAuth);

  // Docker Engine & helper status
  router.get('/status', async (_req: AuthedRequest, res) => {
    try {
      const docker = await appCenter.checkDockerHealth();
      res.json({ docker });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic', 500);
      res.status(clean.status).json({ error: clean.message });
    }
  });

  // All installed Docker containers & Custom Web Apps
  router.get('/installed', (_req: AuthedRequest, res) => {
    try {
      const apps = appCenter.listInstalledApps();
      res.json({ apps });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic', 500);
      res.status(clean.status).json({ error: clean.message });
    }
  });

  // Catalog applications (CasaOS cached ZIPs + auto-sync default if empty)
  router.get('/catalog', async (req: AuthedRequest, res) => {
    try {
      const autoSync = req.query.sync !== '0';
      const data = await appCenter.listCatalogApps(autoSync);
      res.json(data);
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic', 500);
      res.status(clean.status).json({ error: clean.message });
    }
  });

  // Manage catalog sources
  router.get('/catalogs', (_req: AuthedRequest, res) => {
    try {
      const sources = appCenter.listCatalogSources();
      res.json({ sources });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'generic', 500);
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.post('/catalogs', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const url = typeof req.body?.url === 'string' ? req.body.url : '';
      const source = await appCenter.addCatalogUrl(name, url);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'apps.catalog.add',
        target: source.name,
        details: source.sourceUrl,
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ source });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to add catalog source.' });
    }
  });

  router.post('/catalogs/upload', requireMasterAdmin, (req: AuthedRequest, res) => {
    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: 45 * 1024 * 1024, files: 1 },
    });

    let catalogName = 'Uploaded CasaOS Catalog';
    const chunks: Buffer[] = [];
    let tooLarge = false;
    let fileReceived = false;

    busboy.on('field', (fieldName, value) => {
      if (fieldName === 'name' && typeof value === 'string' && value.trim()) {
        catalogName = value.trim();
      }
    });

    busboy.on('file', (_fieldName, fileStream, info) => {
      fileReceived = true;
      if (info.filename && catalogName === 'Uploaded CasaOS Catalog') {
        catalogName = info.filename.replace(/\.zip$/i, '') || catalogName;
      }
      fileStream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      fileStream.on('limit', () => {
        tooLarge = true;
        fileStream.resume();
      });
    });

    busboy.on('finish', () => {
      if (tooLarge) {
        res.status(413).json({ error: 'Catalog ZIP exceeds 45 MB limit.' });
        return;
      }
      if (!fileReceived || chunks.length === 0) {
        res.status(400).json({ error: 'Please upload a valid .zip catalog file.' });
        return;
      }
      try {
        const result = appCenter.uploadCatalogZip(catalogName, Buffer.concat(chunks));
        services.db.logActivity({
          userId: req.auth!.user.id,
          username: req.auth!.user.username,
          action: 'apps.catalog.upload',
          target: result.source.name,
          details: `${result.apps.length} applications parsed`,
          ipAddress: getClientIp(req),
        });
        res.status(201).json({ source: result.source, appsCount: result.apps.length });
      } catch (err: unknown) {
        res.status(400).json({ error: (err as Error).message || 'Invalid CasaOS catalog ZIP.' });
      }
    });

    busboy.on('error', () => {
      if (!res.headersSent) {
        res.status(400).json({ error: 'Failed to process uploaded catalog archive.' });
      }
    });

    req.pipe(busboy);
  });

  router.post('/catalogs/:id/sync', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const source = await appCenter.syncCatalogSource(req.params.id);
      res.json({ source });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to sync catalog source.' });
    }
  });

  router.delete('/catalogs/:id', requireMasterAdmin, (req: AuthedRequest, res) => {
    try {
      const removed = appCenter.deleteCatalogSource(req.params.id);
      if (!removed) {
        res.status(404).json({ error: 'Catalog source not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Unable to delete catalog source.' });
    }
  });

  // Install Docker Compose application (Master Admin only)
  router.post('/docker/install', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const result = await appCenter.installDockerApp(req.auth!.user, req.body || {});
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'apps.docker.install',
        target: result.app.name,
        details: result.app.slug,
        ipAddress: getClientIp(req),
      });
      res.status(202).json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to install Docker application.' });
    }
  });

  router.get('/install-status/:jobId', (req: AuthedRequest, res) => {
    const status = appCenter.getInstallJobStatus(req.params.jobId);
    if (!status) {
      res.status(404).json({ error: 'Installation job not found.' });
      return;
    }
    res.json({ job: status });
  });

  // Lifecycle control for Docker app (Master Admin only)
  router.post('/installed/:id/control', requireMasterAdmin, async (req: AuthedRequest, res) => {
    try {
      const action = req.body?.action;
      if (action !== 'start' && action !== 'stop' && action !== 'restart') {
        res.status(400).json({ error: 'Action must be start, stop, or restart.' });
        return;
      }
      const app = await appCenter.controlDockerApp(req.params.id, action);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: `apps.docker.${action}`,
        target: app.name,
        details: app.status,
        ipAddress: getClientIp(req),
      });
      res.json({ app });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to control Docker container.' });
    }
  });

  // Create Custom Web App
  router.post('/webapp', (req: AuthedRequest, res) => {
    try {
      const app = appCenter.createCustomWebApp(req.auth!.user, req.body || {});
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'apps.webapp.create',
        target: app.name,
        details: app.targetUrl,
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ app });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Invalid custom web application details.' });
    }
  });

  // Uninstall Docker or Custom Web App
  router.delete('/installed/:id', async (req: AuthedRequest, res) => {
    try {
      const target = appCenter.listInstalledApps().find((a) => a.id === req.params.id);
      if (!target) {
        res.status(404).json({ error: 'Application not found.' });
        return;
      }
      if (target.appType === 'docker' && req.auth!.user.role !== 'master_admin') {
        res.status(403).json({ error: 'Administrator privileges required to uninstall Docker apps.' });
        return;
      }
      if (
        target.appType === 'webapp' &&
        req.auth!.user.role !== 'master_admin' &&
        target.createdByUserId !== req.auth!.user.id
      ) {
        res.status(403).json({ error: 'Only the creator or administrator can remove this Web App.' });
        return;
      }

      await appCenter.uninstallApp(req.params.id);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'apps.uninstall',
        target: target.name,
        details: target.id,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to uninstall application.' });
    }
  });

  return router;
}

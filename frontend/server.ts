import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { HardwareAnalyticsScheduler } from './server/analyticsService.ts';
import {
  getInstallerFilename,
  getMonasPackageFilename,
  isInstalledInstance,
  MONOLITH_VERSION,
  resolveMonolithPaths,
} from './server/config.ts';
import { MonolithDB } from './server/db.ts';
import { buildSelfExtractingInstaller } from './server/installerBuilder.ts';
import { buildEncryptedMonasPackage, buildMonasPackage, compareSemver } from './server/updates/index.ts';
import { AppCenterService } from './server/appCenterService.ts';
import { BackupService } from './server/backupService.ts';
import { networkTrafficMiddleware } from './server/networkMonitor.ts';
import { createAdminAndSystemRouters } from './server/routes/admin.ts';
import { createAppsRouter } from './server/routes/apps.ts';
import { createAuthRouter } from './server/routes/auth.ts';
import { createBackupRouter } from './server/routes/backup.ts';
import { createFilesRouter } from './server/routes/files.ts';
import {
  bindHttpServer,
  cleanupUnixSocket,
  resolveServerListenTarget,
} from './server/socketServer.ts';
import { StorageManagerService } from './server/storageManagerService.ts';
import { SystemMaintenanceService } from './server/systemMaintenanceService.ts';

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 0;
  httpServer.timeout = 0;
  const isProd = process.env.NODE_ENV === 'production';

  app.set('trust proxy', true);
  app.disable('x-powered-by');

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(networkTrafficMiddleware);
  app.use(express.json({ limit: '2mb' }));

  const paths = resolveMonolithPaths();
  const db = new MonolithDB(paths);
  const analyticsScheduler = new HardwareAnalyticsScheduler(db);
  analyticsScheduler.start(15_000);
  const storageManager = new StorageManagerService(paths, undefined, db);
  const maintenanceService = new SystemMaintenanceService(paths);
  const backupService = new BackupService(paths, db);
  const appCenterService = new AppCenterService(paths, db);
  const services = { db, paths, storageManager, maintenanceService, backupService, appCenterService };

  // Reconcile configured UUID external mounts at boot / .sh restart and retry for slow cold-boot USB drives
  void storageManager.reconcileAutoMounts().catch(() => {});
  const t10 = setTimeout(() => {
    void storageManager.reconcileAutoMounts().catch(() => {});
  }, 10_000);
  t10.unref();
  const t25 = setTimeout(() => {
    void storageManager.reconcileAutoMounts().catch(() => {});
  }, 25_000);
  t25.unref();
  const hotplugTimer = setInterval(() => {
    if (db.listStorageAutoMounts().length > 0) {
      void storageManager.reconcileAutoMounts().catch(() => {});
    }
  }, 30_000);
  hotplugTimer.unref();

  // Mount REST API modules
  app.use('/api/auth', createAuthRouter(services));
  app.use('/api/files', createFilesRouter(services));

  const adminRouters = createAdminAndSystemRouters(services);
  app.use('/api/folders', adminRouters.foldersRouter);
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/storage', adminRouters.storageRouter);
  app.use('/api/activity', adminRouters.activityRouter);
  app.use('/api/settings', adminRouters.settingsRouter);
  app.use('/api/system', adminRouters.systemRouter);
  app.use('/api/backup', createBackupRouter(services));
  app.use('/api/apps', createAppsRouter(services));

  // Health endpoint for Debian installer and systemd checks
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'monolith-nas',
      version: MONOLITH_VERSION,
      setupRequired: db.isSetupRequired(),
    });
  });

  // Unmatched API routes return structured JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Single-file Debian installer endpoint (disabled automatically once installed on Debian host)
  const serveInstaller = async (_req: express.Request, res: express.Response) => {
    if (isInstalledInstance(paths)) {
      res.status(404).json({ error: 'Installer download is disabled on installed systems.' });
      return;
    }
    try {
      const payload = await buildSelfExtractingInstaller();
      const filename = getInstallerFilename(MONOLITH_VERSION);
      res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
      );
      res.setHeader('Content-Length', String(payload.length));
      res.send(payload);
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Failed to build Debian installer.' });
    }
  };
  app.get('/download/monolith-nas-installer.sh', serveInstaller);
  app.get('/download/Monolith%20v:version.sh', serveInstaller);

  // MONOLITH .monas update package endpoint (preview-only; disabled automatically on installed Debian hosts)
  const serveMonasPackage = async (_req: express.Request, res: express.Response) => {
    if (isInstalledInstance(paths)) {
      res.status(404).json({ error: 'Package download is disabled on installed systems.' });
      return;
    }
    try {
      const filename = getMonasPackageFilename(MONOLITH_VERSION);
      const prebuiltPath = path.resolve(process.cwd(), filename);
      let payload: Buffer;
      if (fs.existsSync(prebuiltPath) && fs.statSync(prebuiltPath).isFile()) {
        payload = fs.readFileSync(prebuiltPath);
      } else if (compareSemver(MONOLITH_VERSION, '1.1.8') <= 0) {
        const built = await buildMonasPackage(process.cwd(), {
          targetVersion: MONOLITH_VERSION,
          minFromVersion: '1.1.7',
        });
        payload = built.buffer;
      } else {
        const built = await buildEncryptedMonasPackage(process.cwd(), {
          targetVersion: MONOLITH_VERSION,
        });
        payload = built.buffer;
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
      );
      res.setHeader('Content-Length', String(payload.length));
      res.send(payload);
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Failed to build .monas update package.' });
    }
  };
  app.get('/download/monolith-nas-update.monas', serveMonasPackage);
  app.get('/download/Monolith-v:version.monas', serveMonasPackage);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { index: false }));
    app.use((_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(503).send('Frontend build not found. Run npm run build first.');
      }
    });
  }

  const listenTarget = resolveServerListenTarget(paths);
  await bindHttpServer(httpServer, listenTarget, () => {
    if (listenTarget.mode === 'unix') {
      console.log(`MONOLITH NAS listening on unix://${listenTarget.socketPath}`);
    } else {
      console.log(`MONOLITH NAS listening on http://${listenTarget.host}:${listenTarget.port}`);
    }
    console.log(`Storage root: ${paths.storageRoot}`);
    console.log(`Database: ${paths.dbPath}`);
  });

  const handleShutdown = () => {
    analyticsScheduler.stopCleanly();
    cleanupUnixSocket(listenTarget);
    process.exit(0);
  };
  process.once('SIGINT', handleShutdown);
  process.once('SIGTERM', handleShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start MONOLITH NAS server:', err);
  process.exit(1);
});

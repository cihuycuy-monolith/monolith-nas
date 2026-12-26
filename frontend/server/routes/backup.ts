import express from 'express';
import { BackupService } from '../backupService.ts';
import { sanitizePublicError } from '../errorSanitizer.ts';
import {
  createAuthMiddleware,
  getClientIp,
  requireMasterAdmin,
  type AppServices,
  type AuthedRequest,
} from '../middleware.ts';

export function createBackupRouter(services: AppServices) {
  const router = express.Router();
  const auth = createAuthMiddleware(services);
  const backupService = services.backupService || new BackupService(services.paths, services.db);

  router.use(auth);
  router.use(requireMasterAdmin);

  router.get('/roots', async (req: AuthedRequest, res) => {
    try {
      const roots = backupService.getBrowsableRoots(req.auth?.user);
      const health = await backupService.checkHelperHealth();
      res.json({ roots, helper: health });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.get('/browse', (req: AuthedRequest, res) => {
    try {
      const requested = typeof req.query.path === 'string' ? req.query.path : undefined;
      const result = backupService.browseDirectory(requested, req.auth?.user);
      res.json(result);
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.post('/mkdir', (req: AuthedRequest, res) => {
    try {
      const parentPath = typeof req.body?.parentPath === 'string' ? req.body.parentPath : '';
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const created = backupService.createDirectory(parentPath, name, req.auth?.user);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'backup.mkdir',
        target: created.path,
        details: 'Created destination folder in Monolith Backup',
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ directory: created });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.get('/tasks', (req: AuthedRequest, res) => {
    res.json({ tasks: backupService.listTasks(req.auth?.user) });
  });

  router.get('/tasks/:id', (req: AuthedRequest, res) => {
    const taskId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const task = backupService.getTask(taskId, req.auth?.user);
    if (!task) {
      res.status(404).json({ error: 'Backup task not found.' });
      return;
    }
    res.json({ task });
  });

  router.post('/tasks', async (req: AuthedRequest, res) => {
    try {
      const task = await backupService.createTask(
        {
          name: req.body?.name,
          sourcePath: req.body?.sourcePath,
          destPath: req.body?.destPath,
          schedule: req.body?.schedule,
          enabled: req.body?.enabled,
        },
        req.auth?.user
      );
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'backup.create',
        target: task.name,
        details: `${task.sourcePath} -> ${task.destPath} (${task.schedule})`,
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ task });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.patch('/tasks/:id', async (req: AuthedRequest, res) => {
    try {
      const taskId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const task = await backupService.updateTask(
        taskId,
        {
          name: req.body?.name,
          sourcePath: req.body?.sourcePath,
          destPath: req.body?.destPath,
          schedule: req.body?.schedule,
          enabled: req.body?.enabled,
        },
        req.auth?.user
      );
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'backup.update',
        target: task.name,
        details: `${task.sourcePath} -> ${task.destPath} (${task.schedule}, enabled=${task.enabled})`,
        ipAddress: getClientIp(req),
      });
      res.json({ task });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.delete('/tasks/:id', async (req: AuthedRequest, res) => {
    try {
      const taskId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const existing = backupService.getTask(taskId, req.auth?.user);
      await backupService.deleteTask(taskId);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'backup.delete',
        target: existing?.name || taskId,
        details: 'Deleted Monolith Backup task',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  router.post('/tasks/:id/run', (req: AuthedRequest, res) => {
    try {
      const taskId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const task = backupService.startTaskNow(taskId, req.auth?.user);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'backup.run',
        target: task.name,
        details: `Started additive rsync backup: ${task.sourcePath} -> ${task.destPath}`,
        ipAddress: getClientIp(req),
      });
      res.status(202).json({ ok: true, task });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'backup');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  return router;
}

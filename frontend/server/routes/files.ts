import Busboy from 'busboy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { toSafeUser, type SafeUser, type UserRecord } from '../db.ts';
import {
  detectMountedDisks,
  isPermanentHomeFolder,
  resolveDiskMountById,
  type FileScope,
} from '../diskService.ts';
import {
  assertDiskSpaceAvailable,
  assertQuotaAvailable,
  calculateDirectorySize,
  getMimeType,
  getUniqueTargetPath,
  listDirectoryEntries,
  mapFsErrorMessage,
  movePathCrossDeviceSafe,
  resolveScopeBase,
  scanMediaFiles,
  searchUserFiles,
} from '../fsService.ts';
import { sanitizePublicError } from '../errorSanitizer.ts';
import { createAuthMiddleware, getClientIp, type AppServices, type AuthedRequest } from '../middleware.ts';
import { resolveSafePath, sanitizeFilename, sanitizeRelativeUploadPath } from '../security.ts';

function parseFileScope(raw: unknown): FileScope {
  if (raw === 'shared') {
    const err = new Error('Shared folders feature has been removed.') as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
  if (raw === 'disk') return 'disk';
  return 'personal';
}

function sendRouteError(res: { status: (code: number) => { json: (body: unknown) => void } }, err: unknown): void {
  const mapped = mapFsErrorMessage(err);
  const clean = sanitizePublicError(new Error(mapped.message), 'files', mapped.status);
  res.status(clean.status).json({ error: clean.message });
}

export function createFilesRouter(services: AppServices): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(services);
  router.use(requireAuth);

  // Detect external/secondary mounted disks & partitions across all filesystem formats (Master Admin only)
  router.get('/disks', (req: AuthedRequest, res) => {
    try {
      if (req.auth!.user.role !== 'master_admin') {
        res.json({ disks: [] });
        return;
      }
      const disks = detectMountedDisks(services.paths);
      res.json({ disks });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // List directory contents
  router.get('/list', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.query.scope);
      const diskId = typeof req.query.diskId === 'string' ? req.query.diskId : undefined;
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const sortBy = (['name', 'size', 'modified', 'type'].includes(String(req.query.sortBy))
        ? String(req.query.sortBy)
        : 'name') as 'name' | 'size' | 'modified' | 'type';
      const sortDir = req.query.sortDir === 'desc' ? 'desc' : 'asc';
      const offset = Number(req.query.offset) || 0;
      const limit = Number(req.query.limit) || 200;

      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, false, diskId);
      const listing = listDirectoryEntries({
        baseDir,
        relPath,
        scope,
        diskId,
        filter,
        search,
        sortBy,
        sortDir,
        offset,
        limit,
      });

      res.json(listing);
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Media library scan for Photos, Videos, Music
  router.get('/media', (req: AuthedRequest, res) => {
    try {
      const cat = String(req.query.category || 'all');
      const validCat = (['image', 'video', 'audio', 'all'].includes(cat) ? cat : 'all') as
        | 'image'
        | 'video'
        | 'audio'
        | 'all';
      let allUsers: SafeUser[] = [];
      if (req.auth!.user.role === 'master_admin') {
        const rows = services.db.db.prepare('SELECT * FROM users').all() as unknown as UserRecord[];
        allUsers = rows.map(toSafeUser);
      }
      const items = scanMediaFiles(services.paths, req.auth!.user, validCat, allUsers);
      res.json({ items });
    } catch (err: unknown) {
      const clean = sanitizePublicError(err, 'files');
      res.status(clean.status).json({ error: clean.message });
    }
  });

  // Smart Search across authenticated user's /home (and mounted disks for Master Admin)
  router.get('/search', (req: AuthedRequest, res) => {
    try {
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const limit = Number(req.query.limit) || 40;
      if (!query) {
        res.json({ query: '', items: [] });
        return;
      }
      const items = searchUserFiles(services.paths, req.auth!.user, query, limit);
      res.json({ query, items });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // File / folder properties
  router.get('/properties', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.query.scope);
      const diskId = typeof req.query.diskId === 'string' ? req.query.diskId : undefined;
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, false, diskId);
      const target = resolveSafePath(baseDir, relPath);
      if (!fs.existsSync(target)) {
        res.status(404).json({ error: 'Item not found.' });
        return;
      }
      const stat = fs.statSync(target);
      const isDir = stat.isDirectory();
      const sizeBytes = isDir ? calculateDirectorySize(target) : stat.size;
      res.json({
        name: path.basename(target),
        relPath,
        scope,
        diskId,
        isDir,
        isPermanent: isDir && isPermanentHomeFolder(scope, relPath),
        sizeBytes,
        mimeType: isDir ? 'inode/directory' : getMimeType(target),
        createdAt: stat.birthtime.toISOString(),
        modifiedAt: stat.mtime.toISOString(),
      });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Stream / download file with Range support
  router.get('/download', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.query.scope);
      const diskId = typeof req.query.diskId === 'string' ? req.query.diskId : undefined;
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const ownerUserId = typeof req.query.ownerUserId === 'string' ? req.query.ownerUserId.trim() : '';
      const forceDownload = req.query.download === '1';

      if (!relPath) {
        res.status(400).json({ error: 'File path is required.' });
        return;
      }

      let targetUser = req.auth!.user;
      if (ownerUserId && ownerUserId !== req.auth!.user.id) {
        if (req.auth!.user.role !== 'master_admin' || scope !== 'personal') {
          res.status(403).json({ error: 'Access denied.' });
          return;
        }
        const ownerRow = services.db.db
          .prepare('SELECT * FROM users WHERE id = ?')
          .get(ownerUserId) as UserRecord | undefined;
        if (!ownerRow) {
          res.status(404).json({ error: 'Owner account not found.' });
          return;
        }
        targetUser = toSafeUser(ownerRow);
      }

      const baseDir = resolveScopeBase(services.paths, targetUser, scope, false, diskId);
      const target = resolveSafePath(baseDir, relPath);
      if (!fs.existsSync(target)) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }
      const stat = fs.statSync(target);
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Cannot download a directory.' });
        return;
      }

      const filename = path.basename(target);
      let mime = getMimeType(filename);
      const isHtmlLike = mime === 'text/html' || mime === 'image/svg+xml';
      const disposition = forceDownload || isHtmlLike ? 'attachment' : 'inline';
      if (isHtmlLike && !forceDownload) {
        mime = 'text/plain; charset=utf-8';
      }

      if (forceDownload) {
        services.db.logActivity({
          userId: req.auth!.user.id,
          username: req.auth!.user.username,
          action: 'file.download',
          target: filename,
          details: `${scope}${diskId ? `/${diskId}` : ''}/${relPath}`,
          ipAddress: getClientIp(req),
        });
      }

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', mime);
      res.setHeader(
        'Content-Disposition',
        `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`
      );

      const range = req.headers.range;
      if (range && stat.size > 0) {
        const match = /bytes=(\d*)-(\d*)/.exec(range);
        if (match) {
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
            return;
          }
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          res.setHeader('Content-Length', String(end - start + 1));
          const rangeStream = fs.createReadStream(target, { start, end });
          rangeStream.on('error', () => {
            if (!res.headersSent) {
              res.status(503).json({ error: 'Storage device became unavailable during download.' });
            } else {
              res.destroy();
            }
          });
          rangeStream.pipe(res);
          return;
        }
      }

      res.setHeader('Content-Length', String(stat.size));
      const fullStream = fs.createReadStream(target);
      fullStream.on('error', () => {
        if (!res.headersSent) {
          res.status(503).json({ error: 'Storage device became unavailable during download.' });
        } else {
          res.destroy();
        }
      });
      fullStream.pipe(res);
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Ensure nested directory paths exist prior to folder upload (preserves empty folders too)
  router.post('/ensure-dirs', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.body?.scope);
      const diskId = typeof req.body?.diskId === 'string' ? req.body.diskId : undefined;
      const parentPath = typeof req.body?.parentPath === 'string' ? req.body.parentPath : '';
      const rawDirs = Array.isArray(req.body?.dirs) ? req.body.dirs : [];

      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, true, diskId);
      const targetDir = resolveSafePath(baseDir, parentPath);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        res.status(404).json({ error: 'Destination directory does not exist.' });
        return;
      }

      assertDiskSpaceAvailable(baseDir, 0);

      const created: string[] = [];
      const failed: Array<{ path: string; reason: string }> = [];

      for (const rawDir of rawDirs) {
        if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
        try {
          const safeRel = sanitizeRelativeUploadPath(rawDir);
          const fullDir = resolveSafePath(targetDir, safeRel);
          if (fs.existsSync(fullDir)) {
            if (!fs.statSync(fullDir).isDirectory()) {
              failed.push({
                path: rawDir,
                reason: `Cannot create folder "${safeRel}" because a file with the same name already exists.`,
              });
              continue;
            }
          } else {
            fs.mkdirSync(fullDir, { recursive: true });
          }
          created.push(safeRel);
        } catch (err: unknown) {
          const mapped = mapFsErrorMessage(err);
          failed.push({ path: rawDir, reason: mapped.message });
        }
      }

      res.json({ ok: true, created, failed });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Unlimited streaming multipart upload directly to disk via Busboy (supports nested folder paths)
  router.post('/upload', (req: AuthedRequest, res) => {
    let scope: FileScope;
    const diskId = typeof req.query.diskId === 'string' ? req.query.diskId : undefined;
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const queryRelUploadPath = typeof req.query.relativePath === 'string' ? req.query.relativePath : '';

    let baseDir: string;
    let targetDir: string;
    try {
      scope = parseFileScope(req.query.scope);
      baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, true, diskId);
      targetDir = resolveSafePath(baseDir, relPath);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        res.status(404).json({ error: 'Destination directory does not exist.' });
        return;
      }

      const contentLenHeader = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(contentLenHeader) && contentLenHeader > 4096) {
        const approxPayloadBytes = Math.max(0, contentLenHeader - 4096);
        assertDiskSpaceAvailable(baseDir, approxPayloadBytes);
        if (scope === 'personal') {
          assertQuotaAvailable(services.paths, req.auth!.user, approxPayloadBytes);
        }
      } else {
        assertDiskSpaceAvailable(baseDir, 0);
      }
    } catch (err: unknown) {
      sendRouteError(res, err);
      return;
    }

    // Stage partial uploads on the destination volume for atomic O(1) commit & zero root-FS overflow
    const tempDir = path.join(baseDir, '.monolith-tmp');
    try {
      fs.mkdirSync(tempDir, { recursive: true });
    } catch (err: unknown) {
      sendRouteError(res, err);
      return;
    }

    const busboy = Busboy({
      headers: req.headers,
    });

    const uploadedFiles: Array<{ name: string; relPath: string; sizeBytes: number }> = [];
    const pendingRelPaths: string[] = [];
    const pendingLastModified: string[] = [];
    const activeTempPaths = new Set<string>();
    const activeStreams = new Set<fs.WriteStream>();
    const writePromises: Array<Promise<void>> = [];
    let firstError: { status: number; message: string } | null = null;
    let clientDisconnected = false;

    const cleanupActiveTemps = () => {
      for (const stream of activeStreams) {
        try {
          stream.destroy();
        } catch {
          // ignore
        }
      }
      activeStreams.clear();
      for (const p of activeTempPaths) {
        try {
          fs.rmSync(p, { force: true });
        } catch {
          // ignore
        }
      }
      activeTempPaths.clear();
    };

    req.on('close', () => {
      if (!req.complete && !res.writableEnded) {
        clientDisconnected = true;
        cleanupActiveTemps();
      }
    });

    busboy.on('field', (fieldname, value) => {
      if (fieldname === 'relativePath' && typeof value === 'string') {
        pendingRelPaths.push(value);
      } else if (fieldname === 'lastModified' && typeof value === 'string') {
        pendingLastModified.push(value);
      }
    });

    busboy.on('file', (_fieldname, fileStream, info) => {
      const candidateRel = pendingRelPaths.shift() || queryRelUploadPath;
      const rawLastModified = pendingLastModified.shift() || '';
      let cleanSubRel: string;
      try {
        if (candidateRel && candidateRel.trim()) {
          cleanSubRel = sanitizeRelativeUploadPath(candidateRel);
        } else {
          cleanSubRel = sanitizeFilename(path.basename(info.filename || 'untitled'));
        }
      } catch (err: unknown) {
        fileStream.resume();
        firstError = firstError || { status: 400, message: (err as Error).message || 'Invalid uploaded file path.' };
        return;
      }

      const tempPath = path.join(tempDir, `${crypto.randomUUID()}.part`);
      activeTempPaths.add(tempPath);
      const outStream = fs.createWriteStream(tempPath);
      activeStreams.add(outStream);
      let bytesWritten = 0;
      let streamFailed = false;

      fileStream.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length;
      });

      fileStream.on('error', (err: unknown) => {
        streamFailed = true;
        activeStreams.delete(outStream);
        outStream.destroy();
        fs.rmSync(tempPath, { force: true });
        activeTempPaths.delete(tempPath);
        if (!firstError) {
          firstError = { status: 400, message: (err as Error).message || 'Upload stream interrupted.' };
        }
      });

      const done = new Promise<void>((resolve) => {
        outStream.on('finish', () => {
          activeStreams.delete(outStream);
          if (clientDisconnected || streamFailed) {
            fs.rmSync(tempPath, { force: true });
            activeTempPaths.delete(tempPath);
            resolve();
            return;
          }
          try {
            if (scope === 'personal') {
              assertQuotaAvailable(services.paths, req.auth!.user, bytesWritten);
            }
            const rawDestPath = resolveSafePath(targetDir, cleanSubRel);
            fs.mkdirSync(path.dirname(rawDestPath), { recursive: true });
            const destPath = getUniqueTargetPath(rawDestPath);
            movePathCrossDeviceSafe(tempPath, destPath);
            activeTempPaths.delete(tempPath);

            if (rawLastModified) {
              const lmMs = Number(rawLastModified);
              if (Number.isFinite(lmMs) && lmMs > 0 && lmMs <= Date.now() + 86_400_000) {
                try {
                  fs.utimesSync(destPath, new Date(), new Date(lmMs));
                } catch {
                  // ignore utimes failure on restricted filesystems
                }
              }
            }

            const finalName = path.basename(destPath);
            const finalRel = relPath ? `${relPath}/${cleanSubRel}` : cleanSubRel;
            uploadedFiles.push({ name: finalName, relPath: finalRel, sizeBytes: bytesWritten });
            services.db.logActivity({
              userId: req.auth!.user.id,
              username: req.auth!.user.username,
              action: 'file.upload',
              target: finalName,
              details: `${bytesWritten} bytes to ${scope}${diskId ? `/${diskId}` : ''}/${relPath}`,
              ipAddress: getClientIp(req),
            });
          } catch (err: unknown) {
            fs.rmSync(tempPath, { force: true });
            activeTempPaths.delete(tempPath);
            if (!firstError) {
              firstError = mapFsErrorMessage(err);
            }
          }
          resolve();
        });

        outStream.on('error', (err: unknown) => {
          activeStreams.delete(outStream);
          fs.rmSync(tempPath, { force: true });
          activeTempPaths.delete(tempPath);
          if (!firstError) {
            firstError = mapFsErrorMessage(err);
          }
          resolve();
        });
      });

      writePromises.push(done);
      fileStream.pipe(outStream);
    });

    busboy.on('finish', async () => {
      await Promise.all(writePromises);
      if (clientDisconnected || res.headersSent) {
        cleanupActiveTemps();
        return;
      }
      if (firstError && uploadedFiles.length === 0) {
        res.status(firstError.status).json({ error: firstError.message });
        return;
      }
      res.status(201).json({
        uploaded: uploadedFiles,
        warning: firstError ? firstError.message : null,
      });
    });

    busboy.on('error', (err: unknown) => {
      cleanupActiveTemps();
      if (!res.headersSent) {
        const mapped = mapFsErrorMessage(err);
        res.status(mapped.status).json({ error: mapped.message || 'Upload stream failed.' });
      }
    });

    req.pipe(busboy);
  });

  // Create folder
  router.post('/folder', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.body?.scope);
      const diskId = typeof req.body?.diskId === 'string' ? req.body.diskId : undefined;
      const parentPath = typeof req.body?.parentPath === 'string' ? req.body.parentPath : '';
      const folderName = sanitizeFilename(String(req.body?.name || ''));

      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, true, diskId);
      const target = resolveSafePath(baseDir, parentPath ? `${parentPath}/${folderName}` : folderName);
      if (fs.existsSync(target)) {
        res.status(409).json({ error: 'A file or folder with that name already exists.' });
        return;
      }
      fs.mkdirSync(target, { recursive: false });
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'folder.create',
        target: folderName,
        details: `${scope}${diskId ? `/${diskId}` : ''}/${parentPath}`,
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ ok: true, name: folderName });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Create text/markdown note
  router.post('/create-text', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.body?.scope);
      const diskId = typeof req.body?.diskId === 'string' ? req.body.diskId : undefined;
      const parentPath = typeof req.body?.parentPath === 'string' ? req.body.parentPath : '';
      const fileName = sanitizeFilename(String(req.body?.name || ''));
      const content = typeof req.body?.content === 'string' ? req.body.content : '';

      if (scope === 'personal') {
        assertQuotaAvailable(services.paths, req.auth!.user, Buffer.byteLength(content, 'utf8'));
      }

      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, true, diskId);
      const target = resolveSafePath(baseDir, parentPath ? `${parentPath}/${fileName}` : fileName);
      if (fs.existsSync(target)) {
        res.status(409).json({ error: 'File already exists.' });
        return;
      }
      fs.writeFileSync(target, content, 'utf8');
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'file.create',
        target: fileName,
        details: `${scope}${diskId ? `/${diskId}` : ''}/${parentPath}`,
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ ok: true, name: fileName });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Rename file or folder
  router.post('/rename', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.body?.scope);
      const diskId = typeof req.body?.diskId === 'string' ? req.body.diskId : undefined;
      const relPath = typeof req.body?.relPath === 'string' ? req.body.relPath : '';
      const newName = sanitizeFilename(String(req.body?.newName || ''));

      if (!relPath) {
        res.status(400).json({ error: 'Target path is required.' });
        return;
      }

      if (isPermanentHomeFolder(scope, relPath)) {
        res.status(403).json({
          error: 'Permanent Home folders (Download, Document, Photo, Video) cannot be renamed.',
        });
        return;
      }

      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, true, diskId);
      const srcPath = resolveSafePath(baseDir, relPath);
      if (!fs.existsSync(srcPath)) {
        res.status(404).json({ error: 'Item not found.' });
        return;
      }
      const parentRel = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
      const destPath = resolveSafePath(baseDir, parentRel ? `${parentRel}/${newName}` : newName);
      if (fs.existsSync(destPath)) {
        res.status(409).json({ error: 'An item with the new name already exists.' });
        return;
      }
      fs.renameSync(srcPath, destPath);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'file.rename',
        target: `${path.basename(srcPath)} -> ${newName}`,
        details: relPath,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, newName });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Copy or move items across Home and Disk Partitions
  router.post('/transfer', (req: AuthedRequest, res) => {
    try {
      const mode = req.body?.mode === 'move' ? 'move' : 'copy';
      const items = Array.isArray(req.body?.items) ? (req.body.items as string[]) : [];
      const srcScope = parseFileScope(req.body?.srcScope);
      const srcDiskId = typeof req.body?.srcDiskId === 'string' ? req.body.srcDiskId : undefined;
      const destScope = parseFileScope(req.body?.destScope);
      const destDiskId = typeof req.body?.destDiskId === 'string' ? req.body.destDiskId : undefined;
      const destRelDir = typeof req.body?.destPath === 'string' ? req.body.destPath : '';

      if (items.length === 0) {
        res.status(400).json({ error: 'No items selected.' });
        return;
      }

      if (mode === 'move' && items.some((rel) => isPermanentHomeFolder(srcScope, rel))) {
        res.status(403).json({
          error: 'Permanent Home folders (Download, Document, Photo, Video) cannot be moved.',
        });
        return;
      }

      const srcBase = resolveScopeBase(services.paths, req.auth!.user, srcScope, mode === 'move', srcDiskId);
      const destBase = resolveScopeBase(services.paths, req.auth!.user, destScope, true, destDiskId);
      const destDir = resolveSafePath(destBase, destRelDir);
      if (!fs.existsSync(destDir) || !fs.statSync(destDir).isDirectory()) {
        res.status(400).json({ error: 'Destination directory does not exist.' });
        return;
      }

      for (const rel of items) {
        const srcPath = resolveSafePath(srcBase, rel);
        if (!fs.existsSync(srcPath)) continue;
        const name = path.basename(srcPath);
        const destPath = getUniqueTargetPath(resolveSafePath(destDir, name));

        // Prevent moving/copying a directory into itself
        if (destPath === srcPath || destPath.startsWith(srcPath + path.sep)) {
          throw new Error(`Cannot ${mode} "${name}" inside itself.`);
        }

        const stat = fs.statSync(srcPath);
        const sizeBytes = stat.isDirectory() ? calculateDirectorySize(srcPath) : stat.size;
        assertDiskSpaceAvailable(destBase, sizeBytes);
        if (destScope === 'personal' && (mode === 'copy' || srcScope !== 'personal')) {
          assertQuotaAvailable(services.paths, req.auth!.user, sizeBytes);
        }

        if (mode === 'move') {
          movePathCrossDeviceSafe(srcPath, destPath);
        } else {
          fs.cpSync(srcPath, destPath, { recursive: true });
        }

        services.db.logActivity({
          userId: req.auth!.user.id,
          username: req.auth!.user.username,
          action: mode === 'move' ? 'file.move' : 'file.copy',
          target: name,
          details: `to ${destScope}${destDiskId ? `/${destDiskId}` : ''}/${destRelDir}`,
          ipAddress: getClientIp(req),
        });
      }

      res.json({ ok: true });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Soft delete -> Trash
  router.post('/delete', (req: AuthedRequest, res) => {
    try {
      const scope = parseFileScope(req.body?.scope);
      const diskId = typeof req.body?.diskId === 'string' ? req.body.diskId : undefined;
      const items = Array.isArray(req.body?.items) ? (req.body.items as string[]) : [];

      if (items.length === 0) {
        res.status(400).json({ error: 'No items specified.' });
        return;
      }

      if (items.some((rel) => isPermanentHomeFolder(scope, rel))) {
        res.status(403).json({
          error: 'Permanent Home folders (Download, Document, Photo, Video) cannot be deleted.',
        });
        return;
      }

      const baseDir = resolveScopeBase(services.paths, req.auth!.user, scope, true, diskId);
      const userTrashDir = resolveSafePath(services.paths.trashDir, req.auth!.user.id);
      fs.mkdirSync(userTrashDir, { recursive: true });

      const diskLabel =
        scope === 'disk' && diskId
          ? resolveDiskMountById(services.paths, diskId, true).label
          : null;
      const originalMeta = scope === 'disk' ? (diskId || null) : null;

      const moved: string[] = [];
      for (const rel of items) {
        const srcPath = resolveSafePath(baseDir, rel);
        if (!fs.existsSync(srcPath)) continue;
        const stat = fs.statSync(srcPath);
        const isDir = stat.isDirectory();
        const filename = path.basename(srcPath);
        const sizeBytes = isDir ? calculateDirectorySize(srcPath) : stat.size;
        const mimeType = isDir ? 'inode/directory' : getMimeType(filename);
        const trashId = crypto.randomUUID();
        const trashRelName = `${trashId}__${filename}`;
        const trashDest = resolveSafePath(userTrashDir, trashRelName);

        movePathCrossDeviceSafe(srcPath, trashDest);

        services.db.db
          .prepare(
            `INSERT INTO trash_items (id, user_id, original_scope, original_share, original_rel_path, filename, is_dir, size_bytes, mime_type, trash_rel_name, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            trashId,
            req.auth!.user.id,
            scope,
            originalMeta,
            rel,
            filename,
            isDir ? 1 : 0,
            sizeBytes,
            mimeType,
            trashRelName,
            new Date().toISOString()
          );

        services.db.logActivity({
          userId: req.auth!.user.id,
          username: req.auth!.user.username,
          action: 'file.trash',
          target: filename,
          details: `Moved to Trash from ${scope === 'disk' ? `Disk/${diskLabel || diskId}` : 'Home'}/${rel}`,
          ipAddress: getClientIp(req),
        });
        moved.push(filename);
      }

      res.json({ ok: true, moved });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  // Trash endpoints
  router.get('/trash', (req: AuthedRequest, res) => {
    const isAdmin = req.auth!.user.role === 'master_admin';
    const baseQuery = `
      SELECT
        t.*,
        u.username AS owner_username,
        u.display_name AS owner_display_name,
        u.role AS owner_role
      FROM trash_items t
      LEFT JOIN users u ON u.id = t.user_id
    `;
    const rows = isAdmin
      ? services.db.db.prepare(`${baseQuery} ORDER BY t.deleted_at DESC`).all()
      : services.db.db.prepare(`${baseQuery} WHERE t.user_id = ? ORDER BY t.deleted_at DESC`).all(req.auth!.user.id);
    res.json({ items: rows });
  });

  router.post('/trash/restore', (req: AuthedRequest, res) => {
    try {
      const id = String(req.body?.id || '');
      const row = services.db.db.prepare('SELECT * FROM trash_items WHERE id = ?').get(id) as
        | {
            id: string;
            user_id: string;
            original_scope: string;
            original_share: string | null;
            original_rel_path: string;
            filename: string;
            size_bytes: number;
            trash_rel_name: string;
          }
        | undefined;

      if (!row) {
        res.status(404).json({ error: 'Trash item not found.' });
        return;
      }
      if (row.user_id !== req.auth!.user.id && req.auth!.user.role !== 'master_admin') {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }
      const scope = parseFileScope(row.original_scope);
      const ownerRow = services.db.db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id) as
        | UserRecord
        | undefined;
      if (!ownerRow) {
        res.status(404).json({ error: 'Owner account no longer exists.' });
        return;
      }
      const ownerUser = toSafeUser(ownerRow);

      const trashPath = resolveSafePath(path.join(services.paths.trashDir, row.user_id), row.trash_rel_name);
      const baseDir = resolveScopeBase(
        services.paths,
        ownerUser,
        scope,
        true,
        scope === 'disk' ? row.original_share || undefined : undefined
      );

      if (fs.existsSync(trashPath)) {
        const restoreBytes = Math.max(0, Number(row.size_bytes) || 0);
        assertDiskSpaceAvailable(baseDir, restoreBytes);
        if (scope === 'personal') {
          assertQuotaAvailable(services.paths, ownerUser, restoreBytes);
        }
      }

      const targetPath = getUniqueTargetPath(resolveSafePath(baseDir, row.original_rel_path));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });

      if (fs.existsSync(trashPath)) {
        movePathCrossDeviceSafe(trashPath, targetPath);
      }

      services.db.db.prepare('DELETE FROM trash_items WHERE id = ?').run(row.id);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'file.restore',
        target: row.filename,
        details: `Restored (${ownerUser.username}) to ${scope}${row.original_share ? `/${row.original_share}` : ''}/${row.original_rel_path}`,
        ipAddress: getClientIp(req),
      });

      res.json({ ok: true });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  router.delete('/trash/:id', (req: AuthedRequest, res) => {
    try {
      const id = req.params.id;
      const row = services.db.db.prepare('SELECT * FROM trash_items WHERE id = ?').get(id) as
        | { id: string; user_id: string; filename: string; trash_rel_name: string }
        | undefined;
      if (!row) {
        res.status(404).json({ error: 'Trash item not found.' });
        return;
      }
      if (row.user_id !== req.auth!.user.id && req.auth!.user.role !== 'master_admin') {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }

      const trashPath = resolveSafePath(path.join(services.paths.trashDir, row.user_id), row.trash_rel_name);
      if (fs.existsSync(trashPath)) {
        fs.rmSync(trashPath, { recursive: true, force: true });
      }
      services.db.db.prepare('DELETE FROM trash_items WHERE id = ?').run(row.id);
      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'file.purge',
        target: row.filename,
        details: 'Permanently deleted from Trash',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  router.post('/trash/empty', (req: AuthedRequest, res) => {
    try {
      const isAdmin = req.auth!.user.role === 'master_admin';
      const rows = (isAdmin
        ? services.db.db.prepare('SELECT * FROM trash_items').all()
        : services.db.db.prepare('SELECT * FROM trash_items WHERE user_id = ?').all(req.auth!.user.id)) as Array<{
        id: string;
        user_id: string;
        trash_rel_name: string;
      }>;

      for (const row of rows) {
        const trashPath = resolveSafePath(path.join(services.paths.trashDir, row.user_id), row.trash_rel_name);
        if (fs.existsSync(trashPath)) {
          fs.rmSync(trashPath, { recursive: true, force: true });
        }
        services.db.db.prepare('DELETE FROM trash_items WHERE id = ?').run(row.id);
      }

      services.db.logActivity({
        userId: req.auth!.user.id,
        username: req.auth!.user.username,
        action: 'trash.empty',
        target: `${rows.length} item(s)`,
        details: 'Emptied Trash',
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, count: rows.length });
    } catch (err: unknown) {
      sendRouteError(res, err);
    }
  });

  return router;
}

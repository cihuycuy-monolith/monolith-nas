import { useEffect, useRef } from 'react';
import { translate } from '../i18n/translations';
import type { SystemLanguageCode } from '../types/monolith';
import { apiRequest } from '../utils/api';
import { clearNotices, publishNotice, type Notice, type NoticeKind } from '../utils/activityStore';
import { formatBytes } from '../utils/format';

interface ServerJob {
  id: string;
  kind: 'copy' | 'move' | 'delete' | 'empty' | 'purge';
  title: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  totalBytes: number;
  doneBytes: number;
  items: number;
  itemsDone: number;
  error?: string;
}

interface SmbTransfer {
  id: string;
  direction: 'receive' | 'send';
  file: string;
  doneBytes: number;
  totalBytes: number;
  fileBytes: number;
  bytesPerSecond: number;
  status: 'running' | 'done';
}

interface InstallJob {
  jobId: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  progress: number;
  message: string;
  error: string | null;
}

const share = (done: number, total: number) => (total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null);

export function useServerActivity(
  signedIn: boolean,
  isAdmin: boolean,
  language: SystemLanguageCode,
  onFilesChanged: () => void,
) {
  const changed = useRef(onFilesChanged);
  changed.current = onFilesChanged;

  useEffect(() => {
    if (!signedIn) {
      clearNotices();
      return;
    }
    let active = true;
    let busy = false;
    let again = false;
    let first = true;
    let timer = 0;
    const states = new Map<string, Notice['state']>();

    const publish = (notice: Omit<Notice, 'createdAt' | 'silent'>) => {
      publishNotice({ ...notice, silent: first && notice.state !== 'running' });
    };

    const poll = async () => {
      window.clearTimeout(timer);
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      let running = false;
      try {
        const [files, installs] = await Promise.all([
          apiRequest<{ jobs: ServerJob[]; smb: SmbTransfer[] }>('/api/jobs'),
          isAdmin
            ? apiRequest<{ jobs: InstallJob[] }>('/api/apps/install-jobs')
            : Promise.resolve({ jobs: [] as InstallJob[] }),
        ]);
        if (!active) return;
        let finished = false;

        for (const job of files.jobs) {
          const state = job.status === 'done' ? 'done' : job.status === 'failed' ? 'failed' : 'running';
          running = running || state === 'running';
          const before = states.get(job.id);
          states.set(job.id, state);
          if (state !== 'running' && before !== state && !(first && before === undefined)) finished = true;
          publish({
            id: job.id,
            kind: job.kind as NoticeKind,
            title: translate(language, `notif.${job.kind}`),
            subtitle: job.title,
            percent: state === 'done' ? 100 : share(job.doneBytes, job.totalBytes) ?? share(job.itemsDone, job.items),
            detail: job.error
              || (job.totalBytes > 0
                ? `${formatBytes(state === 'done' ? job.totalBytes : job.doneBytes)} / ${formatBytes(job.totalBytes)}`
                : translate(language, 'notif.items', { done: job.itemsDone, total: job.items })),
            state,
          });
        }

        for (const smb of files.smb) {
          const state = smb.status === 'done' ? 'done' : 'running';
          running = running || state === 'running';
          const before = states.get(smb.id);
          states.set(smb.id, state);
          if (state === 'done' && before === 'running' && smb.direction === 'receive') finished = true;
          const speed = smb.bytesPerSecond > 0 ? ` · ${formatBytes(smb.bytesPerSecond)}/s` : '';
          publish({
            id: smb.id,
            kind: smb.direction === 'receive' ? 'smb-receive' : 'smb-send',
            title: translate(language, smb.direction === 'receive' ? 'notif.smbReceive' : 'notif.smbSend'),
            subtitle: smb.file,
            percent: state === 'done' ? 100 : share(smb.fileBytes, smb.totalBytes),
            detail: `${formatBytes(smb.doneBytes)}${speed}`,
            state,
          });
        }

        for (const job of installs.jobs) {
          const state = job.status === 'completed' ? 'done' : job.status === 'failed' ? 'failed' : 'running';
          running = running || state === 'running';
          publish({
            id: job.jobId,
            kind: 'install',
            title: translate(language, 'notif.install'),
            subtitle: job.name,
            percent: job.progress,
            detail: job.error || job.message,
            state,
          });
        }

        first = false;
        if (finished) changed.current();
      } catch {
        // server sedang tidak terjangkau (mis. memulai ulang); coba lagi nanti
      } finally {
        busy = false;
        if (active) {
          const delay = again ? 100 : running ? 1000 : 3500;
          again = false;
          timer = window.setTimeout(poll, delay);
        }
      }
    };

    window.addEventListener('monolith-jobs-poll', poll);
    void poll();
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener('monolith-jobs-poll', poll);
    };
  }, [signedIn, isAdmin, language]);
}

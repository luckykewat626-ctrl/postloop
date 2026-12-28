import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight async background queue with concurrency cap, retries, and atomic JSON backup.
 * Swap with BullMQ / Cloudflare Queues / Inngest when scaling horizontally.
 */
export function createJobQueue({ concurrency = 2, maxRetries = 2, backupFile = null } = {}) {
  const jobs = new Map();
  const pending = [];
  let running = 0;
  let backupTimer = null;

  function scheduleBackup() {
    if (!backupFile) return;
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => {
      try {
        fs.mkdirSync(path.dirname(backupFile), { recursive: true });
        const tmp = `${backupFile}.tmp`;
        const snapshot = {
          savedAt: new Date().toISOString(),
          jobs: [...jobs.values()].slice(-200)
        };
        fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
        fs.renameSync(tmp, backupFile); // atomic swap
      } catch (err) {
        console.error('[backup] failed:', err.message);
      }
    }, 150);
  }

  function restoreBackup() {
    if (!backupFile || !fs.existsSync(backupFile)) return 0;
    try {
      const data = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      for (const job of data.jobs || []) {
        if (job && job.id) jobs.set(job.id, job);
      }
      return jobs.size;
    } catch {
      return 0;
    }
  }

  function drain() {
    while (running < concurrency && pending.length > 0) {
      const task = pending.shift();
      running++;
      runTask(task).finally(() => {
        running--;
        drain();
      });
    }
  }

  async function runTask({ job, handler }) {
    job.status = 'running';
    job.attempts++;
    job.updatedAt = new Date().toISOString();
    try {
      job.result = await handler(job.payload);
      job.status = 'completed';
      job.error = null;
    } catch (err) {
      if (job.attempts <= maxRetries && err.code !== 'CIRCUIT_OPEN') {
        job.status = 'queued';
        pending.push({ job, handler });
      } else {
        job.status = 'failed';
        job.error = err.message || 'Job failed';
      }
    }
    job.updatedAt = new Date().toISOString();
    scheduleBackup();
  }

  function enqueue({ ownerId, type, payload, handler }) {
    const id = `job_${crypto.randomBytes(6).toString('hex')}`;
    const job = {
      id,
      ownerId,
      type,
      payload,
      status: 'queued',
      attempts: 0,
      result: null,
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    jobs.set(id, job);
    pending.push({ job, handler });
    scheduleBackup();
    setImmediate(drain);
    return job;
  }

  function get(id) {
    return jobs.get(id) || null;
  }

  function stats() {
    let queued = 0, completed = 0, failed = 0;
    for (const j of jobs.values()) {
      if (j.status === 'queued') queued++;
      else if (j.status === 'completed') completed++;
      else if (j.status === 'failed') failed++;
    }
    return { total: jobs.size, running, queued, completed, failed };
  }

  return { enqueue, get, stats, restoreBackup };
}

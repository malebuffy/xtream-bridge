import { setTimeout as delay } from 'node:timers/promises';
import { normalize } from './adapters/index.js';
import { checkPlaybackItem } from './media-probe.js';
import { HttpError } from './upstream.js';

async function scan(store, adapters, job) {
  const { source, report, controller: { signal } } = job;
  const adapter = adapters.get(source.type);
  if (!adapter) throw new HttpError(502, 'The source adapter is not installed');
  const rows = store.playbackEntries(source.id);
  const eager = new Map(), work = [];
  for (const row of rows) {
    if (row.kind === 'series') {
      if (adapter.episodes) work.push(row);
    } else {
      work.push(row);
      report.discovered++;
      if (row.kind === 'episode') {
        report.episodesDiscovered++;
        if (!eager.has(row.parent)) eager.set(row.parent, new Set());
        eager.get(row.parent).add(row.data.key);
      }
    }
  }
  report.seriesTotal = work.length - report.discovered;
  let blockedInARow = 0;

  async function check(item, entryId, parentId) {
    if (signal.aborted) return;
    let result;
    try {
      result = await checkPlaybackItem(adapter, source.config, item, report.mode,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    } catch { result = { status: 'unverified' }; }
    if (signal.aborted) return;
    report[result.status]++;
    report.checked++;
    if (result.status === 'reachable') job.passed.push({ item, entryId, parentId });
    if (result.block) {
      report.refusedLookups = (report.refusedLookups ?? 0) + 1;
      if (++blockedInARow >= 5) {
        report.stopReason = result.block;
        job.controller.abort();
        return;
      }
    } else blockedInARow = 0;
    // Pace the scan independently of normal playback and catalog sync.
    await delay(75, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
  }

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, work.length) }, async () => {
    while (!signal.aborted && next < work.length) {
      const row = work[next++];
      if (row.kind !== 'series') {
        await check(row.data, row.id);
        continue;
      }
      let episodes;
      try {
        episodes = normalize(await adapter.episodes(source.config, row.data,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)])), true);
      } catch {
        if (signal.aborted) return;
        report.seriesUnavailable++;
        episodes = [];
      }
      if (signal.aborted) return;
      report.seriesChecked++;
      const seen = new Set(eager.get(row.id));
      const discovered = episodes.filter(ep => {
        if (seen.has(ep.key)) return false;
        seen.add(ep.key);
        return true;
      });
      report.discovered += discovered.length;
      report.episodesDiscovered += discovered.length;
      for (const episode of discovered) {
        if (signal.aborted) return;
        await check(episode, null, row.id);
      }
    }
  }));
}

export function createPlaybackChecks(store, adapters) {
  const jobs = new Map();
  let active, closed = false;

  function finish(job, status) {
    job.report.status = status;
    job.report.finishedAt = new Date().toISOString();
    store.savePlaybackCheck(job.source.id, job.source.version, job.report, status === 'complete' ? job.passed : undefined);
  }

  function pump() {
    if (closed || active) return;
    const job = jobs.values().next().value;
    if (!job) return;
    const { source, report, controller } = job;
    active = job;
    job.promise = Promise.resolve().then(async () => {
      if (controller.signal.aborted || store.source(source.id)?.version !== source.version) return;
      report.status = 'running';
      await scan(store, adapters, job);
    }).then(() => finish(job, report.stopReason ? 'blocked' : controller.signal.aborted ? 'cancelled' : 'complete'))
      .catch(() => {
        controller.abort();
        try { finish(job, 'failed'); }
        catch { console.error('Could not save playback check result'); }
      }).finally(() => {
        jobs.delete(source.id);
        active = null;
        pump();
      });
  }

  function cancel(id) {
    const job = jobs.get(id);
    if (!job) return;
    job.controller.abort();
    if (job === active) job.report.status = 'cancelling';
    else {
      jobs.delete(id);
      finish(job, 'cancelled');
    }
  }

  async function idle() {
    while (active) await active.promise;
  }

  return {
    queue(source) {
      if (closed) throw new HttpError(503, 'Playback checks are shutting down');
      if (jobs.has(source.id)) return;
      if (!source.synced) throw new HttpError(409, 'Sync this source before checking links');
      const report = { scope: 'all', mode: store.playbackMode(), status: 'queued', checked: 0, discovered: 0,
        episodesDiscovered: 0, reachable: 0, noMatch: 0, unverified: 0, seriesTotal: 0, seriesChecked: 0, seriesUnavailable: 0 };
      jobs.set(source.id, { source, report, passed: [], controller: new AbortController() });
      pump();
    },
    status: id => jobs.get(id)?.report,
    cancel, idle,
    async close() {
      closed = true;
      for (const id of jobs.keys()) cancel(id);
      await idle();
    },
  };
}

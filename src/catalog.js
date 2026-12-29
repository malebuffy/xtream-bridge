import { HttpError } from './upstream.js';
import { normalize } from './adapters/index.js';

export const safeMessage = error => error instanceof HttpError ? error.message
  : ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error?.code)
    ? `Upstream connection failed (${error.code})` : 'The upstream request failed';

export function createCatalog(store, adapters, refreshMinutes) {
  const pending = new Map(), episodeCache = new Map();
  let running = 0, closed = false;
  const idleWaiters = new Set();
  function pump() {
    if (closed) return;
    for (const [id, job] of pending) {
      if (running >= 3) break;
      if (job.running) continue;
      job.running = true;
      running++;
      void sync(id).finally(() => {
        running--;
        pending.delete(id);
        if (job.again) queue(id);
        pump();
        if (!pending.size && !running) {
          for (const resolve of idleWaiters) resolve();
          idleWaiters.clear();
        }
      });
    }
  }
  async function sync(id) {
    const source = store.source(id);
    if (!source) return;
    try {
      const adapter = adapters.get(source.type);
      if (!adapter) throw new HttpError(502, 'The source adapter is not installed');
      const items = normalize(await adapter.sync(source.config, source));
      store.replaceCatalog(id, source.version, items);
    } catch (error) {
      store.failedSync(id, source.version, safeMessage(error));
    }
  }
  function queue(id, rerun = false) {
    if (closed) return;
    const old = pending.get(id);
    if (!old) pending.set(id, { running: false, again: false });
    else if (old.running && rerun) old.again = true;
    pump();
  }
  function idle() {
    return pending.size || running ? new Promise(resolve => idleWaiters.add(resolve)) : Promise.resolve();
  }
  function due() {
    for (const source of store.sources()) queue(source.id);
  }
  const timer = refreshMinutes ? setInterval(due, refreshMinutes * 60_000).unref() : null;
  if (timer) for (const source of store.sources()) {
    if (!source.synced || Date.now() - source.synced * 1000 >= refreshMinutes * 60_000) queue(source.id);
  }
  return {
    queue, idle,
    status: id => pending.has(id) ? (pending.get(id).running ? 'syncing' : 'queued') : 'idle',
    async close() {
      clearInterval(timer);
      await idle();
      closed = true;
    },
    async episodes(parent) {
      const source = store.source(parent.source);
      const adapter = adapters.get(source?.type);
      if (!adapter?.episodes || store.isPlaybackFiltered(parent.source)) return store.episodes(parent.id);
      const key = `${parent.id}:${source.version}`;
      const cached = episodeCache.get(key);
      if (cached?.until > Date.now()) return cached.promise;
      if (episodeCache.size >= 2048) episodeCache.delete(episodeCache.keys().next().value);
      const promise = (async () => {
        try {
          const items = normalize(await adapter.episodes(source.config, parent.data), true);
          if (!store.replaceEpisodes(parent, source.version, items) && !store.isPlaybackFiltered(parent.source)) return [];
          return store.episodes(parent.id);
        } catch (error) {
          episodeCache.delete(key);
          const previous = store.episodes(parent.id);
          if (previous.length) return previous;
          throw error;
        }
      })();
      episodeCache.set(key, { until: Date.now() + 15 * 60_000, promise });
      return promise;
    },
  };
}

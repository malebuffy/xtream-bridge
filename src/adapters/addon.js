import { fetchJSON, HttpError, webURL } from '../upstream.js';
import { array, field, lan, list, mediaURL, options, segment } from './common.js';
import { torrentFromStream } from '../torrent-id.js';

const kinds = { movie: 'movie', series: 'series', tv: 'live', channel: 'live' };
const fallback = { movie: 'Movies', series: 'Series', live: 'Live TV' };

function runtimeSeconds(value) {
  if (typeof value !== 'string') return undefined;
  const runtime = value.trim();
  const clock = /^(\d{1,3}):([0-5]\d):([0-5]\d)$/.exec(runtime);
  if (clock) return +clock[1] * 3600 + +clock[2] * 60 + +clock[3] || undefined;
  const parts = /^(?:(\d{1,3})\s*(?:h|hrs?|hours?)\s*)?(?:(\d{1,5})\s*(?:m|mins?|minutes?))?$/i.exec(runtime);
  if (parts) return Number(parts[1] || 0) * 3600 + Number(parts[2] || 0) * 60 || undefined;
}

export function manifestURL(value) {
  const url = webURL(value.trim().replace(/^(stremio|nuvio):\/\//i, 'https://'));
  if (!url.pathname.endsWith('/manifest.json')) url.pathname = `${url.pathname.replace(/\/+$/, '')}/manifest.json`;
  return url.href;
}

function resource(manifest, path) {
  const url = webURL(manifest);
  url.pathname = url.pathname.replace(/manifest\.json$/, path);
  return url;
}

const addonRequest = (cfg, url, type, id, action, signal) => fetchJSON(
  resource(url, `${action}/${segment(type)}/${segment(id)}.json`), { ...options(cfg), ...(signal && { signal }) },
);

async function requestStreams(cfg, url, item, signal) {
  const request = attemptSignal => addonRequest(cfg, url, item.type, item.remoteId, 'stream', attemptSignal);
  if (!signal) return request();
  const attempt = () => request(AbortSignal.any([signal, AbortSignal.timeout(6000)]));
  try { return await attempt(); }
  catch (error) {
    if (signal.aborted || error instanceof HttpError) throw error;
    return attempt(); // Retry a transient connection failure, not a rejected or empty add-on response.
  }
}

const companionURLs = cfg => [...new Set(cfg.companions.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(manifestURL))]
  .filter(url => url !== cfg.url);
const addonURLs = cfg => [cfg.url, ...companionURLs(cfg)];
const allowedHeaders = hints => Object.fromEntries(Object.entries(hints?.proxyHeaders?.request || {})
  .filter(([name, value]) => ['referer', 'origin', 'user-agent', 'authorization', 'cookie'].includes(name.toLowerCase())
    && typeof value === 'string' && !/[\r\n]/.test(value)));

export default {
  id: 'addon', label: 'Stremio / Nuvio add-on',
  fields: [
    field('url', 'Catalog add-on manifest URL', { required: true, secret: true }),
    field('companions', 'Extra metadata / streaming add-ons (one manifest URL per line)', { type: 'textarea', secret: true }),
    field('playbackFromCompanions', 'Use only companion add-ons for playback', { type: 'checkbox' }),
    field('titles', 'Optional manual IDs (one per line, e.g. movie:tt0000001)', { type: 'textarea' }),
    field('limit', 'Maximum items per catalog (1–2000)', { type: 'number', default: 300, min: 1, max: 2000 }),
    lan,
  ],
  validate(cfg) {
    cfg.url = manifestURL(cfg.url);
    const companions = companionURLs(cfg);
    if (companions.length >= 20) throw new HttpError(400, 'Use at most 20 add-ons per source');
    if (cfg.playbackFromCompanions && !companions.length) throw new HttpError(400, 'Add a companion add-on to use it for playback');
    cfg.companions = companions.join('\n');
    const titles = cfg.titles.split(/\r?\n/).filter(s => s.trim());
    if (titles.length > 200 || titles.some(s => !/^(movie|series|tv|channel):\S+/.test(s.trim())))
      throw new HttpError(400, 'Use up to 200 IDs in type:id format (movie, series, tv or channel)');
  },
  async sync(cfg) {
    const manifest = await fetchJSON(cfg.url, options(cfg));
    if (!manifest || typeof manifest.id !== 'string') throw new HttpError(502, 'Invalid add-on manifest');
    const result = [];
    for (const cat of array(manifest.catalogs).filter(cat => kinds[cat.type] && cat.id).slice(0, 40)) {
      if (array(cat.extra).some(extra => extra.isRequired && extra.name !== 'skip')) continue;
      const skip = array(cat.extra).find(extra => extra.name === 'skip');
      const seen = new Set();
      for (let offset = 0; offset < cfg.limit;) {
        const path = `catalog/${segment(cat.type)}/${segment(cat.id)}${offset || skip?.isRequired ? `/skip=${offset}` : ''}.json`;
        const response = await fetchJSON(resource(cfg.url, path), options(cfg));
        const batch = list(response?.metas);
        const fresh = batch.filter(row => row?.id && !seen.has(row.id));
        for (const row of fresh.slice(0, cfg.limit - offset)) {
          seen.add(row.id);
          result.push(toEntry(cfg, row, cat.type, cat.name || manifest.name));
        }
        offset += batch.length;
        if (!skip || !fresh.length || !batch.length) break;
      }
    }
    for (const line of cfg.titles.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      const colon = line.indexOf(':');
      const type = line.slice(0, colon), id = line.slice(colon + 1);
      let meta;
      for (const url of addonURLs(cfg)) {
        try { meta = (await addonRequest(cfg, url, type, id, 'meta')).meta; } catch { continue; }
        if (meta) break;
      }
      result.push(toEntry(cfg, { ...meta, id }, type, fallback[kinds[type]]));
    }
    const entries = [...new Map(result.map(entry => [`${entry.kind}:${entry.key}`, entry])).values()];
    if (!entries.length) throw new HttpError(502, 'No supported catalog items; add manual IDs or choose a catalog add-on');
    return entries;
  },
  async episodes(cfg, item, signal) {
    for (const url of addonURLs(cfg)) {
      if (signal?.aborted) break;
      try {
        const { meta } = await addonRequest(cfg, url, item.type, item.remoteId, 'meta', signal);
        const episodes = array(meta?.videos).filter(row => row.id && (row.episode ?? row.number) != null).slice(0, 5000);
        if (episodes.length) return episodes.map(row => ({ kind: 'episode', key: row.id, type: item.type, remoteId: row.id,
          name: row.title || row.name || `Episode ${row.episode ?? row.number}`, season: Number(row.season ?? 1),
          episode: Number(row.episode ?? row.number), duration: runtimeSeconds(row.runtime) || runtimeSeconds(meta.runtime) || item.duration,
          icon: mediaURL(row.thumbnail, url), plot: row.overview || row.description, ext: 'mp4' }));
      } catch { continue; }
    }
    throw new HttpError(502, 'No configured add-on returned episodes for this series');
  },
  async *playbackCandidates(cfg, item, signal, onLookupError) {
    for (const url of cfg.playbackFromCompanions ? companionURLs(cfg) : addonURLs(cfg)) {
      if (signal?.aborted) break;
      try {
        const response = await requestStreams(cfg, url, item, signal);
        for (const row of array(response?.streams)) {
          const direct = mediaURL(row?.url);
          if (direct) yield { url: direct, headers: allowedHeaders(row.behaviorHints) };
          const torrent = torrentFromStream(row);
          if (torrent) yield { torrent, url: torrent.magnet };
        }
      } catch (error) { onLookupError?.(error); }
    }
  },
  async resolve(cfg, item, signal) {
    for await (const candidate of this.playbackCandidates(cfg, item, signal)) return candidate;
    throw new HttpError(502, 'No configured add-on returned a playable HTTP(S) or torrent stream for this title');
  },
};

function toEntry(cfg, row, type, category) {
  const kind = kinds[type];
  return { kind, key: `${type}:${row.id}`, remoteId: row.id, type, name: row.name || row.id,
    category: category || fallback[kind], ext: kind === 'live' ? 'm3u8' : 'mp4',
    icon: mediaURL(row.poster || row.logo, cfg.url), plot: row.description, year: row.releaseInfo,
    rating: row.imdbRating, duration: runtimeSeconds(row.runtime) };
}

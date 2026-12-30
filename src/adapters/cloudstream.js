import { fetchJSON, HttpError, webURL } from '../upstream.js';
import addon from './addon.js';
import { array, endpoint, field, lan, mediaURL, options, segment } from './common.js';
import { torrentFromStream } from '../torrent-id.js';

const movieTypes = new Set(['Movie', 'AnimeMovie', 'Documentary', 'Torrent']);
const seriesTypes = new Set(['TvSeries', 'Cartoon', 'Anime', 'OVA', 'AsianDrama']);
const headerNames = new Set(['referer', 'origin', 'user-agent', 'authorization', 'cookie']);
const repoHint = 'This is a CloudStream repository of plugin files. Run those plugins in a CloudStream server, then enter that server URL. A Stremio-compatible CloudStream bridge can be added with its manifest.json URL.';

const kindFor = type => {
  const name = typeof type === 'string' ? type : type?.name;
  if (movieTypes.has(name)) return 'movie';
  if (seriesTypes.has(name)) return 'series';
  if (name === 'Live') return 'live';
};

const seconds = value => {
  const duration = Number(value);
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  return Math.round(duration <= 600 ? duration * 60 : duration);
};

const auth = cfg => cfg.password ? { Authorization: `Bearer ${cfg.password}` } : {};
const isManifest = url => webURL(url).pathname.endsWith('/manifest.json');
const addonConfig = cfg => ({
  url: cfg.url, companions: '', titles: '', limit: cfg.limit, allowPrivate: cfg.allowPrivate, playbackFromCompanions: false,
});

function safeHeaders(row) {
  const pairs = [
    ...(row?.referer ? [['referer', row.referer]] : []),
    ...Object.entries(row?.headers || {}),
  ];
  return Object.fromEntries(pairs.filter(([name, value]) => headerNames.has(String(name).toLowerCase())
    && typeof value === 'string' && value && !/[\r\n]/.test(value)));
}

function rows(value) {
  if (Array.isArray(value)) return value;
  return array(value?.items || value?.list || value?.providers || value?.links || value?.extractorLinks);
}

function episodesOf(loaded) {
  if (Array.isArray(loaded?.episodes)) return loaded.episodes;
  if (loaded?.episodes && typeof loaded.episodes === 'object') return Object.values(loaded.episodes).flat();
  return [];
}

async function request(cfg, path, query, signal, init = {}) {
  return fetchJSON(endpoint(cfg.url, path, query), {
    ...options(cfg, { ...auth(cfg), ...init.headers }), method: init.method, body: init.body, ...(signal && { signal }),
  });
}

async function providers(cfg, signal) {
  const payload = await request(cfg, 'providers', {}, signal);
  const selected = new Set(cfg.provider.split(',').map(name => name.trim().toLowerCase()).filter(Boolean));
  return rows(payload).filter(row => row?.name && (!selected.size || selected.has(String(row.name).toLowerCase())));
}

async function catalog(cfg, provider, signal) {
  const sections = rows(await request(cfg, `providers/${segment(provider.name)}/main-pages`, {}, signal).catch(() => []));
  const pages = sections.length ? sections : [{ name: provider.name, data: '' }];
  const items = [];
  for (const section of pages) {
    if (items.length >= cfg.limit) break;
    for (let page = 1; page <= 50 && items.length < cfg.limit; page++) {
      const response = await request(cfg, `providers/${segment(provider.name)}/main-page`, {
        page, data: section.data || section.url || '',
      }, signal);
      const lists = array(response?.items).some(row => array(row.list).length) ? response.items : [{ list: rows(response) }];
      const batch = lists.flatMap(list => rows(list.list || list));
      for (const row of batch) {
        const kind = kindFor(row.type);
        const url = typeof row.url === 'string' ? row.url : '';
        if (!kind || !url || !row.name) continue;
        items.push({
          kind, key: `${provider.name}\n${url}`, provider: provider.name, remoteId: url, name: row.name,
          category: section.name || provider.name, icon: mediaURL(row.posterUrl || row.poster),
          ext: kind === 'live' ? 'm3u8' : 'mp4', year: row.year, plot: row.plot, duration: seconds(row.duration),
        });
        if (items.length >= cfg.limit) break;
      }
      if (!batch.length || response?.hasNext === false) break;
    }
  }
  return items;
}

async function load(cfg, item, signal) {
  const loaded = await request(cfg, `providers/${segment(item.provider)}/load`, { url: item.remoteId }, signal);
  if (!loaded || typeof loaded !== 'object') throw new HttpError(502, 'CloudStream did not return title details');
  return loaded;
}

async function links(cfg, provider, data, signal) {
  if (!data) return [];
  const response = await request(cfg, `providers/${segment(provider)}/links`, {}, signal, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data, isCasting: false }),
  });
  return rows(response).flatMap(row => {
    const value = typeof row === 'string' ? row : row?.url;
    const url = mediaURL(value);
    if (url) return [{ url, headers: typeof row === 'string' ? {} : safeHeaders(row) }];
    const torrent = torrentFromStream(typeof row === 'string' ? { url: row } : row);
    return torrent ? [{ torrent, url: torrent.magnet }] : [];
  });
}

export default {
  id: 'cloudstream', label: 'CloudStream',
  fields: [
    field('url', 'CloudStream server URL or bridge manifest URL', { type: 'url', required: true }),
    field('password', 'Server password (optional)', { secret: true, boundTo: 'url' }),
    field('provider', 'Providers (optional; comma-separated names, blank for all)'),
    field('limit', 'Maximum catalog items (1–2000)', { type: 'number', default: 300, min: 1, max: 2000 }),
    lan,
  ],
  validate(cfg) {
    const url = webURL(cfg.url);
    if (/\/(?:repo|plugins)\.json$/i.test(url.pathname)) throw new HttpError(400, repoHint);
    cfg.url = url.href;
  },
  async sync(cfg) {
    if (isManifest(cfg.url)) return addon.sync(addonConfig(cfg));
    const available = await providers(cfg);
    if (!available.length) throw new HttpError(502, 'CloudStream returned no matching providers');
    const entries = [];
    for (const provider of available) {
      if (entries.length >= cfg.limit) break;
      entries.push(...(await catalog({ ...cfg, limit: cfg.limit - entries.length }, provider)));
    }
    const unique = [...new Map(entries.map(entry => [`${entry.kind}:${entry.key}`, entry])).values()];
    if (!unique.length) throw new HttpError(502, 'CloudStream providers did not return movies, series, or live channels');
    return unique;
  },
  async episodes(cfg, item, signal) {
    if (isManifest(cfg.url)) return addon.episodes(addonConfig(cfg), item, signal);
    const loaded = await load(cfg, item, signal);
    const episodes = episodesOf(loaded).filter(row => row?.data).slice(0, 5000);
    if (!episodes.length) throw new HttpError(502, 'CloudStream did not return episodes for this series');
    return episodes.map((row, index) => ({
      kind: 'episode', key: String(row.data), provider: item.provider, remoteId: String(row.data),
      name: row.name || `Episode ${row.episode || index + 1}`, season: Number(row.season ?? 1),
      episode: Number(row.episode ?? index + 1), icon: mediaURL(row.posterUrl), plot: row.description,
      duration: seconds(row.duration) || seconds(loaded.duration), ext: 'mp4',
    }));
  },
  async *playbackCandidates(cfg, item, signal, onLookupError) {
    if (isManifest(cfg.url)) {
      yield* addon.playbackCandidates(addonConfig(cfg), item, signal, onLookupError);
      return;
    }
    try {
      const data = item.kind === 'episode' ? item.remoteId : (await load(cfg, item, signal)).dataUrl;
      for (const candidate of await links(cfg, item.provider, data, signal)) yield candidate;
    } catch (error) { onLookupError?.(error); }
  },
  async resolve(cfg, item, signal) {
    for await (const candidate of this.playbackCandidates(cfg, item, signal)) return candidate;
    throw new HttpError(502, 'CloudStream did not return a direct HTTP(S) stream for this title');
  },
  requestOptions(cfg, url) {
    return options(cfg, cfg.password && webURL(url).origin === webURL(cfg.url).origin ? auth(cfg) : {});
  },
};

import { HttpError } from './upstream.js';
import { now } from './auth.js';

const encode = encodeURIComponent;
export const identifier = value => /^[1-9]\d{0,14}$/.test(value || '') ? Number(value) : null;
const kinds = { live: 'live', vod: 'movie', series: 'series' };
const num = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const durationInfo = value => {
  const seconds = Math.max(0, Math.round(num(value)));
  return { duration_secs: seconds, duration: [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':') };
};
const attr = value => String(value ?? '').replace(/["\r\n]/g, ' ').trim();
const describe = data => ({
  name: data.name, plot: data.plot || '', year: data.year || '', rating: String(data.rating || '0'),
  rating_5based: Math.min(5, num(data.rating) / 2), genre: data.category || '',
});
const route = (base, kind, user, pass, item, ext) => `${base}/${kind}/${encode(user)}/${encode(pass)}/${item}${ext ? `.${ext}` : ''}`;
const artwork = (base, user, pass, row) => row.data.icon ? route(base, 'art', user, pass, row.id) : '';
const tvId = row => row.data.epg ? `${row.source}:${attr(row.data.epg)}` : '';
export const json = (res, value, status = 200) =>
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
export const text = (res, value, type = 'text/plain; charset=utf-8', status = 200) =>
  res.writeHead(status, { 'Content-Type': type }).end(value);

function rowInfo(base, user, pass, row, num) {
  const { data, id, category } = row;
  const cover = artwork(base, user, pass, row);
  const common = { num, name: data.name, title: data.name, category_id: String(category), category_ids: [category] };
  if (row.kind === 'series') return { ...common, ...describe(data), series_id: id, cover, last_modified: '0',
    cast: '', director: '', releaseDate: '', backdrop_path: [], youtube_trailer: '', episode_run_time: '' };
  return { ...common, stream_id: id, stream_type: row.kind === 'movie' ? 'movie' : 'live', stream_icon: cover,
    added: '0', custom_sid: '', direct_source: '', ...(row.kind === 'live' ? { epg_channel_id: tvId(row),
      tv_archive: data.tvArchive ? 1 : 0, tv_archive_duration: data.tvArchive ? Number(data.tvArchiveDuration) || 0 : 0,
      is_adult: 0 } : { container_extension: data.ext,
      rating: String(data.rating || '0'), rating_5based: describe(data).rating_5based }) };
}

export function createXtream(store, adapters, catalog, epg = null) {
  return {
    async api(res, ctx, query) {
      const { account, base, user, pass } = ctx;
      const action = query.get('action') || '';
      if (!action) {
        const url = new URL(base);
        const secure = url.protocol === 'https:';
        return json(res, {
          user_info: { username: user, password: pass, message: 'Xtream Bridge', auth: 1, status: 'Active',
            exp_date: account.expires == null ? null : String(account.expires), is_trial: '0', active_cons: '0',
            created_at: String(account.created), max_connections: '0', allowed_output_formats: ['ts', 'm3u8'] },
          server_info: { url: url.hostname, port: url.port || (secure ? '443' : '80'), https_port: secure ? url.port || '443' : '443',
            server_protocol: url.protocol.slice(0, -1), timezone: 'UTC', timestamp_now: now(),
            time_now: new Date().toISOString().slice(0, 19).replace('T', ' ') },
        });
      }
      const categories = /^get_(live|vod|series)_categories$/.exec(action);
      if (categories) return json(res, store.categories(account.id, kinds[categories[1]]).map(row => ({
        category_id: String(row.id), category_name: `${row.source_name} · ${row.name}`, parent_id: 0,
      })));
      const streams = { get_live_streams: 'live', get_vod_streams: 'movie', get_series: 'series' };
      if (Object.hasOwn(streams, action)) {
        const id = query.get('category_id');
        const category = id && id !== '0' ? identifier(id) : null;
        if (id && id !== '0' && !category) return json(res, []);
        return json(res, store.entries(account.id, streams[action], category).map((row, i) => rowInfo(base, user, pass, row, i + 1)));
      }
      if (action === 'get_vod_info') {
        const row = store.entry(account.id, identifier(query.get('vod_id')), 'movie');
        if (!row) return json(res, { info: [], movie_data: [] });
        const cover = artwork(base, user, pass, row);
        return json(res, { info: { ...describe(row.data), movie_image: cover, cover_big: cover,
          ...durationInfo(row.data.duration) }, movie_data: rowInfo(base, user, pass, row, 1) });
      }
      if (action === 'get_series_info') {
        const row = store.entry(account.id, identifier(query.get('series_id')), 'series');
        if (!row) return json(res, { info: [], episodes: {}, seasons: [] });
        const episodes = {};
        const loaded = await catalog.episodes(row);
        if (!store.entry(account.id, row.id, 'series')) throw new HttpError(404, 'Series no longer available');
        const children = store.isPlaybackFiltered(row.source) ? store.episodes(row.id) : loaded;
        for (const ep of children.sort((a, b) => num(a.data.episode) - num(b.data.episode))) {
          const season = Math.max(0, num(ep.data.season ?? 1));
          (episodes[season] ||= []).push({ id: String(ep.id), episode_num: num(ep.data.episode), title: ep.data.name,
            container_extension: ep.data.ext, info: { plot: ep.data.plot || '', ...durationInfo(ep.data.duration),
              movie_image: artwork(base, user, pass, ep) }, season, added: '0', custom_sid: '', direct_source: '' });
        }
        return json(res, { info: rowInfo(base, user, pass, row, 1), episodes, seasons: Object.keys(episodes).map(s => ({
          id: Number(s), season_number: Number(s), name: `Season ${s}`, episode_count: episodes[s].length,
        })) });
      }
      if (['get_short_epg', 'get_simple_data_table'].includes(action)) {
        const row = store.entry(account.id, identifier(query.get('stream_id')), 'live');
        const source = row && store.source(row.source);
        const adapter = source && adapters.get(source.type);
        const limit = Math.max(1, Math.min(100, Number(query.get('limit')) || 4));
        const full = action === 'get_simple_data_table';
        const data = adapter?.epg ? await adapter.epg(source.config, row.data, full, limit)
          : epg && row ? await epg.channel(row, source, full, limit) : [];
        return json(res, { epg_listings: data.map(item => ({ ...item, channel_id: tvId(row) })) });
      }
      return json(res, []);
    },
    playlist(res, { account, base, user, pass }, query) {
      const xml = `${base}/xmltv.php?${new URLSearchParams({ username: user, password: pass })}`;
      const plain = query.get('type') === 'm3u';
      const lines = [epg && !plain ? `#EXTM3U x-tvg-url="${xml}"` : '#EXTM3U'];
      for (const kind of ['live', 'movie']) {
        for (const row of store.entries(account.id, kind)) {
          const icon = artwork(base, user, pass, row);
          const details = plain ? '' : ` tvg-id="${tvId(row)}" tvg-name="${attr(row.data.name)}" tvg-logo="${icon}" group-title="${attr(row.source_name)} · ${attr(row.data.category)}"`;
          lines.push(`#EXTINF:-1${details},${attr(row.data.name)}`,
            route(base, kind, user, pass, row.id, row.data.ext));
        }
      }
      return text(res, `${lines.join('\n')}\n`, 'audio/x-mpegurl; charset=utf-8');
    },
    async xmltv(res, { account }) {
      const xml = epg ? await epg.xmltv(store.entries(account.id, 'live')) : '<?xml version="1.0" encoding="UTF-8"?><tv></tv>';
      return text(res, xml, 'application/xml; charset=utf-8');
    },
  };
}

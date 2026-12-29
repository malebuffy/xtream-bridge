import { extension, HttpError } from '../upstream.js';
import { api, array, endpoint, field, lan, list, mediaURL, segment } from './common.js';

const request = (cfg, action, extra = {}, signal) => api(cfg, 'player_api.php', {
  username: cfg.username, password: cfg.password, action, ...extra,
}, undefined, signal);
const stream = (cfg, kind, id, container) => endpoint(cfg.url,
  `${kind}/${segment(cfg.username)}/${segment(cfg.password)}/${segment(id)}.${container}`).href;
const liveExt = cfg => cfg.format || 'ts';

export default {
  id: 'xtream', label: 'Upstream Xtream account',
  fields: [
    field('url', 'Server base URL', { type: 'url', required: true }),
    field('username', 'Upstream username', { required: true, secret: true, boundTo: 'url' }),
    field('password', 'Upstream password', { required: true, secret: true, boundTo: 'url' }),
    field('format', 'Upstream live format', { type: 'select', values: { ts: 'MPEG-TS', m3u8: 'HLS (M3U8)' } }),
    field('content', 'Import', { type: 'select', values: { all: 'Live, movies and series', live: 'Live only' } }),
    lan,
  ],
  async sync(cfg) {
    const account = await request(cfg);
    if (Number(account?.user_info?.auth) !== 1)
      throw new HttpError(502, 'Upstream did not accept the Xtream account');
    const kinds = [['live', 'get_live_categories', 'get_live_streams', 'Live TV']];
    if (cfg.content !== 'live') kinds.push(['movie', 'get_vod_categories', 'get_vod_streams', 'Movies'],
      ['series', 'get_series_categories', 'get_series', 'Series']);
    return (await Promise.all(kinds.map(async ([kind, cats, streams, fallback]) => {
      const categories = new Map(list(await request(cfg, cats)).map(row => [String(row.category_id), row.category_name]));
      return list(await request(cfg, streams)).filter(row => row.series_id != null || row.stream_id != null).map(row => {
        const key = String(kind === 'series' ? row.series_id : row.stream_id);
        const ext = kind === 'live' ? liveExt(cfg) : extension(row.container_extension);
        return {
          key, kind, name: row.name || row.title, category: categories.get(String(row.category_id)) || fallback,
          icon: mediaURL(row.stream_icon || row.cover, cfg.url), plot: row.plot, year: row.year, rating: row.rating,
          epg: row.epg_channel_id, ext, url: kind === 'series' ? undefined : stream(cfg, kind, key, ext),
        };
      });
    }))).flat();
  },
  async episodes(cfg, item, signal) {
    const { episodes } = await request(cfg, 'get_series_info', { series_id: item.key }, signal);
    if (!episodes || typeof episodes !== 'object') throw new HttpError(502, 'Upstream series did not include episodes');
    return Object.entries(episodes).flatMap(([season, rows]) => array(rows).filter(row => row.id != null).map(row => {
      const ext = extension(row.container_extension);
      return { kind: 'episode', key: String(row.id), name: row.title || `Episode ${row.episode_num}`,
        season: Number(row.season ?? season), episode: Number(row.episode_num), ext,
        url: stream(cfg, 'series', row.id, ext), plot: row.info?.plot,
        duration: Number(row.info?.duration_secs), icon: mediaURL(row.info?.movie_image, cfg.url) };
    }));
  },
  async epg(cfg, item, full, limit) {
    const data = await request(cfg, full ? 'get_simple_data_table' : 'get_short_epg', { stream_id: item.key, limit });
    return array(data?.epg_listings).map(row => ({ ...row, has_archive: 0 }));
  },
  guide(cfg) {
    return endpoint(cfg.url, 'xmltv.php', { username: cfg.username, password: cfg.password }).href;
  },
};

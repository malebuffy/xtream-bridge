import { extension } from '../upstream.js';
import { api, array, field, lan, mediaURL, options, pages, segment } from './common.js';

const auth = cfg => ({ Accept: 'application/json', 'X-Plex-Token': cfg.token });
const get = (cfg, path, query, extra) => api(cfg, path, query, { ...auth(cfg), ...extra });
const originURL = (cfg, path) => {
  const url = mediaURL(path, cfg.url);
  return url && new URL(url).origin === new URL(cfg.url).origin ? url : undefined;
};
const page = (cfg, path, query) => pages((start, size) => get(cfg, path, query, {
  'X-Plex-Container-Start': String(start), 'X-Plex-Container-Size': String(size),
}), data => ({
  items: data.MediaContainer?.Metadata ?? (data.MediaContainer?.size === 0 ? [] : undefined),
  total: data.MediaContainer?.totalSize,
}));

export default {
  id: 'plex', label: 'Plex Media Server',
  fields: [
    field('url', 'Plex Media Server base URL', { type: 'url', required: true }),
    field('token', 'X-Plex-Token for this server', { required: true, secret: true, boundTo: 'url' }),
    lan,
  ],
  async sync(cfg) {
    const response = await get(cfg, 'library/sections');
    const sections = response.MediaContainer;
    if (!sections) throw new Error('Invalid Plex library response');
    const result = [];
    for (const section of array(sections.Directory)) {
      if (!['movie', 'show'].includes(section.type)) continue;
      const path = `library/sections/${segment(section.key)}/all`;
      const items = await page(cfg, path, { type: section.type === 'movie' ? 1 : 2 });
      if (section.type === 'show' && items.length) items.push(...await page(cfg, path, { type: 4 }));
      for (const row of items) {
        const kind = { movie: 'movie', show: 'series', episode: 'episode' }[row.type];
        if (!kind || row.ratingKey == null || (kind === 'episode' && row.grandparentRatingKey == null)) continue;
        const medium = array(row.Media).find(media => array(media.Part).some(part => part.key));
        const part = array(medium?.Part).find(part => part.key);
        result.push({ kind, key: String(row.ratingKey), name: row.title, category: section.title,
          icon: originURL(cfg, row.thumb), url: originURL(cfg, part?.key), ext: extension(part?.container || medium?.container),
          plot: row.summary, year: row.year, rating: row.rating, parent: String(row.grandparentRatingKey),
          season: row.parentIndex, episode: row.index, duration: Math.floor((row.duration || 0) / 1000) });
      }
    }
    return result;
  },
  requestOptions(cfg, url, purpose) {
    return options(cfg, new URL(url).origin === new URL(cfg.url).origin && purpose !== 'api'
      ? { 'X-Plex-Token': cfg.token } : {});
  },
};

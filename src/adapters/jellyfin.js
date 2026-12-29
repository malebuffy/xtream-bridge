import { extension } from '../upstream.js';
import { api, endpoint, field, lan, options, pages, segment } from './common.js';

const auth = cfg => ({ 'X-Emby-Token': cfg.token });
const image = (cfg, id) => endpoint(cfg.url, `Items/${segment(id)}/Images/Primary`, { maxWidth: 480 }).href;
const ext = row => extension(row.Container?.split(',')[0]);
const stream = (cfg, row) => endpoint(cfg.url, `Videos/${segment(row.Id)}/stream`, { static: 'true' }).href;

export default {
  id: 'jellyfin', label: 'Jellyfin server',
  fields: [
    field('url', 'Server base URL', { type: 'url', required: true }),
    field('token', 'Jellyfin API key or user access token', { required: true, secret: true, boundTo: 'url' }),
    field('userId', 'Jellyfin user ID (optional, scopes accessible libraries)'),
    lan,
  ],
  async sync(cfg) {
    const items = await pages((start, limit) => api(cfg, 'Items', {
      UserId: cfg.userId, Recursive: 'true', IncludeItemTypes: 'Movie,Series,Episode',
      Fields: 'Overview,Genres,MediaSources', EnableTotalRecordCount: 'true', StartIndex: start, Limit: limit,
    }, auth(cfg)), res => ({ items: res.Items, total: res.TotalRecordCount }));
    return items.filter(row => row.Id).flatMap(row => {
      const kind = { Movie: 'movie', Series: 'series', Episode: 'episode' }[row.Type];
      if (!kind || (kind === 'episode' && !row.SeriesId)) return [];
      return [{ kind, key: row.Id, name: row.Name, category: row.Genres?.[0] || (kind === 'movie' ? 'Movies' : 'Series'),
        icon: row.ImageTags?.Primary ? image(cfg, row.Id) : undefined, url: kind === 'series' ? undefined : stream(cfg, row),
        ext: ext(row.MediaSources?.[0] || row), plot: row.Overview, year: row.ProductionYear, rating: row.CommunityRating,
        parent: row.SeriesId, season: row.ParentIndexNumber, episode: row.IndexNumber,
        duration: Math.floor((row.RunTimeTicks || 0) / 10_000_000) }];
    });
  },
  requestOptions(cfg, url) {
    return options(cfg, new URL(url).origin === new URL(cfg.url).origin ? auth(cfg) : {});
  },
};

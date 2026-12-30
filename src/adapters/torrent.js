import { HttpError } from '../upstream.js';
import { field, lan } from './common.js';
import { parseTorrentRef } from '../torrent-id.js';

export default {
  id: 'torrent', label: 'Torrent / magnet',
  fields: [
    field('magnet', 'Magnet URI or info hash', { secret: true }),
    field('url', 'Torrent file URL', { type: 'url' }),
    field('fileIdx', 'File index (optional, 0-based)'),
    field('mode', 'Content type', { type: 'select', values: { movie: 'Movie', live: 'Live channel', series: 'Series episode' } }),
    lan,
  ],
  validate(config) {
    const magnet = config.magnet ? parseTorrentRef(config.magnet) : null;
    if (config.magnet && !magnet) throw new HttpError(400, 'Enter a magnet URI or info hash');
    if (!magnet && !config.url) throw new HttpError(400, 'Provide a magnet URI, info hash, or torrent file URL');
    if (magnet) config.magnet = magnet.magnet;
    if (config.fileIdx !== '' && config.fileIdx != null) {
      const fileIdx = Number(config.fileIdx);
      if (!Number.isInteger(fileIdx) || fileIdx < 0 || fileIdx > 10_000)
        throw new HttpError(400, 'File index must be a whole number from 0 to 10000');
      config.fileIdx = fileIdx;
    } else config.fileIdx = undefined;
  },
  async sync(cfg, source) {
    const torrent = parseTorrentRef(cfg.magnet) || { torrentUrl: cfg.url };
    if (Number.isInteger(cfg.fileIdx)) torrent.fileIdx = cfg.fileIdx;
    else if (cfg.fileIdx !== undefined && cfg.fileIdx !== '') torrent.fileIdx = Number(cfg.fileIdx);
    const kind = cfg.mode === 'live' ? 'live' : cfg.mode === 'series' ? 'episode' : 'movie';
    const item = {
      kind, key: 'torrent', name: source.name, category: kind === 'live' ? 'Live TV' : kind === 'episode' ? 'Series' : 'Movies',
      torrent, ext: 'ts',
    };
    if (kind !== 'episode') return [item];
    return [
      { kind: 'series', key: 'series', name: source.name, category: 'Series' },
      { ...item, parent: 'series', season: 1, episode: 1 },
    ];
  },
};

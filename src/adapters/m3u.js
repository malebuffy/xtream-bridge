import { createHash } from 'node:crypto';
import { fetchText, HttpError, urlExtension } from '../upstream.js';
import { field, lan, mediaURL, options } from './common.js';
import { parseTorrentRef } from '../torrent-id.js';

function playableURL(value, base) {
  const torrent = parseTorrentRef(value);
  if (torrent) return torrent.magnet;
  return mediaURL(value, base);
}

const movieExt = new Set(['mp4', 'mkv', 'avi', 'mov', 'webm', 'm4v']);
const hash = value => createHash('sha256').update(value).digest('hex');

export function parseEpisodeTitle(title) {
  const text = String(title || '').trim();
  const patterns = [
    /^(.*?)(?:[\s._-]+)?[Ss](\d{1,2})[\s._-]*[Ee](\d{1,3})(?:$|[\s._:-]+(.*))$/,
    /^(.*?)[\s._-]+(\d{1,2})x(\d{1,3})(?:$|[\s._:-]+(.*))$/i,
    /^(.*?)[\s._-]+Season\s*(\d{1,2})\s*Episode\s*(\d{1,3})(?:$|[\s._:-]+(.*))$/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const series = match[1].replace(/[\s._:-]+$/, '').trim();
    const season = Number(match[2]), episode = Number(match[3]);
    if (season < 0 || episode < 1) continue;
    return { series, season, episode, episodeTitle: match[4]?.replace(/^[\s._:-]+/, '').trim() };
  }
  return null;
}

function hashedRows(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.identity, (counts.get(row.identity) || 0) + 1);
  return rows.map(({ identity, ...row }) => {
    const key = counts.get(identity) === 1 ? identity : JSON.stringify([identity, row.name, row.category, row.url]);
    return { ...row, key: hash(key) };
  });
}

function seriesCatalog(rows) {
  const shows = new Map(), items = [], episodeCounts = new Map(), unparsed = new Map();
  for (const row of rows) {
    const parsed = parseEpisodeTitle(row.name);
    const seriesName = parsed?.series || row.attrs['group-title'] || row.name;
    const category = row.attrs['group-title'] || 'Series';
    const seriesIdentity = JSON.stringify(['series', seriesName, category]);
    if (!shows.has(seriesIdentity)) {
      const show = { kind: 'series', key: hash(seriesIdentity), name: seriesName, category, icon: row.icon };
      shows.set(seriesIdentity, show);
      items.push(show);
    }
    const show = shows.get(seriesIdentity);
    if (!show.icon && row.icon) show.icon = row.icon;
    let season = parsed?.season ?? 1, episode = parsed?.episode;
    if (!parsed) {
      episode = (unparsed.get(seriesIdentity) || 0) + 1;
      unparsed.set(seriesIdentity, episode);
    }
    const episodeIdentity = JSON.stringify(['episode', seriesIdentity, season, episode, row.url]);
    episodeCounts.set(episodeIdentity, (episodeCounts.get(episodeIdentity) || 0) + 1);
    items.push({
      kind: 'episode', identity: episodeIdentity, parent: show.key,
      name: parsed?.episodeTitle || (parsed ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}` : row.name),
      season, episode, url: row.url, ext: row.ext, icon: row.icon, duration: row.duration, category,
    });
  }
  return items.map(item => {
    if (item.kind !== 'episode') return item;
    const { identity, category, ...episode } = item;
    const key = episodeCounts.get(identity) === 1 ? identity : JSON.stringify([identity, episode.name]);
    return { ...episode, key: hash(key) };
  });
}

export function parseM3U(text, base, mode = 'live') {
  const rows = [];
  let info;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-')) throw new HttpError(400, 'This is an HLS playlist. Add it as a single channel URL instead.');
    if (line.startsWith('#EXTINF:')) {
      const body = line.slice(8);
      let quoted = false, i = 0;
      for (; i < body.length; i++) {
        if (body[i] === '"') quoted = !quoted;
        if (!quoted && body[i] === ',') break;
      }
      const attrs = Object.fromEntries([...body.slice(0, i).matchAll(/([\w-]+)="([^"]*)"/g)]
        .map(([, k, v]) => [k.toLowerCase(), v]));
      const duration = Number(body.slice(0, i).trim().split(/\s+/, 1)[0]);
      info = { attrs, title: body.slice(i + 1).trim() || attrs['tvg-name'], duration: duration > 0 ? duration : undefined };
    } else if (line.startsWith('#EXTGRP:') && info) {
      info.attrs['group-title'] ||= line.slice(8).trim();
    } else if (line && !line.startsWith('#')) {
      const url = playableURL(line, base);
      if (url) {
        const attrs = info?.attrs || {};
        const torrent = parseTorrentRef(url);
        const ext = torrent ? 'ts' : urlExtension(url, 'ts');
        const name = info?.title || 'Untitled stream';
        const parsed = parseEpisodeTitle(name);
        const kind = mode === 'auto'
          ? (parsed ? 'series' : torrent || movieExt.has(ext) ? 'movie' : 'live')
          : mode;
        const category = attrs['group-title'] || (kind === 'live' ? 'Live TV' : kind === 'series' ? 'Series' : 'Movies');
        const epg = attrs['tvg-id'];
        const identity = JSON.stringify([kind, epg ? ['epg', epg] : info?.title ? ['title', name, category] : ['url', url]]);
        rows.push({
          kind, identity, name, category, url, ext, icon: mediaURL(attrs['tvg-logo'], base), epg,
          duration: info?.duration, attrs,
        });
      }
      info = undefined;
    }
  }
  if (mode === 'series') return seriesCatalog(rows);
  if (mode !== 'auto') return hashedRows(rows.map(({ attrs, ...row }) => row));
  const plain = hashedRows(rows.filter(row => row.kind !== 'series').map(({ attrs, ...row }) => row));
  return [...plain, ...seriesCatalog(rows.filter(row => row.kind === 'series'))];
}

export default {
  id: 'm3u', label: 'M3U playlist / single channel',
  fields: [
    field('input', 'Input', { type: 'select', values: { playlist: 'M3U file or URL', channel: 'Single channel URL' } }),
    field('url', 'Playlist or channel URL', { type: 'url' }),
    field('playlist', 'M3U file contents', { type: 'playlist', boundTo: 'url' }),
    field('mode', 'Content type', { type: 'select', values: {
      live: 'Live channels', movie: 'Movies', series: 'Series', auto: 'Detect automatically',
    } }),
    field('guide', 'XMLTV guide URL (optional; overrides M3U header)', { type: 'url' }),
    lan,
  ],
  validate(config) {
    if ((config.input === 'channel' && !config.url) || (!config.playlist && !config.url))
      throw new HttpError(400, 'Provide a URL or upload an M3U file');
  },
  async sync(cfg, source) {
    if (cfg.input === 'channel') {
      const torrent = parseTorrentRef(cfg.url);
      return [{ kind: 'live', key: 'channel', name: source.name, category: 'Live TV',
        ext: torrent ? 'ts' : urlExtension(cfg.url, 'ts'), url: torrent?.magnet || cfg.url }];
    }
    const { text, url } = cfg.playlist ? { text: cfg.playlist, url: cfg.url || undefined }
      : await fetchText(cfg.url, options(cfg));
    const items = parseM3U(text, url, cfg.mode);
    if (!items.length && !/^#EXTM3U\b/i.test(text.trimStart()))
      throw new HttpError(502, 'The input did not contain a valid M3U playlist');
    const guide = cfg.guide || mediaURL(text.trimStart().split(/\r?\n/, 1)[0].match(/(?:x-tvg-url|url-tvg)="([^"]+)"/i)?.[1]?.split(',')[0], url);
    return items.map(item => guide && item.epg ? { ...item, guide } : item);
  },
  guide(cfg, item) { return cfg.guide || item.guide; },
};

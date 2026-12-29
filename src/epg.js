import { SaxesParser } from 'saxes';
import { fetchText, HttpError } from './upstream.js';

const xml = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[c]);
const encode = value => Buffer.from(value || '').toString('base64');
const tvId = (row, key) => `${row.source}:${key.replace(/["\r\n]/g, ' ').trim()}`;

function timestamp(input) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\s([+-])(\d\d)(\d\d)|\sUTC)?$/.exec(input || '');
  if (!m) return 0;
  const [, y, month, day, h, min, s, sign, offsetH = 0, offsetM = 0] = m;
  return Date.UTC(+y, +month - 1, +day, +h, +min, +s) / 1000 -
    (sign === '-' ? -1 : 1) * (Number(offsetH) * 60 + Number(offsetM)) * 60;
}

export function parseXMLTV(text) {
  const channels = new Map(), programmes = new Map();
  const parser = new SaxesParser();
  let depth = 0, node, key, field, root = false, total = 0;
  parser.on('doctype', () => { throw new HttpError(502, 'XMLTV document types are not supported'); });
  parser.on('opentag', ({ name, attributes: attr }) => {
    depth++;
    if (depth === 1) root = name === 'tv';
    if (depth === 2) {
      if (name === 'channel' && attr.id) { key = attr.id; node = {}; }
      if (name === 'programme' && attr.channel && timestamp(attr.start) && timestamp(attr.stop)) {
        key = attr.channel;
        node = { start: attr.start, stop: attr.stop };
      }
    }
    if (depth === 3 && node && ['display-name', 'title', 'desc'].includes(name) && !Object.hasOwn(node, name)) {
      field = name;
      node[field] = '';
    }
  });
  const append = value => { if (node && field && node[field].length < 16_000) node[field] += value.slice(0, 16_000); };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', ({ name }) => {
    if (depth === 3) field = undefined;
    if (depth === 2 && node) {
      if (name === 'channel') channels.set(key, node['display-name']?.trim());
      if (name === 'programme') {
        if (++total > 200_000) throw new HttpError(502, 'XMLTV guide exceeds 200,000 programmes');
        if (!programmes.has(key)) programmes.set(key, []);
        programmes.get(key).push(node);
      }
      node = key = undefined;
    }
    depth--;
  });
  try { parser.write(text).close(); }
  catch { throw new HttpError(502, 'Upstream guide did not contain supported XMLTV'); }
  if (!root) throw new HttpError(502, 'Upstream guide is not XMLTV');
  return { channels, programmes };
}

export function createEpg(store, adapters) {
  const cache = new Map();
  function load(url, allowPrivate) {
    const key = `${allowPrivate}:${url}`;
    const hit = cache.get(key);
    if (hit?.until > Date.now()) return hit.promise;
    if (cache.size >= 24) cache.delete(cache.keys().next().value);
    const promise = fetchText(url, { allowPrivate }).then(({ text }) => parseXMLTV(text));
    // Keep short failures (>0) cached as well, so reconnecting players do not repeatedly hit a down guide.
    const entry = { until: Date.now() + 15 * 60_000, promise };
    cache.set(key, entry);
    void promise.catch(() => { entry.until = Date.now() + 60_000; });
    return promise;
  }
  return {
    async channel(row, source, full, limit) {
      const url = adapters.get(source?.type)?.guide?.(source.config, row.data);
      if (!url || !row.data.epg) return [];
      const guide = await load(url, source.config.allowPrivate);
      const now = Math.floor(Date.now() / 1000);
      const items = (guide.programmes.get(row.data.epg) || []).map(p => ({
        title: encode(p.title), description: encode(p.desc), start: p.start, end: p.stop,
        start_timestamp: timestamp(p.start), stop_timestamp: timestamp(p.stop), has_archive: 0,
      })).sort((a, b) => a.start_timestamp - b.start_timestamp);
      return full ? items : items.filter(p => p.stop_timestamp > now).slice(0, limit);
    },
    async xmltv(rows) {
      const sources = new Map(), groups = new Map();
      for (const row of rows) {
        if (!row.data.epg) continue;
        if (!sources.has(row.source)) sources.set(row.source, store.source(row.source));
        const source = sources.get(row.source);
        const url = adapters.get(source?.type)?.guide?.(source.config, row.data);
        if (!url) continue;
        const key = JSON.stringify([row.source, url]);
        if (!groups.has(key)) groups.set(key, { url, allowPrivate: source.config.allowPrivate, rows: [] });
        groups.get(key).rows.push(row);
      }
      const channels = [], programmes = [], seen = new Set();
      let outputSize = 0;
      for (const group of groups.values()) {
        let guide;
        try { guide = await load(group.url, group.allowPrivate); } catch { continue; }
        for (const row of group.rows) {
          const key = row.data.epg, id = tvId(row, key);
          if (seen.has(id)) continue;
          seen.add(id);
          channels.push(`<channel id="${xml(id)}"><display-name>${xml(guide.channels.get(key) || row.data.name)}</display-name></channel>`);
          for (const p of guide.programmes.get(key) || []) {
            const line = `<programme start="${xml(p.start)}" stop="${xml(p.stop)}" channel="${xml(id)}"><title>${xml(p.title)}</title><desc>${xml(p.desc)}</desc></programme>`;
            outputSize += Buffer.byteLength(line);
            if (outputSize > 32 * 1024 * 1024) throw new HttpError(502, 'Combined XMLTV guide exceeds the size limit');
            programmes.push(line);
          }
        }
      }
      return ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="Xtream Bridge">',
        ...channels, ...programmes, '</tv>'].join('\n');
    },
  };
}

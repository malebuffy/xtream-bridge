import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { activeAccount, token } from './auth.js';
import { allowedTargets, HttpError, resultText, upstream, webURL } from './upstream.js';
import { isDocument, mediaOptions, mimeType, needsHeaders, probeMedia } from './media-probe.js';
import { torrentFromCandidate } from './torrent-id.js';
import { acquireTorrent, serveTorrentFile } from './torrents.js';
import { ffmpegPath, firstChunk, transcodeToMpegTs } from './transcode.js';

const hlsType = 'application/vnd.apple.mpegurl';
const hlsTypes = new Set([hlsType, 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']);
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/x-icon']);
const imageExt = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };
const mediaTypes = { mp4: 'video/mp4', m4v: 'video/mp4', ts: 'video/mp2t', mkv: 'video/x-matroska', webm: 'video/webm',
  aac: 'audio/aac', mp3: 'audio/mpeg', vtt: 'text/vtt' };
const mediaTypeFor = ext => Object.hasOwn(mediaTypes, ext) ? mediaTypes[ext] : undefined;
const hash = value => createHash('sha256').update(value).digest('hex');
const maxTokens = 50_000, lifetime = 6 * 60 * 60_000;
const playbackDeadlineMs = 45_000, candidateStartupMs = 5000, torrentStartupMs = 45_000, maxCandidates = 5;

class DirectHeadersRequired extends HttpError {
  constructor() { super(502, 'This stream needs custom request headers and cannot play in Direct play mode'); }
}

class DirectTorrentUnsupported extends HttpError {
  constructor() { super(502, 'Torrent streams need Proxy playback mode'); }
}

export function rewriteHLS(text, origin, link) {
  if (!/^#EXTM3U\b/.test(text)) throw new HttpError(502, 'Invalid upstream HLS playlist');
  const target = value => link(webURL(value, origin).href);
  return text.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    if (line.startsWith('#EXT-X-CONTENT-STEERING') || line.startsWith('#EXT-X-DEFINE'))
      throw new HttpError(502, 'This HLS playlist uses unsupported dynamic URL features');
    if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line) &&
      (!/(?:^|[:,])METHOD=(?:NONE|AES-128)(?:,|$)/i.test(line) ||
      (/KEYFORMAT=/i.test(line) && !/KEYFORMAT="identity"(?:,|$)/i.test(line))))
      throw new HttpError(502, 'This HLS playlist uses an unsupported encryption format');
    // Rewrite segment lines and any URI-bearing attributes (including renditions and init maps).
    return line.startsWith('#') ? line.replace(/(\bURI=")([^"]+)(")/g, (_, a, uri, b) => a + target(uri) + b)
      : target(line.trim());
  }).join('\n');
}

export function createRelay(store, adapters) {
  const links = new Map(), reverse = new Map();
  function remove(key, row) { reverse.delete(row.cacheKey); links.delete(key); }
  function issue(ctx, url) {
    const cacheKey = hash(JSON.stringify([ctx.accountId, ctx.accountVersion, ctx.sourceVersion, ctx.entryId, url,
      ctx.headerOrigin, ctx.headers]));
    const old = reverse.get(cacheKey);
    if (old && links.has(old)) {
      const row = links.get(old);
      if (row.until > Date.now()) return `/hls/${old}`;
      remove(old, row);
    }
    if (links.size >= maxTokens) remove(...links.entries().next().value);
    const key = token();
    links.set(key, { ...ctx, url, cacheKey, until: Date.now() + lifetime });
    reverse.set(cacheKey, key);
    return `/hls/${key}`;
  }

  async function relay(req, res, source, ctx, url, purpose, ext, startupMs) {
    const adapter = adapters.get(source.type);
    if (!adapter) throw new HttpError(502, 'The source adapter is not installed');
    const u = webURL(url);
    const opts = mediaOptions(adapter, source.config, u.href, purpose);
    const headers = { ...opts.headers, ...(u.origin === ctx.headerOrigin ? ctx.headers : {}) };
    if (typeof req.headers.range === 'string') headers.Range = req.headers.range;
    if (typeof req.headers['if-range'] === 'string') headers['If-Range'] = req.headers['if-range'];
    const abort = new AbortController();
    const timer = startupMs == null ? null : setTimeout(() => abort.abort(), startupMs).unref();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    try {
      const result = await upstream(u, { ...opts, headers, signal: abort.signal, idleMs: 30_000 });
      const mime = mimeType(result.headers);
      const pathExt = result.url.pathname.match(/\.([\w]+)$/)?.[1]?.toLowerCase();
      const fileExt = result.headers['content-disposition']
        ?.match(/(?:^|;)\s*filename\*?=[^;]*\.([a-z0-9]{1,8})"?\s*(?:;|$)/i)?.[1]?.toLowerCase();
      if (result.status === 416) {
        result.body.destroy();
        if (result.headers['content-range']) res.setHeader('Content-Range', result.headers['content-range']);
        return res.writeHead(416).end();
      }
      if (![200, 206].includes(result.status)) {
        result.body.destroy();
        throw new HttpError(result.status === 404 ? 404 : 502, `Upstream media returned HTTP ${result.status}`);
      }
      let body = result.body;
      const declaredHLS = hlsTypes.has(mime) || pathExt === 'm3u8';
      let hls = declaredHLS;
      try {
        if (!hls && purpose !== 'art' && req.method !== 'HEAD' && result.status === 200 &&
          (!mime || ['application/octet-stream', 'text/plain'].includes(mime))) {
          const iterator = body[Symbol.asyncIterator]();
          const first = await iterator.next();
          hls = !first.done && /^\uFEFF?#EXTM3U\b/.test(first.value.subarray(0, 64).toString('utf8'));
          body = Readable.from((async function* () {
            try {
              if (!first.done) yield first.value;
              for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
            } finally { await iterator.return?.(); }
          })());
        }
        if (purpose === 'art') {
          const type = imageTypes.has(mime) ? mime : !mime || mime === 'application/octet-stream' ? imageExt[pathExt] : null;
          if (!type) throw new HttpError(502, 'Upstream artwork is not a supported image format');
          res.setHeader('Content-Type', type);
        } else if (hls) {
          if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': hlsType }).end();
          const text = rewriteHLS(await resultText(result, 4 * 1024 * 1024, body), result.url, url => issue(ctx, url));
          return res.writeHead(200, { 'Content-Type': hlsType }).end(text);
        } else {
          if (isDocument(mime))
            throw new HttpError(502, 'Upstream URL returned a document, not playable media');
          const type = mime && (/^(video|audio)\//.test(mime) || mime === 'text/vtt') ? mime
            : mediaTypeFor(fileExt) || mediaTypeFor(pathExt) || mediaTypeFor(ext) || 'application/octet-stream';
          res.setHeader('Content-Type', type);
        }
        for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'content-encoding']) {
          if (result.headers[name] !== undefined) res.setHeader(name, result.headers[name]);
        }
        clearTimeout(timer);
        res.writeHead(result.status);
        if (req.method === 'HEAD') return res.end();
        await pipeline(body, res);
      } finally { result.body.destroy(); }
    } finally { clearTimeout(timer); res.off('close', onClose); }
  }

  async function checkDirectCandidate(url, opts, signal, startupMs) {
    // Add-on episodes may offer dead links first. Check each candidate without relaying the video.
    const timeout = AbortSignal.timeout(startupMs ?? candidateStartupMs);
    const { usable, status } = await probeMedia(url, opts, {}, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (![200, 206].includes(status))
      throw new HttpError(status === 404 ? 404 : 502, `Upstream media returned HTTP ${status}`);
    if (!usable) throw new HttpError(502, 'Upstream URL did not return playable media');
  }

  return {
    async entry(req, res, account, entry, art = false, override = null) {
      const source = store.source(entry.source);
      if (!source) throw new HttpError(404, 'Source not found');
      const adapter = adapters.get(source.type);
      const checkAvailable = () => {
        if (store.accountById(account.id)?.version !== account.version || !store.entry(account.id, entry.id) ||
          store.source(entry.source)?.version !== source.version) throw new HttpError(404, 'Media no longer available');
      };
      const direct = !art && store.playbackMode() === 'direct';
      const verifiedSource = !art && !override && !entry.data.url && store.isPlaybackFiltered(entry.source);
      const verifyOnResolve = direct && verifiedSource;
      const sendTorrent = async (selected, startupMs, signal) => {
        if (direct) throw new DirectTorrentUnsupported();
        ffmpegPath();
        if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end();
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once('close', onClose);
        const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
        let handle, served;
        try {
          handle = await acquireTorrent(torrentFromCandidate(selected), combined, { allowPrivate: source.config.allowPrivate });
          checkAvailable();
          served = await serveTorrentFile(handle.file);
          const output = transcodeToMpegTs(served.url, combined);
          const { first, rest } = await firstChunk(output, combined, startupMs ?? torrentStartupMs);
          res.writeHead(200, { 'Content-Type': 'video/mp2t' });
          res.write(first);
          for (let next = await rest.next(); !next.done; next = await rest.next()) {
            if (res.destroyed) break;
            if (!res.write(next.value)) await once(res, 'drain');
          }
          if (!res.destroyed) res.end();
        } finally {
          await served?.close();
          handle?.release();
          res.off('close', onClose);
        }
      };
      const send = async (selected, startupMs, signal) => {
        if (!art && torrentFromCandidate(selected)) return sendTorrent(selected, startupMs, signal);
        const url = webURL(selected.url);
        const headers = selected.headers || {};
        if (direct) {
          const opts = mediaOptions(adapter, source.config, url.href);
          if (needsHeaders(opts, headers)) throw new DirectHeadersRequired();
          if (verifyOnResolve || (signal && entry.kind === 'episode')) await checkDirectCandidate(url, opts, signal, startupMs);
          else await allowedTargets(url, opts.allowPrivate);
          checkAvailable();
          return res.writeHead(307, { Location: url.href }).end();
        }
        const ctx = { accountId: account.id, accountVersion: account.version, entryId: entry.id,
          sourceVersion: source.version, headerOrigin: url.origin, headers };
        return relay(req, res, source, ctx, url, art ? 'art' : 'media', entry.data.ext, startupMs);
      };
      let selected = override || (art ? { url: entry.data.icon } : { url: entry.data.url, torrent: entry.data.torrent });
      if (!selected.url && !selected.torrent && !art && (direct || verifiedSource || entry.kind === 'episode') && adapter?.playbackCandidates) {
        const deadline = Date.now() + playbackDeadlineMs;
        const client = new AbortController();
        const onClose = () => client.abort();
        res.once('close', onClose);
        const signal = AbortSignal.any([client.signal, AbortSignal.timeout(playbackDeadlineMs)]);
        let tried = 0, failure;
        try {
          for await (const candidate of adapter.playbackCandidates(source.config, entry.data, signal)) {
            const remaining = deadline - Date.now();
            if (res.destroyed || remaining <= 0) break;
            checkAvailable();
            const torrent = torrentFromCandidate(candidate);
            try { return await send(candidate, Math.min(remaining, torrent ? torrentStartupMs : candidateStartupMs), signal); }
            catch (error) {
              if (res.headersSent || res.destroyed) throw error;
              if (error instanceof DirectHeadersRequired || error instanceof DirectTorrentUnsupported) {
                failure ??= error;
              } else {
                failure = error;
                if (++tried >= maxCandidates) break;
              }
            }
          }
        } finally { res.off('close', onClose); }
        if (failure) throw failure;
        throw new HttpError(502, 'No configured add-on returned a playable HTTP(S) or torrent stream for this title');
      }
      if (!selected.url && !selected.torrent && !art && adapter?.resolve) selected = await adapter.resolve(source.config, entry.data);
      if (!selected.url && !selected.torrent) throw new HttpError(404, art ? 'No artwork' : 'No playable media');
      checkAvailable();
      return send(selected);
    },
    async hls(req, res, key) {
      if (store.playbackMode() === 'direct') throw new HttpError(404, 'Proxy playback is disabled');
      const row = links.get(key);
      if (!row || row.until <= Date.now()) {
        if (row) remove(key, row);
        throw new HttpError(404, 'Playback link expired');
      }
      const account = store.accountById(row.accountId);
      const entry = store.entry(row.accountId, row.entryId);
      const source = entry && store.source(entry.source);
      if (!activeAccount(account) || account.version !== row.accountVersion || source?.version !== row.sourceVersion)
        throw new HttpError(404, 'Playback link expired');
      return relay(req, res, source, row, row.url, 'media');
    },
  };
}

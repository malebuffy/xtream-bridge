import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import WebTorrent from 'webtorrent';
import { fetchBuffer, HttpError } from './upstream.js';
import { magnetURI, parseTorrentRef, pickTorrentFile, torrentKey } from './torrent-id.js';

const idleMs = 60_000;
const metadataMs = 30_000;
const maxTorrents = Math.max(1, Number(process.env.TORRENT_MAX_ACTIVE) || 2);
const maxBytes = Math.max(1, Number(process.env.TORRENT_MAX_MB) || 8192) * 1024 * 1024;
const downloadDir = resolve(process.env.TORRENT_PATH || './data/torrents');

let client, closing = false;
const sessions = new Map();

function engine() {
  if (closing) throw new HttpError(503, 'Torrent engine is shutting down');
  if (!client) {
    mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
    client = new WebTorrent({ natUpnp: false, natPmp: false, maxConns: 40 });
    client.on('error', error => console.error(`Torrent client error: ${error.message}`));
  }
  return client;
}

function abortError() {
  return new HttpError(502, 'Torrent request cancelled');
}

async function torrentInput(ref, signal, allowPrivate) {
  if (ref.magnet) return ref.magnet;
  if (ref.infoHash) return magnetURI(ref);
  if (!ref.torrentUrl) throw new HttpError(400, 'Invalid torrent reference');
  return fetchBuffer(ref.torrentUrl, { signal, allowPrivate, limit: 8 * 1024 * 1024 });
}

function waitForTorrent(torrent, signal) {
  if (torrent.ready) return Promise.resolve(torrent);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new HttpError(502, 'Timed out waiting for torrent metadata')), metadataMs);
    const onAbort = () => finish(abortError());
    const onReady = () => finish(null, torrent);
    const onError = error => finish(new HttpError(502, error?.message || 'Torrent failed'));
    function finish(error, value) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      torrent.removeListener('ready', onReady);
      torrent.removeListener('error', onError);
      if (error) reject(error);
      else resolve(value);
    }
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    torrent.once('ready', onReady);
    torrent.once('error', onError);
  });
}

async function openSession(ref, signal, allowPrivate) {
  const key = torrentKey(ref);
  const existing = sessions.get(key);
  if (existing) {
    clearTimeout(existing.idle);
    existing.refs++;
    try { return await existing.ready; }
    catch (error) {
      existing.refs--;
      throw error;
    }
  }
  if (sessions.size >= maxTorrents) throw new HttpError(503, 'Too many torrent streams are already active');
  const session = { refs: 1, idle: null, torrent: null };
  sessions.set(key, session);
  session.ready = (async () => {
    const torrent = engine().add(await torrentInput(ref, signal, allowPrivate), {
      path: downloadDir, strategy: 'sequential', deselect: true, destroyStoreOnDestroy: true, addUID: true,
    });
    session.torrent = torrent;
    await waitForTorrent(torrent, signal);
    return torrent;
  })();
  try { return await session.ready; }
  catch (error) {
    sessions.delete(key);
    session.torrent?.destroy();
    throw error;
  }
}

function release(key) {
  const session = sessions.get(key);
  if (!session) return;
  session.refs = Math.max(0, session.refs - 1);
  if (session.refs) return;
  session.idle = setTimeout(() => {
    if (session.refs) return;
    sessions.delete(key);
    session.torrent?.destroy();
  }, idleMs).unref();
}

function asNodeReadable(stream) {
  if (typeof stream?.pipe === 'function') return stream;
  return Readable.from(stream);
}

export function serveTorrentFile(file) {
  const token = randomBytes(16).toString('hex');
  const server = createServer((req, res) => {
    if (req.url !== `/${token}` || !['GET', 'HEAD'].includes(req.method)) return res.writeHead(404).end();
    const size = file.length;
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = size - 1, status = 200;
    if (match) {
      start = match[1] ? Number(match[1]) : 0;
      end = match[2] ? Number(match[2]) : size - 1;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start >= size || start > end) {
        return res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      }
      end = Math.min(end, size - 1);
      status = 206;
    }
    const headers = {
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': 'application/octet-stream',
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    };
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = asNodeReadable(file.createReadStream({ start, end }));
    stream.on('error', () => { if (!res.destroyed) res.destroy(); });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/${token}`,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

export async function acquireTorrent(input, signal, { allowPrivate = false } = {}) {
  const ref = parseTorrentRef(input);
  if (!ref) throw new HttpError(400, 'Invalid torrent reference');
  const key = torrentKey(ref);
  const torrent = await openSession(ref, signal, allowPrivate);
  const file = pickTorrentFile(torrent.files, ref.fileIdx);
  if (!file) {
    release(key);
    throw new HttpError(502, 'Torrent has no playable file');
  }
  if (file.length > maxBytes) {
    release(key);
    throw new HttpError(502, `Torrent file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }
  for (const other of torrent.files) if (other !== file) other.deselect();
  file.select();
  return {
    file, ref,
    stream() { return file.createReadStream(); },
    release() { release(key); },
  };
}

export async function probeTorrent(input, signal, options) {
  const handle = await acquireTorrent(input, signal, options);
  try { return Boolean(handle.file?.length); }
  finally { handle.release(); }
}

export async function closeTorrents() {
  closing = true;
  for (const session of sessions.values()) {
    clearTimeout(session.idle);
    session.torrent?.destroy();
  }
  sessions.clear();
  if (client) {
    await Promise.race([
      new Promise(resolve => client.destroy(() => resolve())),
      new Promise(resolve => setTimeout(resolve, 3000)),
    ]);
    client = null;
  }
  closing = false;
}

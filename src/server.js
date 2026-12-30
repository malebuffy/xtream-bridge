import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isIP } from 'node:net';
import { HttpError, readText, webURL } from './upstream.js';
import { openStore } from './store.js';
import { createAuth, makeHash, validPassword, validUsername } from './auth.js';
import { configFor, editSourceConfig, isWriteOnly, loadAdapters, sourceConfigView } from './adapters/index.js';
import { createCatalog, safeMessage } from './catalog.js';
import { createPlaybackChecks } from './playback-checks.js';
import { cloudAddons } from './cloud.js';
import { createRelay } from './relay.js';
import { closeTorrents } from './torrents.js';
import { createXtream, identifier, json, text } from './xtream-api.js';
import { createEpg } from './epg.js';
import { catchupRequest } from './catchup.js';

const assets = new Map([
  ['/admin/', ['index.html', 'text/html; charset=utf-8']],
  ['/admin/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/admin/state-polling.js', ['state-polling.js', 'text/javascript; charset=utf-8']],
  ['/admin/styles.css', ['styles.css', 'text/css; charset=utf-8']],
].map(([route, [file, type]]) => [route, [readFileSync(new URL(`../public/${file}`, import.meta.url)), type]]));
const bodyLimit = 40 * 1024 * 1024;
const missing = () => new HttpError(404, 'Not found');
const wrongMethod = () => new HttpError(405, 'Method not allowed');

function sourceName(name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100)
    throw new HttpError(400, 'Enter a source name of 1–100 characters');
  return name.trim();
}

async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json')
    throw new HttpError(415, 'Expected application/json');
  if (Number(req.headers['content-length']) > bodyLimit) throw new HttpError(413, 'Request exceeds the size limit');
  const raw = await readText(req, bodyLimit, 413);
  let payload;
  try { payload = JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid JSON'); }
  if (!payload || Array.isArray(payload) || typeof payload !== 'object') throw new HttpError(400, 'Expected a JSON object');
  return payload;
}

function publicOrigin(input) {
  if (!input) return null;
  const url = webURL(input);
  if (url.pathname !== '/' || url.search) throw new Error('PUBLIC_URL must be an origin such as https://iptv.example.com');
  return url.origin;
}

export async function createBridge({
  database = ':memory:', adminUser = 'admin', adminPassword, publicURL, trustProxy = false, refreshMinutes = 30,
} = {}) {
  if (typeof adminPassword !== 'string' || adminPassword.length < 12 || adminPassword.length > 256)
    throw new Error('Set ADMIN_PASSWORD to a password of 12–256 characters before starting');
  if (!validUsername(adminUser)) throw new Error('Invalid ADMIN_USER');
  const origin = publicOrigin(publicURL);
  if (database !== ':memory:') mkdirSync(dirname(resolve(database)), { recursive: true, mode: 0o700 });
  const adapters = await loadAdapters();
  const store = openStore(database);
  const auth = await createAuth(store, adminUser, adminPassword, origin?.startsWith('https://'));
  const catalog = createCatalog(store, adapters, refreshMinutes);
  const checks = createPlaybackChecks(store, adapters);
  const xtream = createXtream(store, adapters, catalog, createEpg(store, adapters));
  const relay = createRelay(store, adapters);

  function peer(req) {
    const forwarded = req.headers['x-real-ip'];
    return trustProxy && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : req.socket.remoteAddress;
  }
  function baseURL(req) {
    if (origin) return origin;
    const host = req.headers.host;
    if (!host || !/^(?:\[[a-fA-F0-9:.]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/.test(host))
      throw new HttpError(400, 'Invalid host');
    return new URL(`http://${host}`).origin;
  }

  async function admin(req, res, path) {
    const method = req.method;
    const mutate = method !== 'GET';
    if (path === '/admin/api/login' && method === 'POST') {
      const { username, password } = await jsonBody(req);
      const session = await auth.login(req, username, password, peer(req));
      res.setHeader('Set-Cookie', session.cookie);
      return json(res, { csrf: session.csrf });
    }
    const session = auth.admin(req, mutate);
    if (path === '/admin/api/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', auth.logout(req));
      return json(res, {});
    }
    if (path === '/admin/api/confirm-source-change' && method === 'POST') {
      const { sourceId, password } = await jsonBody(req);
      if (!Number.isSafeInteger(sourceId) || !store.source(sourceId)) throw missing();
      const confirmation = await auth.confirmSourceChange(req, session, sourceId, password, peer(req));
      return json(res, { confirmation });
    }
    if (path === '/admin/api/state' && method === 'GET') return json(res, {
      csrf: session.csrf, baseURL: baseURL(req), playbackMode: store.playbackMode(),
      adapters: [...adapters.values()].map(({ id, label, fields }) => ({
        id, label, fields: fields.map(field => ({ ...field, writeOnly: isWriteOnly(field) })),
      })),
      sources: store.sources().map(s => ({ ...s, status: catalog.status(s.id), playbackCheck: checks.status(s.id) || s.playbackCheck })),
      accounts: store.accounts(),
    });
    if (path === '/admin/api/settings') {
      if (method !== 'PUT') throw wrongMethod();
      const { playbackMode } = await jsonBody(req);
      if (!['direct', 'proxy'].includes(playbackMode)) throw new HttpError(400, 'Invalid playback mode');
      auth.admin(req, true);
      store.setPlaybackMode(playbackMode);
      return json(res, { playbackMode });
    }
    if (path === '/admin/api/cloud-addons' && method === 'POST')
      return json(res, await cloudAddons(await jsonBody(req)));

    if (path === '/admin/api/sources/import' && method === 'POST') {
      const { sources } = await jsonBody(req);
      if (!Array.isArray(sources) || !sources.length || sources.length > 100)
        throw new HttpError(400, 'Select between 1 and 100 add-ons');
      const adapter = adapters.get('addon');
      if (!adapter) throw new HttpError(400, 'The add-on adapter is not installed');
      const items = sources.map(item => {
        const name = sourceName(item?.name);
        const config = configFor(adapter, { ...item?.config, playbackFromCompanions: false });
        if (config.companions.includes('\n')) throw new HttpError(400, 'Import each playback add-on as a separate source');
        config.playbackFromCompanions = Boolean(config.companions);
        return { name, config };
      });
      const imported = store.importSources(adapter.id, items);
      for (const id of new Set(imported.map(row => row.id))) {
        if (!store.source(id).synced) catalog.queue(id);
      }
      return json(res, imported, imported.some(row => row.created) ? 201 : 200);
    }

    const sourcePath = /^\/admin\/api\/sources(?:\/([1-9]\d{0,14})(\/refresh|\/check-links)?)?$/.exec(path);
    if (sourcePath) {
      const id = identifier(sourcePath[1]);
      const prior = id && store.source(id);
      if (id && !prior) throw missing();
      if (sourcePath[2] === '/check-links') {
        if (method === 'POST') {
          checks.queue(prior);
          return json(res, { id }, 202);
        }
        if (method === 'DELETE') {
          checks.cancel(id);
          return json(res, { id });
        }
        throw wrongMethod();
      }
      if (sourcePath[2] === '/refresh' && method === 'POST') {
        catalog.queue(id);
        return json(res, { id }, 202);
      }
      if (sourcePath[2]) throw wrongMethod();
      if (id && method === 'GET') return json(res, {
        id, name: prior.name, type: prior.type, ...sourceConfigView(adapters.get(prior.type), prior.config),
      });
      if (id && method === 'DELETE') {
        store.deleteSource(id);
        checks.cancel(id);
        return json(res, {});
      }
      if (method === (id ? 'PUT' : 'POST')) {
        const { name, type, config } = await jsonBody(req);
        auth.admin(req, true);
        const label = sourceName(name);
        const adapter = adapters.get(type);
        if (!adapter || (prior && prior.type !== type)) throw new HttpError(400, 'Invalid source type');
        let next, version;
        if (id) {
          // Read the current config after receiving the body so a concurrent edit cannot restore older secrets.
          const current = store.source(id);
          if (!current) throw missing();
          version = current.version;
          const { config: merged, needsConfirmation } = editSourceConfig(adapter, config, current.config);
          if (needsConfirmation) auth.requireSourceConfirmation(req, session, id);
          next = merged;
        } else next = configFor(adapter, config);
        const saved = store.saveSource(id, label, type, next);
        if (!saved) throw missing();
        if (id && store.source(id).version !== version) checks.cancel(id);
        catalog.queue(saved, true);
        return json(res, { id: saved }, id ? 200 : 201);
      }
      throw wrongMethod();
    }

    const accountPath = /^\/admin\/api\/accounts(?:\/([1-9]\d{0,14}))?$/.exec(path);
    if (accountPath) {
      const id = identifier(accountPath[1]);
      if (id && !store.accountById(id)) throw missing();
      if (id && method === 'DELETE') {
        store.deleteAccount(id);
        return json(res, {});
      }
      if (method === (id ? 'PUT' : 'POST')) {
        const { username, password, expires = null, enabled = true, sources = [] } = await jsonBody(req);
        if (!validUsername(username)) throw new HttpError(400, 'Use 1–64 letters, digits, dots, underscores or hyphens for the username');
        if (password || !id) {
          if (!validPassword(password)) throw new HttpError(400, 'Use a password of 8–128 URL-safe characters (no spaces or slashes)');
        } else if (password != null && password !== '') throw new HttpError(400, 'Invalid password');
        if (expires !== null && (!Number.isSafeInteger(expires) || expires < 0 || expires > 253402300799))
          throw new HttpError(400, 'Invalid expiry date');
        if (typeof enabled !== 'boolean' || !Array.isArray(sources) || sources.length > 1000)
          throw new HttpError(400, 'Invalid account settings');
        const hash = password ? await makeHash(password) : null;
        const grants = [...new Set(sources)];
        if (grants.some(s => !Number.isSafeInteger(s) || s <= 0 || !store.source(s)))
          throw new HttpError(400, 'One or more selected sources no longer exist');
        const found = store.account(username);
        if (found && found.id !== id) throw new HttpError(409, 'Username already exists');
        const saved = store.saveAccount(id, username, hash, Number(enabled), expires, grants);
        if (!saved) throw missing();
        return json(res, { id: saved }, id ? 200 : 201);
      }
      throw wrongMethod();
    }
    throw missing();
  }

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 15_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, 'Invalid request path');
      const { pathname: path, searchParams: query } = new URL(req.url, 'http://bridge.invalid');
      const method = req.method;
      if (method === 'GET' && path === '/healthz') return json(res, { ok: true });
      if (method === 'GET' && (path === '/' || path === '/admin')) return res.writeHead(302, { Location: '/admin/' }).end();
      if (method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        return text(res, file, type);
      }
      if (path.startsWith('/admin/api/')) return await admin(req, res, path);
      const link = /^\/hls\/([A-Za-z0-9_-]+)$/.exec(path);
      const legacyApi = /^\/player_api\/([^/]+)\/([^/]+)$/.exec(path);
      const stream = /^\/(?:(live|movie|series|art)\/)?([^/]+)\/([^/]+)\/([1-9]\d{0,14})(?:\.[a-zA-Z0-9]{1,8})?$/.exec(path);
      const timeshift = /^\/timeshift\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/([1-9]\d{0,14})(?:\.([a-zA-Z0-9]{1,8}))?$/.exec(path);
      const timeshiftPhp = path === '/streaming/timeshift.php' || path === '/timeshift.php';
      if (!link && !stream && !legacyApi && !timeshift && !timeshiftPhp
        && !['/player_api.php', '/get.php', '/xmltv.php'].includes(path)) throw missing();
      // Browser-based players can use credentialed URLs; admin sessions remain same-origin.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges');
      if (method === 'OPTIONS') return res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range, If-Range',
      }).end();
      if (!['GET', 'HEAD'].includes(method)) throw wrongMethod();
      if (link) return await relay.hls(req, res, link[1]);

      const rawCreds = stream?.slice(2, 4) || timeshift?.slice(1, 3) || legacyApi?.slice(1);
      const [user, pass] = rawCreds ? rawCreds.map(decodeURIComponent) : [query.get('username'), query.get('password')];
      const account = await auth.player(user, pass, peer(req));
      if (!account) {
        if (path === '/player_api.php' || legacyApi) return json(res, { user_info: { auth: 0, status: 'Disabled' } }, 401);
        throw new HttpError(401, 'Invalid or inactive Xtream account');
      }
      if (stream) {
        const [, kind = 'live', , , id] = stream;
        const row = store.entry(account.id, identifier(id), kind === 'art' ? null : kind === 'series' ? 'episode' : kind);
        if (!row) throw missing();
        return await relay.entry(req, res, account, row, kind === 'art');
      }
      if (timeshift || timeshiftPhp) {
        const start = timeshift ? timeshift[4] : query.get('start');
        const row = store.entry(account.id, identifier(timeshift ? timeshift[5] : query.get('stream')), 'live');
        const source = row && store.source(row.source);
        const adapter = source && adapters.get(source.type);
        if (!row || !row.data.tvArchive || !adapter?.timeshift) throw missing();
        const selected = adapter.timeshift(source.config, row.data, catchupRequest({
          start, duration: timeshift ? timeshift[3] : query.get('duration'), ext: timeshift?.[6],
          unixStart: Boolean(timeshiftPhp && /^\d{9,12}$/.test(start || '')),
        }));
        return await relay.entry(req, res, account, row, false, selected);
      }
      const ctx = { account, base: baseURL(req), user, pass };
      if (path === '/get.php') return xtream.playlist(res, ctx, query);
      if (path === '/xmltv.php') return await xtream.xmltv(res, ctx);
      return await xtream.api(res, ctx, query);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      const status = error instanceof HttpError ? error.status : error instanceof URIError ? 400 : 502;
      return json(res, { error: error instanceof URIError ? 'Invalid path encoding' : safeMessage(error) }, status);
    }
  });
  server.on('clientError', (_err, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));

  return {
    server, store, catalog, checks,
    async close() {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      await checks.close();
      await catalog.close();
      await closeTorrents();
      store.close();
    },
  };
}

async function main() {
  process.umask(0o077);
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST || '127.0.0.1';
  const refreshMinutes = Number(process.env.REFRESH_MINUTES ?? 30);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  if (!Number.isInteger(refreshMinutes) || refreshMinutes < 0 || refreshMinutes > 10_080)
    throw new Error('REFRESH_MINUTES must be between 0 and 10080');
  const bridge = await createBridge({
    database: process.env.DATABASE || './data/bridge.db',
    adminUser: process.env.ADMIN_USER || 'admin',
    adminPassword: process.env.ADMIN_PASSWORD,
    publicURL: process.env.PUBLIC_URL,
    trustProxy: process.env.TRUST_PROXY === 'true',
    refreshMinutes,
  });
  bridge.server.once('error', error => { console.error(`Server failed to listen: ${error.code}`); process.exitCode = 1; });
  bridge.server.listen(port, host, () => {
    const addr = host.includes(':') ? `[${host}]` : host;
    console.log(`Xtream Bridge dashboard: ${process.env.PUBLIC_URL || `http://${addr}:${port}`}/admin/`);
  });
  const stop = async () => {
    const force = setTimeout(() => { bridge.server.closeAllConnections(); process.exit(0); }, 10_000).unref();
    await bridge.close();
    clearTimeout(force);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

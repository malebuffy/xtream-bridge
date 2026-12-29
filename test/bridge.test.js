import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBridge } from '../src/server.js';
import { parseEpisodeTitle, parseM3U } from '../src/adapters/m3u.js';
import { allowedAddress } from '../src/upstream.js';
import { cloudAddons } from '../src/cloud.js';

const adminPassword = 'test-dashboard-password';
const playerPassword = 'test+player%pass';
const movie = Buffer.from('0123456789');
const guide = `<tv><channel id="station"><display-name>News &amp; Weather</display-name></channel>
  <programme channel="station" start="20990101000000 +0000" stop="20990101010000 +0000"><title>Evening News</title><desc>Forecast</desc></programme></tv>`;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, routes) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const route = routes[url.pathname];
    if (!route) return res.writeHead(404).end();
    const data = route(req, res, url.searchParams);
    if (data !== undefined) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  });
  const url = await listen(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return url;
}

async function start(t, { playbackMode = 'proxy', ...opts } = {}) {
  const app = await createBridge({ adminPassword, refreshMinutes: 0, ...opts });
  const base = await listen(app.server);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  const req = (path, init = {}) => fetch(base + path, init);
  const login = await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }) });
  assert.equal(login.status, 200);
  const Cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const { csrf } = await login.json();
  const adminReq = (path, method = 'GET', body, csrfToken = csrf, confirmation) => req(`/admin/api/${path}`, { method,
    headers: { Cookie, 'X-Bridge-CSRF': csrfToken, 'Content-Type': 'application/json',
      ...(confirmation ? { 'X-Bridge-Confirmation': confirmation } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  async function admin(path, method = 'GET', body) {
    const res = await adminReq(path, method, body);
    const payload = await res.json();
    assert.ok(res.ok, `${method} ${path}: ${JSON.stringify(payload)}`);
    return payload;
  }
  async function add(type, config, name = type) {
    const { id } = await admin('sources', 'POST', { name, type, config });
    await app.catalog.idle();
    const source = (await admin('state')).sources.find(s => s.id === id);
    assert.equal(source.error, null);
    return id;
  }
  const user = (username, sources, password = playerPassword) =>
    admin('accounts', 'POST', { username, password, sources });
  const accountQS = (username, password = playerPassword) => new URLSearchParams({ username, password });
  const player = (username, action, query = {}) => req('/player_api.php?' +
    new URLSearchParams({ ...Object.fromEntries(accountQS(username)), action, ...query }));
  const playPath = (kind, username, id, ext) => `/${kind}/${username}/${encodeURIComponent(playerPassword)}/${id}${ext ? `.${ext}` : ''}`;
  if (playbackMode) await admin('settings', 'PUT', { playbackMode });
  return { app, base, req, adminReq, admin, add, close, user, player, accountQS, playPath };
}

test('default direct play redirects eligible media without proxying and proxy mode persists', async t => {
  let upstreamHits = 0;
  const media = await fixture(t, {
    '/video.mp4': (req, res) => {
      upstreamHits++;
      if (req.headers.range === 'bytes=3-5') res.writeHead(206, { 'Content-Range': 'bytes 3-5/10' }).end(movie.subarray(3, 6));
      else res.writeHead(200).end(movie);
    },
    '/poster.png': (_req, res) => void res.writeHead(200, { 'Content-Type': 'image/png' }).end('poster'),
  });
  const dir = await mkdtemp(join(tmpdir(), 'xtream-bridge-settings-'));
  try {
    const database = join(dir, 'bridge.db');
    const bridge = await start(t, { database, playbackMode: null });
    const { admin, adminReq, add, user, player, playPath, req } = bridge;
    try {
      assert.equal((await admin('state')).playbackMode, 'direct');
      assert.match(await (await req('/admin/')).text(), /Playback settings/);
      assert.equal((await req('/admin/api/settings', { method: 'PUT' })).status, 401);
      assert.equal((await adminReq('settings', 'PUT', { playbackMode: 'proxy' }, 'invalid')).status, 403);
      assert.equal((await adminReq('settings', 'PUT', { playbackMode: 'invalid' })).status, 400);
      const source = await add('m3u', { mode: 'auto', allowPrivate: true,
        playlist: `#EXTM3U\n#EXTINF:-1 tvg-logo="${media}/poster.png",Film\n${media}/video.mp4\n` });
      const blockedSource = await add('m3u', { mode: 'auto',
        playlist: `#EXTM3U\n#EXTINF:-1,Blocked film\n${media}/video.mp4\n` }, 'No LAN access');
      await user('viewer', [source, blockedSource]);
      await user('isolated', []);
      const films = await (await player('viewer', 'get_vod_streams')).json();
      const film = films.find(row => row.name === 'Film');
      const blocked = films.find(row => row.name === 'Blocked film');
      const path = playPath('movie', 'viewer', film.stream_id, 'mp4');
      assert.equal((await req(playPath('movie', 'isolated', film.stream_id, 'mp4'), { redirect: 'manual' })).status, 404);
      assert.equal((await req(playPath('movie', 'viewer', blocked.stream_id, 'mp4'), { redirect: 'manual' })).status, 502);
      const redirect = await req(path, { redirect: 'manual' });
      assert.equal(redirect.status, 307);
      assert.equal(redirect.headers.get('location'), `${media}/video.mp4`);
      assert.equal((await req(path, { method: 'HEAD', redirect: 'manual' })).status, 307);
      assert.equal(upstreamHits, 0);
      const bytes = await req(path, { headers: { Range: 'bytes=3-5' } });
      assert.equal(bytes.status, 206);
      assert.equal(await bytes.text(), '345');
      assert.equal(upstreamHits, 1);
      const art = await fetch(film.stream_icon, { redirect: 'manual' });
      assert.equal(art.status, 200);
      assert.equal(await art.text(), 'poster');
      assert.deepEqual(await admin('settings', 'PUT', { playbackMode: 'proxy' }), { playbackMode: 'proxy' });
      const proxied = await req(path, { redirect: 'manual' });
      assert.equal(proxied.status, 200);
      assert.equal(await proxied.text(), movie.toString());
      assert.equal(upstreamHits, 2);
    } finally { await bridge.close(); }
    const reopened = await start(t, { database, playbackMode: null });
    try { assert.equal((await reopened.admin('state')).playbackMode, 'proxy'); }
    finally { await reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('dashboard, M3U file and URL, XMLTV, catalog isolation, Range, HLS and revocation', async t => {
  let fail = false, channelName = 'News, Local';
  const media = await fixture(t, {
    '/live/list.m3u': (_req, res) => fail ? void res.writeHead(503).end() : void res.end(
      `#EXTM3U x-tvg-url="../guide.xml.gz"\n#EXTINF:-1 tvg-id="station" group-title="News, Local" tvg-logo="../poster.png",${channelName}\nmaster.m3u8\n`),
    '/guide.xml.gz': (_req, res) => void res.writeHead(200, { 'Content-Type': 'application/gzip' }).end(gzipSync(guide)),
    '/poster.png': (_req, res) => void res.writeHead(200, { 'Content-Type': 'image/png' }).end('art'),
    '/live/master.m3u8': (_req, res) => void res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      .end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=20000\nvariant?auth=upstream-secret'),
    '/live/variant': (_req, res) => void res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      .end('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nclip.ts\n#EXT-X-ENDLIST\n'),
    '/live/init.mp4': (_req, res) => void res.end('init'),
    '/live/clip.ts': (_req, res) => void res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('segment'),
    '/movie.mp4': (req, res) => {
      if (req.headers.range === 'bytes=3-5') res.writeHead(206, { 'Content-Range': 'bytes 3-5/10',
        'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }).end(movie.subarray(3, 6));
      else res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': movie.length }).end(movie);
    },
  });
  const bridge = await start(t);
  const { req, admin, adminReq, add, user, player, playPath, accountQS, app } = bridge;
  assert.equal((await req('/healthz')).status, 200);
  assert.match(await (await req('/admin/')).text(), /Xtream Bridge/);
  assert.equal((await req('/admin/app.js')).status, 200);
  const polling = await req('/admin/state-polling.js');
  assert.equal(polling.status, 200);
  assert.match(polling.headers.get('content-type'), /javascript/);
  assert.match(await polling.text(), /createStatePolling/);
  assert.equal((await req('/admin/api/state')).status, 401);
  assert.equal((await adminReq('sources', 'POST', {}, 'incorrect-csrf')).status, 403);
  const live = await add('m3u', { url: `${media}/live/list.m3u`, allowPrivate: true }, 'News');
  const vod = await add('m3u', { playlist: `#EXTM3U\n#EXTINF:-1,Film\n${media}/movie.mp4`, mode: 'auto', allowPrivate: true }, 'Film');
  const account = await user('viewer', [live, vod]);
  await user('isolated', []);
  await admin('accounts', 'POST', { username: 'expired', password: playerPassword, sources: [live], expires: 1 });
  assert.equal((await player('expired', '')).status, 401);
  assert.equal((await (await player('viewer', '')).json()).user_info.auth, 1);
  assert.equal((await player('unknown', '')).status, 401);
  assert.deepEqual(await (await player('isolated', 'get_live_streams')).json(), []);
  const [category] = await (await player('viewer', 'get_live_categories')).json();
  assert.equal(category.category_name, 'News · News, Local');
  const [station] = await (await player('viewer', 'get_live_streams', { category_id: category.category_id })).json();
  assert.deepEqual(await (await player('viewer', 'get_live_streams', { category_id: 'invalid' })).json(), []);
  const [film] = await (await player('viewer', 'get_vod_streams')).json();
  const details = await (await player('viewer', 'get_vod_info', { vod_id: film.stream_id })).json();
  assert.equal(details.movie_data.container_extension, 'mp4');
  const denied = await req(playPath('movie', 'isolated', film.stream_id, 'mp4'));
  assert.equal(denied.status, 404);
  const range = await req(playPath('movie', 'viewer', film.stream_id, 'mp4'), { headers: { Range: 'bytes=3-5' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '345');
  assert.equal((await req(playPath('movie', 'viewer', film.stream_id, 'mp4'), { method: 'HEAD' })).headers.get('content-length'), '10');
  assert.equal(await (await fetch(station.stream_icon)).text(), 'art');
  const m3u = await (await req(`/get.php?${accountQS('viewer')}&type=m3u_plus`)).text();
  assert.match(m3u, /tvg-id="\d+:station"/);
  assert.ok(m3u.includes(playPath('live', 'viewer', station.stream_id, 'm3u8')));
  assert.ok(!m3u.includes(media));
  const xmltv = await (await req(`/xmltv.php?${accountQS('viewer')}`)).text();
  assert.match(xmltv, /Evening News/);
  assert.match(xmltv, /News &amp; Weather/);
  assert.doesNotMatch(await (await req(`/xmltv.php?${accountQS('isolated')}`)).text(), /Evening News/);
  const short = await (await player('viewer', 'get_short_epg', { stream_id: station.stream_id })).json();
  assert.equal(Buffer.from(short.epg_listings[0].title, 'base64').toString(), 'Evening News');
  const response = await req(playPath('live', 'viewer', station.stream_id, 'm3u8'));
  assert.equal(response.status, 200);
  const master = await response.text();
  assert.doesNotMatch(master, /upstream-secret|variant/);
  const variant = await (await req(master.split('\n').at(-1))).text();
  assert.match(variant, /URI="\/hls\/[A-Za-z0-9_-]+"/);
  const segment = variant.split('\n').find(line => line.startsWith('/hls/'));
  assert.equal(await (await req(segment)).text(), 'segment');
  assert.equal((await req(segment)).status, 200);
  await admin('settings', 'PUT', { playbackMode: 'direct' });
  assert.equal((await req(segment)).status, 404);
  const liveRedirect = await req(playPath('live', 'viewer', station.stream_id, 'm3u8'), { redirect: 'manual' });
  assert.equal(liveRedirect.status, 307);
  assert.equal(liveRedirect.headers.get('location'), `${media}/live/master.m3u8`);
  await admin('settings', 'PUT', { playbackMode: 'proxy' });
  await admin(`accounts/${account.id}`, 'PUT', { username: 'viewer', sources: [vod] });
  assert.equal((await req(segment)).status, 404);
  assert.deepEqual(await (await player('viewer', 'get_live_streams')).json(), []);
  fail = true;
  await admin(`sources/${live}/refresh`, 'POST');
  await app.catalog.idle();
  const sources = (await admin('state')).sources;
  assert.match(sources.find(s => s.id === live).error, /HTTP 503/);
  assert.equal(sources.find(s => s.id === live).count, 1);
  fail = false;
  channelName = 'Renamed station';
  await admin(`sources/${live}/refresh`, 'POST');
  await app.catalog.idle();
  await admin(`accounts/${account.id}`, 'PUT', { username: 'viewer', sources: [live] });
  const [fresh] = await (await player('viewer', 'get_live_streams')).json();
  assert.equal(fresh.name, 'Renamed station');
  assert.equal(fresh.stream_id, station.stream_id);
  await admin(`sources/${live}`, 'DELETE');
  assert.deepEqual(await (await player('viewer', 'get_live_streams')).json(), []);
});

test('Xtream upstream catalogs, episode proxy, guide mapping and durable IDs', async t => {
  const upstream = await fixture(t, {
    '/player_api.php': (_req, _res, query) => {
      assert.equal(query.get('password'), 'secret/upstream');
      return ({
        '': { user_info: { auth: 1 } }, get_live_categories: [{ category_id: '1', category_name: 'Channels' }],
        get_live_streams: [{ stream_id: 1, category_id: '1', name: 'Live', epg_channel_id: 'station' }],
        get_vod_categories: [], get_vod_streams: [], get_series_categories: [{ category_id: '1', category_name: 'Shows' }],
        get_series: [{ series_id: 1, category_id: '1', name: 'Upstream Show' }], get_series_info: {
          episodes: { 2: [{ id: '99', episode_num: 4, title: 'The Episode', container_extension: 'mkv' }] },
        },
        get_short_epg: { epg_listings: [{ title: 'VGVzdA==', channel_id: 'station', has_archive: 1 }] },
      })[query.get('action') || ''];
    },
    '/xmltv.php': (_req, res) => void res.end(guide),
    '/series/owner/secret%2Fupstream/99.mkv': (_req, res) => void res.end('episode'),
  });
  const dir = await mkdtemp(join(tmpdir(), 'xtream-bridge-'));
  try {
    const database = join(dir, 'bridge.db');
    const first = await start(t, { database });
    try {
      const source = await first.add('xtream', { url: upstream, username: 'owner', password: 'secret/upstream', allowPrivate: true });
      await first.user('viewer', [source]);
      const [show] = await (await first.player('viewer', 'get_series')).json();
      const [channel] = await (await first.player('viewer', 'get_live_streams')).json();
      const details = await (await first.player('viewer', 'get_series_info', { series_id: show.series_id })).json();
      const [episode] = details.episodes[2];
      assert.equal(episode.episode_num, 4);
      assert.equal(await (await first.req(first.playPath('series', 'viewer', episode.id, 'mkv'))).text(), 'episode');
      const epg = await (await first.player('viewer', 'get_short_epg', { stream_id: channel.stream_id })).json();
      assert.equal(epg.epg_listings[0].channel_id, `${source}:station`);
      assert.equal(epg.epg_listings[0].has_archive, 1);
      await first.close();
      const second = await start(t, { database });
      try {
        const [restored] = await (await second.player('viewer', 'get_series')).json();
        assert.equal(restored.series_id, show.series_id);
        assert.equal(await (await second.req(second.playPath('series', 'viewer', episode.id, 'mkv'))).text(), 'episode');
      } finally { await second.close(); }
    } finally { await first.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Jellyfin, Plex and add-on streams requiring headers never proxy in direct mode', async t => {
  const mediaRequests = [];
  const routes = {
    '/jf/Items': (req, _res, query) => {
      assert.equal(req.headers['x-emby-token'], 'jf-key');
      assert.equal(query.get('UserId'), 'family');
      return { TotalRecordCount: 3, Items: [
        { Type: 'Movie', Id: 'jfm', Name: 'Jellyfin Film', MediaSources: [{ Container: 'mp4' }] },
        { Type: 'Series', Id: 'jfs', Name: 'Jellyfin Show' },
        { Type: 'Episode', Id: 'jfe', SeriesId: 'jfs', ParentIndexNumber: 1, IndexNumber: 2, Name: 'Jellyfin Episode' },
      ] };
    },
    '/jf/Videos/jfm/stream': (req, res, query) => {
      mediaRequests.push('jellyfin');
      assert.equal(req.headers['x-emby-token'], 'jf-key');
      assert.equal(query.get('static'), 'true');
      res.end('jellyfin');
    },
    '/plex/library/sections': req => {
      assert.equal(req.headers['x-plex-token'], 'plex-key');
      return { MediaContainer: { Directory: [{ key: '5', type: 'show', title: 'Plex TV' }] } };
    },
    '/plex/library/sections/5/all': (_req, _res, query) => ({ MediaContainer: { size: 1, totalSize: 1,
      Metadata: query.get('type') === '2' ? [{ ratingKey: '10', type: 'show', title: 'Plex Show' }] :
        [{ ratingKey: '11', grandparentRatingKey: '10', type: 'episode', title: 'Plex Episode', parentIndex: 1, index: 3,
          Media: [{ Part: [{ key: '/plex/library/parts/11/file.mp4', container: 'mp4' }] }] }],
    } }),
    '/plex/library/parts/11/file.mp4': (req, res) => {
      mediaRequests.push('plex');
      assert.equal(req.headers['x-plex-token'], 'plex-key');
      res.end('plex');
    },
    '/addon/manifest.json': () => ({ id: 'fixture', name: 'Fixture add-on', catalogs: [
      { type: 'movie', id: 'films', name: 'Addon films' }, { type: 'series', id: 'shows', name: 'Addon shows' },
    ] }),
    '/addon/catalog/movie/films.json': (_req, _res, query) => {
      assert.equal(query.get('profile'), 'private');
      return { metas: [{ id: 'movie:1', name: 'Addon Film' }] };
    },
    '/addon/catalog/series/shows.json': () => ({ metas: [{ id: 'series:1', name: 'Addon Show' }] }),
    '/addon/meta/series/series%3A1.json': () => ({ meta: { videos: [{ id: 'episode:1', title: 'Addon Episode', season: 1, episode: 1 }] } }),
    '/addon/stream/movie/movie%3A1.json': () => ({ streams: [{ externalUrl: 'https://example.com' }] }),
    '/companion/stream/movie/movie%3A1.json': () => ({ streams: [{ url: `${media}/addon.mp4`,
      behaviorHints: { proxyHeaders: { request: { Referer: 'https://media.example/', Host: 'wrong.example' } } } }] }),
    '/addon.mp4': (req, res) => {
      mediaRequests.push('addon');
      assert.equal(req.headers.referer, 'https://media.example/');
      res.end('addon');
    },
  };
  const media = await fixture(t, routes);
  const { add, user, player, req, playPath, admin } = await start(t, { playbackMode: null });
  const jf = await add('jellyfin', { url: `${media}/jf`, token: 'jf-key', userId: 'family', allowPrivate: true });
  const plex = await add('plex', { url: `${media}/plex`, token: 'plex-key', allowPrivate: true });
  const addon = await add('addon', { url: `${media}/addon/manifest.json?profile=private`,
    companions: `${media}/companion/manifest.json`, allowPrivate: true });
  await user('viewer', [jf, plex, addon]);
  const films = await (await player('viewer', 'get_vod_streams')).json();
  assert.deepEqual(films.map(row => row.name), ['Jellyfin Film', 'Addon Film']);
  const paths = films.map(film => playPath('movie', 'viewer', film.stream_id, 'mp4'));
  const shows = await (await player('viewer', 'get_series')).json();
  assert.deepEqual(shows.map(row => row.name), ['Jellyfin Show', 'Plex Show', 'Addon Show']);
  for (const [i, title] of ['Jellyfin Episode', 'Plex Episode', 'Addon Episode'].entries()) {
    const data = await (await player('viewer', 'get_series_info', { series_id: shows[i].series_id })).json();
    assert.equal(data.episodes[1][0].title, title);
    if (i === 1) paths.push(playPath('series', 'viewer', data.episodes[1][0].id, 'mp4'));
    if (i === 2) {
      assert.equal(data.episodes[1][0].info.duration, '00:00:00');
      assert.equal(data.episodes[1][0].info.duration_secs, 0);
    }
  }
  for (const path of paths) {
    const response = await req(path, { redirect: 'manual' });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('location'), null);
    assert.match((await response.json()).error, /needs custom request headers/);
  }
  assert.deepEqual(mediaRequests, []);
  await admin('settings', 'PUT', { playbackMode: 'proxy' });
  for (const [i, expected] of ['jellyfin', 'addon', 'plex'].entries())
    assert.equal(await (await req(paths[i], { redirect: 'manual' })).text(), expected);
  assert.deepEqual(mediaRequests, ['jellyfin', 'addon', 'plex']);
});

test('imported add-on episodes preserve runtimes and fall back to playable media with the real MIME type', async t => {
  const attempts = [];
  const media = await fixture(t, {
    '/catalog/manifest.json': () => ({ id: 'cinemeta-fixture', catalogs: [{ type: 'series', id: 'shows' }] }),
    '/catalog/catalog/series/shows.json': () => ({ metas: [{ id: 'tt0000001', name: 'Addon Show' }] }),
    '/catalog/meta/series/tt0000001.json': () => ({ meta: { runtime: '47 min', videos: [
      { id: 'tt0000001:1:1', name: 'Pilot', season: 1, number: 1, runtime: '1 h 5 min' },
      { id: 'tt0000001:1:2', title: 'Second Episode', season: 1, episode: 2 },
    ] } }),
    '/catalog/stream/series/tt0000001%3A1%3A1.json': () => {
      attempts.push('unexpected catalog playback');
      return { streams: [] };
    },
    '/hdhub/stream/series/tt0000001%3A1%3A1.json': req => {
      if (!attempts.length) {
        attempts.push('lookup disconnected');
        req.socket.destroy();
        return;
      }
      attempts.push('lookup resolved');
      return { streams: [
        { externalUrl: `${media}/ignored` },
        { url: `${media}/unavailable`, behaviorHints: { proxyHeaders: { request: { Cookie: 'first-candidate' } } } },
        { url: `${media}/document` },
        { url: `${media}/download`, behaviorHints: { proxyHeaders: { request: { Referer: 'https://media.example/' } } } },
      ] };
    },
    '/unavailable': (req, res) => {
      attempts.push('forbidden');
      assert.equal(req.headers.cookie, 'first-candidate');
      res.writeHead(403).end();
    },
    '/document': (_req, res) => {
      attempts.push('document');
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Not a video</html>');
    },
    '/download': (req, res) => {
      attempts.push('media');
      assert.equal(req.headers.referer, 'https://media.example/');
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers.range, 'bytes=3-5');
      res.writeHead(206, { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="episode.mkv"', 'Content-Range': 'bytes 3-5/10',
        'Accept-Ranges': 'bytes', 'Content-Length': 3 }).end(movie.subarray(3, 6));
    },
    '/hdhub/stream/series/tt0000001%3A1%3A2.json': () => ({ streams: [
      { url: `${media}/unavailable`, behaviorHints: { proxyHeaders: { request: { Cookie: 'first-candidate' } } } },
      { url: `${media}/document` }, { url: `${media}/direct.mp4` },
    ] }),
    '/direct.mp4': (req, res) => {
      attempts.push('direct candidate checked');
      assert.equal(req.headers.range, 'bytes=0-63');
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-9/10' }).end(movie);
    },
  });
  const { add, user, player, req, playPath, admin } = await start(t);
  const source = await add('addon', { url: `${media}/catalog/manifest.json`, companions: `${media}/hdhub/manifest.json`,
    allowPrivate: true, playbackFromCompanions: true }, 'HdHub');
  await user('viewer', [source]);
  await user('isolated', []);
  const [show] = await (await player('viewer', 'get_series')).json();
  const details = await player('viewer', 'get_series_info', { series_id: show.series_id });
  assert.equal(details.status, 200);
  const [pilot, second] = (await details.json()).episodes[1];
  assert.equal(pilot.title, 'Pilot');
  assert.equal(pilot.info.duration, '01:05:00');
  assert.equal(pilot.info.duration_secs, 3900);
  assert.equal(second.info.duration, '00:47:00');
  assert.equal(second.info.duration_secs, 2820);
  assert.equal((await req(playPath('series', 'isolated', pilot.id, pilot.container_extension))).status, 404);
  const response = await req(playPath('series', 'viewer', pilot.id, pilot.container_extension), { headers: { Range: 'bytes=3-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'video/x-matroska');
  assert.equal(response.headers.get('content-range'), 'bytes 3-5/10');
  assert.equal(response.headers.get('content-disposition'), null);
  assert.equal(await response.text(), '345');
  assert.deepEqual(attempts, ['lookup disconnected', 'lookup resolved', 'forbidden', 'document', 'media']);
  await admin('settings', 'PUT', { playbackMode: 'direct' });
  const redirect = await req(playPath('series', 'viewer', second.id, second.container_extension), { redirect: 'manual' });
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.get('location'), `${media}/direct.mp4`);
  assert.deepEqual(attempts.slice(5), ['document', 'direct candidate checked']);
});

test('completed link checks publish only verified movies and episodes for the chosen mode', async t => {
  let headerHits = 0, seriesLookups = 0, secondEpisodeLookups = 0;
  const media = await fixture(t, {
    '/manifest.json': () => ({ id: 'check', catalogs: [
      { type: 'movie', id: 'movies' }, { type: 'series', id: 'shows' },
    ] }),
    '/catalog/movie/movies.json': () => ({ metas: ['alternate', 'header', 'missing', 'busy', 'empty', 'lookup-error'].map(id => ({ id, name: id })) }),
    '/catalog/series/shows.json': () => ({ metas: [{ id: 'show', name: 'Show' }, { id: 'unknown', name: 'Unavailable series' }] }),
    '/meta/series/unknown.json': (_req, res) => void res.writeHead(503).end(),
    '/meta/series/show.json': () => {
      seriesLookups++;
      return { meta: { videos: [{ id: 'pilot', episode: 1 }, { id: 'second', episode: 2 }] } };
    },
    '/stream/movie/header.json': () => ({ streams: [{ url: `${media}/protected`,
      behaviorHints: { proxyHeaders: { request: { Cookie: 'sample-token' } } } }] }),
    '/stream/movie/missing.json': () => ({ streams: [{ url: `${media}/missing` }] }),
    '/stream/movie/busy.json': () => ({ streams: [{ url: `${media}/busy` }] }),
    '/stream/movie/empty.json': () => ({ streams: [] }),
    '/stream/movie/lookup-error.json': (_req, res) => void res.writeHead(503).end(),
    '/stream/movie/alternate.json': () => ({ streams: [{ url: `${media}/missing` }, { url: `${media}/video` }] }),
    '/stream/series/pilot.json': () => ({ streams: [{ url: `${media}/video` }] }),
    '/stream/series/second.json': () => { secondEpisodeLookups++; return { streams: [] }; },
    '/missing': (_req, res) => void res.writeHead(404).end(),
    '/busy': (_req, res) => void res.writeHead(503).end(),
    '/video': (req, res) => {
      assert.equal(req.headers.range, 'bytes=0-63');
      res.writeHead(206, { 'Content-Type': 'video/mp4' }).end(movie);
    },
    '/protected': (req, res) => {
      headerHits++;
      assert.equal(req.headers.cookie, 'sample-token');
      assert.equal(req.headers.range, 'bytes=0-63');
      res.writeHead(206, { 'Content-Type': 'video/mp4' }).end(movie);
    },
  });
  const { add, user, admin, adminReq, player, app, req, playPath } = await start(t, { playbackMode: null });
  const source = await add('addon', { url: `${media}/manifest.json`, allowPrivate: true, checkPlayback: true });
  const path = `sources/${source}/check-links`;
  const summary = async () => (await admin('state')).sources.find(row => row.id === source).playbackCheck;
  assert.equal(await summary(), undefined);
  assert.equal((await admin(`sources/${source}`)).config.checkPlayback, undefined);
  assert.equal(seriesLookups, 0);
  await user('viewer', [source]);
  const originals = await (await player('viewer', 'get_vod_streams')).json();
  const missing = originals.find(movie => movie.name === 'missing');
  assert.equal((await adminReq(path, 'POST', undefined, 'invalid')).status, 403);
  assert.equal((await adminReq(path, 'POST')).status, 202);
  await app.checks.idle();
  const { finishedAt, ...direct } = await summary();
  assert.ok(finishedAt);
  assert.deepEqual(direct, { scope: 'all', mode: 'direct', status: 'complete', checked: 8, discovered: 8,
    episodesDiscovered: 2, reachable: 2, noMatch: 4, unverified: 2, seriesTotal: 2, seriesChecked: 2, seriesUnavailable: 1 });
  assert.equal(seriesLookups, 1);
  assert.equal(secondEpisodeLookups, 1);
  assert.equal(headerHits, 0);
  const films = await (await player('viewer', 'get_vod_streams')).json();
  assert.deepEqual(films.map(row => row.name), ['alternate']);
  const redir = await req(playPath('movie', 'viewer', films[0].stream_id, 'mp4'), { redirect: 'manual' });
  assert.equal(redir.status, 307);
  assert.equal(redir.headers.get('location'), `${media}/video`);
  assert.equal((await req(playPath('movie', 'viewer', missing.stream_id, 'mp4'))).status, 404);
  const shows = await (await player('viewer', 'get_series')).json();
  assert.deepEqual(shows.map(row => row.name), ['Show']);
  const details = await (await player('viewer', 'get_series_info', { series_id: shows[0].series_id })).json();
  assert.deepEqual(details.episodes[1].map(row => row.episode_num), [1]);
  assert.equal(seriesLookups, 1);
  await admin('settings', 'PUT', { playbackMode: 'proxy' });
  await admin(`sources/${source}/refresh`, 'POST');
  await app.catalog.idle();
  assert.equal((await summary()).mode, 'direct');
  assert.deepEqual(await (await player('viewer', 'get_series')).json(), []);
  assert.equal(seriesLookups, 1);
  await admin(path, 'POST');
  await app.checks.idle();
  const { finishedAt: proxyFinishedAt, ...proxy } = await summary();
  assert.ok(proxyFinishedAt);
  assert.deepEqual(proxy, { ...direct, mode: 'proxy', reachable: 3, noMatch: 3 });
  assert.deepEqual((await (await player('viewer', 'get_vod_streams')).json()).map(row => row.name), ['alternate', 'header']);
  assert.equal(headerHits, 1);
  assert.equal(seriesLookups, 2);
  assert.equal(secondEpisodeLookups, 2);
});

test('repeated add-on lookups denied or rate-limited stop a scan without replacing the verified catalog', async t => {
  let blockedStatus, refused = 0;
  const ids = Array.from({ length: 10 }, (_, i) => `movie${i}`);
  const media = await fixture(t, {
    '/manifest.json': () => ({ id: 'check', catalogs: [{ type: 'movie', id: 'movies' }] }),
    '/catalog/movie/movies.json': () => ({ metas: ids.map(id => ({ id, name: id })) }),
    ...Object.fromEntries(ids.map((id, i) => [`/stream/movie/${id}.json`, (_req, res) => {
      if (!blockedStatus) return { streams: i === 0 ? [{ url: `${media}/play.mp4` }] : [] };
      refused++;
      res.writeHead(blockedStatus).end();
    }])),
    '/play.mp4': (_req, res) => void res.writeHead(206, { 'Content-Type': 'video/mp4' }).end(movie),
  });
  const { add, user, admin, player, app } = await start(t, { playbackMode: null });
  const source = await add('addon', { url: `${media}/manifest.json`, allowPrivate: true });
  const scan = async () => {
    await admin(`sources/${source}/check-links`, 'POST');
    await app.checks.idle();
    return (await admin('state')).sources.find(row => row.id === source).playbackCheck;
  };
  await user('viewer', [source]);
  assert.equal((await scan()).status, 'complete');
  const original = await (await player('viewer', 'get_vod_streams')).json();
  assert.equal(original.length, 1);
  for (const [status, reason] of [[403, 'accessDenied'], [429, 'rateLimited']]) {
    blockedStatus = status;
    refused = 0;
    const report = await scan();
    assert.equal(report.status, 'blocked');
    assert.equal(report.stopReason, reason);
    assert.equal(report.refusedLookups, 5);
    assert.equal(report.unverified, 5);
    assert.ok(refused < ids.length);
    assert.deepEqual(await (await player('viewer', 'get_vod_streams')).json(), original);
  }
});

test('full playback checks cover playlists beyond the old sample cap', async t => {
  let probes = 0;
  const media = await fixture(t, {
    '/live.ts': (_req, res) => {
      probes++;
      res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('media');
    },
  });
  const { add, admin, app } = await start(t, { playbackMode: null });
  const rows = Array.from({ length: 65 }, (_, i) => `#EXTINF:-1,Channel ${i}\n${media}/live.ts?station=${i}`);
  const id = await add('m3u', { playlist: ['#EXTM3U', ...rows].join('\n'), allowPrivate: true });
  assert.equal(probes, 0);
  await admin(`sources/${id}/check-links`, 'POST');
  await app.checks.idle();
  const source = (await admin('state')).sources.find(row => row.id === id);
  assert.equal(probes, 65);
  assert.equal(source.count, 65);
  assert.equal(source.playbackCheck.reachable, 65);
  assert.equal(source.playbackCheck.checked, 65);
  assert.equal(source.playbackCheck.status, 'complete');
});

test('filtered live catalogs keep changed links hidden and cancelled rechecks preserve the prior result', { timeout: 5000 }, async t => {
  let version = 1, recovered = false, stall = false;
  const { promise: probing, resolve: started } = Promise.withResolvers();
  const media = await fixture(t, {
    '/playlist': (_req, res) => void res.end(`#EXTM3U
#EXTINF:-1 tvg-id="station" group-title="Good",Station
/station${version}.ts
#EXTINF:-1 group-title="Other",Unavailable
/unavailable.ts
${version > 1 ? '#EXTINF:-1 group-title="New",New Station\n/new.ts\n' : ''}`),
    '/station1.ts': (_req, res) => void res.writeHead(200).end('media'),
    '/station2.ts': (_req, res) => {
      if (stall) started();
      else res.writeHead(200).end('media');
    },
    '/new.ts': (_req, res) => void res.writeHead(200).end('media'),
    '/unavailable.ts': (_req, res) => void res.writeHead(recovered ? 200 : 403).end('media'),
  });
  const { add, admin, user, player, accountQS, req, playPath, app } = await start(t, { playbackMode: null });
  const id = await add('m3u', { url: `${media}/playlist`, allowPrivate: true });
  const check = async () => {
    await admin(`sources/${id}/check-links`, 'POST');
    await app.checks.idle();
  };
  await user('viewer', [id]);
  const streams = async () => (await player('viewer', 'get_live_streams')).json();
  const [original, unavailable] = await streams();
  await check();
  assert.deepEqual((await streams()).map(row => row.name), ['Station']);
  assert.equal((await (await player('viewer', 'get_live_categories')).json()).length, 1);
  assert.doesNotMatch(await (await req(`/get.php?${accountQS('viewer')}`)).text(), /Unavailable/);
  assert.equal((await req(playPath('live', 'viewer', unavailable.stream_id, 'ts'), { redirect: 'manual' })).status, 404);
  version = 2;
  recovered = true;
  await admin(`sources/${id}/refresh`, 'POST');
  await app.catalog.idle();
  assert.deepEqual(await streams(), []);
  await check();
  const [restored, restoredUnavailable, added] = await streams();
  assert.equal(restored.stream_id, original.stream_id);
  assert.equal(restoredUnavailable.stream_id, unavailable.stream_id);
  assert.equal(added.name, 'New Station');
  stall = true;
  try {
    await admin(`sources/${id}/check-links`, 'POST');
    await probing;
  } finally { await admin(`sources/${id}/check-links`, 'DELETE'); }
  await app.checks.idle();
  assert.deepEqual((await streams()).map(row => row.stream_id), [restored.stream_id, restoredUnavailable.stream_id, added.stream_id]);
});

test('background checks report progress, support cancellation, and advance the queue', { timeout: 5000 }, async t => {
  const { promise: probing, resolve: started } = Promise.withResolvers();
  let slowRequests = 0;
  const media = await fixture(t, {
    '/slow.ts': () => { slowRequests++; started(); },
    '/fast.ts': (_req, res) => void res.writeHead(206, { 'Content-Type': 'video/mp2t' }).end('media'),
  });
  const { add, admin, app, req } = await start(t);
  const slow = await add('m3u', { playlist: `#EXTM3U\n#EXTINF:-1,Slow\n${media}/slow.ts`, allowPrivate: true });
  const fast = await add('m3u', { playlist: `#EXTM3U\n#EXTINF:-1,Fast\n${media}/fast.ts`, allowPrivate: true });
  const report = async id => (await admin('state')).sources.find(row => row.id === id).playbackCheck;
  try {
    await admin(`sources/${slow}/check-links`, 'POST');
    await probing;
    await admin(`sources/${slow}/check-links`, 'POST');
    await admin(`sources/${fast}/check-links`, 'POST');
    assert.equal((await report(slow)).status, 'running');
    assert.equal((await report(slow)).discovered, 1);
    assert.equal((await report(fast)).status, 'queued');
    assert.equal((await req('/healthz')).status, 200);
  } finally { await admin(`sources/${slow}/check-links`, 'DELETE'); }
  await app.checks.idle();
  assert.equal(slowRequests, 1);
  assert.equal((await report(slow)).status, 'cancelled');
  assert.equal((await report(slow)).checked, 0);
  assert.equal((await report(fast)).status, 'complete');
  assert.equal((await report(fast)).checked, 1);
});

test('upgrading removes old sampling settings without losing catalog IDs and preserves full reports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xtream-bridge-check-migration-'));
  try {
    const database = join(dir, 'bridge.db');
    const first = await start(t, { database });
    const media = await fixture(t, {
      '/live.ts': (_req, res) => void res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('media'),
    });
    let id, channel;
    try {
      const { add, user, app, player } = first;
      id = await add('m3u', { playlist: `#EXTM3U\n#EXTINF:-1,Station\n${media}/live.ts`, allowPrivate: true });
      await user('viewer', [id]);
      [channel] = await (await player('viewer', 'get_live_streams')).json();
      const { config, name, type, version } = app.store.source(id);
      app.store.saveSource(id, name, type, { ...config, checkPlayback: true });
      app.catalog.queue(id);
      await app.catalog.idle();
      app.store.savePlaybackCheck(id, version + 1, { mode: 'proxy', reachable: 1, unchecked: 0 });
    } finally { await first.close(); }
    const second = await start(t, { database });
    try {
      const { admin, app, player } = second;
      assert.equal(app.store.source(id).config.checkPlayback, undefined);
      assert.equal((await admin('state')).sources[0].playbackCheck, undefined);
      assert.equal((await (await player('viewer', 'get_live_streams')).json())[0].stream_id, channel.stream_id);
      await admin(`sources/${id}/check-links`, 'POST');
      await app.checks.idle();
    } finally { await second.close(); }
    const third = await start(t, { database });
    try {
      const { playbackCheck, verifiedMode } = (await third.admin('state')).sources[0];
      assert.equal(playbackCheck.checked, 1);
      assert.equal(verifiedMode, 'proxy');
      assert.equal((await (await third.player('viewer', 'get_live_streams')).json())[0].stream_id, channel.stream_id);
    }
    finally { await third.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('outbound networking keeps LAN sources opt-in and blocks link-local addresses', () => {
  assert.equal(allowedAddress('8.8.8.8'), true);
  assert.equal(allowedAddress('2606:4700:4700::1111'), true);
  for (const ip of ['127.0.0.1', '10.0.0.9', '192.168.0.1', '::1', 'fd12::5']) {
    assert.equal(allowedAddress(ip), false);
    assert.equal(allowedAddress(ip, true), true);
  }
  for (const ip of ['169.254.169.254', '::ffff:127.0.0.1', '::ffff:169.254.169.254', 'fe80::1', '100.100.100.200'])
    assert.equal(allowedAddress(ip, true), false);
});

test('one-time Stremio and Nuvio import uses provider endpoints and returns only usable manifests', async () => {
  const credentials = { email: 'test@example.com', password: 'fixture-only' };
  const stremio = await cloudAddons({ platform: 'stremio', ...credentials }, async (url, opts) => {
    assert.equal(new URL(url).origin, 'https://api.strem.io');
    assert.equal(opts.maxRedirects, 0);
    if (url.endsWith('/login')) {
      assert.deepEqual(JSON.parse(opts.body), { type: 'Auth', ...credentials, facebook: false });
      return { result: { authKey: 'fixture-session' } };
    }
    assert.equal(JSON.parse(opts.body).authKey, 'fixture-session');
    return { result: { addons: [
      { transportUrl: 'stremio://addon.example/conf/manifest.json?config=a', manifest: { name: 'Installed' } },
      { transportUrl: 'file:///local/manifest.json' },
    ] } };
  });
  assert.deepEqual(stremio, [{ name: 'Installed', url: 'https://addon.example/conf/manifest.json?config=a' }]);
  const nuvio = await cloudAddons({ platform: 'nuvio', profile: 2, token: 'fixture-nuvio' }, async (url, opts) => {
    assert.equal(new URL(url).origin, 'https://api.nuvio.tv');
    assert.equal(new URL(url).searchParams.get('profile_id'), 'eq.2');
    assert.equal(opts.headers.Authorization, 'Bearer fixture-nuvio');
    return [{ name: 'Enabled', url: 'https://addon.example/conf', enabled: true },
      { name: 'Disabled', url: 'https://disabled.example/manifest.json', enabled: false }];
  });
  assert.deepEqual(nuvio, [{ name: 'Enabled', url: 'https://addon.example/conf/manifest.json' }]);
});

test('importing several add-ons creates one independently playable source per add-on and skips repeats', async t => {
  const media = await fixture(t, {
    '/catalog/manifest.json': () => ({ id: 'cinemeta-fixture', catalogs: [{ type: 'movie', id: 'movies' }] }),
    '/catalog/catalog/movie/movies.json': () => ({ metas: [{ id: 'tt0000001', name: 'Shared Film' }] }),
    '/catalog/stream/movie/tt0000001.json': () => ({ streams: [{ url: `${media}/catalog.mp4` }] }),
    '/hdhub/stream/movie/tt0000001.json': () => ({ streams: [{ url: `${media}/hdhub.mp4` }] }),
    '/comet/stream/movie/tt0000001.json': () => ({ streams: [{ url: `${media}/comet.mp4` }] }),
    '/hdhub.mp4': (_req, res) => void res.end('hdhub'),
    '/comet.mp4': (_req, res) => void res.end('comet'),
    '/catalog.mp4': (_req, res) => void res.end('catalog'),
  });
  const { app, admin, adminReq, user, player, playPath, req } = await start(t);
  const config = { url: `${media}/catalog/manifest.json`, allowPrivate: true };
  const sources = [
    { name: 'HdHub', config: { ...config, companions: `${media}/hdhub/manifest.json` } },
    { name: 'Comet', config: { ...config, companions: `${media}/comet/manifest.json` } },
  ];
  assert.equal((await adminReq('sources/import', 'POST', { sources: [sources[0], { name: '' }] })).status, 400);
  assert.equal((await adminReq('sources/import', 'POST', {
    sources: [{ name: 'Combined', config: { ...config, companions: sources.map(s => s.config.companions).join('\n') } }],
  })).status, 400);
  assert.deepEqual((await admin('state')).sources, []);

  const imported = await admin('sources/import', 'POST', { sources });
  assert.deepEqual(imported.map(row => row.created), [true, true]);
  assert.notEqual(imported[0].id, imported[1].id);
  await app.catalog.idle();
  for (const [i, provider] of ['hdhub', 'comet'].entries()) {
    const source = await admin(`sources/${imported[i].id}`);
    assert.equal(source.name, sources[i].name);
    assert.deepEqual(source.storedSecrets, ['url', 'companions']);
    assert.equal(source.config.url, undefined);
    assert.equal(source.config.companions, undefined);
    assert.equal(app.store.source(source.id).config.url, config.url);
    assert.equal(app.store.source(source.id).config.companions, sources[i].config.companions);
    assert.equal(source.config.playbackFromCompanions, true);
    await user(provider, [source.id]);
    const [film] = await (await player(provider, 'get_vod_streams')).json();
    assert.equal(await (await req(playPath('movie', provider, film.stream_id, 'mp4'))).text(), provider);
  }
  const repeated = await admin('sources/import', 'POST', {
    sources: [sources[0], { ...sources[1], name: 'Different draft name' }, sources[1]],
  });
  assert.deepEqual(repeated, [imported[0], imported[1], imported[1]].map(row => ({ id: row.id, created: false })));
  assert.deepEqual((await admin('state')).sources.map(s => s.name), ['HdHub', 'Comet']);
});

test('upstream Xtream credentials stay write-only and cannot carry over to a different origin', async t => {
  const seen = [];
  const provider = marker => ({
    '/player_api.php': (_req, _res, query) => {
      seen.push([marker, query.get('username'), query.get('password')]);
      return ({
        '': { user_info: { auth: 1 } }, get_live_categories: [{ category_id: '1', category_name: 'TV' }],
        get_live_streams: [{ stream_id: 1, category_id: '1', name: 'Live channel' }],
      })[query.get('action') || ''];
    },
    [`/live/${marker}/${marker}-password/1.ts`]: (_req, res) => void res.end(marker),
  });
  const first = await fixture(t, provider('first'));
  const second = await fixture(t, provider('second'));
  const b = await start(t);
  const { app, admin, adminReq, req, add, user, player, playPath } = b;
  const initial = { url: first, username: 'first', password: 'first-password', content: 'live', allowPrivate: true };
  const id = await add('xtream', initial, 'Upstream');
  const other = await add('xtream', initial, 'Other upstream');
  await user('viewer', [id]);
  const [channel] = await (await player('viewer', 'get_live_streams')).json();
  const play = async () => (await req(playPath('live', 'viewer', channel.stream_id, 'ts'))).text();
  const path = `sources/${id}`;
  const view = await admin(path);
  assert.deepEqual(view.storedSecrets, ['url', 'username', 'password']);
  assert.deepEqual(view.config, { content: 'live', format: 'ts', allowPrivate: true });

  const payload = config => ({ name: 'Renamed', type: 'xtream', config });
  assert.equal((await adminReq(path, 'PUT', payload({ password: '' }))).status, 200);
  await app.catalog.idle();
  assert.equal(await play(), 'first');

  const confirm = async sourceId => (await admin('confirm-source-change', 'POST', { sourceId, password: adminPassword })).confirmation;
  assert.equal((await adminReq('confirm-source-change', 'POST', { sourceId: id, password: 'incorrect' })).status, 403);
  assert.equal((await adminReq('confirm-source-change', 'POST', { sourceId: id, password: adminPassword }, 'wrong-csrf')).status, 403);
  assert.equal((await adminReq(path, 'PUT', payload({ url: second, password: 'second-password', username: 'second' }))).status, 428);
  assert.equal((await adminReq(path, 'PUT', payload({ url: second }), undefined, await confirm(id))).status, 400);
  assert.equal((await adminReq(path, 'PUT', payload({ url: second, username: 'second' }), undefined, await confirm(id))).status, 400);
  assert.equal(await play(), 'first');
  assert.ok(!seen.some(([marker]) => marker === 'second'));

  const replacement = payload({ url: second, username: 'second', password: 'second-password' });
  assert.equal((await adminReq(path, 'PUT', replacement, undefined, await confirm(other))).status, 428);
  const proof = await confirm(id);
  const anotherLogin = await req('/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }) });
  const anotherCookie = anotherLogin.headers.get('set-cookie').split(';', 1)[0];
  const { csrf } = await anotherLogin.json();
  const wrongSession = await req(`/admin/api/${path}`, { method: 'PUT', headers: {
    Cookie: anotherCookie, 'X-Bridge-CSRF': csrf, 'X-Bridge-Confirmation': proof, 'Content-Type': 'application/json',
  }, body: JSON.stringify(replacement) });
  assert.equal(wrongSession.status, 428);

  assert.equal((await adminReq(path, 'PUT', replacement, undefined, proof)).status, 200);
  await app.catalog.idle();
  assert.equal(await play(), 'second');
  assert.equal((await adminReq(path, 'PUT', payload({ password: 'third-password' }), undefined, proof)).status, 428);
  assert.ok(seen.filter(([marker]) => marker === 'second').every(([, name, pass]) => name === 'second' && pass === 'second-password'));
  assert.deepEqual((await admin(path)).storedSecrets, view.storedSecrets);
});

test('saved M3U contents and guide URLs are hidden and optional saved settings can be removed explicitly', async t => {
  const { app, admin, adminReq, add } = await start(t);
  const playlist = '#EXTM3U\n#EXTINF:-1,News\nhttps://media.example/news.ts?token=fixture-only';
  const guideURL = 'https://guide.example/data.xml?token=fixture-guide';
  const id = await add('m3u', { playlist, guide: guideURL }, 'M3U');
  const path = `sources/${id}`, views = [await admin(path), await admin('state')];
  assert.deepEqual(views[0].storedSecrets, ['playlist', 'guide']);
  assert.ok(views.every(value => !JSON.stringify(value).includes('fixture-')));
  const payload = { name: 'M3U', type: 'm3u', config: { guide: null } };
  assert.equal((await adminReq(path, 'PUT', payload)).status, 428);
  const { confirmation } = await admin('confirm-source-change', 'POST', { sourceId: id, password: adminPassword });
  assert.equal((await adminReq(path, 'PUT', payload, undefined, confirmation)).status, 200);
  assert.deepEqual((await admin(path)).storedSecrets, ['playlist']);
  assert.equal(app.store.source(id).config.playlist, playlist);
  assert.equal(app.store.source(id).config.guide, '');
});

test('M3U series mode groups episode titles and automatic detection keeps movies separate', async t => {
  assert.deepEqual(parseEpisodeTitle('Harbor Lights S01E02 - Night Watch'),
    { series: 'Harbor Lights', season: 1, episode: 2, episodeTitle: 'Night Watch' });
  const grouped = parseM3U(`#EXTM3U
#EXTINF:2700 group-title="Drama",Harbor Lights S01E01 - Pilot
https://media.example/harbor-1.mp4
#EXTINF:2640 group-title="Drama",Harbor Lights 1x02 Night Watch
https://media.example/harbor-2.mkv
#EXTINF:-1,Standalone Special
https://media.example/special.mp4
`, undefined, 'series');
  assert.deepEqual(grouped.filter(item => item.kind === 'series').map(item => item.name), ['Harbor Lights', 'Standalone Special']);
  assert.equal(grouped.filter(item => item.kind === 'episode').length, 3);
  assert.equal(grouped.find(item => item.kind === 'episode' && item.episode === 1 && item.parent === grouped[0].key).duration, 2700);
  const detected = parseM3U(`#EXTM3U
#EXTINF:-1,News
https://media.example/news.ts
#EXTINF:-1,Film
https://media.example/movie.mp4
#EXTINF:-1,Harbor Lights S01E01
https://media.example/harbor-1.mp4
`, undefined, 'auto');
  assert.deepEqual(detected.map(item => item.kind), ['live', 'movie', 'series', 'episode']);

  const media = await fixture(t, {
    '/harbor-1.mp4': (_req, res) => void res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(movie),
    '/harbor-2.mkv': (_req, res) => void res.writeHead(200, { 'Content-Type': 'video/x-matroska' }).end(movie),
  });
  const { add, user, player, req, playPath, admin } = await start(t);
  const adapters = (await admin('state')).adapters.find(adapter => adapter.id === 'm3u');
  assert.deepEqual(adapters.fields.find(field => field.key === 'mode').values, {
    live: 'Live channels', movie: 'Movies', series: 'Series', auto: 'Detect automatically',
  });
  const source = await add('m3u', { allowPrivate: true, mode: 'series', playlist: `#EXTM3U
#EXTINF:2700,Harbor Lights S01E01 - Pilot
${media}/harbor-1.mp4
#EXTINF:2640,Harbor Lights S01E02 - Night Watch
${media}/harbor-2.mkv
` }, 'Shows');
  await user('viewer', [source]);
  const [show] = await (await player('viewer', 'get_series')).json();
  assert.equal(show.name, 'Harbor Lights');
  const details = await (await player('viewer', 'get_series_info', { series_id: show.series_id })).json();
  assert.equal(details.episodes[1].length, 2);
  assert.equal(details.episodes[1][0].title, 'Pilot');
  assert.equal(details.episodes[1][0].info.duration_secs, 2700);
  assert.equal(await (await req(playPath('series', 'viewer', details.episodes[1][1].id, details.episodes[1][1].container_extension))).text(), movie.toString());
});

test('CloudStream servers and bridge manifests become Xtream catalogs, while plugin repositories are rejected', async t => {
  const linkData = [];
  const media = await fixture(t, {
    '/cs/providers': (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      res.end(JSON.stringify([{ name: 'Example' }, { name: 'Other' }]));
    },
    '/cs/providers/Example/main-pages': () => [{ name: 'Latest', data: 'latest' }],
    '/cs/providers/Example/main-page': (_req, _res, query) => {
      assert.equal(query.get('page'), '1');
      assert.equal(query.get('data'), 'latest');
      return { hasNext: false, items: [{ name: 'Latest', list: [
        { name: 'Harbor', url: 'https://source.example/harbor', type: 'TvSeries' },
        { name: 'Film', url: 'https://source.example/film', type: 'Movie', duration: 90 },
        { name: 'Ignored', url: 'https://source.example/other', type: 'NSFW' },
      ] }] };
    },
    '/cs/providers/Example/load': (_req, _res, query) => query.get('url') === 'https://source.example/harbor'
      ? { type: 'TvSeries', episodes: { Subbed: [{ data: 'pilot-data', name: 'Pilot', season: 1, episode: 1 }] } }
      : { type: 'Movie', dataUrl: 'film-data', duration: 90 },
    '/cs/providers/Example/links': (req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        linkData.push(body.data);
        const url = body.data === 'film-data' ? `${media}/film.mp4` : `${media}/pilot.mp4`;
        res.end(JSON.stringify([{ url, referer: 'https://source.example/' }]));
      });
    },
    '/bridge/manifest.json': () => ({ id: 'cloudstream-bridge', catalogs: [{ type: 'movie', id: 'films', name: 'Bridge films' }] }),
    '/bridge/catalog/movie/films.json': () => ({ metas: [{ id: 'bridge-film', name: 'Bridge Film' }] }),
    '/bridge/stream/movie/bridge-film.json': () => ({ streams: [{ url: `${media}/bridge.mp4` }] }),
    '/film.mp4': (req, res) => {
      assert.equal(req.headers.referer, 'https://source.example/');
      res.end('film');
    },
    '/pilot.mp4': (_req, res) => void res.end('pilot'),
    '/bridge.mp4': (_req, res) => void res.end('bridge'),
  });
  const { add, adminReq, user, player, req, playPath } = await start(t);
  assert.equal((await adminReq('sources', 'POST', { name: 'Repo', type: 'cloudstream',
    config: { url: 'https://plugins.example/repo.json' } })).status, 400);
  const source = await add('cloudstream', { url: `${media}/cs`, password: 'fixture-token', provider: 'Example',
    allowPrivate: true, limit: 20 }, 'CloudStream');
  const bridge = await add('cloudstream', { url: `${media}/bridge/manifest.json`, allowPrivate: true }, 'Bridge');
  await user('viewer', [source, bridge]);
  const films = await (await player('viewer', 'get_vod_streams')).json();
  assert.deepEqual(films.map(row => row.name).sort(), ['Bridge Film', 'Film']);
  const film = films.find(row => row.name === 'Film');
  const info = await (await player('viewer', 'get_vod_info', { vod_id: film.stream_id })).json();
  assert.equal(info.info.duration_secs, 5400);
  assert.equal(await (await req(playPath('movie', 'viewer', film.stream_id, 'mp4'))).text(), 'film');
  const [show] = await (await player('viewer', 'get_series')).json();
  assert.equal(show.name, 'Harbor');
  const details = await (await player('viewer', 'get_series_info', { series_id: show.series_id })).json();
  assert.equal(details.episodes[1][0].title, 'Pilot');
  assert.equal(await (await req(playPath('series', 'viewer', details.episodes[1][0].id, 'mp4'))).text(), 'pilot');
  assert.deepEqual(linkData.sort(), ['film-data', 'pilot-data']);
});

test('Xtream catch-up archives are advertised and played through timeshift URLs', async t => {
  const hits = [];
  const started = Math.floor(Date.UTC(2026, 11, 28, 18, 0, 0) / 1000);
  const upstream = await fixture(t, {
    '/player_api.php': (_req, _res, query) => ({
      '': { user_info: { auth: 1 }, server_info: { timezone: 'Europe/Athens' } },
      get_live_categories: [{ category_id: '1', category_name: 'Channels' }],
      get_live_streams: [
        { stream_id: 1, category_id: '1', name: 'Archive News', epg_channel_id: 'news', tv_archive: 1, tv_archive_duration: 7 },
        { stream_id: 2, category_id: '1', name: 'Live Only', tv_archive: 0, tv_archive_duration: 0 },
      ],
      get_simple_data_table: { epg_listings: [{
        title: 'VGVzdA==', channel_id: 'news', start_timestamp: started, stop_timestamp: started + 3600, has_archive: 1,
      }] },
      get_short_epg: { epg_listings: [{ title: 'VGVzdA==', channel_id: 'news', has_archive: '1' }] },
    })[query.get('action') || ''],
    '/timeshift/owner/secret/60/2026-12-28:20-00/1.ts': (_req, res) => {
      hits.push('archive');
      res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('catchup');
    },
  });
  const { add, user, player, req, playPath, admin } = await start(t);
  const source = await add('xtream', { url: upstream, username: 'owner', password: 'secret',
    content: 'live', allowPrivate: true });
  const live = await add('m3u', { mode: 'live', allowPrivate: true,
    playlist: '#EXTM3U\n#EXTINF:-1,Plain\nhttp://127.0.0.1/plain.ts\n' }, 'Playlist');
  await user('viewer', [source, live]);
  await user('isolated', []);
  const channels = await (await player('viewer', 'get_live_streams')).json();
  const archive = channels.find(row => row.name === 'Archive News');
  const plain = channels.find(row => row.name === 'Live Only');
  const playlist = channels.find(row => row.name === 'Plain');
  assert.equal(archive.tv_archive, 1);
  assert.equal(archive.tv_archive_duration, 7);
  assert.equal(plain.tv_archive, 0);
  assert.equal(playlist.tv_archive, 0);
  const table = await (await player('viewer', 'get_simple_data_table', { stream_id: archive.stream_id })).json();
  assert.equal(table.epg_listings[0].has_archive, 1);
  const short = await (await player('viewer', 'get_short_epg', { stream_id: archive.stream_id })).json();
  assert.equal(short.epg_listings[0].has_archive, 1);
  const path = `/timeshift/viewer/${encodeURIComponent(playerPassword)}/60/2026-12-28:18-00/${archive.stream_id}.ts`;
  assert.equal(await (await req(path)).text(), 'catchup');
  const php = await req('/streaming/timeshift.php?' + new URLSearchParams({
    username: 'viewer', password: playerPassword, stream: String(archive.stream_id), start: String(started), duration: '3600',
  }));
  assert.equal(await php.text(), 'catchup');
  assert.deepEqual(hits, ['archive', 'archive']);
  assert.equal((await req(`/timeshift/viewer/${encodeURIComponent(playerPassword)}/60/2026-12-28:18-00/${plain.stream_id}.ts`)).status, 404);
  assert.equal((await req(`/timeshift/viewer/${encodeURIComponent(playerPassword)}/60/2026-12-28:18-00/${playlist.stream_id}.ts`)).status, 404);
  assert.equal((await req(`/timeshift/isolated/${encodeURIComponent(playerPassword)}/60/2026-12-28:18-00/${archive.stream_id}.ts`)).status, 404);
  assert.equal((await req(`/timeshift/viewer/${encodeURIComponent(playerPassword)}/60/not-a-time/${archive.stream_id}.ts`)).status, 400);
  await admin('settings', 'PUT', { playbackMode: 'direct' });
  const redirect = await req(path, { redirect: 'manual' });
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.get('location'), `${upstream}/timeshift/owner/secret/60/2026-12-28:20-00/1.ts`);
  assert.equal(await (await req(playPath('live', 'viewer', archive.stream_id, 'ts'), { redirect: 'manual' })).status, 307);
});

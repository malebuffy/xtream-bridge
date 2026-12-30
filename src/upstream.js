import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function webURL(value, base) {
  let url;
  try { url = new URL(value, base); } catch { throw new HttpError(400, 'Invalid URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new HttpError(400, 'Use an HTTP(S) URL without embedded user credentials');
  url.hash = '';
  return url;
}

const nonPublic = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) nonPublic.addSubnet(ip, bits);
const allowedLocal = new BlockList();
for (const [ip, bits] of [['10.0.0.0', 8], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]])
  allowedLocal.addSubnet(ip, bits);
allowedLocal.addSubnet('fc00::', 7, 'ipv6');
allowedLocal.addAddress('::1', 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
blockedV6.addSubnet('2001::', 32, 'ipv6');
blockedV6.addSubnet('2001:db8::', 32, 'ipv6');
blockedV6.addSubnet('2002::', 16, 'ipv6');
const mapped = new BlockList();
mapped.addSubnet('::ffff:0:0', 96, 'ipv6');

export function allowedAddress(address, allowPrivate = false) {
  const family = isIP(address);
  if (!family || (family === 6 && mapped.check(address, 'ipv6'))) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  return (allowPrivate && allowedLocal.check(address, type)) || (family === 4
    ? !nonPublic.check(address, type)
    : globalV6.check(address, type) && !blockedV6.check(address, type));
}

export async function allowedTargets(url, allowPrivate) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(host);
  const addresses = literal ? [{ address: host, family: literal }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => !allowedAddress(address, allowPrivate)))
    throw new HttpError(502, 'Upstream address is blocked; enable LAN access only for trusted local sources');
  return addresses;
}

export async function upstream(input, {
  allowPrivate = false, headers = {}, method = 'GET', body, signal, maxRedirects = 5, idleMs = 30_000,
} = {}) {
  let url = webURL(input);
  const origin = url.origin;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const targets = await allowedTargets(url, allowPrivate);
    let response, connectionError;
    for (const target of targets) {
      try {
        response = await new Promise((resolve, reject) => {
          const req = (url.protocol === 'https:' ? https : http).request(url, {
            agent: false, method, signal, autoSelectFamily: false,
            headers: url.origin === origin ? headers : Object.fromEntries(
              Object.entries(headers).filter(([k]) => ['range', 'if-range', 'accept'].includes(k.toLowerCase())),
            ),
            lookup: (_name, options, done) => {
              if (options.all) done(null, [target]);
              else done(null, target.address, target.family);
            },
          }, resolve);
          req.once('error', reject);
          req.setTimeout(idleMs, () => req.destroy(new Error('Upstream timed out')));
          req.end(body);
        });
        break;
      } catch (error) {
        if (signal?.aborted || method !== 'GET' || !['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code))
          throw error;
        connectionError = error;
      }
    }
    if (!response) throw connectionError;
    const { statusCode: status, headers: responseHeaders } = response;
    if ([301, 302, 303, 307, 308].includes(status) && responseHeaders.location) {
      response.destroy();
      if (method !== 'GET' || hop === maxRedirects) throw new HttpError(502, 'Unexpected upstream redirect');
      url = webURL(responseHeaders.location, url);
      continue;
    }
    return { status, headers: responseHeaders, body: response, url };
  }
}

export async function readBuffer(body, limit = 32 * 1024 * 1024, status = 502) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw new HttpError(status, 'Input exceeds the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readText(body, limit = 32 * 1024 * 1024, status = 502) {
  return (await readBuffer(body, limit, status)).toString('utf8').replace(/^\uFEFF/, '');
}

export async function resultText(result, limit, body = result.body) {
  const enc = result.headers['content-encoding']?.toLowerCase();
  const gzipFile = result.headers['content-type']?.startsWith('application/gzip') ||
    (result.url.pathname.endsWith('.gz') && !enc);
  const decompress = enc === 'gzip' || gzipFile ? createGunzip()
    : enc === 'br' ? createBrotliDecompress() : enc === 'deflate' ? createInflate() : null;
  if (!decompress) return readText(body, limit);
  const onError = error => decompress.destroy(error);
  body.once('error', onError);
  try { return await readText(body.pipe(decompress), limit); }
  finally { body.off('error', onError); body.destroy(); }
}

export async function fetchText(url, options = {}) {
  const result = await upstream(url, { signal: AbortSignal.timeout(45_000), ...options });
  if (result.status < 200 || result.status >= 300) {
    result.body.destroy();
    const error = new HttpError(502, `Upstream returned HTTP ${result.status}`);
    error.upstreamStatus = result.status;
    throw error;
  }
  return { text: await resultText(result, options.limit), url: result.url };
}

export async function fetchJSON(url, options) {
  const { text } = await fetchText(url, options);
  try { return JSON.parse(text); } catch { throw new HttpError(502, 'Upstream did not return valid JSON'); }
}

export async function fetchBuffer(url, options = {}) {
  const result = await upstream(url, { signal: AbortSignal.timeout(45_000), ...options });
  if (result.status < 200 || result.status >= 300) {
    result.body.destroy();
    const error = new HttpError(502, `Upstream returned HTTP ${result.status}`);
    error.upstreamStatus = result.status;
    throw error;
  }
  return readBuffer(result.body, options.limit ?? 8 * 1024 * 1024);
}

export const extension = (value, fallback = 'mp4') => {
  const ext = String(value ?? '').toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
};
export const urlExtension = (url, fallback) => extension(webURL(url).pathname.match(/\.([a-z0-9]{1,8})$/i)?.[1], fallback);

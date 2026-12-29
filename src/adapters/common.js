import { fetchJSON, HttpError, webURL } from '../upstream.js';

export const field = (key, label, options = {}) => ({ key, label, ...options });
export const lan = field('allowPrivate', 'Allow this source to access local network addresses', { type: 'checkbox' });

export function endpoint(base, path, query = {}) {
  const url = webURL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path}`;
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  return url;
}

export const segment = value => encodeURIComponent(String(value));
export const array = value => Array.isArray(value) ? value : [];
export function list(value) {
  if (!Array.isArray(value)) throw new HttpError(502, 'Upstream catalog had an unexpected format');
  return value;
}
export const options = (config, headers = {}) => ({ allowPrivate: config.allowPrivate, headers });
export const api = (cfg, path, query, headers, signal) =>
  fetchJSON(endpoint(cfg.url, path, query), { ...options(cfg, headers), ...(signal && { signal }) });

export function mediaURL(value, base) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try { return webURL(value, base).href; } catch { return undefined; }
}

export async function pages(load, unpack, size = 200) {
  const results = [];
  for (let start = 0; start < 100_000;) {
    const { items, total } = unpack(await load(start, size));
    results.push(...list(items));
    start += items.length;
    if (!items.length || (Number.isFinite(total) ? start >= total : items.length < size)) return results;
  }
  throw new HttpError(502, 'Catalog exceeds 100,000 items or upstream pagination did not end');
}

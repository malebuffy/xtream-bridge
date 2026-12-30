import { readdirSync } from 'node:fs';
import { extension, HttpError, webURL } from '../upstream.js';

export async function loadAdapters(directory = new URL('./', import.meta.url)) {
  const registry = new Map();
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith('.js') || ['index.js', 'common.js'].includes(file)) continue;
    const adapter = (await import(new URL(file, directory))).default;
    if (!adapter || !/^[a-z][a-z0-9-]+$/.test(adapter.id) || !Array.isArray(adapter.fields)
      || typeof adapter.sync !== 'function' || registry.has(adapter.id))
      throw new Error(`Invalid or duplicate source adapter: ${file}`);
    registry.set(adapter.id, adapter);
  }
  return registry;
}

export function configFor(adapter, payload) {
  const config = {};
  for (const { key, label, type, required, values, min, max, default: fallback } of adapter.fields) {
    const value = payload?.[key];
    if (type === 'checkbox') config[key] = value === true;
    else if (type === 'number') {
      const num = value === undefined || value === '' ? fallback : Number(value);
      if (!Number.isInteger(num) || num < min || num > max) throw new HttpError(400, `${label} is out of range`);
      config[key] = num;
    } else if (type === 'select') {
      config[key] = value ?? Object.keys(values)[0];
      if (!Object.hasOwn(values, config[key])) throw new HttpError(400, `Invalid selection for ${label}`);
    } else {
      const str = typeof value === 'string' ? (['playlist', 'textarea'].includes(type) ? value : value.trim()) : '';
      if (required && !str) throw new HttpError(400, `${label} is required`);
      const limit = type === 'playlist' ? 32 * 1024 * 1024 : type === 'textarea' ? 64 * 1024 : 8192;
      if (str.length > limit) throw new HttpError(400, `${label} is too long`);
      config[key] = str && type === 'url'
        ? (adapter.id === 'm3u' && /^magnet:\?/i.test(str) ? str : webURL(str).href)
        : str;
    }
  }
  adapter.validate?.(config);
  return config;
}

// URLs can contain tokens in their paths or query strings, and playlists can contain many such URLs.
export const isWriteOnly = field => Boolean(field.secret || field.type === 'url' || field.type === 'playlist');

export function sourceConfigView(adapter, saved) {
  const config = {}, storedSecrets = [];
  for (const field of adapter?.fields || []) {
    if (isWriteOnly(field)) {
      if (saved[field.key]) storedSecrets.push(field.key);
    } else if (Object.hasOwn(saved, field.key)) config[field.key] = saved[field.key];
  }
  return { config, storedSecrets };
}

export function editSourceConfig(adapter, payload, saved) {
  if (payload !== undefined && (!payload || Array.isArray(payload) || typeof payload !== 'object'))
    throw new HttpError(400, 'Expected a source configuration object');
  const merged = { ...saved, ...payload };
  const supplied = new Set();
  for (const field of adapter.fields.filter(isWriteOnly)) {
    const value = payload?.[field.key];
    if (value === undefined || (typeof value === 'string' && !value.trim())) merged[field.key] = saved[field.key];
    else if (value === null || typeof value === 'string') supplied.add(field.key);
    else throw new HttpError(400, `Invalid value for ${field.label}`);
  }
  const config = configFor(adapter, merged);
  const origin = value => value ? webURL(value).origin : null;
  for (const { key, label, boundTo } of adapter.fields) {
    if (boundTo && saved[key] && !supplied.has(key) && origin(saved[boundTo]) !== origin(config[boundTo]))
      throw new HttpError(400, `Re-enter or replace ${label} when changing the upstream origin`);
  }
  const needsConfirmation = adapter.fields.some(field => isWriteOnly(field)
    && (saved[field.key] ?? '') !== (config[field.key] ?? '')) || (!saved.allowPrivate && config.allowPrivate === true);
  return { config, needsConfirmation };
}

export function normalize(items, episodes = false) {
  if (!Array.isArray(items) || items.length > 100_000)
    throw new HttpError(502, 'Source returned an invalid catalog or exceeded 100,000 items');
  return items.filter(item => item && ['live', 'movie', 'series', 'episode'].includes(item.kind)
      && item.key != null && item.key !== '' && (!episodes || item.kind === 'episode'))
    .map(item => ({ ...item, key: String(item.key).slice(0, 2048), name: String(item.name || 'Untitled').slice(0, 512),
      category: String(item.category || 'General').slice(0, 256), ext: extension(item.ext, item.kind === 'live' ? 'ts' : 'mp4') }));
}

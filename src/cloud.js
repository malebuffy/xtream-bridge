import { fetchJSON, HttpError } from './upstream.js';
import { manifestURL } from './adapters/addon.js';
import { array } from './adapters/common.js';

const stremio = 'https://api.strem.io/api/';
const nuvio = 'https://api.nuvio.tv';
const nuvioHeaders = { apikey: 'sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN' };
export async function cloudAddons({ platform, email, password, token, profile = '1' }, request = fetchJSON) {
  const post = (url, data, headers) => request(url, { method: 'POST', maxRedirects: 0,
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
  const get = (url, headers) => request(url, { headers, maxRedirects: 0 });
  const provided = typeof token === 'string' ? token.trim() : '';
  if (!provided &&
    (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password))
    throw new HttpError(400, 'Enter an account token or an email and password');
  if (provided.length > 8192 || String(email ?? '').length > 320 || String(password ?? '').length > 4096)
    throw new HttpError(400, 'Account sign-in details are too long');
  let rows;
  if (platform === 'stremio') {
    const authKey = provided || (await post(stremio + 'login', { type: 'Auth', email, password, facebook: false })).result?.authKey;
    if (!authKey) throw new HttpError(400, 'Stremio sign-in failed');
    const response = await post(stremio + 'addonCollectionGet', { type: 'AddonCollectionGet', authKey, update: false });
    if (!Array.isArray(response.result?.addons)) throw new HttpError(502, 'Stremio did not return an add-on collection');
    rows = response.result.addons.map(row => ({ name: row.manifest?.name, url: row.transportUrl }));
  } else if (platform === 'nuvio') {
    if (!/^[1-6]$/.test(String(profile))) throw new HttpError(400, 'Enter a Nuvio profile ID from 1 to 6');
    const access = provided || (await post(`${nuvio}/auth/v1/token?grant_type=password`, { email, password }, nuvioHeaders)).access_token;
    if (!access) throw new HttpError(400, 'Nuvio sign-in failed');
    const response = await get(`${nuvio}/rest/v1/addons?select=url,name,enabled&profile_id=eq.${profile}&order=sort_order`,
      { ...nuvioHeaders, Authorization: `Bearer ${access}` });
    if (!Array.isArray(response)) throw new HttpError(502, 'Nuvio did not return an add-on collection');
    rows = array(response).filter(row => row.enabled !== false);
  } else throw new HttpError(400, 'Unknown account provider');
  return [...new Map(rows.flatMap(row => {
    if (typeof row.url !== 'string') return [];
    try { const url = manifestURL(row.url); return [[url, { url, name: String(row.name || new URL(url).hostname).slice(0, 256) }]]; }
    catch { return []; }
  })).values()].slice(0, 100);
}

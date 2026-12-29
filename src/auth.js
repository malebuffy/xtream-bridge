import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './upstream.js';

const derive = promisify(scrypt);
export const now = () => Math.floor(Date.now() / 1000);
export const token = () => randomBytes(24).toString('base64url');
export const activeAccount = account => account?.enabled && (account.expires == null || account.expires > now());
export const validUsername = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value)
  && value !== '.' && value !== '..';
export const validPassword = value => typeof value === 'string' && /^[A-Za-z0-9._~!@%+=-]{8,128}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');

export async function makeHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derive(password, salt, 32)).toString('hex')}`;
}
async function matches(password, hash) {
  const [salt, value] = hash.split(':');
  return timingSafeEqual(await derive(password, salt, 32), Buffer.from(value, 'hex'));
}

export async function createAuth(store, username, password, secure) {
  const adminHash = await makeHash(password);
  const dummy = await makeHash(token());
  const sessions = new Map(), cached = new Map(), attempts = new Map();
  let verifying = 0;
  const cookie = (value, age) => `bridge_admin=${value}; Path=/admin; Max-Age=${age}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  const sessionId = req => /(?:^|;\s*)bridge_admin=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1];
  const alive = (map, key) => {
    const row = map.get(key);
    if (row?.until > now()) return row;
    if (row) map.delete(key);
  };
  const remember = (map, key, value, max) => {
    if (map.size >= max && !map.has(key)) map.delete(map.keys().next().value);
    map.set(key, value);
  };
  async function check(key, input, hash) {
    const state = alive(attempts, key) || { until: now() + 60, count: 0 };
    if (state.count >= 20 || verifying >= 8) throw new HttpError(429, 'Too many authentication attempts; retry shortly');
    state.count++;
    remember(attempts, key, state, 4096);
    verifying++;
    try {
      const okay = await matches(input, hash);
      if (okay) state.count = Math.max(0, state.count - 1);
      return okay;
    } finally { verifying--; }
  }
  return {
    async login(req, user, pass, ip) {
      if (typeof user !== 'string' || typeof pass !== 'string' || pass.length > 256)
        throw new HttpError(401, 'Invalid administrator credentials');
      if (!(await check(`admin:${ip}`, pass, user === username ? adminHash : dummy)) || user !== username)
        throw new HttpError(401, 'Invalid administrator credentials');
      sessions.delete(sessionId(req));
      const id = token(), csrf = token(), age = 12 * 60 * 60;
      remember(sessions, id, { csrf, until: now() + age }, 512);
      return { cookie: cookie(id, age), csrf };
    },
    logout(req) { sessions.delete(sessionId(req)); return cookie('', 0); },
    admin(req, mutate) {
      const session = alive(sessions, sessionId(req));
      if (!session) throw new HttpError(401, 'Sign in to the dashboard');
      if (mutate && req.headers['x-bridge-csrf'] !== session.csrf)
        throw new HttpError(403, 'Invalid dashboard session token');
      return session;
    },
    async confirmSourceChange(req, session, sourceId, pass, ip) {
      if (typeof pass !== 'string' || pass.length > 256 || !await check(`admin:${ip}`, pass, adminHash))
        throw new HttpError(403, 'Invalid administrator password');
      if (alive(sessions, sessionId(req)) !== session) throw new HttpError(401, 'Sign in to the dashboard');
      const proof = token();
      session.sourceConfirmation = { proof, sourceId, until: now() + 5 * 60 };
      return proof;
    },
    requireSourceConfirmation(req, session, sourceId) {
      const confirmation = session.sourceConfirmation;
      const proof = req.headers['x-bridge-confirmation'];
      if (!confirmation || confirmation.sourceId !== sourceId || confirmation.until <= now()
        || typeof proof !== 'string' || proof.length !== confirmation.proof.length || !/^[A-Za-z0-9_-]+$/.test(proof)
        || !timingSafeEqual(Buffer.from(proof), Buffer.from(confirmation.proof)))
        throw new HttpError(428, 'Confirm the administrator password to change saved upstream settings');
      delete session.sourceConfirmation;
    },
    async player(user, pass, ip) {
      if (!validUsername(user) || !validPassword(pass)) return null;
      const account = store.account(user);
      const key = digest(`${user}\0${pass}`);
      const hit = alive(cached, key);
      if (activeAccount(account) && hit?.id === account.id && hit.version === account.version) return account;
      if (!await check(`player:${ip}`, pass, account?.hash || dummy) || !activeAccount(account)) return null;
      const latest = store.accountById(account.id);
      if (!activeAccount(latest) || latest.version !== account.version) return null;
      remember(cached, key, { id: account.id, version: account.version, until: now() + 120 }, 256);
      return account;
    },
  };
}

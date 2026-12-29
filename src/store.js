import { DatabaseSync } from 'node:sqlite';

const decode = row => row && { ...row, data: JSON.parse(row.data) };
const source = row => row && { ...row, config: JSON.parse(row.config) };

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL,
      config TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      synced INTEGER, error TEXT
    );
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, hash TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, expires INTEGER, version INTEGER NOT NULL DEFAULT 1,
      created INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS grants (
      account INTEGER REFERENCES accounts ON DELETE CASCADE,
      source INTEGER REFERENCES sources ON DELETE CASCADE,
      PRIMARY KEY (account, source)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS playback_checks (
      source INTEGER PRIMARY KEY REFERENCES sources ON DELETE CASCADE,
      version INTEGER NOT NULL, summary TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source INTEGER REFERENCES sources ON DELETE CASCADE,
      kind TEXT NOT NULL, name TEXT NOT NULL, UNIQUE (source, kind, name)
    );
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source INTEGER REFERENCES sources ON DELETE CASCADE,
      kind TEXT NOT NULL, external TEXT NOT NULL, parent INTEGER REFERENCES entries ON DELETE CASCADE,
      category INTEGER REFERENCES categories ON DELETE CASCADE,
      data TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, lazy INTEGER NOT NULL DEFAULT 0,
      UNIQUE (source, kind, external)
    );
    CREATE INDEX IF NOT EXISTS entry_source_kind ON entries(source, kind, active, category);
    CREATE INDEX IF NOT EXISTS entry_parent ON entries(parent, active);
    CREATE TABLE IF NOT EXISTS playback_filters (
      source INTEGER PRIMARY KEY REFERENCES sources ON DELETE CASCADE,
      version INTEGER NOT NULL, mode TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS playback_verified (
      entry INTEGER PRIMARY KEY REFERENCES entries ON DELETE CASCADE,
      source INTEGER NOT NULL REFERENCES playback_filters(source) ON DELETE CASCADE,
      url TEXT, type TEXT, remote_id TEXT
    );
    CREATE INDEX IF NOT EXISTS verified_source ON playback_verified(source);
    CREATE VIEW IF NOT EXISTS verified_entries AS
      SELECT e.id,e.parent FROM entries e JOIN playback_verified v ON v.entry=e.id
      WHERE e.active=1 AND v.url IS json_extract(e.data,'$.url')
        AND v.type IS json_extract(e.data,'$.type') AND v.remote_id IS json_extract(e.data,'$.remoteId');
    CREATE VIEW IF NOT EXISTS visible_entries AS
      SELECT e.* FROM entries e JOIN sources s ON s.id=e.source
      LEFT JOIN entries p ON p.id=e.parent LEFT JOIN playback_filters f ON f.source=e.source
      WHERE e.active=1 AND (e.parent IS NULL OR p.active=1)
        AND (f.source IS NULL OR (
          f.version=s.version AND f.mode=COALESCE((SELECT value FROM settings WHERE key='playback_mode'),'direct')
          AND CASE WHEN e.kind='series' THEN EXISTS (SELECT 1 FROM verified_entries v WHERE v.parent=e.id)
            ELSE EXISTS (SELECT 1 FROM verified_entries v WHERE v.id=e.id) END
        ));
    UPDATE sources SET config=json_remove(config,'$.checkPlayback') WHERE json_type(config,'$.checkPlayback') IS NOT NULL;
    DELETE FROM playback_checks WHERE json_extract(summary,'$.scope') IS NOT 'all';
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  const upsertCategory = db.prepare(`INSERT INTO categories(source,kind,name) VALUES (?,?,?)
    ON CONFLICT(source,kind,name) DO UPDATE SET name=excluded.name RETURNING id`);
  const upsertEntry = db.prepare(`INSERT INTO entries(source,kind,external,parent,category,data,lazy)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(source,kind,external)
    DO UPDATE SET parent=excluded.parent,category=excluded.category,data=excluded.data,active=1,lazy=excluded.lazy
    RETURNING id`);
  const recordVerified = db.prepare(`INSERT OR REPLACE INTO playback_verified(entry,source,url,type,remote_id)
    VALUES (?,?,?,?,?)`);

  function writeEntries(id, items) {
    const parents = new Map(), categories = new Map();
    for (const item of items) {
      if (item.kind === 'episode') continue;
      const key = JSON.stringify([item.kind, item.category]);
      if (!categories.has(key)) categories.set(key, upsertCategory.get(id, item.kind, item.category).id);
      const row = upsertEntry.get(id, item.kind, item.key, null, categories.get(key), JSON.stringify(item), 0);
      if (item.kind === 'series') parents.set(item.key, row.id);
    }
    for (const item of items) {
      if (item.kind !== 'episode' || !parents.has(item.parent)) continue;
      upsertEntry.get(id, 'episode', JSON.stringify([item.parent, item.key]), parents.get(item.parent), null, JSON.stringify(item), 0);
    }
  }

  return {
    close: () => db.close(),
    playbackMode: () => one("SELECT value FROM settings WHERE key='playback_mode'")?.value ?? 'direct',
    setPlaybackMode: mode => run(`INSERT INTO settings (key,value) VALUES ('playback_mode',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, mode),
    source: id => source(one('SELECT * FROM sources WHERE id=?', id)),
    sources: () => all(`SELECT s.id,s.name,s.type,s.synced,s.error,c.summary,f.mode AS verifiedMode,
      (SELECT count(*) FROM entries WHERE source=s.id AND active=1 AND kind!='episode') AS count
      FROM sources s LEFT JOIN playback_checks c ON c.source=s.id AND c.version=s.version
      LEFT JOIN playback_filters f ON f.source=s.id ORDER BY s.id`)
      .map(({ summary, ...row }) => summary ? { ...row, playbackCheck: JSON.parse(summary) } : row),
    importSources(type, items) {
      return transaction(() => items.map(({ name, config }) => {
        const encoded = JSON.stringify(config);
        const found = one('SELECT id FROM sources WHERE type=? AND config=? ORDER BY id LIMIT 1', type, encoded);
        if (found) return { id: found.id, created: false };
        const id = Number(run('INSERT INTO sources(name,type,config) VALUES (?,?,?)', name, type, encoded).lastInsertRowid);
        return { id, created: true };
      }));
    },
    saveSource(id, name, type, config) {
      return transaction(() => {
        const encoded = JSON.stringify(config);
        if (!id) return Number(run('INSERT INTO sources(name,type,config) VALUES (?,?,?)', name, type, encoded).lastInsertRowid);
        const old = one('SELECT * FROM sources WHERE id=?', id);
        if (!old || old.type !== type) return null;
        if (old.config !== encoded) {
          run('UPDATE sources SET name=?,config=?,version=version+1,synced=NULL,error=NULL WHERE id=?', name, encoded, id);
          run('UPDATE entries SET active=0 WHERE source=?', id);
        } else run('UPDATE sources SET name=? WHERE id=?', name, id);
        return id;
      });
    },
    deleteSource: id => run('DELETE FROM sources WHERE id=?', id),
    replaceCatalog(id, version, items) {
      return transaction(() => {
        if (!one('SELECT id FROM sources WHERE id=? AND version=?', id, version)) return;
        run('UPDATE entries SET active=0 WHERE source=? AND lazy=0', id);
        writeEntries(id, items);
        run('UPDATE sources SET synced=unixepoch(),error=NULL WHERE id=?', id);
      });
    },
    playbackEntries: id => all(`SELECT e.id,e.kind,e.parent,e.data FROM entries e LEFT JOIN entries p ON p.id=e.parent
      WHERE e.source=? AND e.active=1 AND e.lazy=0 AND (e.parent IS NULL OR p.active=1) ORDER BY e.id`, id).map(decode),
    isPlaybackFiltered: id => Boolean(one('SELECT 1 FROM playback_filters WHERE source=?', id)),
    savePlaybackCheck(id, version, summary, passed) {
      return transaction(() => {
        if (!one('SELECT 1 FROM sources WHERE id=? AND version=?', id, version)) return;
        if (passed) {
          run(`INSERT INTO playback_filters(source,version,mode) VALUES (?,?,?)
            ON CONFLICT(source) DO UPDATE SET version=excluded.version,mode=excluded.mode`, id, version, summary.mode);
          run('DELETE FROM playback_verified WHERE source=?', id);
          const parentFor = db.prepare("SELECT external FROM entries WHERE id=? AND source=? AND kind='series' AND active=1");
          for (const { entryId, parentId, item } of passed) {
            let entry = entryId;
            if (parentId) {
              const parent = parentFor.get(parentId, id);
              if (!parent) continue;
              entry = upsertEntry.get(id, 'episode', JSON.stringify([parent.external, item.key]), parentId,
                null, JSON.stringify(item), 1).id;
            }
            recordVerified.run(entry, id, item.url ?? null, item.type ?? null, item.remoteId ?? null);
          }
        }
        run(`INSERT INTO playback_checks (source,version,summary) VALUES (?,?,?)
          ON CONFLICT(source) DO UPDATE SET version=excluded.version,summary=excluded.summary`, id, version, JSON.stringify(summary));
      });
    },
    failedSync: (id, version, message) => run('UPDATE sources SET error=? WHERE id=? AND version=?', message, id, version),
    replaceEpisodes(parent, version, items) {
      return transaction(() => {
        if (!one(`SELECT e.id FROM entries e JOIN sources s ON s.id=e.source
          WHERE e.id=? AND e.active=1 AND s.version=?
            AND NOT EXISTS (SELECT 1 FROM playback_filters f WHERE f.source=e.source)`, parent.id, version)) return false;
        run('UPDATE entries SET active=0 WHERE parent=? AND lazy=1', parent.id);
        for (const item of items)
          upsertEntry.get(parent.source, 'episode', JSON.stringify([parent.external, item.key]), parent.id, null, JSON.stringify(item), 1);
        return true;
      });
    },
    account: username => one('SELECT * FROM accounts WHERE username=?', username),
    accountById: id => one('SELECT * FROM accounts WHERE id=?', id),
    hasGrant: (account, id) => Boolean(one('SELECT 1 FROM grants WHERE account=? AND source=?', account, id)),
    accounts() {
      return all('SELECT id,username,enabled,expires,created FROM accounts ORDER BY username')
        .map(row => ({ ...row, sources: all('SELECT source FROM grants WHERE account=? ORDER BY source', row.id).map(a => a.source) }));
    },
    saveAccount(id, username, hash, enabled, expires, sources) {
      return transaction(() => {
        if (id) {
          if (!run(`UPDATE accounts SET username=?,hash=coalesce(?,hash),enabled=?,expires=?,version=version+1
            WHERE id=?`, username, hash, enabled, expires, id).changes) return null;
          run('DELETE FROM grants WHERE account=?', id);
        } else id = Number(run('INSERT INTO accounts(username,hash,enabled,expires) VALUES (?,?,?,?)',
          username, hash, enabled, expires).lastInsertRowid);
        for (const sourceId of sources) run('INSERT INTO grants(account,source) VALUES (?,?)', id, sourceId);
        return id;
      });
    },
    deleteAccount: id => run('DELETE FROM accounts WHERE id=?', id),
    categories(account, kind) {
      return all(`SELECT c.id,c.name,s.name AS source_name FROM categories c
        JOIN sources s ON s.id=c.source JOIN grants g ON g.source=c.source
        WHERE g.account=? AND c.kind=? AND EXISTS
          (SELECT 1 FROM visible_entries e WHERE e.source=c.source AND e.kind=c.kind AND e.category=c.id)
        ORDER BY s.name,c.name`, account, kind);
    },
    entries(account, kind, category = null) {
      return all(`SELECT e.*,s.name AS source_name FROM visible_entries e JOIN grants g ON g.source=e.source
        JOIN sources s ON s.id=e.source
        WHERE g.account=? AND e.kind=? AND e.active=1 AND (? IS NULL OR e.category=?) ORDER BY e.id`,
      account, kind, category, category).map(decode);
    },
    entry(account, id, kind = null) {
      return decode(one(`SELECT e.* FROM visible_entries e JOIN grants g ON g.source=e.source
        WHERE g.account=? AND e.id=? AND (? IS NULL OR e.kind=?)`, account, id, kind, kind));
    },
    episodes: parent => all("SELECT * FROM visible_entries WHERE parent=? AND kind='episode'", parent).map(decode),
  };
}

// Tiny JSON-file datastore. Good for a hobby deployment; swap for Postgres/SQLite at scale.
import fs from 'node:fs';
import path from 'node:path';

export function createDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let data = { users: [], games: [] };
  if (fs.existsSync(file)) {
    try {
      data = { users: [], games: [], ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (err) {
      console.error(`Could not parse ${file}; starting with an empty database.`, err);
    }
  }

  let timer = null;
  const flush = () => {
    timer = null;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file); // atomic replace
  };

  return {
    data,
    async load() { /* data lives in memory; nothing to reload */ },
    save() {
      if (!timer) timer = setTimeout(flush, 50);
    },
    flushNow() {
      if (timer) clearTimeout(timer);
      flush();
    },
  };
}

// Same interface, backed by Netlify Blobs (used when deployed as a Netlify Function,
// where the filesystem is read-only and every invocation may run on a fresh instance).
// load() pulls the latest data before each API request; flushNow() writes it back if changed.
export async function createBlobDb(storeName = 'where-am-i') {
  const blobs = await import('@netlify/blobs');
  // Strong consistency: a sign-up must be visible to the very next login request.
  const getStore = (name) => blobs.getStore({ name, consistency: 'strong' });
  const KEY = 'db';
  let dirty = false;
  const db = {
    data: { users: [], games: [] },
    async load() {
      const stored = await getStore(storeName).get(KEY, { type: 'json' });
      db.data = { users: [], games: [], ...(stored || {}) };
      dirty = false;
    },
    save() { dirty = true; },
    // Login-token signing secret, generated once and kept in Blobs, so a JWT_SECRET
    // env var isn't required on Netlify (functions restart often).
    async getSecret() {
      const store = getStore(storeName);
      const existing = await store.get('jwt-secret');
      if (existing) return existing;
      const { randomBytes } = await import('node:crypto');
      await store.set('jwt-secret', randomBytes(32).toString('hex'), { onlyIfNew: true });
      return store.get('jwt-secret'); // re-read in case another instance won the race
    },
    async flushNow() {
      if (!dirty) return;
      dirty = false;
      await getStore(storeName).setJSON(KEY, db.data);
    },
  };
  return db;
}

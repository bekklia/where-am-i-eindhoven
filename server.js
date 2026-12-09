import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, createBlobDb } from './db.js';
import {
  haversineKm, scoreForDistance, getMode, MODES, ROUNDS_PER_GAME,
} from './public/js/shared.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- minimal .env loader (no dependency) ---
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const PORT = Number(process.env.PORT) || 3000;
const MAPILLARY_TOKEN = process.env.MAPILLARY_TOKEN || '';
// Map tiles need no key. Default: OpenStreetMap standard tiles. Override with any XYZ tile URL.
// (CARTO basemaps were the old default but now return "API KEY REQUIRED" tiles without a key.)
const TILE_URL = process.env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTRIBUTION = process.env.TILE_ATTRIBUTION
  || '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
// On Netlify without JWT_SECRET, the secret is loaded from Netlify Blobs on the first API request.
let JWT_SECRET = process.env.JWT_SECRET || (process.env.DB_BACKEND === 'blobs' ? null : (() => {
  console.warn('⚠  JWT_SECRET not set — using a random secret; logins reset on restart.');
  return crypto.randomBytes(32).toString('hex');
})());

// On Netlify (DB_BACKEND=blobs, set by netlify/functions/api.mjs) data lives in Netlify Blobs;
// locally it's the JSON file in data/.
export const db = process.env.DB_BACKEND === 'blobs'
  ? await createBlobDb()
  : createDb(process.env.DB_FILE || path.join(__dirname, 'data', 'db.json'));
export const app = express();
app.use(express.json({ limit: '50kb' }));
app.use('/api', async (req, res, next) => {
  try {
    if (!JWT_SECRET) JWT_SECRET = await db.getSecret();
    await db.load();
    next();
  } catch (err) { next(err); }
});

// --- helpers ---
const publicUser = (u) => ({ id: u.id, username: u.username, createdAt: u.createdAt });
const sign = (u) => jwt.sign({ sub: u.id }, JWT_SECRET, { expiresIn: '30d' });
const isCoord = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng)
  && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

function auth(required) {
  return (req, res, next) => {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (token) {
      try {
        const { sub } = jwt.verify(token, JWT_SECRET);
        req.user = db.data.users.find((u) => u.id === sub) || null;
      } catch { /* invalid/expired token */ }
    }
    if (required && !req.user) return res.status(401).json({ error: 'Please log in.' });
    next();
  };
}

// Simple in-memory rate limit for auth endpoints.
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const rec = hits.get(key) || { n: 0, reset: now + windowMs };
    if (now > rec.reset) { rec.n = 0; rec.reset = now + windowMs; }
    rec.n += 1; hits.set(key, rec);
    if (rec.n > max) return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
    next();
  };
}

function gameSummary(g) {
  return {
    id: g.id, mode: g.mode, settings: g.settings, total: g.total,
    rounds: g.rounds, totalDistanceKm: g.totalDistanceKm,
    username: g.username, createdAt: g.createdAt,
  };
}

// --- config ---
app.get('/api/config', (req, res) => {
  res.json({
    mapillaryToken: MAPILLARY_TOKEN, tileUrl: TILE_URL, tileAttribution: TILE_ATTRIBUTION,
    modes: Object.keys(MODES),
  });
});

// --- auth ---
app.post('/api/auth/register', rateLimit(10, 60_000), async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3–20 letters, numbers or underscores.' });
  }
  if (password.length < 6 || password.length > 200) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  if (db.data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ error: 'That username is taken.' });
  }
  const user = {
    id: crypto.randomUUID(), username,
    passwordHash: await bcrypt.hash(password, 10),
    createdAt: new Date().toISOString(),
  };
  db.data.users.push(user);
  db.save();
  res.status(201).json({ token: sign(user), user: publicUser(user) });
});

app.post('/api/auth/login', rateLimit(20, 60_000), async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = db.data.users.find((u) => u.username.toLowerCase() === username);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: 'Wrong username or password.' });
  }
  res.json({ token: sign(user), user: publicUser(user) });
});

app.get('/api/auth/me', auth(true), (req, res) => res.json({ user: publicUser(req.user) }));

// --- games ---
app.post('/api/games', auth(false), (req, res) => {
  const { mode: modeId, settings = {}, rounds } = req.body || {};
  const mode = getMode(modeId);
  if (!Array.isArray(rounds) || rounds.length !== ROUNDS_PER_GAME) {
    return res.status(400).json({ error: `A game must have ${ROUNDS_PER_GAME} rounds.` });
  }
  const clean = [];
  for (const r of rounds) {
    if (!isCoord(r?.actual)) return res.status(400).json({ error: 'Invalid round location.' });
    if (r.guess != null && !isCoord(r.guess)) return res.status(400).json({ error: 'Invalid guess.' });
    const actual = { lat: round6(r.actual.lat), lng: round6(r.actual.lng) };
    const guess = r.guess ? { lat: round6(r.guess.lat), lng: round6(r.guess.lng) } : null;
    const distanceKm = guess ? haversineKm(guess, actual) : null;
    clean.push({
      actual, guess,
      distanceKm: distanceKm == null ? null : Math.round(distanceKm * 1000) / 1000,
      score: scoreForDistance(distanceKm, mode.mapSizeKm),
      timeMs: Number.isFinite(r.timeMs) ? Math.max(0, Math.round(r.timeMs)) : null,
    });
  }
  const game = {
    id: crypto.randomBytes(6).toString('base64url'),
    userId: req.user?.id || null,
    username: req.user?.username || null,
    mode: mode.id,
    settings: {
      noMove: !!settings.noMove,
      timeLimit: [0, 30, 60, 120].includes(settings.timeLimit) ? settings.timeLimit : 0,
    },
    rounds: clean,
    total: clean.reduce((s, r) => s + r.score, 0),
    totalDistanceKm: clean.reduce((s, r) => s + (r.distanceKm ?? 0), 0),
    createdAt: new Date().toISOString(),
  };
  db.data.games.push(game);
  db.save();
  res.status(201).json({ game: gameSummary(game) });
});

app.get('/api/games/:id', (req, res) => {
  const g = db.data.games.find((x) => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: 'Game not found.' });
  res.json({ game: gameSummary(g) });
});

app.get('/api/me/stats', auth(true), (req, res) => {
  const games = db.data.games.filter((g) => g.userId === req.user.id);
  const rounds = games.flatMap((g) => g.rounds);
  const guessed = rounds.filter((r) => r.distanceKm != null);
  res.json({
    gamesPlayed: games.length,
    averageScore: games.length ? Math.round(games.reduce((s, g) => s + g.total, 0) / games.length) : 0,
    bestScore: games.reduce((m, g) => Math.max(m, g.total), 0),
    perfectRounds: rounds.filter((r) => r.score === 5000).length,
    averageDistanceKm: guessed.length ? guessed.reduce((s, r) => s + r.distanceKm, 0) / guessed.length : null,
    recent: games.slice(-10).reverse().map(gameSummary),
  });
});

app.get('/api/leaderboard', (req, res) => {
  const mode = getMode(req.query.mode).id;
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
  const byUser = new Map();
  for (const g of db.data.games) {
    if (g.mode !== mode || !g.userId) continue;
    const e = byUser.get(g.userId) || { username: g.username, best: 0, games: 0, sum: 0, bestGameId: null };
    e.games += 1; e.sum += g.total;
    if (g.total > e.best || !e.bestGameId) { e.best = g.total; e.bestGameId = g.id; }
    byUser.set(g.userId, e);
  }
  const entries = [...byUser.values()]
    .sort((a, b) => b.best - a.best || b.games - a.games)
    .slice(0, limit)
    .map((e, i) => ({
      rank: i + 1, username: e.username, best: e.best, games: e.games,
      average: Math.round(e.sum / e.games), bestGameId: e.bestGameId,
    }));
  res.json({ mode, entries });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// --- static frontend (+ self-hosted map libraries, so no CDN is needed) ---
app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules', 'leaflet', 'dist'), { maxAge: '7d' }));
app.use('/vendor/mapillary', express.static(path.join(__dirname, 'node_modules', 'mapillary-js', 'dist'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Only listen when run directly (`npm start`); on Netlify the app is wrapped by a function instead.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = app.listen(PORT, () => {
    console.log(`🌍  Where the Fu** Am I? running at http://localhost:${PORT}`);
    if (!MAPILLARY_TOKEN) console.warn('⚠  MAPILLARY_TOKEN is not set — gameplay is disabled until you add one to .env (free, see README)');
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { db.flushNow(); server.close(() => process.exit(0)); });
  }
}

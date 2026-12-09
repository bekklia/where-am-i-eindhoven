import {
  MODES, MODE_LIST, getMode, haversineKm, scoreForDistance, formatDistance,
  ROUNDS_PER_GAME, MAX_ROUND_SCORE, MAX_GAME_SCORE, FALLBACK_LOCATIONS,
  CITY, DEFAULT_MODE, inRegions,
} from './shared.js';

/* ============================================================
   Helpers
   ============================================================ */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

const state = {
  config: null,
  token: store.get('wtfai_token', null),
  user: null,
  mode: store.get('wtfai_mode', DEFAULT_MODE),
  settings: store.get('wtfai_settings', { noMove: false, timeLimit: 0 }),
  lbMode: null,
  game: null,
  maps: {},           // map instances
  overlays: { guess: [], result: [], final: [] },
  mapsPromise: null,
};
if (!MODES[state.mode]) state.mode = DEFAULT_MODE;
state.lbMode = state.mode;

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(`/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, { error = false, ms = 3200 } = {}) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('is-error', error);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function showView(name) {
  $$('[data-view]').forEach((v) => { v.hidden = v.dataset.view !== name; });
  document.body.classList.toggle('in-game', name === 'game');
  window.scrollTo(0, 0);
}

function countUp(el, to, ms = 900) {
  const start = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - start) / ms);
    el.textContent = fmt(to * (1 - (1 - p) ** 3));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ============================================================
   Map + imagery engines (Leaflet / OpenStreetMap + MapillaryJS)
   ============================================================ */
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.append(s);
  });
}

let leafletPromise = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  leafletPromise ||= loadScript('/vendor/leaflet/leaflet.js').catch((e) => { leafletPromise = null; throw e; });
  return leafletPromise;
}

let mapillaryPromise = null;
async function loadEngines() {
  if (!state.config?.mapillaryToken) throw new Error('Street imagery is not configured. Add MAPILLARY_TOKEN to .env.');
  mapillaryPromise ||= loadScript('/vendor/mapillary/mapillary.js').catch((e) => { mapillaryPromise = null; throw e; });
  await Promise.all([loadLeaflet(), mapillaryPromise]);
}

function makeMap(el, { crosshair = false } = {}) {
  const map = L.map(el, {
    center: [CITY.center.lat, CITY.center.lng], zoom: 12.5, minZoom: 11, maxZoom: 19,
    zoomSnap: 0.5, attributionControl: true,
    maxBounds: CITY.bounds, maxBoundsViscosity: 0.9,
  });
  L.tileLayer(state.config.tileUrl, {
    attribution: state.config.tileAttribution, subdomains: 'abcd', maxZoom: 20, detectRetina: true,
  }).addTo(map);
  if (crosshair) el.style.cursor = 'crosshair';
  // Keep tiles correct while panels animate / resize.
  new ResizeObserver(() => map.invalidateSize({ pan: false })).observe(el);
  return map;
}

const PIN_PATH = 'M17 1C8.7 1 2 7.6 2 15.8 2 27 17 43 17 43s15-16 15-27.2C32 7.6 25.3 1 17 1Z';
function pinIcon(kind, label = '') {
  return L.divIcon({
    className: 'pin-icon',
    iconSize: [34, 44], iconAnchor: [17, 44],
    html: `<div class="pin pin--${kind} pin--drop"><svg viewBox="0 0 34 44"><path d="${PIN_PATH}" stroke="#fff" stroke-width="2.5"/></svg><span class="pin__label">${esc(label || (kind === 'actual' ? '★' : '?'))}</span></div>`,
  });
}

function addMarker(map, bucket, pos, kind, label, title) {
  const m = L.marker([pos.lat, pos.lng], { icon: pinIcon(kind, label), title, keyboard: false, zIndexOffset: kind === 'actual' ? 1000 : 0 }).addTo(map);
  state.overlays[bucket].push(m);
  return m;
}

/** Points along the great circle from a to b, with longitudes unwrapped so Leaflet draws it continuously. */
function greatCircle(a, b, n = 64) {
  const rad = Math.PI / 180;
  const p1 = [a.lat * rad, a.lng * rad];
  const p2 = [b.lat * rad, b.lng * rad];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((p2[0] - p1[0]) / 2) ** 2
    + Math.cos(p1[0]) * Math.cos(p2[0]) * Math.sin((p2[1] - p1[1]) / 2) ** 2));
  if (d < 1e-6) return [[a.lat, a.lng], [b.lat, b.lng]];
  const pts = [];
  let prevLng = null;
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const A = Math.sin((1 - f) * d) / Math.sin(d);
    const B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1[0]) * Math.cos(p1[1]) + B * Math.cos(p2[0]) * Math.cos(p2[1]);
    const y = A * Math.cos(p1[0]) * Math.sin(p1[1]) + B * Math.cos(p2[0]) * Math.sin(p2[1]);
    const z = A * Math.sin(p1[0]) + B * Math.sin(p2[0]);
    const lat = Math.atan2(z, Math.sqrt(x * x + y * y)) / rad;
    let lng = Math.atan2(y, x) / rad;
    if (prevLng != null) { while (lng - prevLng > 180) lng -= 360; while (lng - prevLng < -180) lng += 360; }
    prevLng = lng;
    pts.push([lat, lng]);
  }
  return pts;
}

function addLine(map, bucket, guess, actual) {
  const pts = greatCircle(guess, actual);
  const line = L.polyline(pts, { color: '#ffffff', weight: 3, dashArray: '6 9', opacity: 0.95, interactive: false }).addTo(map);
  state.overlays[bucket].push(line);
  return pts;
}

function clearOverlays(bucket) {
  state.overlays[bucket].forEach((o) => o.remove());
  state.overlays[bucket] = [];
}

function fitTo(map, latlngs, maxZoom = 14) {
  const pts = latlngs.filter(Boolean).map((p) => (Array.isArray(p) ? p : [p.lat, p.lng]));
  if (!pts.length) return;
  map.invalidateSize({ pan: false });
  if (pts.length === 1) { map.setView(pts[0], Math.min(maxZoom, 16)); return; }
  map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom });
}

/* ============================================================
   Random location finder (Mapillary Graph API)
   ============================================================ */
function weightedPick(regions) {
  const total = regions.reduce((s, r) => s + r[4], 0);
  let x = Math.random() * total;
  for (const r of regions) { x -= r[4]; if (x <= 0) return r; }
  return regions[regions.length - 1];
}

function randomPointIn([latMin, latMax, lngMin, lngMax]) {
  // Uniform by area: sample sin(lat) uniformly.
  const rad = Math.PI / 180;
  const s = Math.sin(latMin * rad) + Math.random() * (Math.sin(latMax * rad) - Math.sin(latMin * rad));
  return { lat: Math.asin(s) / rad, lng: lngMin + Math.random() * (lngMax - lngMin) };
}

const MIN_CAPTURE_DATE = '2015-01-01T00:00:00Z'; // older imagery tends to be low quality

/** Ask Mapillary for images in a small box (API limit: < 0.01 square degrees) around a point. */
async function searchImages(center, halfSizeDeg) {
  const h = Math.min(halfSizeDeg, 0.049);
  const bbox = [center.lng - h, center.lat - h, center.lng + h, center.lat + h].map((n) => n.toFixed(5)).join(',');
  const params = new URLSearchParams({
    access_token: state.config.mapillaryToken,
    fields: 'id,computed_geometry,geometry,is_pano,captured_at,creator',
    bbox, limit: '60', start_captured_at: MIN_CAPTURE_DATE,
  });
  const res = await fetch(`https://graph.mapillary.com/images?${params}`);
  if (res.status === 401 || res.status === 403) {
    const err = new Error('Mapillary rejected the access token. Check MAPILLARY_TOKEN in .env.');
    err.fatal = true; throw err;
  }
  if (!res.ok) return [];
  const { data = [] } = await res.json().catch(() => ({}));
  return data
    .map((img) => {
      const c = (img.computed_geometry || img.geometry)?.coordinates;
      return c ? { id: img.id, lng: c[0], lat: c[1], pano: !!img.is_pano, creator: img.creator?.username || null, capturedAt: img.captured_at } : null;
    })
    .filter(Boolean);
}

function pickImage(images, mode, used) {
  const ok = images.filter((i) => inRegions(i, mode.regions)
    && !used.some((u) => haversineKm(u, i) < mode.minSeparationKm));
  if (!ok.length) return null;
  const panos = ok.filter((i) => i.pano);
  // Prefer 360° panoramas when available — they make for a much better round.
  const pool = panos.length && Math.random() < 0.85 ? panos : ok;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function findLocation(mode, used) {
  const BATCH = 6;
  for (let attempt = 0; attempt < 8; attempt++) {
    const centers = Array.from({ length: BATCH }, () => randomPointIn(weightedPick(mode.regions)));
    const results = await Promise.all(centers.map((c) => searchImages(c, mode.searchHalfDeg).catch((e) => {
      if (e.fatal) throw e;
      return [];
    })));
    for (const imgs of results.sort(() => Math.random() - 0.5)) {
      const hit = pickImage(imgs, mode, used);
      if (hit) return hit;
    }
  }
  // Fallback: well-covered city centres inside this mode (or anywhere).
  const inMode = FALLBACK_LOCATIONS.filter((f) => inRegions(f, mode.regions));
  const pool = (inMode.length ? inMode : FALLBACK_LOCATIONS).slice().sort(() => Math.random() - 0.5);
  for (const f of pool) {
    const hit = pickImage(await searchImages(f, 0.004).catch(() => []), mode, used);
    if (hit) return hit;
  }
  throw new Error('Could not find a street-level image in Eindhoven. Check your connection and Mapillary token.');
}

/* ============================================================
   Auth UI
   ============================================================ */
function renderAuthNav() {
  const nav = $('#auth-nav');
  if (state.user) {
    nav.innerHTML = `
      <span class="user-chip"><span class="avatar">${esc(state.user.username[0].toUpperCase())}</span>${esc(state.user.username)}</span>
      <button class="btn btn--ghost" data-action="logout">Log out</button>`;
  } else {
    nav.innerHTML = `
      <button class="btn btn--ghost" data-action="login">Log in</button>
      <button class="btn btn--primary" data-action="register">Sign up</button>`;
  }
}

let authMode = 'login';
function openAuth(mode = 'login') {
  authMode = mode;
  $$('[data-auth-tab]').forEach((t) => t.classList.toggle('is-active', t.dataset.authTab === mode));
  $('#auth-title').textContent = mode === 'login' ? 'Welcome back' : 'Create your account';
  $('#auth-submit').textContent = mode === 'login' ? 'Log in' : 'Sign up';
  $('#auth-foot').textContent = mode === 'login'
    ? 'New here? Sign up to save your scores and join the leaderboard.'
    : 'Your guest games on this device will stay in your local history.';
  $('#auth-form').password.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#auth-error').hidden = true;
  $('#auth-modal').hidden = false;
  setTimeout(() => $('#auth-form').username.focus(), 30);
}

async function submitAuth(e) {
  e.preventDefault();
  const f = e.target;
  const err = $('#auth-error');
  err.hidden = true;
  const btn = $('#auth-submit');
  btn.disabled = true;
  try {
    const { token, user } = await api(`/auth/${authMode}`, {
      method: 'POST', body: { username: f.username.value.trim(), password: f.password.value },
    });
    state.token = token; state.user = user;
    store.set('wtfai_token', token);
    f.reset();
    $('#auth-modal').hidden = true;
    renderAuthNav();
    toast(authMode === 'login' ? `Welcome back, ${user.username}!` : `Account created. Let's play, ${user.username}!`);
    refreshHome();
  } catch (ex) {
    err.textContent = ex.message; err.hidden = false;
  } finally {
    btn.disabled = false;
  }
}

function logout() {
  state.token = null; state.user = null;
  store.del('wtfai_token');
  renderAuthNav();
  refreshHome();
  toast('Logged out.');
}

/* ============================================================
   Home
   ============================================================ */
function renderModes() {
  $('#modes').innerHTML = MODE_LIST.map((m) => `
    <button class="mode ${m.id === state.mode ? 'is-selected' : ''}" data-mode="${m.id}">
      <span class="mode__emoji">${m.emoji}</span>
      <span class="mode__name">${esc(m.name)}</span>
      <span class="mode__desc">${esc(m.description)}</span>
    </button>`).join('');
  $('#opt-nomove').checked = !!state.settings.noMove;
  $('#opt-timer').value = String(state.settings.timeLimit || 0);
}

function localHistory() { return store.get('wtfai_history', []); }

async function renderStats() {
  const el = $('#stats');
  let s;
  if (state.user) {
    $('#stats-scope').textContent = state.user.username;
    try {
      s = await api('/me/stats');
    } catch { s = null; }
    $('#stats-hint').textContent = '';
  } else {
    $('#stats-scope').textContent = 'Guest · this device';
    const h = localHistory();
    s = {
      gamesPlayed: h.length,
      averageScore: h.length ? Math.round(h.reduce((a, g) => a + g.total, 0) / h.length) : 0,
      bestScore: h.reduce((m, g) => Math.max(m, g.total), 0),
      recent: h.slice(-10).reverse(),
    };
    $('#stats-hint').innerHTML = 'Sign up to save stats to your account and appear on the leaderboard.';
  }
  if (!s) { el.innerHTML = '<p class="empty">Couldn\'t load stats.</p>'; return; }
  el.innerHTML = `
    <div class="stat"><span>Games</span><b>${fmt(s.gamesPlayed)}</b></div>
    <div class="stat"><span>Average</span><b>${s.gamesPlayed ? fmt(s.averageScore) : '—'}</b></div>
    <div class="stat"><span>Best</span><b>${s.gamesPlayed ? fmt(s.bestScore) : '—'}</b></div>`;

  const recent = s.recent || [];
  $('#history-section').hidden = !recent.length;
  $('#history').innerHTML = recent.map((g) => {
    const m = getMode(g.mode);
    const date = new Date(g.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const href = g.id ? `/?r=${encodeURIComponent(g.id)}` : '#';
    return `<a class="history__row" href="${href}" ${g.id ? '' : 'data-noop'}>
      <span>${m.emoji} ${esc(m.name)}</span>
      <span class="muted small">${date}</span>
      <span class="history__score">${fmt(g.total)}</span></a>`;
  }).join('');
}

function renderLbTabs(container, active) {
  container.innerHTML = MODE_LIST.map((m) => `<button class="tab ${m.id === active ? 'is-active' : ''}" data-lb="${m.id}">${m.emoji} ${esc(m.name)}</button>`).join('');
}

async function renderLeaderboard() {
  renderLbTabs($('#lb-tabs'), state.lbMode);
  const list = $('#leaderboard');
  try {
    const { entries } = await api(`/leaderboard?mode=${state.lbMode}&limit=5`);
    list.innerHTML = entries.length ? entries.map((e) => `
      <li><span class="rank">${e.rank}</span><span>${esc(e.username)}${state.user?.username === e.username ? ' <span class="pill">you</span>' : ''}</span><span class="lb-score">${fmt(e.best)}</span></li>`).join('')
      : '<li class="empty" style="display:block">No scores yet. Be the first!</li>';
  } catch {
    list.innerHTML = '<li class="empty" style="display:block">Leaderboard unavailable.</li>';
  }
}

async function openLeaderboardModal(mode = state.lbMode) {
  $('#lb-modal').hidden = false;
  renderLbTabs($('#lb-modal-tabs'), mode);
  const body = $('#lb-modal-body');
  body.innerHTML = '<tr><td colspan="5" class="empty">Loading…</td></tr>';
  try {
    const { entries } = await api(`/leaderboard?mode=${mode}&limit=50`);
    body.innerHTML = entries.length ? entries.map((e) => `
      <tr><td>${e.rank}</td><td>${esc(e.username)}</td><td>${fmt(e.best)}</td><td>${fmt(e.average)}</td><td>${e.games}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">No scores yet.</td></tr>';
  } catch {
    body.innerHTML = '<tr><td colspan="5" class="empty">Leaderboard unavailable.</td></tr>';
  }
}

function refreshHome() { renderStats(); renderLeaderboard(); }

/* ============================================================
   Game
   ============================================================ */
function ensureGameMaps() {
  if (state.maps.viewer) return;
  const viewer = new mapillary.Viewer({
    accessToken: state.config.mapillaryToken,
    container: 'pano',
    // Attribution is hidden during the round because it links to the location. We credit the
    // photographer on the reveal screen and show a permanent licence notice in the corner.
    component: { cover: false, attribution: false },
    trackResize: true,
  });
  viewer.on('image', (e) => {
    const g = state.game;
    if (g?.settings.noMove && g.current && e.image?.id !== g.current.loc.id) {
      viewer.moveTo(g.current.loc.id).catch(() => {});
    }
  });
  state.maps.viewer = viewer;

  const guessMap = makeMap($('#guess-map'), { crosshair: true });
  guessMap.on('click', (e) => {
    const p = e.latlng.wrap();
    placeGuess({ lat: p.lat, lng: p.lng });
  });
  state.maps.guess = guessMap;
}

function setMovement(allowed) {
  const v = state.maps.viewer;
  for (const c of ['direction', 'sequence', 'keyboard']) {
    try { allowed ? v.activateComponent(c) : v.deactivateComponent(c); } catch { /* component unavailable */ }
  }
}

function placeGuess(pos) {
  const g = state.game;
  if (!g?.current || g.current.done) return;
  g.current.guess = pos;
  clearOverlays('guess');
  addMarker(state.maps.guess, 'guess', pos, 'guess', '', 'Your guess');
  const btn = $('#guess-btn');
  btn.disabled = false;
  btn.textContent = 'Make guess';
}

function setLoading(on, text) {
  if (text) $('#loading-text').textContent = text;
  $('#loading').classList.toggle('is-hidden', !on);
}

async function startGame() {
  const mode = getMode(state.mode);
  try {
    await loadEngines();
  } catch (e) {
    toast(e.message, { error: true, ms: 6000 });
    return;
  }
  state.game = {
    mode: mode.id, settings: { ...state.settings },
    idx: 0, rounds: [], used: [], prefetch: null, current: null, id: Symbol('game'),
  };
  showView('game');
  ensureGameMaps();
  $('#hud-mode').textContent = `${mode.emoji} ${mode.name}`;
  $('#hud-timer-wrap').hidden = !state.game.settings.timeLimit;
  $('#return-btn').hidden = state.game.settings.noMove;
  setMovement(!state.game.settings.noMove);
  $('#round-result').hidden = true;
  await startRound();
}

async function startRound() {
  const g = state.game;
  const mode = getMode(g.mode);
  const gameId = g.id;
  $('#hud-round').textContent = `${g.idx + 1} / ${ROUNDS_PER_GAME}`;
  $('#hud-score').textContent = fmt(g.rounds.reduce((s, r) => s + r.score, 0));
  $('#round-result').hidden = true;
  setLoading(true, g.idx === 0 ? 'Dropping you somewhere in Eindhoven…' : 'Finding your next location…');
  clearOverlays('guess');
  const btn = $('#guess-btn');
  btn.disabled = true; btn.textContent = 'Place your pin on the map';
  $('#guess-panel').classList.remove('is-open');

  let loc = null;
  try {
    loc = g.prefetch ? await g.prefetch : null;
    g.prefetch = null;
    if (!loc || g.used.some((u) => haversineKm(u, loc) < mode.minSeparationKm)) loc = await findLocation(mode, g.used);
  } catch (e) {
    if (state.game?.id !== gameId) return;
    setLoading(true, e.message);
    toast(e.message, { error: true, ms: 6000 });
    await sleep(2500);
    quitGame();
    return;
  }
  if (state.game?.id !== gameId) return; // player quit while we were searching

  g.used.push(loc);
  g.current = { loc, guess: null, done: false, startedAt: performance.now() };
  state.maps.guess.invalidateSize();
  state.maps.guess.setView([mode.center.lat, mode.center.lng], mode.zoom, { animate: false });

  try {
    await state.maps.viewer.moveTo(loc.id);
  } catch (e) {
    // Image failed to load (deleted / private / network). Skip it and try another.
    if (state.game?.id !== gameId) return;
    g.used.pop();
    console.warn('Mapillary image failed, picking another', e);
    g.prefetch = null;
    g.loadFailures = (g.loadFailures || 0) + 1;
    if (g.loadFailures > 5) {
      toast('Mapillary images keep failing to load. Check your connection and token.', { error: true, ms: 6000 });
      quitGame();
      return;
    }
    await startRound();
    return;
  }
  if (state.game?.id !== gameId) return;
  await sleep(250);
  setLoading(false);
  startTimer();

  if (g.idx < ROUNDS_PER_GAME - 1) {
    g.prefetch = findLocation(mode, g.used).catch(() => null);
  }
}

let timerHandle = null;
function startTimer() {
  stopTimer();
  const g = state.game;
  const limit = g.settings.timeLimit;
  if (!limit) return;
  const wrap = $('#hud-timer-wrap');
  const out = $('#hud-timer');
  const end = performance.now() + limit * 1000;
  const tick = () => {
    const left = Math.max(0, Math.ceil((end - performance.now()) / 1000));
    out.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    wrap.classList.toggle('is-low', left <= 10);
    if (left <= 0) { stopTimer(); makeGuess(true); }
  };
  tick();
  timerHandle = setInterval(tick, 250);
}
function stopTimer() { clearInterval(timerHandle); timerHandle = null; $('#hud-timer-wrap').classList.remove('is-low'); }

function verdictFor(score, km) {
  if (km == null) return '⏰ Time\'s up — no guess!';
  if (km <= 0.03) return '🎯 Spot on! You could walk there blindfolded.';
  if (km <= 0.15) return '🔥 Same street, basically.';
  if (km <= 0.5) return '😎 Right buurt.';
  if (km <= 1.5) return '👍 Right part of town.';
  if (km <= 3) return '🤔 Wrong wijk, but you\'re in the area.';
  if (km <= 6) return '😬 Other side of the city.';
  return '🙃 Are you sure that\'s still Eindhoven?';
}

function makeGuess(fromTimer = false) {
  const g = state.game;
  if (!g?.current || g.current.done) return;
  if (!g.current.guess && !fromTimer) return;
  stopTimer();
  g.current.done = true;
  const mode = getMode(g.mode);
  const { loc, guess } = g.current;
  const actual = { lat: loc.lat, lng: loc.lng };
  const km = guess ? haversineKm(guess, actual) : null;
  const score = scoreForDistance(km, mode.mapSizeKm);
  g.rounds.push({
    actual, guess, distanceKm: km, score, timeMs: Math.round(performance.now() - g.current.startedAt),
    imageId: loc.id, creator: loc.creator,
  });
  showRoundResult();
}

function showRoundResult() {
  const g = state.game;
  const r = g.rounds[g.rounds.length - 1];
  $('#round-result').hidden = false;
  if (!state.maps.result) state.maps.result = makeMap($('#result-map')); // create once visible so it sizes correctly
  const map = state.maps.result;
  clearOverlays('result');
  let actualPos = r.actual;
  if (r.guess) {
    addLine(map, 'result', r.guess, r.actual);
    addMarker(map, 'result', r.guess, 'guess', '', 'Your guess');
  }
  addMarker(map, 'result', actualPos, 'actual', '★', 'Actual location');
  // Wait a frame so the map has its final size before fitting.
  requestAnimationFrame(() => fitTo(map, [actualPos, r.guess], 17));

  $('#rr-credit').innerHTML = r.imageId
    ? `Photo by ${esc(r.creator || 'a Mapillary contributor')} · <a href="https://www.mapillary.com/app/?pKey=${encodeURIComponent(r.imageId)}" target="_blank" rel="noopener">view on Mapillary</a> · CC BY-SA 4.0`
    : '';

  $('#rr-verdict').textContent = verdictFor(r.score, r.distanceKm);
  countUp($('#rr-score'), r.score);
  $('#rr-bar').style.width = '0%';
  requestAnimationFrame(() => requestAnimationFrame(() => { $('#rr-bar').style.width = `${(r.score / MAX_ROUND_SCORE) * 100}%`; }));
  $('#rr-dist').innerHTML = r.distanceKm == null
    ? 'You ran out of time before placing a pin.'
    : `Your guess was <b>${formatDistance(r.distanceKm)}</b> from the correct location.`;
  $('#hud-score').textContent = fmt(g.rounds.reduce((s, x) => s + x.score, 0));
  const last = g.rounds.length >= ROUNDS_PER_GAME;
  $('#next-btn').textContent = last ? 'View summary' : 'Next round';
  setTimeout(() => $('#next-btn').focus(), 50);
}

async function nextRound() {
  const g = state.game;
  if (!g) return;
  if (g.rounds.length >= ROUNDS_PER_GAME) { await finishGame(); return; }
  g.idx += 1;
  await startRound();
}

let quitArmed = null;
function quitGame(confirmFirst = false) {
  if (confirmFirst) {
    const b = $('#quit-btn');
    if (!quitArmed) {
      b.classList.add('is-armed'); b.textContent = 'Click to confirm';
      quitArmed = setTimeout(() => { b.classList.remove('is-armed'); b.textContent = 'Quit'; quitArmed = null; }, 2500);
      return;
    }
    clearTimeout(quitArmed); quitArmed = null;
    b.classList.remove('is-armed'); b.textContent = 'Quit';
  }
  stopTimer();
  state.game = null;
  showView('home');
  refreshHome();
}

async function finishGame() {
  const g = state.game;
  const payload = {
    mode: g.mode, settings: g.settings,
    rounds: g.rounds.map(({ actual, guess, timeMs }) => ({ actual, guess, timeMs })),
  };
  let saved = null;
  try {
    ({ game: saved } = await api('/games', { method: 'POST', body: payload }));
  } catch { /* offline: fall back to local result */ }

  const result = saved || {
    id: null, mode: g.mode, settings: g.settings, rounds: g.rounds,
    total: g.rounds.reduce((s, r) => s + r.score, 0),
    totalDistanceKm: g.rounds.reduce((s, r) => s + (r.distanceKm ?? 0), 0),
    createdAt: new Date().toISOString(),
  };
  if (!state.user) {
    const h = localHistory();
    h.push({ id: result.id, mode: result.mode, total: result.total, createdAt: result.createdAt });
    store.set('wtfai_history', h.slice(-100));
  }
  state.game = null;
  await showResults(result, {
    note: saved
      ? (state.user ? 'Saved to your account.' : 'Playing as guest — sign up to save scores to the leaderboard.')
      : 'Could not reach the server — this result was not saved.',
  });
}

/* ============================================================
   Results
   ============================================================ */
let currentResult = null;

function tagline(total) {
  const pct = total / MAX_GAME_SCORE;
  if (pct >= 0.95) return 'Absolute legend. You know every lantaarnpaal in Eindhoven.';
  if (pct >= 0.8) return 'Seriously impressive. A true Eindhovenaar.';
  if (pct >= 0.6) return 'Solid game. You clearly get around on your fiets.';
  if (pct >= 0.4) return 'Decent! Maybe explore beyond the Markt sometime?';
  if (pct >= 0.2) return 'Room to grow. Try reading the street signs!';
  return 'Honestly? Where the fu** were you?';
}

async function showResults(result, { note = '', shared = false } = {}) {
  currentResult = result;
  const mode = getMode(result.mode);
  showView('results');
  $('#res-eyebrow').textContent = shared
    ? `${result.username ? `${result.username}'s` : 'A shared'} game · ${mode.emoji} ${mode.name}`
    : `Game complete · ${mode.emoji} ${mode.name}`;
  countUp($('#res-total'), result.total, 1300);
  $('#res-tagline').textContent = tagline(result.total);
  const guessed = result.rounds.filter((r) => r.distanceKm != null);
  $('#res-dist').textContent = guessed.length ? formatDistance(result.totalDistanceKm) : '—';
  $('#res-avg').textContent = guessed.length ? formatDistance(result.totalDistanceKm / guessed.length) : '—';
  $('#res-rounds').innerHTML = result.rounds.map((r, i) => `
    <li data-round="${i}">
      <span class="rn">${i + 1}</span>
      <span><span class="rd">${r.distanceKm == null ? 'No guess' : `${formatDistance(r.distanceKm)} away`}</span>
        <div class="mini-bar"><i style="width:${(r.score / MAX_ROUND_SCORE) * 100}%"></i></div></span>
      <span class="rs">${fmt(r.score)}</span>
    </li>`).join('');
  $('#res-save-note').textContent = note;
  $('#share-btn').hidden = shared;
  $('#again-btn').textContent = shared ? 'Play this mode' : 'Play again';

  try {
    await loadLeaflet();
    if (!state.maps.final) state.maps.final = makeMap($('#final-map'));
    drawFinalMap(result);
  } catch {
    $('#final-map').innerHTML = '<p class="empty" style="padding:40px">Map unavailable.</p>';
  }
}

function drawFinalMap(result, focus = null) {
  const map = state.maps.final;
  clearOverlays('final');
  const all = [];
  const perRound = result.rounds.map((r, i) => {
    let actualPos = r.actual;
    if (r.guess) {
      addLine(map, 'final', r.guess, r.actual);
      addMarker(map, 'final', r.guess, 'guess', String(i + 1), `Round ${i + 1}: your guess`);
    }
    addMarker(map, 'final', actualPos, 'actual', String(i + 1), `Round ${i + 1}: actual location`);
    const pair = [actualPos, r.guess].filter(Boolean);
    all.push(...pair);
    return pair;
  });
  if (focus != null) fitTo(map, perRound[focus], 17);
  else requestAnimationFrame(() => fitTo(map, all, 16));
}

function shareText(result) {
  const mode = getMode(result.mode);
  const squares = result.rounds.map((r) => (r.score >= 4500 ? '🟩' : r.score >= 3000 ? '🟨' : r.score >= 1000 ? '🟧' : '🟥')).join('');
  const lines = [
    `📍 Where the Fu** Am I? Eindhoven — ${mode.name}`,
    `${fmt(result.total)} / 25,000  ${squares}`,
    ...result.rounds.map((r, i) => `R${i + 1}: ${fmt(r.score).padStart(5, ' ')} pts · ${formatDistance(r.distanceKm)}`),
  ];
  return lines.join('\n');
}

async function shareResult() {
  const r = currentResult;
  if (!r) return;
  const url = r.id ? `${location.origin}/?r=${encodeURIComponent(r.id)}` : location.origin;
  const text = shareText(r);
  if (navigator.share) {
    try { await navigator.share({ title: 'Where the Fu** Am I?', text, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(`${text}\n${url}`);
    toast('Result copied to clipboard — paste it anywhere!');
  } catch {
    toast('Could not copy automatically. Link: ' + url, { ms: 8000 });
  }
}

/* ============================================================
   Wiring
   ============================================================ */
function wire() {
  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-action]');
    if (a) {
      const act = a.dataset.action;
      if (act === 'home') {
        e.preventDefault();
        if (state.game) return;
        history.replaceState(null, '', '/');
        showView('home'); refreshHome();
      }
      if (act === 'login') openAuth('login');
      if (act === 'register') openAuth('register');
      if (act === 'logout') logout();
    }
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn) {
      state.mode = modeBtn.dataset.mode; store.set('wtfai_mode', state.mode);
      state.lbMode = state.mode;
      renderModes(); renderLeaderboard();
    }
    const lb = e.target.closest('[data-lb]');
    if (lb) {
      if (lb.closest('#lb-modal')) openLeaderboardModal(lb.dataset.lb);
      else { state.lbMode = lb.dataset.lb; renderLeaderboard(); }
    }
    if (e.target.closest('[data-close]')) e.target.closest('.modal').hidden = true;
    if (e.target.closest('[data-noop]')) e.preventDefault();
    const tab = e.target.closest('[data-auth-tab]');
    if (tab) openAuth(tab.dataset.authTab);
    const roundRow = e.target.closest('[data-round]');
    if (roundRow && currentResult && state.maps.final) drawFinalMap(currentResult, Number(roundRow.dataset.round));
  });

  $('#play-btn').addEventListener('click', startGame);
  $('#again-btn').addEventListener('click', () => {
    if (currentResult) { state.mode = currentResult.mode; renderModes(); }
    history.replaceState(null, '', '/');
    startGame();
  });
  $('#home-btn').addEventListener('click', () => { history.replaceState(null, '', '/'); showView('home'); refreshHome(); });
  $('#share-btn').addEventListener('click', shareResult);
  $('#guess-btn').addEventListener('click', () => makeGuess());
  $('#next-btn').addEventListener('click', nextRound);
  $('#quit-btn').addEventListener('click', () => quitGame(true));
  $('#return-btn').addEventListener('click', () => {
    const g = state.game;
    if (g?.current) state.maps.viewer.moveTo(g.current.loc.id).catch(() => {});
  });
  $('#lb-more').addEventListener('click', () => openLeaderboardModal());
  $('#auth-form').addEventListener('submit', submitAuth);

  $('#opt-nomove').addEventListener('change', (e) => { state.settings.noMove = e.target.checked; store.set('wtfai_settings', state.settings); });
  $('#opt-timer').addEventListener('change', (e) => { state.settings.timeLimit = Number(e.target.value); store.set('wtfai_settings', state.settings); });

  const panel = $('#guess-panel');
  $('#guess-pin').addEventListener('click', () => { panel.classList.toggle('is-pinned'); $('#guess-pin').classList.toggle('is-on'); });
  $('#guess-size').addEventListener('click', () => { panel.classList.toggle('is-big'); $('#guess-size').classList.toggle('is-on'); });
  $('#mobile-map-toggle').addEventListener('click', () => panel.classList.add('is-open'));
  $('#pano').addEventListener('pointerdown', () => panel.classList.remove('is-open'));

  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'Escape') $$('.modal').forEach((m) => { m.hidden = true; });
    const g = state.game;
    if (!g) return;
    const resultOpen = !$('#round-result').hidden;
    if ((e.code === 'Space' || e.key === 'Enter') && resultOpen) { e.preventDefault(); nextRound(); }
    else if ((e.code === 'Space' || e.key === 'Enter') && g.current?.guess && !g.current.done) { e.preventDefault(); makeGuess(); }
    else if (e.key.toLowerCase() === 'r' && !resultOpen && !g.settings.noMove) $('#return-btn').click();
  });

  window.addEventListener('beforeunload', (e) => { if (state.game) { e.preventDefault(); e.returnValue = ''; } });
}

async function init() {
  wire();
  renderModes();
  try {
    state.config = await api('/config');
  } catch {
    state.config = { mapillaryToken: '', tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', tileAttribution: '&copy; OpenStreetMap contributors' };
  }
  if (!state.config.mapillaryToken) {
    $('#key-notice').hidden = false;
    $('#play-btn').disabled = true;
  }
  if (state.token) {
    try {
      ({ user: state.user } = await api('/auth/me'));
    } catch {
      state.token = null; store.del('wtfai_token');
    }
  }
  renderAuthNav();

  const shared = new URLSearchParams(location.search).get('r');
  if (shared) {
    try {
      const { game } = await api(`/games/${encodeURIComponent(shared)}`);
      await showResults(game, { shared: true, note: 'Think you can beat it? Hit play.' });
      return;
    } catch {
      toast('That shared game could not be found.', { error: true });
      history.replaceState(null, '', '/');
    }
  }
  showView('home');
  refreshHome();
}

init();

# 📍 Where the Fu** Am I? Eindhoven edition

A GeoGuessr-style geography guessing game. You get dropped onto a random street in **Eindhoven** (street-level imagery from [Mapillary](https://www.mapillary.com)), look around for clues, and pin your guess on a city map.

**No Google, no billing, no credit card.** The only thing you need is a free Mapillary client token. Each game has 5 rounds, worth up to 5,000 points each (25,000 per game).

## Features

- **Landing page**: logo, explanation, Play Now, game mode picker, personal stats, leaderboard preview, login and sign-up.
- **3 Eindhoven modes**: *Whole city*, *City centre* (Markt, Stratumseind, station, Strijp-S) and *Neighbourhoods* (Woensel, Strijp & Meerhoven, Gestel, Stratum, Tongelre).
- **Options**: *No moving* (you can look around but not walk) and a round timer (30 s, 60 s or 2 min).
- **Gameplay**: Mapillary street imagery (360° panoramas preferred). You can move along the road with the arrows. The photographer credit is hidden until the reveal, because it links to the location. The guess map in the corner expands on hover and can be pinned open or enlarged. There's a "return to start" button. Keyboard: `Space`/`Enter` makes the guess or goes to the next round, and `R` returns to the start.
- **Round reveal**: your guess, the actual location, a dashed great-circle line between them, the distance, an animated score, a verdict and the photographer credit.
- **Results screen**: total out of 25,000, the score for each round, total and average distance, and a map with all 5 guesses and locations. Click a round to zoom to it. You can play again or share (Web Share API or clipboard, with an emoji summary and a public link).
- **Accounts**: register and log in (bcrypt-hashed passwords, 30-day JWT). Your stats are games played, average, best, perfect rounds and recent games. Guests get stats stored on their own device.
- **Leaderboard**: each player's best game per mode, with average and games played.
- **Shareable results**: `/?r=<gameId>` opens a read-only results page.

## Scoring

Scoring uses a smooth exponential decay tuned for city distances:

```
score = round(5000 · e^(−10 · distance / mapSize))     (≤ 15 m → 5000)
```

| Distance | Whole city (12 km) | City centre (5 km) |
|---|---|---|
| 50 m | 4,796 | 4,524 |
| 200 m | 4,232 | 3,352 |
| 500 m | 3,296 | 1,839 |
| 1 km | 2,173 | 677 |
| 3 km | 410 | 12 |

The *Neighbourhoods* mode uses 10 km. The server recomputes every score from the coordinates, so the client can't send in a made-up score.

## Setup

Requires **Node 18+**.

1. Get a free Mapillary token. It takes about two minutes:
   - Create an account at [mapillary.com](https://www.mapillary.com/signup).
   - Go to the [developer dashboard](https://www.mapillary.com/dashboard/developers) and click **Register application**. Any name and website will do, and *read* access is enough.
   - Copy the **Client Token** (it starts with `MLY|`). This token is meant to be used in the browser, so it's fine that players can see it.
2. Configure and run:

```bash
npm install
cp .env.example .env      # paste the token into MAPILLARY_TOKEN and set JWT_SECRET
npm start                 # → http://localhost:3000
```

`npm run dev` restarts the server when files change.

### Environment variables

| Variable | Purpose |
|---|---|
| `MAPILLARY_TOKEN` | Required for gameplay. Free Mapillary client token. |
| `JWT_SECRET` | Long random string. If it isn't set, a random one is generated and everyone is logged out when the server restarts. |
| `PORT` | Defaults to `3000`. |
| `DB_FILE` | Path of the JSON database. Defaults to `data/db.json`. |
| `TILE_URL` / `TILE_ATTRIBUTION` | Optional map tile server. Defaults to OpenStreetMap's standard tiles, which need no key. (CARTO basemaps now require a key.) |

The map libraries (Leaflet and MapillaryJS) are installed through npm and served by the app itself, so the game doesn't depend on any CDN.

## How random locations work

Each mode is a set of weighted boxes over parts of Eindhoven (`public/js/shared.js`). For each round the client:

1. picks 6 random points inside the mode's boxes;
2. asks the Mapillary API for images taken since 2015 in a small square around each point;
3. keeps only images that really lie inside the mode's area and are far enough from earlier rounds, preferring 360° panoramas;
4. tries up to 8 batches, then falls back to well-photographed spots (Markt, station, Strijp-S, Philips Stadion and so on).

The maps are locked to the Eindhoven area. To change the areas, or to make an edition for another city, edit `CITY`, `MODES` and `FALLBACK_LOCATIONS` in `public/js/shared.js`.

## Project structure

```
server.js            Express API + static hosting
db.js                Small atomic JSON-file datastore
node_modules/leaflet, node_modules/mapillary-js   served at /vendor/*
public/
  index.html         Single-page UI (home, game, results, modals)
  css/styles.css     All styling
  js/app.js          Game logic, Mapillary + Leaflet integration, auth, stats, sharing
  js/shared.js       Modes, scoring and distance (shared by browser and server)
```

### API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/config` | Mapillary token + tile settings for the client |
| POST | `/api/auth/register` | `{username, password}` → `{token, user}` |
| POST | `/api/auth/login` | `{username, password}` → `{token, user}` |
| GET | `/api/auth/me` | Bearer token |
| POST | `/api/games` | Save a finished game; scores are computed on the server |
| GET | `/api/games/:id` | Public game summary (for share links) |
| GET | `/api/me/stats` | Personal stats + recent games |
| GET | `/api/leaderboard?mode=city&limit=10` | Best game per player |

## Deploying to Netlify

The repo includes a `netlify.toml`. On Netlify:

- `public/` is published as static files. The build (`npm run build`) copies Leaflet and MapillaryJS into `public/vendor/`.
- Every `/api/*` request runs the same Express app from `server.js` inside one Netlify Function (`netlify/functions/api.mjs`).
- Accounts and games are stored in **Netlify Blobs** (store `where-am-i`) instead of `data/db.json`, because a function's filesystem doesn't persist.

Set `MAPILLARY_TOKEN` as an environment variable in the Netlify site settings. `JWT_SECRET` is optional there: if it isn't set, the app generates one on the first request and keeps it in Blobs, so logins survive function restarts.

## Production notes

- The JSON datastore is fine for a hobby project or a few thousand games. For real traffic, swap `db.js` for SQLite or Postgres. The data shapes are simple: `users` and `games`.
- The location is picked in the browser, so a determined player could inspect the network traffic to find it. For competitive play, move the location search to the server and only send the client an image ID.
- Put the app behind HTTPS.
- Respect the tile providers' usage policies. OpenStreetMap's public tile servers are meant for light, non-commercial use. For a busy or commercial site, point `TILE_URL` at your own tile server or a paid provider.

Street-level imagery © Mapillary contributors, CC BY-SA 4.0. Map data © OpenStreetMap contributors. This project is not affiliated with GeoGuessr.

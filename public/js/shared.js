// Shared between the browser and the Node server (pure ES module, no DOM).

export const ROUNDS_PER_GAME = 5;
export const MAX_ROUND_SCORE = 5000;
export const MAX_GAME_SCORE = ROUNDS_PER_GAME * MAX_ROUND_SCORE;

/** Great-circle distance in kilometres. */
export function haversineKm(a, b) {
  const R = 6371.0088;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Smooth exponential decay: score = 5000 · e^(−10·d / mapSize), tuned for city distances.
 * With the "Whole city" size (12 km):
 *   ≤ 15 m → 5000 · 50 m → 4796 · 200 m → 4232 · 500 m → 3296
 *   1 km → 2173 · 2 km → 944 · 3 km → 410 · 5 km → 78
 * Smaller modes use a smaller map size, so they score more strictly.
 */
export function scoreForDistance(km, mapSizeKm = 12) {
  if (km == null || !Number.isFinite(km)) return 0;
  if (km <= 0.015) return MAX_ROUND_SCORE;
  return Math.max(0, Math.round(MAX_ROUND_SCORE * Math.exp((-10 * km) / mapSizeKm)));
}

export function formatDistance(km) {
  if (km == null || !Number.isFinite(km)) return '—';
  if (km < 1) return `${Math.round(km * 1000)} m`;
  if (km < 10) return `${km.toFixed(1)} km`;
  return `${Math.round(km).toLocaleString('en-US')} km`;
}

// ---------------------------------------------------------------------------
// Eindhoven
// Regions: [latMin, latMax, lngMin, lngMax, weight]. Images are only accepted if they lie
// inside one of the current mode's boxes, so every round really is in that part of the city.
// ---------------------------------------------------------------------------
export const CITY = {
  name: 'Eindhoven',
  center: { lat: 51.4416, lng: 5.4697 },
  // The maps can't be panned far outside this area.
  bounds: [[51.375, 5.33], [51.515, 5.6]],
};

const CENTRUM = [
  [51.432, 51.452, 5.462, 5.495, 4],   // Centrum: Markt, Stratumseind, station, Witte Dame
  [51.444, 51.454, 5.446, 5.462, 1.5], // Strijp-S
];

const WIJKEN = [
  [51.468, 51.495, 5.440, 5.505, 3],   // Woensel-Noord
  [51.452, 51.468, 5.450, 5.505, 3],   // Woensel-Zuid
  [51.430, 51.462, 5.395, 5.445, 3],   // Strijp & Meerhoven
  [51.405, 51.432, 5.430, 5.470, 2.5], // Gestel
  [51.405, 51.432, 5.470, 5.520, 2.5], // Stratum
  [51.435, 51.465, 5.500, 5.545, 2],   // Tongelre
];

export const MODES = {
  city: {
    id: 'city', name: 'Whole city', emoji: '🌆',
    description: 'Anywhere in Eindhoven, from Woensel-Noord to Stratum.',
    mapSizeKm: 12, center: CITY.center, zoom: 12.5,
    searchHalfDeg: 0.008, minSeparationKm: 0.6, regions: [...CENTRUM, ...WIJKEN],
  },
  centrum: {
    id: 'centrum', name: 'City centre', emoji: '💡',
    description: 'Markt, Stratumseind, the station and Strijp-S. Know your centre?',
    mapSizeKm: 5, center: { lat: 51.4425, lng: 5.4745 }, zoom: 14.5,
    searchHalfDeg: 0.004, minSeparationKm: 0.2, regions: CENTRUM,
  },
  wijken: {
    id: 'wijken', name: 'Neighbourhoods', emoji: '🏡',
    description: 'Residential streets only. Woensel, Gestel, Tongelre and friends.',
    mapSizeKm: 10, center: CITY.center, zoom: 12.5,
    searchHalfDeg: 0.008, minSeparationKm: 0.6, regions: WIJKEN,
  },
};

export const MODE_LIST = Object.values(MODES);
export const DEFAULT_MODE = 'city';
export const getMode = (id) => MODES[id] || MODES[DEFAULT_MODE];

export function inRegions(p, regions) {
  return regions.some(([a, b, c, d]) => p.lat >= a && p.lat <= b && p.lng >= c && p.lng <= d);
}

// Well-photographed spots used if random sampling keeps coming up empty.
export const FALLBACK_LOCATIONS = [
  { lat: 51.4381, lng: 5.4787 },  // Markt
  { lat: 51.4407, lng: 5.4776 },  // Stadhuisplein
  { lat: 51.4433, lng: 5.4813 },  // Station / Stationsplein
  { lat: 51.4372, lng: 5.4823 },  // Stratumseind
  { lat: 51.4489, lng: 5.4570 },  // Strijp-S
  { lat: 51.4417, lng: 5.4673 },  // Philips Stadion
  { lat: 51.4440, lng: 5.4490 },  // Evoluon
  { lat: 51.4486, lng: 5.4907 },  // TU/e campus
  { lat: 51.4735, lng: 5.4747 },  // Woensel winkelcentrum
  { lat: 51.4445, lng: 5.4069 },  // Meerhoven
  { lat: 51.4440, lng: 5.5100 },  // Tongelre
  { lat: 51.4220, lng: 5.4630 },  // Gestel
  { lat: 51.4260, lng: 5.4930 },  // Stratum
];

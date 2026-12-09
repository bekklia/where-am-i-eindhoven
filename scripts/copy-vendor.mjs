// Netlify build step: copy the map libraries into public/vendor so they're served as static files
// (locally, server.js serves them straight from node_modules instead).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const copies = {
  leaflet: 'node_modules/leaflet/dist',
  mapillary: 'node_modules/mapillary-js/dist',
};
for (const [name, src] of Object.entries(copies)) {
  const dest = path.join(root, 'public', 'vendor', name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(path.join(root, src), dest, { recursive: true });
  console.log(`copied ${src} → public/vendor/${name}`);
}

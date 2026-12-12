import { fileURLToPath } from 'node:url';

// Only publish the files used by the wall, not the dependency tree.
export function mountWallAssets(app) {
  const files = {
    'three.module.min.js': 'three/build/three.module.min.js',
    'three.core.min.js': 'three/build/three.core.min.js',
    'topojson-client.min.js': 'topojson-client/dist/topojson-client.min.js',
    'land.json': 'world-atlas/land-110m.json',
    'rajdhani.woff2': '@fontsource/rajdhani/files/rajdhani-latin-600-normal.woff2'
  };
  for (const [name, path] of Object.entries(files)) {
    const file = fileURLToPath(new URL(`./node_modules/${path}`, import.meta.url));
    app.get(`/wall-assets/${name}`, (_req, res) => res.sendFile(file));
  }
}

import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outDir = path.join(root, 'dist', 'gemcity');
const manifestPath = path.join(root, 'manifest.json');
const mainPath = path.join(root, 'main.js');

if (!fs.existsSync(manifestPath) || !fs.existsSync(mainPath)) {
  console.error('Missing manifest.json or main.js. Run "npm run build" first.');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(manifestPath, path.join(outDir, 'manifest.json'));
fs.copyFileSync(mainPath, path.join(outDir, 'main.js'));

const entry = {
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  author: manifest.author,
  version: manifest.version,
  dir: `plugins/${manifest.id}`,
};

console.debug(`Packaged Noteriv plugin to: ${outDir}`);
console.debug('NoterivPlugins manifest.json entry:');
console.debug(JSON.stringify(entry, null, 2));

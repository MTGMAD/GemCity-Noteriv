import esbuild from 'esbuild';
import process from 'node:process';

const prod = process.argv[2] === 'production';

const banner = `/*
 * GemCity for Noteriv
 * Copyright (C) 2026 MTGMAD — GNU AGPL-3.0-only
 * Built for Noteriv's Function()-evaluated CommonJS plugin runtime.
 */`;

const context = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  outfile: 'main.js',
  logLevel: 'info',
  sourcemap: prod ? false : 'inline',
  minify: prod,
  treeShaking: true,
  loader: {
    '.css': 'text',
  },
  banner: {
    js: banner,
  },
});

if (prod) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}

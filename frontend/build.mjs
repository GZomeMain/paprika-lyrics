import * as esbuild from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const watchMode = process.argv.includes('--watch');

/** @type {esbuild.BuildOptions} */
const buildOptions = {
  entryPoints: [resolve(__dirname, 'src/entry.js')],
  outfile: resolve(rootDir, 'ui/app.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome110'],
  minify: false,
  sourcemap: false,
  charset: 'utf8',
  legalComments: 'inline',
  logLevel: 'info',
};

if (watchMode) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log('[build:ui] Watching frontend/src -> ui/app.js');
} else {
  await esbuild.build(buildOptions);
}

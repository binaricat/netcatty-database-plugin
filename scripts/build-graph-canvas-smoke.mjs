import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const outDir = path.resolve('dist/smoke');
await mkdir(outDir, { recursive: true });

await build({
  entryPoints: { 'graph-canvas-smoke': 'scripts/graph-canvas-smoke.tsx' },
  outdir: outDir,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"development"' },
  sourcemap: false,
});

// Also create a standalone HTML copy inside dist/smoke/ referencing sibling assets
const htmlSrc = await readFile('scripts/graph-canvas-smoke.html', 'utf8');
const standaloneHtml = htmlSrc
  .replace('../dist/smoke/graph-canvas-smoke.css', './graph-canvas-smoke.css')
  .replace('../dist/smoke/graph-canvas-smoke.js', './graph-canvas-smoke.js');
await writeFile(path.join(outDir, 'graph-canvas-smoke.html'), standaloneHtml, 'utf8');

const progressDir = process.env.GRAPH_SMOKE_OUT_DIR;
if (progressDir) {
  await mkdir(progressDir, { recursive: true });
  await copyFile(path.join(outDir, 'graph-canvas-smoke.html'), path.join(progressDir, 'graph-canvas-smoke.html'));
  await copyFile(path.join(outDir, 'graph-canvas-smoke.js'), path.join(progressDir, 'graph-canvas-smoke.js'));
  await copyFile(path.join(outDir, 'graph-canvas-smoke.css'), path.join(progressDir, 'graph-canvas-smoke.css'));
}

console.log(`Built graph canvas smoke bundle in ${outDir}`);

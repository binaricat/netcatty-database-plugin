// Comparative layout + edge geometry CPU microbenchmark. Not a UI FPS test.
// Usage: node --import tsx scripts/bench-graph-motion.mjs [base-ref]
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as candidate from '../src/ui/graphCanvasModel.ts';

const ref = process.argv[2] ?? 'v0.3.5';
const temp = await mkdtemp(join(tmpdir(), 'ndb-graph-bench-'));
const model = join(temp, 'baseline.ts');
const frames = 600;
const rounds = 5;

function percentile(samples, ratio) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * ratio)];
}

function fixtures(count, spacing) {
  const nodes = Array.from({ length: count }, (_, i) => ({ id: String(i), labels: ['Node'] }));
  const columns = Math.ceil(Math.sqrt(count));
  const edges = nodes.flatMap(({id}, i) => {
    const edge = (to) => ({ id: id + ':' + to, startNodeId: id, endNodeId: String(to), type: 'LINK' });
    return [
      ...(i > 0 ? [edge(i - 1)] : []),
      ...(i + columns < count ? [edge(i + columns)] : []),
    ];
  });
  const initialPositions = Object.fromEntries(nodes.map(({id}, i) => [
    id, { x: (i % columns) * spacing, y: Math.floor(i / columns) * spacing },
  ]));
  return { nodes, edges, initialPositions };
}

function measure(m, fixture) {
  let state = m.beginNodeDrag(
    m.createGraphCanvasState(fixture.nodes, fixture.edges, { initialPositions: fixture.initialPositions }),
    '0', 0, 0,
  );
  const timings = [];
  for (let frame = 0; frame < frames + 50; frame++) {
    const start = performance.now();
    state = m.moveNodeDrag(state, Math.sin(frame / 28) * 100, Math.cos(frame / 21) * 80);
    state = m.stepGraphSimulation(state, 16);
    m.computeEdgeGeometries(state);
    if (frame >= 50) timings.push(performance.now() - start);
  }
  return [percentile(timings, 0.5), percentile(timings, 0.95)];
}

try {
  const source = execFileSync('git', ['show', ref + ':src/ui/graphCanvasModel.ts'], { encoding: 'utf8' });
  await writeFile(model, source);
  const baseline = await import(pathToFileURL(model).href);
  const output = [];
  for (const [count, spacing] of [[30, 190], [90, 190], [180, 190], [180, 55]]) {
    const fixture = fixtures(count, spacing);
    const versions = [baseline, candidate];
    const runs = [[], []];
    for (let round = 0; round < rounds; round++) {
      for (const index of [round % 2, 1 - round % 2]) {
        runs[index].push(measure(versions[index], fixture));
      }
    }
    const summarize = (results) => ({
      p50: +percentile(results.map(([p50]) => p50), 0.5).toFixed(3),
      p95: +percentile(results.map(([, p95]) => p95), 0.5).toFixed(3),
    });
    output.push({ nodes: count, candidateEdges: fixture.edges.length, spacing, baselineMs: summarize(runs[0]), candidateMs: summarize(runs[1]) });
  }
  console.log(JSON.stringify({ ref, rounds, frames, scope: 'model + edge geometry only; excludes React, Remote DOM, and compositor', output }, null, 2));
} finally {
  await rm(temp, { recursive: true, force: true });
}

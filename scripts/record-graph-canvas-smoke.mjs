import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const SMOKE_DIR = path.resolve('dist/smoke');
const OUT_DIR = path.resolve(process.env.GRAPH_SMOKE_OUT_DIR || '/workspace/neo4j-graph-drag-progress');
const DISPLAY = process.env.GRAPH_SMOKE_DISPLAY || ':97';
const WIDTH = 1280;
const HEIGHT = 800;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function startStaticServer(rootDir) {
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
  };
  const server = createServer(async (req, res) => {
    try {
      const reqPath = (req.url || '/').split('?')[0];
      const fileName = reqPath === '/' ? 'graph-canvas-smoke.html' : reqPath.replace(/^\/+/, '');
      const fullPath = path.join(rootDir, path.basename(fileName));
      const data = await readFile(fullPath);
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, url: `http://127.0.0.1:${addr.port}/graph-canvas-smoke.html` };
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression: `JSON.stringify((() => { ${expression} })())`,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval failed: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return JSON.parse(res.result.value);
  }

  async screenshot(filePath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(filePath, Buffer.from(res.data, 'base64'));
  }

  close() {
    this.ws.close();
  }
}

async function connectCdp(debugPort) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await res.json();
      const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pageTarget) {
        const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', reject, { once: true });
        });
        return new CdpClient(ws);
      }
    } catch {
      // retry while Chrome boots
    }
    await sleep(150);
  }
  throw new Error('Timed out waiting for Chrome DevTools target');
}

function xdo(args) {
  execFileSync('xdotool', args, {
    env: { ...process.env, DISPLAY },
    stdio: 'ignore',
  });
}

async function smoothMouseMove(fromX, fromY, toX, toY, steps = 28, stepMs = 20) {
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // Ease in-out cubic for natural pointer feel
    const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const x = Math.round(fromX + (toX - fromX) * eased);
    const y = Math.round(fromY + (toY - fromY) * eased);
    xdo(['mousemove', '--sync', String(x), String(y)]);
    await sleep(stepMs);
  }
}

async function getCanvasSnapshot(cdp) {
  return cdp.evalJson(`
    const stage = document.querySelector('[aria-label="Graph result canvas"]');
    if (!stage) return null;
    const stageRect = stage.getBoundingClientRect();
    const nodes = [...stage.querySelectorAll('button.ndb-graph-node')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        label: el.getAttribute('aria-label'),
        selected: el.classList.contains('is-selected'),
        dragging: el.classList.contains('is-dragging'),
        cx: Math.round((r.left + r.right) / 2),
        cy: Math.round((r.top + r.bottom) / 2),
        w: Math.round(r.width),
        h: Math.round(r.height),
        style: el.getAttribute('style') || '',
      };
    });
    const edges = [...stage.querySelectorAll('.ndb-graph-edge-line')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        style: el.getAttribute('style') || '',
        highlighted: el.classList.contains('is-highlighted'),
        left: Math.round(r.left),
        top: Math.round(r.top),
        right: Math.round(r.right),
        bottom: Math.round(r.bottom),
      };
    });
    const labels = [...stage.querySelectorAll('.ndb-graph-edge-label')].map((el) => ({
      text: el.textContent,
      style: el.getAttribute('style') || '',
    }));
    const fitBtn = stage.querySelector('button[aria-label="Fit graph"]');
    const fitRect = fitBtn ? fitBtn.getBoundingClientRect() : null;
    return {
      screenX: window.screenX,
      screenY: window.screenY,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
      svgCount: stage.querySelectorAll('svg').length,
      canvasCount: stage.querySelectorAll('canvas').length,
      erWidgetCount: document.querySelectorAll('[data-plugin-widget="er-canvas"]').length,
      draggableAttrCount: stage.querySelectorAll('[draggable]').length,
      stageRect: {
        left: Math.round(stageRect.left),
        top: Math.round(stageRect.top),
        width: Math.round(stageRect.width),
        height: Math.round(stageRect.height),
      },
      fitCenter: fitRect
        ? { x: Math.round((fitRect.left + fitRect.right) / 2), y: Math.round((fitRect.top + fitRect.bottom) / 2) }
        : null,
      nodes,
      edges,
      labels,
    };
  `);
}

function clampTarget(x, y, stageRect) {
  const pad = 72;
  return {
    x: Math.max(stageRect.left + pad, Math.min(stageRect.left + stageRect.width - pad, Math.round(x))),
    y: Math.max(stageRect.top + pad, Math.min(stageRect.top + stageRect.height - pad, Math.round(y))),
  };
}

await mkdir(OUT_DIR, { recursive: true });
const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'netcatty-graph-smoke-'));
const debugPort = await getFreePort();
const { server, url } = await startStaticServer(SMOKE_DIR);

let xvfbProc = null;
let chromeProc = null;
let ffmpegProc = null;
let cdp = null;

try {
  // Start Xvfb virtual display
  xvfbProc = spawn('Xvfb', [DISPLAY, '-screen', '0', `${WIDTH}x${HEIGHT}x24`, '-nolisten', 'tcp'], {
    stdio: 'ignore',
  });
  await sleep(600);

  // Start Google Chrome in full-viewport kiosk mode
  chromeProc = spawn(
    'google-chrome',
    [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--kiosk',
      `--window-size=${WIDTH},${HEIGHT}`,
      '--window-position=0,0',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      url,
    ],
    {
      env: { ...process.env, DISPLAY },
      stdio: 'ignore',
    },
  );

  cdp = await connectCdp(debugPort);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  // Wait for real GraphResultCanvas to mount and settle
  let initialSnap = null;
  for (let i = 0; i < 50; i++) {
    initialSnap = await getCanvasSnapshot(cdp);
    if (initialSnap && initialSnap.nodes.length === 6 && initialSnap.edges.length === 8) {
      break;
    }
    await sleep(150);
  }
  assert.ok(initialSnap, 'GraphResultCanvas did not mount');
  assert.equal(initialSnap.nodes.length, 6, `Expected 6 nodes, got ${initialSnap.nodes.length}`);
  assert.equal(initialSnap.edges.length, 8, `Expected 8 edges, got ${initialSnap.edges.length}`);
  assert.equal(initialSnap.svgCount, 0, 'Canvas must contain zero <svg>');
  assert.equal(initialSnap.canvasCount, 0, 'Canvas must contain zero <canvas>');
  assert.equal(initialSnap.erWidgetCount, 0, 'Page must contain zero er-canvas widgets');
  assert.equal(initialSnap.draggableAttrCount, 0, 'Canvas must not use HTML draggable attribute');
  console.log('Initial Chrome geometry:', {
    screenX: initialSnap.screenX,
    screenY: initialSnap.screenY,
    outer: `${initialSnap.outerWidth}x${initialSnap.outerHeight}`,
    inner: `${initialSnap.innerWidth}x${initialSnap.innerHeight}`,
    dpr: initialSnap.dpr,
    stageRect: initialSnap.stageRect,
    nodes: initialSnap.nodes.map((n) => ({ label: n.label, cx: n.cx, cy: n.cy, w: n.w })),
  });

  // Park cursor cleanly on the stage before starting recording
  const parkX = initialSnap.stageRect.left + 80;
  const parkY = initialSnap.stageRect.top + 80;
  xdo(['mousemove', '--sync', String(parkX), String(parkY)]);
  await sleep(350);

  // Start ffmpeg screen recording of the live Chrome interaction
  const videoPath = path.join(OUT_DIR, 'neo4j-graph-drag-smoke.mp4');
  ffmpegProc = spawn(
    'ffmpeg',
    [
      '-y',
      '-f', 'x11grab',
      '-draw_mouse', '1',
      '-framerate', '30',
      '-video_size', `${WIDTH}x${HEIGHT}`,
      '-i', DISPLAY,
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      videoPath,
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] },
  );
  let ffmpegErr = '';
  ffmpegProc.stderr.on('data', (chunk) => {
    ffmpegErr += chunk.toString();
  });

  await sleep(900);
  initialSnap = await getCanvasSnapshot(cdp);
  await cdp.screenshot(path.join(OUT_DIR, '01-graph-initial.png'));

  // 1) Drag Alice Chen smoothly across the canvas
  const aliceBefore = initialSnap.nodes.find((n) => n.label.includes('Alice Chen'));
  const bobBefore = initialSnap.nodes.find((n) => n.label.includes('Bob Patel'));
  assert.ok(aliceBefore && bobBefore, 'Expected Alice Chen and Bob Patel nodes');

  const stageCenterX = initialSnap.stageRect.left + initialSnap.stageRect.width / 2;
  const stageCenterY = initialSnap.stageRect.top + initialSnap.stageRect.height / 2;
  const aliceTarget = clampTarget(
    aliceBefore.cx < stageCenterX ? aliceBefore.cx + 250 : aliceBefore.cx - 250,
    aliceBefore.cy < stageCenterY ? aliceBefore.cy + 130 : aliceBefore.cy - 130,
    initialSnap.stageRect,
  );

  await smoothMouseMove(parkX, parkY, aliceBefore.cx, aliceBefore.cy, 22, 18);
  await sleep(160);
  xdo(['mousedown', '1']);
  await sleep(120);
  await smoothMouseMove(aliceBefore.cx, aliceBefore.cy, aliceTarget.x, aliceTarget.y, 38, 22);
  await sleep(220);

  // Capture mid-drag screenshot while Alice is actively held & edges are stretched/highlighted
  const midDragSnap = await getCanvasSnapshot(cdp);
  await cdp.screenshot(path.join(OUT_DIR, '02-graph-dragging.png'));

  xdo(['mouseup', '1']);
  await sleep(450);

  const afterAliceSnap = await getCanvasSnapshot(cdp);
  const aliceMid = midDragSnap.nodes.find((n) => n.label.includes('Alice Chen'));
  const aliceAfter = afterAliceSnap.nodes.find((n) => n.label.includes('Alice Chen'));
  const bobAfter = afterAliceSnap.nodes.find((n) => n.label.includes('Bob Patel'));
  const aliceMidDelta = Math.hypot(aliceMid.cx - aliceBefore.cx, aliceMid.cy - aliceBefore.cy);
  const aliceDelta = Math.hypot(aliceAfter.cx - aliceBefore.cx, aliceAfter.cy - aliceBefore.cy);
  const bobDelta = Math.hypot(bobAfter.cx - bobBefore.cx, bobAfter.cy - bobBefore.cy);
  assert.ok(aliceMidDelta > 120, `Alice must track pointer closely while dragged (delta=${aliceMidDelta})`);
  assert.ok(aliceDelta > 60, `Alice must remain displaced after settle (delta=${aliceDelta})`);
  assert.ok(bobDelta > 5, `Connected neighbor Bob must follow elastically when dragging Alice (delta=${bobDelta})`);

  const changedEdgesAfterAlice = afterAliceSnap.edges.filter(
    (e, i) => e.style !== initialSnap.edges[i].style,
  );
  assert.ok(
    changedEdgesAfterAlice.length >= 4,
    `Expected >=4 edges connected to Alice to update live, got ${changedEdgesAfterAlice.length}`,
  );
  assert.ok(
    midDragSnap.nodes.some((n) => n.label.includes('Alice Chen') && n.dragging),
    'Alice should show active dragging state during pointer hold',
  );

  // 2) Drag Acme Labs smoothly to a new position
  const acmeBefore = afterAliceSnap.nodes.find((n) => n.label.includes('Acme Labs'));
  assert.ok(acmeBefore, 'Expected Acme Labs node');
  const acmeTarget = clampTarget(
    acmeBefore.cx < stageCenterX ? acmeBefore.cx + 230 : acmeBefore.cx - 230,
    acmeBefore.cy < stageCenterY ? acmeBefore.cy + 120 : acmeBefore.cy - 120,
    afterAliceSnap.stageRect,
  );

  await smoothMouseMove(aliceTarget.x, aliceTarget.y, acmeBefore.cx, acmeBefore.cy, 24, 18);
  await sleep(160);
  xdo(['mousedown', '1']);
  await sleep(120);
  await smoothMouseMove(acmeBefore.cx, acmeBefore.cy, acmeTarget.x, acmeTarget.y, 38, 22);
  await sleep(180);
  xdo(['mouseup', '1']);
  await sleep(450);

  const afterAcmeSnap = await getCanvasSnapshot(cdp);
  const acmeAfter = afterAcmeSnap.nodes.find((n) => n.label.includes('Acme Labs'));
  const acmeDelta = Math.hypot(acmeAfter.cx - acmeBefore.cx, acmeAfter.cy - acmeBefore.cy);
  assert.ok(acmeDelta > 120, `Acme Labs must move significantly on drag (delta=${acmeDelta})`);
  const changedEdgesAfterAcme = afterAcmeSnap.edges.filter(
    (e, i) => e.style !== afterAliceSnap.edges[i].style,
  );
  assert.ok(
    changedEdgesAfterAcme.length >= 3,
    `Expected >=3 edges connected to Acme Labs to update live, got ${changedEdgesAfterAcme.length}`,
  );

  // 3) Select and drag Apollo Graph slightly, then demonstrate wheel zoom + canvas pan
  const apolloBefore = afterAcmeSnap.nodes.find((n) => n.label.includes('Apollo Graph'));
  assert.ok(apolloBefore, 'Expected Apollo Graph node');
  const apolloTarget = clampTarget(
    apolloBefore.cx + (apolloBefore.cx < stageCenterX ? 140 : -140),
    apolloBefore.cy + (apolloBefore.cy < stageCenterY ? 90 : -90),
    afterAcmeSnap.stageRect,
  );
  await smoothMouseMove(acmeTarget.x, acmeTarget.y, apolloBefore.cx, apolloBefore.cy, 22, 18);
  await sleep(140);
  xdo(['mousedown', '1']);
  await sleep(100);
  await smoothMouseMove(apolloBefore.cx, apolloBefore.cy, apolloTarget.x, apolloTarget.y, 30, 20);
  await sleep(160);
  xdo(['mouseup', '1']);
  await sleep(350);

  // Subtle wheel zoom in & out on open canvas area
  const openX = afterAcmeSnap.stageRect.left + 120;
  const openY = afterAcmeSnap.stageRect.top + 120;
  await smoothMouseMove(apolloTarget.x, apolloTarget.y, openX, openY, 18, 16);
  xdo(['click', '4']);
  await sleep(220);
  xdo(['click', '4']);
  await sleep(300);

  // Click Fit button so the rearranged graph centers cleanly
  const preFitSnap = await getCanvasSnapshot(cdp);
  if (preFitSnap.fitCenter) {
    await smoothMouseMove(openX, openY, preFitSnap.fitCenter.x, preFitSnap.fitCenter.y, 18, 16);
    await sleep(120);
    xdo(['click', '1']);
  }
  await sleep(700);
  await cdp.screenshot(path.join(OUT_DIR, '03-graph-after-drag.png'));
  await sleep(400);

  // Stop ffmpeg cleanly so MP4 finishes with valid moov atom
  ffmpegProc.stdin.write('q');
  const ffmpegCode = await new Promise((resolve) => {
    ffmpegProc.once('exit', (code) => resolve(code));
    setTimeout(() => {
      try {
        ffmpegProc.kill('SIGINT');
      } catch {
        // ignore
      }
    }, 3000);
  });
  if (ffmpegCode !== 0) {
    throw new Error(`ffmpeg exited with code ${ffmpegCode}: ${ffmpegErr.slice(-800)}`);
  }

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        outDir: OUT_DIR,
        aliceDelta: Math.round(aliceDelta),
        bobDelta: Math.round(bobDelta),
        changedEdgesAfterAlice: changedEdgesAfterAlice.length,
        acmeDelta: Math.round(acmeDelta),
        changedEdgesAfterAcme: changedEdgesAfterAcme.length,
        screenshots: [
          path.join(OUT_DIR, '01-graph-initial.png'),
          path.join(OUT_DIR, '02-graph-dragging.png'),
          path.join(OUT_DIR, '03-graph-after-drag.png'),
        ],
        video: videoPath,
      },
      null,
      2,
    ),
  );
} finally {
  if (cdp) {
    try {
      cdp.close();
    } catch {
      // ignore
    }
  }
  if (ffmpegProc && ffmpegProc.exitCode === null) {
    try {
      ffmpegProc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  if (chromeProc && chromeProc.exitCode === null) {
    try {
      chromeProc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  if (xvfbProc && xvfbProc.exitCode === null) {
    try {
      xvfbProc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  server.close();
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}

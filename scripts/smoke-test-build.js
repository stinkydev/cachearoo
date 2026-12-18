// Starts the bundled server from a copy of build/ outside the repository, where
// no node_modules can be found, and checks that it serves HTTP, keeps a key in
// LevelDB and accepts a WebSocket. The tests run the TypeScript source, so this
// is what catches a bundling mistake before it reaches an installer.
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const buildDir = path.join(__dirname, '..', 'build');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPing(base, child, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      if ((await fetch(`${base}/_ping`)).ok) return;
    } catch (e) {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not answer /_ping');
}

function firstWebSocketMessage(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { ws.close(); reject(new Error('no WebSocket message')); }, timeoutMs);
    ws.onmessage = (ev) => { clearTimeout(timer); ws.close(); resolve(ev.data); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket error')); };
  });
}

async function check(base, wsUrl) {
  const value = { smoke: true, at: new Date().toISOString() };
  const put = await fetch(`${base}/_data/smoke/key`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!put.ok) throw new Error(`PUT answered ${put.status}`);

  const get = await fetch(`${base}/_data/smoke/key`);
  if (!get.ok) throw new Error(`GET answered ${get.status}`);
  const got = await get.json();
  if (JSON.stringify(got) !== JSON.stringify(value)) throw new Error(`GET returned ${JSON.stringify(got)}`);

  const admin = await fetch(`${base}/_admin/`);
  if (!admin.ok) throw new Error(`/_admin/ answered ${admin.status}`);

  await firstWebSocketMessage(wsUrl, 5000);
}

async function run() {
  if (!fs.existsSync(path.join(buildDir, 'app', 'app.js'))) throw new Error('No build/app/app.js: run npm run build first');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cachearoo-smoke-'));
  fs.cpSync(buildDir, dir, { recursive: true });
  // a packaging run leaves the installer's config.json in build/
  fs.rmSync(path.join(dir, 'config.json'), { force: true });
  if (fs.existsSync(path.join(dir, 'node_modules'))) throw new Error('build/ has a node_modules folder');

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let output = '';
  const child = spawn(process.execPath, [path.join('app', 'app.js')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      PORT: String(port),
      CACHEAROO_BUCKET_DIR: path.join(dir, 'buckets'),
      CACHEAROO_LOG_PATH: path.join(dir, 'logs'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });

  try {
    await waitForPing(base, child, 20000);
    await check(base, `ws://127.0.0.1:${port}/?id=smoke-test`);
    console.log(`Smoke test passed: the bundled server ran from ${dir} without node_modules`);
  } catch (err) {
    console.error(output);
    throw err;
  } finally {
    child.kill();
    await new Promise(r => (child.exitCode !== null ? r() : child.once('exit', r)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(`Smoke test failed: ${err.message || err}`);
  process.exit(1);
});

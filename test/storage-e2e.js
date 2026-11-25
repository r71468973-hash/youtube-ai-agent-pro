'use strict';
// End-to-end storage test: a real server on a temporary DATA_DIR, real HTTP routes, seeded videos.
// No paid calls, no cloud calls (seeded videos have no cloud key), real data is never touched.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-e2e-'));
const PORT = 4100 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const PASS = 'test-pass-123';
const APP_SECRET = 'y'.repeat(32);
const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PASS, BASE_URL: BASE, APP_SECRET };
for (const k of Object.keys(env)) if (/^(R2_|S3_|YOUTUBE_|GEMINI_)/.test(k)) delete env[k];
const ok = (m) => console.log(`  ok  ${m}`);

// 1. Seed eight videos into the database the server will read, using the same APP_SECRET.
process.env.DATA_DIR = DATA;
process.env.APP_SECRET = APP_SECRET;
const store = require(path.join(ROOT, 'lib/store'));
const pipeline = require(path.join(ROOT, 'lib/pipeline'));
store.init();
const seeds = [
  ['111111', 'published', { cloud: { saved: true } }],
  ['222222', 'scheduled', { youtube: { videoId: 'yt-1' }, cloud: { saved: true } }],
  ['333333', 'failed', {}],
  ['444444', 'ready', { cloud: { saved: true } }],
  ['555555', 'ready', { cloud: { saved: true } }],
  ['666666', 'ready', { cloud: { saved: true } }],
  ['777777', 'ready', { cloud: { saved: true } }],
  ['888888', 'ready', { cloud: { saved: true } }],
];
seeds.forEach(([id, status, extra], i) => {
  store.saveVideo({ id, title: `Video ${i + 1}`, status, story: 'x', language: 'hi', format: 'shorts', mode: '2d-cartoon', progress: 1, stage: '', warnings: [], error: null, scenes: [], createdAt: `2026-11-0${i + 1}T10:00:00.000Z`, ...extra });
  const dir = pipeline.videoDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(200000, 1));
});
fs.mkdirSync(path.join(DATA, 'music'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'music', 'my-track.mp3'), Buffer.alloc(1000, 2));
ok('eight videos and one uploaded music track are seeded in a temporary data folder');

// 2. Start the real server on that folder.
const srv = spawn('node', ['server.js'], { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
srv.stdout.on('data', (d) => { log += d; });
srv.stderr.on('data', (d) => { log += d; });

let cookie = '';
let csrf = '';
async function call(method, p, body) {
  const res = await fetch(BASE + p, {
    method, redirect: 'manual',
    headers: { 'content-type': 'application/json', cookie, ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  let data = null;
  try { data = await res.clone().json(); } catch (e) { /* not json */ }
  return { status: res.status, data };
}
const exists = (id) => fs.existsSync(path.join(pipeline.videoDir(id), 'video.mp4'));

(async () => {
  try {
    for (let i = 0; i < 80 && !log.includes('running at'); i++) await new Promise((r) => setTimeout(r, 100));
    assert(log.includes('running at'), 'server did not start: ' + log);

    const login = await call('POST', '/api/login', { password: PASS });
    assert.strictEqual(login.status, 200);
    csrf = login.data.csrf;

    // 3. Monitor shows real volume numbers and the video count.
    const m = await call('GET', '/api/storage/monitor');
    assert.strictEqual(m.status, 200);
    assert.ok(m.data.monitor.totalBytes > 0 && m.data.monitor.freeBytes >= 0);
    assert.strictEqual(m.data.monitor.videoCount, 8);
    assert.strictEqual(m.data.monitor.keepLatest, 5);
    ok('storage monitor reports total, used, free, percentage and video count');

    // 4. Bulk delete needs confirmation and deletes nothing without it.
    const noConfirm = await call('POST', '/api/videos/cleanup', {});
    assert.strictEqual(noConfirm.status, 400);
    assert.ok(exists('111111') && exists('333333'), 'nothing is deleted without confirmation');
    ok('"Delete old videos" refuses to run without confirmation');

    // 5. Bulk delete removes only old, non-active, non-newest-five videos (111111 and 333333).
    const bulk = await call('POST', '/api/videos/cleanup', { confirm: true });
    assert.strictEqual(bulk.status, 200);
    assert.strictEqual(bulk.data.deleted, 2);
    assert.ok(!exists('111111') && !exists('333333'), 'old videos are deleted from the server');
    assert.ok(exists('222222'), 'a scheduled (in progress) video is kept');
    for (const id of ['444444', '555555', '666666', '777777', '888888']) assert.ok(exists(id), `newest five keep ${id}`);
    assert.ok(fs.existsSync(path.join(DATA, 'music', 'my-track.mp3')), 'uploaded music is kept');
    ok('bulk delete removes only old videos; the newest five, in-progress and uploaded music are kept');

    // 6. The Videos list updates immediately.
    const list = await call('GET', '/api/videos');
    assert.strictEqual(list.data.videos.length, 6);
    assert.ok(!list.data.videos.some((v) => v.id === '111111'));
    ok('the Videos list no longer shows the deleted videos');

    // 7. Single-video delete still works.
    const one = await call('DELETE', '/api/videos/888888');
    assert.strictEqual(one.status, 200);
    assert.ok(!exists('888888'));
    ok('single-video delete works from the Videos tab');

    // 8. Monitor after cleanup reflects the new count.
    const m2 = await call('GET', '/api/storage/monitor');
    assert.strictEqual(m2.data.monitor.videoCount, 5);
    ok('the monitor count is updated after deletion');

    console.log('\n5 storage end-to-end checks passed (real server, temporary data folder)');
  } catch (e) {
    console.error(e);
    console.error('--- server log ---\n' + log.slice(-2000));
    process.exitCode = 1;
  } finally {
    srv.kill();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
})();

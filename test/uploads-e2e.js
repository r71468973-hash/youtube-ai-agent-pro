'use strict';
// End-to-end upload test: a real server on a temporary DATA_DIR, real HTTP routes, a real generated clip
// converted by ffmpeg. No paid calls and no cloud calls. Real data is never touched.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-e2e-'));
const PORT = 4200 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const PASS = 'upload-pass-123';
const APP_SECRET = 'u'.repeat(32);
const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PASS, BASE_URL: BASE, APP_SECRET };
for (const k of Object.keys(env)) if (/^(R2_|S3_|YOUTUBE_|GEMINI_)/.test(k)) delete env[k];
const ok = (m) => console.log(`  ok  ${m}`);

// 1. A real test clip (2 s, 9:16, H.264 + AAC in an MKV file, so the server copies it without re-encoding).
const clip = path.join(DATA, 'source.mkv');
const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=540x960:rate=25', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip]);
assert.strictEqual(made.status, 0, 'test clip could not be created');
const bytes = fs.readFileSync(clip);

// 2. Seed six older generated videos, so the bulk "delete old" has something to remove.
process.env.DATA_DIR = DATA;
process.env.APP_SECRET = APP_SECRET;
const store = require(path.join(ROOT, 'lib/store'));
const pipeline = require(path.join(ROOT, 'lib/pipeline'));
store.init();
for (let i = 1; i <= 6; i++) {
  const id = `c0ffee0000${i}0`.slice(0, 12).padEnd(12, '0');
  store.saveVideo({ id, title: `Old generated ${i}`, status: 'published', story: 'x', language: 'hi', format: 'shorts', mode: '2d-cartoon', progress: 1, stage: '', warnings: [], error: null, scenes: [], createdAt: `2026-01-0${i}T10:00:00.000Z`, cloud: { saved: true } });
  fs.mkdirSync(pipeline.videoDir(id), { recursive: true });
  fs.writeFileSync(path.join(pipeline.videoDir(id), 'video.mp4'), Buffer.alloc(100000, 1));
}
const seededIds = store.listVideos().map((v) => v.id);
ok('six older generated videos are seeded');

const srv = spawn('node', ['server.js'], { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
srv.stdout.on('data', (d) => { log += d; });
srv.stderr.on('data', (d) => { log += d; });

let cookie = '';
let csrf = '';
async function call(method, p, body, extraHeaders = {}) {
  const isRaw = body instanceof Uint8Array;
  const res = await fetch(BASE + p, {
    method, redirect: 'manual',
    headers: { ...(isRaw ? {} : { 'content-type': 'application/json' }), cookie, ...(csrf ? { 'x-csrf-token': csrf } : {}), ...extraHeaders },
    body: body === undefined ? undefined : (isRaw ? body : JSON.stringify(body)),
  });
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  let data = null;
  try { data = await res.clone().json(); } catch (e) { /* not json */ }
  return { status: res.status, data, headers: res.headers };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    for (let i = 0; i < 80 && !log.includes('running at'); i++) await sleep(100);
    assert(log.includes('running at'), 'server did not start: ' + log);
    const login = await call('POST', '/api/login', { password: PASS });
    assert.strictEqual(login.status, 200);
    csrf = login.data.csrf;

    // 3. Start an upload. A refused type and an oversized file are refused with clear messages.
    const badType = await call('POST', '/api/uploads', { name: 'evil.exe', size: 100 });
    assert.strictEqual(badType.status, 400);
    const init = await call('POST', '/api/uploads', { name: 'my-clip.mkv', size: bytes.length });
    assert.strictEqual(init.status, 200);
    const uid = init.data.uid;
    ok('an unsupported file type is refused; a supported one starts an upload');

    // 4. Send the file in 256 KB chunks. An out-of-order chunk is refused and the server says where to resume.
    const CH = 8 * 1024; // small chunks: the test clip is about 36 KB
    const outOfOrder = await call('PUT', `/api/uploads/${uid}/chunk?offset=${CH}`, bytes.subarray(CH, 2 * CH), { 'content-type': 'application/octet-stream' });
    assert.strictEqual(outOfOrder.status, 409, JSON.stringify(outOfOrder.data));
    assert.strictEqual(outOfOrder.data.received, 0);
    // A chunk sent twice (after a dropped connection) is safe: the second send is refused, nothing is written twice.
    await call('PUT', `/api/uploads/${uid}/chunk?offset=0`, bytes.subarray(0, CH), { 'content-type': 'application/octet-stream' });
    const again = await call('PUT', `/api/uploads/${uid}/chunk?offset=0`, bytes.subarray(0, CH), { 'content-type': 'application/octet-stream' });
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.data.received, CH);
    for (let off = CH; off < bytes.length; off += CH) {
      const part = bytes.subarray(off, Math.min(off + CH, bytes.length));
      const r = await call('PUT', `/api/uploads/${uid}/chunk?offset=${off}`, part, { 'content-type': 'application/octet-stream' });
      assert.strictEqual(r.status, 200, `chunk at ${off} failed: ${r.status}`);
    }
    const st = await call('GET', `/api/uploads/${uid}`);
    assert.strictEqual(st.data.received, bytes.length);
    ok('chunks upload in order; a dropped chunk resumes from the server position and is never written twice');

    // 5. Complete the upload. The video appears as 'processing' straight away, then becomes ready.
    const done = await call('POST', `/api/uploads/${uid}/complete`, { title: 'My first upload' });
    assert.strictEqual(done.status, 202);
    const newId = done.data.video.id;
    assert.strictEqual(done.data.video.status, 'processing');
    let video = null;
    for (let i = 0; i < 300 && (!video || video.status === 'processing'); i++) {
      await sleep(300);
      video = (await call('GET', '/api/videos')).data.videos.find((v) => v.id === newId);
    }
    assert.ok(video, 'upload appears in the Videos list');
    assert.strictEqual(video.status, 'uploaded', `processing ended as ${video.status}: ${video.error || ''}`);
    assert.strictEqual(video.source, 'upload');
    assert.strictEqual(video.title, 'My first upload');
    assert.strictEqual(video.file.container, 'matroska');
    assert.strictEqual(video.file.videoCodec, 'h264');
    assert.strictEqual(video.file.width, 540);
    assert.strictEqual(video.file.height, 960);
    assert.strictEqual(video.format, 'shorts');
    assert.ok(video.duration >= 1 && video.duration <= 3);
    assert.ok(video.sizeBytes > 0);
    ok(`upload converted and listed: ${video.file.originalExt.toUpperCase()} ${video.file.width}x${video.file.height}, ${video.duration} s, ${video.sizeBytes} bytes played`);

    // 6. Playback and download from the stored MP4, with range support for seeking.
    const full = await call('GET', `/api/videos/${newId}/file`);
    assert.strictEqual(full.status, 200);
    assert.ok(/video\/mp4/.test(full.headers.get('content-type') || ''));
    const ranged = await call('GET', `/api/videos/${newId}/file`, undefined, { range: 'bytes=0-999' });
    assert.strictEqual(ranged.status, 206);
    const dl = await call('GET', `/api/videos/${newId}/file?download=1`);
    assert.ok(/attachment/.test(dl.headers.get('content-disposition') || ''), 'download is an attachment');
    ok('the uploaded video plays (with range support) and downloads');

    // 6b. An upload cannot be sent to YouTube from the approval route, and the owner stats count it.
    const approve = await call('POST', `/api/videos/${newId}/approve`, { confirm: true });
    assert.strictEqual(approve.status, 409, 'uploads cannot be approved for YouTube from here');
    const stats = await call('GET', '/api/admin/stats');
    assert.strictEqual(stats.status, 200);
    assert.strictEqual(stats.data.uploadedVideos, 1);
    assert.strictEqual(stats.data.generatedTotal, 6);
    assert.strictEqual(stats.data.accounts, 1);
    ok('uploads are blocked from the YouTube approval route; owner statistics count generated and uploaded videos');

    // 7. Bulk "delete old videos" removes only the old generated videos. The upload is kept.
    const refused = await call('POST', '/api/videos/cleanup', {});
    assert.strictEqual(refused.status, 400);
    const bulk = await call('POST', '/api/videos/cleanup', { confirm: true });
    assert.strictEqual(bulk.status, 200);
    assert.strictEqual(bulk.data.deleted, 2, `expected the 2 oldest generated videos, got ${bulk.data.deleted}`);
    const after = (await call('GET', '/api/videos')).data.videos.map((v) => v.id);
    assert.ok(after.includes(newId), 'the uploaded video is kept by bulk cleanup');
    for (const id of seededIds.slice(-2)) assert.ok(!after.includes(id), 'the two oldest generated videos were removed');
    ok('bulk cleanup never removes an uploaded video');

    // 8. The owner can delete an upload from the Videos tab (the UI asks for confirmation first).
    const del = await call('DELETE', `/api/videos/${newId}`);
    assert.strictEqual(del.status, 200);
    assert.strictEqual((await call('GET', `/api/videos/${newId}/file`)).status, 404);
    ok('an uploaded video can be deleted by its owner');

    console.log('\n9 upload end-to-end checks passed (real server, real ffmpeg conversion, temporary data folder)');
  } catch (e) {
    console.error(e);
    console.error('--- server log ---\n' + log.slice(-3000));
    process.exitCode = 1;
  } finally {
    srv.kill();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
})();

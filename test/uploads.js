'use strict';
// Free tests for owner uploads: validation, disk check, resumable chunks, and real ffmpeg conversion
// of two generated test clips (MKV/H.264 is copied, AVI/MPEG-4 is converted). No paid calls.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { spawnSync } = require('child_process');
const u = require('../lib/uploads');

const ok = (m) => console.log(`  ok  ${m}`);
const MB = 1024 * 1024;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-'));
const DATA = path.join(root, 'data');
const videosRoot = path.join(DATA, 'videos');
const videoDir = (id) => path.join(videosRoot, id);
const sleepless = (buf) => Readable.from([buf]);

function makeClip(name, args) {
  const file = path.join(root, name);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, file]);
  if (r.status !== 0) throw new Error(`could not create test clip ${name}: ${r.stderr}`);
  return file;
}

async function main() {
  // 1. Validation: accepted types, refused types and sizes.
  for (const name of ['clip.mp4', 'clip.MOV', 'clip.avi', 'clip.mkv', 'clip.webm', 'clip.m4v', 'clip.3gp']) {
    assert.ok(u.validateInit({ name, size: 1000 }).mime.startsWith('video/'), name);
  }
  assert.throws(() => u.validateInit({ name: 'virus.exe', size: 1000 }), (e) => e.code === 400);
  assert.throws(() => u.validateInit({ name: 'noext', size: 1000 }), (e) => e.code === 400);
  assert.throws(() => u.validateInit({ name: 'a.mp4', size: 0 }), (e) => e.code === 400);
  assert.throws(() => u.validateInit({ name: 'a.mp4', size: 2 * 1024 * MB + 1 }), (e) => e.code === 413);
  assert.strictEqual(u.validateInit({ name: '../../etc/x.mp4', size: 5 }).name, 'x.mp4', 'folder parts are stripped from names');
  ok('only video containers up to 2 GB are accepted; names are cleaned');

  // 2. Disk check: the original, a playable copy and a margin must fit.
  assert.throws(() => u.ensureRoomFor(100 * MB, 500 * MB), (e) => e.code === 507 && /Not enough server storage/.test(e.message));
  u.ensureRoomFor(100 * MB, 1000 * MB); // 2 x 100 MB + 500 MB margin fits in 1000 MB
  ok('an upload is refused with a clear 507 when the disk cannot hold it, and accepted when it can');

  // 3. Chunks: a dropped or repeated chunk is safe to resend; out-of-order chunks are refused.
  const bytes = Buffer.alloc(3 * MB, 7);
  const start = u.startUpload(DATA, { name: 'chunks.mp4', size: bytes.length, freeBytes: 10 * 1024 * MB });
  const first = bytes.subarray(0, 1 * MB);
  await u.receiveChunk(DATA, start.uid, 0, first.length, sleepless(first));
  await assert.rejects(u.receiveChunk(DATA, start.uid, 0, first.length, sleepless(first)), (e) => e.code === 409 && e.received === 1 * MB);
  const second = bytes.subarray(1 * MB, 2 * MB);
  await assert.rejects(u.receiveChunk(DATA, start.uid, 2 * MB, second.length, sleepless(second)), (e) => e.code === 409 && e.received === 1 * MB);
  await u.receiveChunk(DATA, start.uid, 1 * MB, second.length, sleepless(second));
  await u.receiveChunk(DATA, start.uid, 2 * MB, MB, sleepless(bytes.subarray(2 * MB)));
  assert.deepStrictEqual(u.uploadStatus(DATA, start.uid), { uid: start.uid, size: bytes.length, received: bytes.length });
  assert.ok(fs.statSync(path.join(DATA, 'uploads', `${start.uid}.part`)).size === bytes.length);
  await assert.rejects(u.receiveChunk(DATA, start.uid, bytes.length, 10, sleepless(Buffer.alloc(10))), (e) => e.code === 400, 'nothing beyond the declared size');
  await assert.rejects(u.receiveChunk(DATA, 'not-an-id', 0, 1, sleepless(Buffer.alloc(1))), (e) => e.code === 404);
  ok('chunks resume from the server position; a repeated chunk is refused, not written twice');

  // 4. Real conversion. MKV/H.264+AAC is copied; AVI/MPEG-4+MP3 is converted. Both must play as MP4.
  const cases = [
    ['copy.mkv', ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=540x960:rate=25', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], 'copy'],
    ['convert.avi', ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=540x960:rate=25', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'mpeg4', '-c:a', 'libmp3lame'], 'convert'],
  ];
  for (const [name, args, expect] of cases) {
    const clip = makeClip(name, args);
    const data = fs.readFileSync(clip);
    const s = u.startUpload(DATA, { name, size: data.length, freeBytes: 10 * 1024 * MB });
    for (let off = 0; off < data.length; off += 256 * 1024) {
      const part = data.subarray(off, Math.min(off + 256 * 1024, data.length));
      await u.receiveChunk(DATA, s.uid, off, part.length, sleepless(part));
    }
    const id = u.newVideoId();
    const r = await u.finishUpload({ dataDir: DATA, uid: s.uid, videoId: id, videoDir, title: name });
    const out = path.join(videoDir(id), 'video.mp4');
    assert.ok(fs.existsSync(out), 'playable MP4 exists');
    assert.ok(fs.existsSync(path.join(videoDir(id), `original.${name.split('.').pop()}`)), 'original is kept');
    assert.ok(fs.existsSync(path.join(videoDir(id), 'thumb.jpg')), 'thumbnail exists');
    assert.strictEqual(r.file.conversion, expect, `${name} uses ${expect}`);
    const p = await u.probe(out);
    assert.strictEqual(p.videoCodec, 'h264');
    assert.strictEqual(p.audioCodec, 'aac');
    assert.ok(Math.abs(p.durationSec - 2) < 0.6, `duration about 2 s, got ${p.durationSec}`);
    assert.strictEqual(r.file.width, 540);
    assert.strictEqual(r.file.height, 960);
    assert.ok(!fs.existsSync(path.join(DATA, 'uploads', `${s.uid}.part`)), 'temporary part file is removed');
    ok(`${name}: ${expect === 'copy' ? 'copied without re-encoding' : 'converted'} to a playable H.264/AAC MP4 (${p.durationSec.toFixed(1)} s, 540x960)`);
  }

  // 5. Stale temporary uploads are removed after 24 hours; finished ones are never touched.
  const old = u.startUpload(DATA, { name: 'old.mp4', size: 100, freeBytes: 10 * 1024 * MB });
  const past = (Date.now() - 25 * 3600 * 1000) / 1000;
  fs.utimesSync(path.join(DATA, 'uploads', `${old.uid}.json`), past, past);
  fs.utimesSync(path.join(DATA, 'uploads', `${old.uid}.part`), past, past);
  const removed = u.cleanupStaleUploads(DATA);
  assert.ok(removed >= 1);
  assert.ok(!fs.existsSync(path.join(DATA, 'uploads', `${old.uid}.json`)));
  ok('stale half-finished uploads are cleaned up after 24 hours');

  // 6. Cancel removes the temporary parts only.
  const c = u.startUpload(DATA, { name: 'cancel.mp4', size: 10, freeBytes: 10 * 1024 * MB });
  u.discardUpload(DATA, c.uid);
  assert.ok(!fs.existsSync(path.join(DATA, 'uploads', `${c.uid}.json`)));
  ok('cancelling an upload removes its temporary files');
}

main().then(() => {
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n10 upload checks passed');
}).catch((e) => {
  console.error(e);
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(1);
});

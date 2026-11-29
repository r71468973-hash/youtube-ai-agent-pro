'use strict';
// Free checks for the read-only storage report. Uses a temporary folder and fake disk readings only.
// Checks that the report is correct, shows no titles or paths, and that the call changes nothing on disk.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const report = require('../lib/storage-report');

const ok = (m) => console.log(`  ok  ${m}`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-'));
const videosDir = path.join(root, 'videos');
fs.mkdirSync(videosDir, { recursive: true });

const BLOCKS = 1000000;
const usageFn = () => ({ totalBytes: BLOCKS * 4096, freeBytes: 150000 * 4096, usedBytes: (BLOCKS - 150000) * 4096, usedPct: 85 });

const cloud = { cloud: { saved: true } };
const videos = [
  { id: 'aa0001', title: 'SECRET TITLE one', status: 'published', createdAt: '2026-11-01T00:00:00Z', ...cloud },
  { id: 'aa0002', title: 'SECRET TITLE two', status: 'failed', createdAt: '2026-11-02T00:00:00Z' },
  { id: 'aa0003', title: 'SECRET TITLE three', status: 'published', createdAt: '2026-11-03T00:00:00Z', ...cloud },
  { id: 'aa0004', title: 'SECRET TITLE four', status: 'published', createdAt: '2026-11-04T00:00:00Z', ...cloud },
  { id: 'aa0005', title: 'SECRET TITLE five', status: 'published', createdAt: '2026-11-05T00:00:00Z', ...cloud },
  { id: 'aa0006', title: 'SECRET TITLE six', status: 'published', createdAt: '2026-11-06T00:00:00Z', ...cloud },
  { id: 'aa0007', title: 'SECRET TITLE seven', status: 'generating', createdAt: '2026-11-07T00:00:00Z' },
  { id: 'ff0001', title: 'SECRET UPLOAD', status: 'uploaded', source: 'upload', createdAt: '2026-10-01T00:00:00Z', ...cloud },
];

// Files on disk: two videos with a work folder, one orphan folder, and a file with a secret-looking name.
const write = (rel, size) => { const p = path.join(videosDir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size, 7)); };
write('aa0001/video.mp4', 1000);
write('aa0001/work/line.wav', 300);
write('aa0006/video.mp4', 2000);
write('cc0009/video.mp4', 500); // orphan: no database record
write('ff0001/original.mp4', 400);
fs.writeFileSync(path.join(root, 'secret.env'), 'APP_SECRET=do-not-leak');

// Snapshot of every file (path, size, mtime) before the call.
const snapshot = () => {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const s = fs.statSync(p); out.push(`${p}|${s.size}|${s.mtimeMs}`); } } };
  walk(root);
  return out.sort().join('\n');
};
const before = snapshot();

const r = report.build({ videosDir, videos, usageFn });

// 1. Shape and volume numbers.
assert.strictEqual(r.volume.usedPct, 85);
assert.strictEqual(r.volume.level, 'warning');
assert.match(r.volume.alert, /Warning/);
assert.strictEqual(r.thresholds.keepLatest, 5);
assert.strictEqual(r.videos.count, 8);
ok('report has volume usage, level, thresholds and the video count');

// 2. Per-video sizes, work folders and flags.
const row = (id) => r.videos.rows.find((x) => x.id === id);
assert.strictEqual(row('aa0001').bytes, 1300);
assert.strictEqual(row('aa0001').temporaryBytes, 300);
assert.strictEqual(row('aa0002').localCopy, false);
assert.strictEqual(row('aa0002').bytes, 0);
assert.strictEqual(row('ff0001').source, 'upload');
assert.strictEqual(row('ff0001').autoCleanable, false);
assert.strictEqual(row('aa0007').protected, true, 'the newest five are protected');
ok('per-video sizes, temporary sizes and protection flags are right; uploads are never cleanable');

// 3. Orphans and cleanup counts.
assert.ok(r.orphans.ids.includes('cc0009'));
assert.strictEqual(r.orphans.count, 1);
assert.ok(r.orphans.bytes >= 500);
assert.strictEqual(r.cleanup.autoEligible, require('../lib/storage-guard').autoCandidates(videos).length, 'auto-cleanup count matches the guard');
ok('orphan folders are listed by id and size');

// 4. Nothing sensitive: no titles, no absolute paths, no env values, no secret file names.
const text = JSON.stringify(r);
assert.ok(!/SECRET/.test(text), 'no titles');
assert.ok(!text.includes(root), 'no absolute paths');
assert.ok(!/do-not-leak|APP_SECRET|secret\.env/.test(text), 'no secrets or secret file names');
ok('no titles, file contents, absolute paths or secrets appear in the report');

// 5. The call changes nothing on disk.
assert.strictEqual(snapshot(), before, 'files, sizes and times are unchanged after the report');
assert.ok(fs.existsSync(path.join(videosDir, 'cc0009')), 'orphan folder is still there');
ok('building the report deletes, writes and moves nothing');

fs.rmSync(root, { recursive: true, force: true });
console.log('\n5 storage report checks passed');

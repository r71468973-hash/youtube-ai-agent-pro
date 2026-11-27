'use strict';
// Free tests for server storage cleanup. Uses temporary folders and fake disk readings only:
// no real data, no network, no paid calls.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const g = require('../lib/storage-guard');

const ok = (m) => console.log(`  ok  ${m}`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-'));
const videosDir = path.join(root, 'videos');
const musicDir = path.join(root, 'music');
fs.mkdirSync(videosDir, { recursive: true });
fs.mkdirSync(musicDir, { recursive: true });

// A fake 4 GB volume: 1,000,000 blocks of 4096 bytes. `freeBlocks` is what is still available.
const BLOCKS = 1000000;
const fakeStatfs = (freeBlocks) => () => ({ bsize: 4096, blocks: BLOCKS, bavail: freeBlocks });
const usageWithFree = (freeBlocks) => (d) => g.usage(d, fakeStatfs(freeBlocks));

// 1. Usage numbers and warning levels.
{
  const u = usageWithFree(100000)(videosDir);
  assert.strictEqual(u.totalBytes, 4096000000);
  assert.strictEqual(u.freeBytes, 409600000);
  assert.strictEqual(u.usedPct, 90);
  assert.strictEqual(g.levelFor(69.9), 'ok');
  assert.strictEqual(g.levelFor(70), 'notice');
  assert.strictEqual(g.levelFor(79.9), 'notice');
  assert.strictEqual(g.levelFor(80), 'warning');
  assert.strictEqual(g.levelFor(89.9), 'warning');
  assert.strictEqual(g.levelFor(90), 'critical');
  ok('usage is read from the volume; 80% is a warning, 90% is critical');
}

// Videos for the rules. createdAt rises with the number, so aa01 is the oldest and aa08 the newest.
const mk = (n, status, extra = {}) => ({ id: `aa0${n}`, createdAt: `2026-11-0${n}T10:00:00.000Z`, status, ...extra });
const cloud = { cloud: { saved: true } };
const videos = [
  mk(1, 'published', cloud),                                   // old, cloud copy: auto-removable
  mk(2, 'failed'),                                             // old, server only: never auto-removed
  mk(3, 'ready', cloud),                                       // old, ready (not reviewed): never auto-removed
  mk(4, 'rejected', { youtube: { videoId: 'x' } }),            // newest five: protected
  mk(5, 'uploaded', cloud),                                    // newest five: protected
  mk(6, 'generating', cloud),                                  // in progress: never
  mk(7, 'scheduled', { youtube: { videoId: 'y' }, cloud: { saved: true } }), // scheduled: never
  mk(8, 'ready', cloud),                                       // newest five: protected
];

// 2. The newest five are always protected.
{
  const keep = g.protectedIds(videos);
  assert.strictEqual(keep.size, 5);
  for (const id of ['aa04', 'aa05', 'aa06', 'aa07', 'aa08']) assert.ok(keep.has(id), `${id} should be protected`);
  ok('the newest 5 videos are protected, whatever their status');
}

// 3. Automatic cleanup: only old videos with another copy; never active, never server-only, never unreviewed ready.
{
  const ids = g.autoCandidates(videos).map((v) => v.id);
  assert.deepStrictEqual(ids, ['aa01']);
  ok('automatic cleanup removes only old videos with a cloud or YouTube copy');
}

// 4. Manual "delete old" may include ready videos, but never active or protected ones.
{
  const ids = g.manualCandidates(videos).map((v) => v.id).sort();
  assert.deepStrictEqual(ids, ['aa01', 'aa02', 'aa03']);
  ok('manual cleanup includes old videos (even unreviewed ones), never active or the newest five');
}

// 5. Removing a local copy is path-safe and leaves other folders and uploaded music alone.
{
  const vid = path.join(videosDir, 'aa01');
  fs.mkdirSync(vid, { recursive: true });
  fs.writeFileSync(path.join(vid, 'video.mp4'), Buffer.alloc(3000, 1));
  const other = path.join(videosDir, 'bb02');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'video.mp4'), Buffer.alloc(10, 1));
  const track = path.join(musicDir, 'my-track.mp3');
  fs.writeFileSync(track, Buffer.alloc(500, 2));

  assert.throws(() => g.removeLocalCopy(videosDir, '../music'), (e) => e.code === 'bad_id');
  assert.throws(() => g.removeLocalCopy(videosDir, '..'), (e) => e.code === 'bad_id');
  assert.throws(() => g.removeLocalCopy(videosDir, 'zz/../../x'), (e) => e.code === 'bad_id');
  assert.strictEqual(g.removeLocalCopy(videosDir, 'aa01'), 3000);
  assert.ok(!fs.existsSync(vid), 'the video folder is removed');
  assert.ok(fs.existsSync(path.join(other, 'video.mp4')), 'other video folders are untouched');
  assert.ok(fs.existsSync(track), 'user-uploaded music is never touched');
  assert.strictEqual(g.removeLocalCopy(videosDir, 'aa01'), 0, 'removing twice is harmless');
  ok('local removal accepts only video ids; other videos and uploaded music stay');
}

// 6. Automatic cleanup stops as soon as usage drops below 80%, and records each removal.
{
  let freeBlocks = 150000; // 85% used
  const usageFn = (d) => usageWithFree(freeBlocks)(d);
  const many = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => mk(n, 'published', cloud));
  const r = g.autoClean({
    videosDir, videos: many, usageFn,
    removeLocal: (v) => { freeBlocks += 100000; v.localRemoved = true; return 0; }, // one removal frees 10%
  });
  assert.deepStrictEqual(r.removed, ['aa01'], 'one removal brings usage below 80%');
  assert.ok(r.usedPctAfter < 80);
  ok('automatic cleanup stops once usage drops below 80%');
}

// 7. Automatic cleanup never removes the newest five, even when the disk stays full.
{
  const usageFn = usageWithFree(100000); // stays at 90%
  const many = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => mk(n, 'published', cloud));
  const r = g.autoClean({ videosDir, videos: many, usageFn, removeLocal: () => 0 });
  assert.deepStrictEqual(r.removed, ['aa01', 'aa02', 'aa03']);
  for (const id of ['aa04', 'aa05', 'aa06', 'aa07', 'aa08']) assert.ok(!r.removed.includes(id));
  ok('with the disk still full, only old safe videos go; the newest five stay');
}

// 8. The job check: clean up at 80%, then refuse with a clear 507 when there is still not enough room.
{
  const removedIds = [];
  assert.throws(() => g.ensureRoomForJob({
    videosDir, videos, usageFn: usageWithFree(20000), // about 82 MB free, 98% used
    removeLocal: (v) => { removedIds.push(v.id); return 0; },
  }), (e) => e.code === 507 && /storage is (critically )?full/.test(e.message) && /Videos tab/.test(e.message));
  assert.deepStrictEqual(removedIds, ['aa01'], 'cleanup ran before the refusal');
  ok('a new video is refused with a clear 507 message after cleanup, when space is still short');
}
{
  const r = g.ensureRoomForJob({ videosDir, videos, usageFn: usageWithFree(300000), removeLocal: () => 0 }); // 30% free
  assert.strictEqual(r.cleaned.removed.length, 0, 'no cleanup below 80%');
  assert.ok(r.freeMb >= g.JOB_MIN_FREE_MB);
  ok('a new video is allowed when there is enough free space, and no cleanup runs below 80%');
}
{
  const onlyServer = [1, 2, 3, 4, 5, 6].map((n) => mk(n, 'failed'));
  assert.throws(() => g.ensureRoomForJob({ videosDir, videos: onlyServer, usageFn: usageWithFree(20000), removeLocal: () => 0 }),
    (e) => e.code === 507 && /exist only on this server/.test(e.message));
  ok('the refusal explains when old videos exist only on the server');
}

// 9. Monitor summary.
{
  const m = g.monitor({ videosDir, videos, usageFn: usageWithFree(150000) });
  assert.strictEqual(m.usedPct, 85);
  assert.strictEqual(m.level, 'warning');
  assert.strictEqual(m.keepLatest, 5);
  assert.strictEqual(m.autoEligible, 1);
  assert.strictEqual(m.serverOnlyOld, 1);
  assert.strictEqual(m.manualEligible, 3);
  ok('the monitor reports usage, level and what cleanup could remove');
}

// 10. Uploaded videos are the owner's own files: no cleanup rule may remove them.
{
  const up = { id: 'ff0001', title: 'My upload', status: 'uploaded', source: 'upload', createdAt: '2026-01-01T10:00:00.000Z', cloud: { saved: true } };
  const others = [2, 3, 4, 5, 6, 7].map((n) => mk(n, 'published', cloud));
  const all = [up, ...others];
  assert.ok(!g.autoCandidates(all).some((v) => v.id === 'ff0001'));
  assert.ok(!g.manualCandidates(all).some((v) => v.id === 'ff0001'));
  assert.ok(!g.serverOnlyOld(all).some((v) => v.id === 'ff0001'));
  ok('uploaded videos are never candidates for any cleanup');
}

// 11. Alerts at 70, 80 and 90 percent; generation is refused at 90% even when some space is left.
{
  assert.strictEqual(g.alertFor(65), null);
  assert.match(g.alertFor(70), /Notice/);
  assert.match(g.alertFor(85), /Warning/);
  assert.match(g.alertFor(93), /Critical/);
  const refused = (() => { try { g.ensureRoomForJob({ videosDir, videos: [], usageFn: usageWithFree(40000), removeLocal: () => 0 }); return null; } catch (e) { return e; } })();
  assert.ok(refused && refused.code === 507 && /critically full/.test(refused.message), 'critical storage refuses new generation');
  ok('alerts appear at 70%, 80% and 90%; new generation is refused when critically full');
}

// 12. Temporary files: removed for finished videos; kept for active ones; saved files and orphans are never deleted.
{
  const dir = (id) => path.join(videosDir, id);
  const finished = 'cc0001';
  const running = 'cc0002';
  const orphan = 'cc0003';
  for (const id of [finished, running, orphan]) fs.mkdirSync(path.join(dir(id), 'work'), { recursive: true });
  fs.writeFileSync(path.join(dir(finished), 'work', 'line_1.wav'), Buffer.alloc(1000, 1));
  fs.writeFileSync(path.join(dir(finished), 'video.mp4'), Buffer.alloc(500, 1));
  fs.writeFileSync(path.join(dir(finished), 'render.tmp.mp4'), Buffer.alloc(700, 1));
  fs.writeFileSync(path.join(dir(running), 'work', 'live.wav'), Buffer.alloc(300, 1));
  fs.writeFileSync(path.join(dir(orphan), 'video.mp4'), Buffer.alloc(900, 1));
  const vids = [
    { id: finished, status: 'published', createdAt: '2026-11-01T00:00:00Z' },
    { id: running, status: 'generating', createdAt: '2026-11-02T00:00:00Z' },
  ];
  const report = g.orphanReport({ videosDir, videos: vids });
  assert.ok(report.ids.includes(orphan) && !report.ids.includes(finished) && !report.ids.includes(running), "orphans listed; known videos are not");
  const freed = g.cleanTemporary({ videosDir, videos: vids });
  assert.ok(freed >= 1700, 'work folder and temp file freed');
  assert.ok(!fs.existsSync(path.join(dir(finished), 'work')), 'finished video work folder removed');
  assert.ok(!fs.existsSync(path.join(dir(finished), 'render.tmp.mp4')), 'temporary render file removed');
  assert.ok(fs.existsSync(path.join(dir(finished), 'video.mp4')), 'saved video kept');
  assert.ok(fs.existsSync(path.join(dir(running), 'work', 'live.wav')), 'running job files kept');
  assert.ok(fs.existsSync(path.join(dir(orphan), 'video.mp4')), 'orphan video is reported, never deleted');
  ok('temporary files are removed safely; running jobs, saved videos and orphans are never deleted');
}

fs.rmSync(root, { recursive: true, force: true });
console.log('\n12 storage cleanup checks passed');

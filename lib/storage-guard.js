'use strict';
/**
 * Server storage guard: monitoring, automatic cleanup at 80%, and a check before a video is made.
 *
 * What is deleted, and what never is:
 *  - Only per-video folders inside VIDEOS_DIR (generated clips, voice, subtitles, final MP4, thumbnail).
 *  - Never the database, the vault (API keys), settings, music uploads, the admin password or application files.
 *  - The latest KEEP_LATEST videos are always kept, whatever their status.
 *  - Uploaded videos (source 'upload') are never removed by any cleanup.
 *  - A video that is queued, generating, uploading, awaiting approval, approved or scheduled is never deleted.
 *  - Automatic cleanup removes only the LOCAL copy, and only when the video is safe elsewhere (saved to cloud
 *    or published on YouTube). A video that exists only on this server is never removed automatically.
 *  - Manual "Delete old videos" (with confirmation) also removes the cloud copy, as the per-video Delete does.
 */
const fs = require('fs');
const path = require('path');

const MB = 1024 * 1024;
const KEEP_LATEST = 5;
const NOTICE_PCT = 70;
const WARN_PCT = 80;
const CRITICAL_PCT = 90;
const JOB_MIN_FREE_MB = 150; // one video's clips, voice, temporary files and final MP4
const ACTIVE = ['queued', 'generating', 'uploading', 'processing', 'awaiting_approval', 'approved', 'scheduled'];
const AUTO_STATUSES = ['failed', 'rejected', 'published', 'uploaded'];
const ID_RE = /^[a-f0-9]{4,32}$/;

const round1 = (n) => Math.round(n * 10) / 10;

/** Disk usage of the volume that holds dir. statfs is injectable for tests. */
function usage(dir, statfs = fs.statfsSync) {
  const s = statfs(dir);
  const bsize = Number(s.bsize);
  const totalBytes = Number(s.blocks) * bsize;
  const freeBytes = Number(s.bavail) * bsize;
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPct = totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0;
  return { totalBytes, freeBytes, usedBytes, usedPct };
}

/** Alert level: ok below 70%, notice at 70%, warning at 80%, critical at 90%. */
function levelFor(pct) {
  if (pct >= CRITICAL_PCT) return 'critical';
  if (pct >= WARN_PCT) return 'warning';
  if (pct >= NOTICE_PCT) return 'notice';
  return 'ok';
}

/** The alert text for a level, or null when there is nothing to report. */
function alertFor(pct) {
  const level = levelFor(pct);
  if (level === 'critical') return `Critical: storage is ${pct}% full. New video generation is paused until space is freed.`;
  if (level === 'warning') return `Warning: storage is ${pct}% full. Old videos with a cloud or YouTube copy are cleaned up automatically.`;
  if (level === 'notice') return `Notice: storage is ${pct}% full.`;
  return null;
}

/** Size in bytes of a folder tree. Missing folders count as 0. */
function dirBytes(dir) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return 0; }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) total += dirBytes(p);
    else if (ent.isFile()) { try { total += fs.statSync(p).size; } catch (e) { /* removed meanwhile */ } }
  }
  return total;
}

/** The ids of the newest `keep` videos (by creation time), whatever their status. */
function protectedIds(videos, keep = KEEP_LATEST) {
  const newest = [...videos].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return new Set(newest.slice(0, keep).map((v) => v.id));
}

/** A video is safe to remove from this server only when another copy exists. */
function hasOtherCopy(v) {
  return !!((v.cloud && v.cloud.saved) || (v.youtube && v.youtube.videoId));
}

/** Uploaded videos are the owner's own files. They are never removed by any cleanup. */
const isUpload = (v) => v.source === 'upload';

/** Videos that automatic cleanup may remove, oldest first. */
function autoCandidates(videos) {
  const keep = protectedIds(videos);
  return videos
    .filter((v) => !isUpload(v) && AUTO_STATUSES.includes(v.status) && !ACTIVE.includes(v.status) && !keep.has(v.id) && hasOtherCopy(v) && !v.localRemoved)
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

/** Old videos that automatic cleanup will not touch because no other copy exists. */
function serverOnlyOld(videos) {
  const keep = protectedIds(videos);
  return videos.filter((v) => !isUpload(v) && !ACTIVE.includes(v.status) && !keep.has(v.id) && !hasOtherCopy(v) && !v.localRemoved);
}

/** Videos the owner may delete in bulk (confirmed in the UI). Never active ones, never the newest five. */
function manualCandidates(videos) {
  const keep = protectedIds(videos);
  return videos.filter((v) => !isUpload(v) && !ACTIVE.includes(v.status) && !keep.has(v.id));
}

/**
 * Removes the local folder of one video. Refuses anything that is not a plain video id inside videosDir.
 * Returns the number of bytes freed.
 */
function removeLocalCopy(videosDir, id) {
  if (!ID_RE.test(String(id))) throw Object.assign(new Error('Refused: not a video id.'), { code: 'bad_id' });
  const root = path.resolve(videosDir);
  const dir = path.resolve(root, id);
  if (!dir.startsWith(root + path.sep)) throw Object.assign(new Error('Refused: path outside the videos folder.'), { code: 'bad_path' });
  if (!fs.existsSync(dir)) return 0;
  const bytes = dirBytes(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return bytes;
}

/**
 * Removes the oldest safe candidates until disk use is below WARN_PCT (or nothing else can be removed).
 * removeLocal(video) must record the change in the database. Returns what happened.
 */
function autoClean({ videosDir, videos, usageFn, removeLocal }) {
  let u = usageFn(videosDir);
  const result = { removed: [], freedBytes: 0, usedPctBefore: u.usedPct, usedPctAfter: u.usedPct, serverOnly: serverOnlyOld(videos).length };
  if (u.usedPct < WARN_PCT) return result;
  for (const v of autoCandidates(videos)) {
    if (u.usedPct < WARN_PCT) break;
    const freed = removeLocal(v);
    result.removed.push(v.id);
    result.freedBytes += freed;
    u = usageFn(videosDir);
  }
  result.usedPctAfter = u.usedPct;
  return result;
}

function notEnoughRoom(freeMb, neededMb, serverOnly) {
  const hint = serverOnly > 0
    ? ` ${serverOnly} old video(s) exist only on this server, so they were not deleted automatically. Delete them in the Videos tab.`
    : ' Delete old videos in the Videos tab, or increase the volume size in Railway.';
  return Object.assign(new Error(`The server storage is full: ${freeMb} MB free, ${neededMb} MB needed to make a video.${hint}`), { code: 507 });
}

/**
 * Called before a video is queued. Cleans up eligible old videos when the volume is at or above 80%, then
 * refuses the job with a clear 507 message if there is still not enough free space. Throws on refusal.
 */
function ensureRoomForJob({ videosDir, videos, usageFn, removeLocal, minFreeMb = JOB_MIN_FREE_MB }) {
  const cleaned = autoClean({ videosDir, videos, usageFn, removeLocal });
  const u = usageFn(videosDir);
  const freeMb = Math.floor(u.freeBytes / MB);
  if (u.usedPct >= CRITICAL_PCT) {
    const serverOnly = cleaned.serverOnly > 0
      ? ` ${cleaned.serverOnly} old video(s) exist only on this server, so they were not deleted automatically. Delete them in the Videos tab.`
      : ' Delete old videos in the Videos tab, or increase the volume size in Railway.';
    throw Object.assign(new Error(`The server storage is critically full (${u.usedPct}% used, ${freeMb} MB free). New video generation is paused until space is freed.${serverOnly}`), { code: 507 });
  }
  if (freeMb < minFreeMb) throw notEnoughRoom(freeMb, minFreeMb, cleaned.serverOnly);
  return { cleaned, usage: u, freeMb };
}

/**
 * Temporary files that no running job needs: the work folder of each finished or failed video, and any
 * *.tmp file left behind. Never touched: active videos, saved videos (video.mp4, thumb.jpg, original.*),
 * and folders with no database record (reported as orphans, not deleted). Returns bytes freed.
 */
function cleanTemporary({ videosDir, videos }) {
  const byId = new Map(videos.map((v) => [v.id, v]));
  let freed = 0;
  let dirs = [];
  try { dirs = fs.readdirSync(videosDir); } catch (e) { return 0; }
  for (const id of dirs) {
    if (!ID_RE.test(id)) continue;
    const v = byId.get(id);
    if (v && ACTIVE.includes(v.status)) continue;
    const dir = path.join(videosDir, id);
    const work = path.join(dir, 'work');
    if (fs.existsSync(work)) { freed += dirBytes(work); fs.rmSync(work, { recursive: true, force: true }); }
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/\.tmp(\.|$)/.test(f)) { const p = path.join(dir, f); freed += fs.statSync(p).size; fs.rmSync(p, { force: true }); }
      }
    } catch (e) { /* folder removed meanwhile */ }
  }
  return freed;
}

/** Folders in videosDir with no database record: reported so the owner can decide. Never deleted here. */
function orphanReport({ videosDir, videos }) {
  const known = new Set(videos.map((v) => v.id));
  let dirs = [];
  try { dirs = fs.readdirSync(videosDir).filter((d) => ID_RE.test(d) && !known.has(d)); } catch (e) { return { count: 0, bytes: 0, ids: [] }; }
  return { count: dirs.length, bytes: dirs.reduce((a, d) => a + dirBytes(path.join(videosDir, d)), 0), ids: dirs };
}

/** Everything the Videos tab shows about storage, in one read. */
function monitor({ videosDir, videos, usageFn }) {
  const u = usageFn(videosDir);
  const videoBytes = videos.reduce((a, v) => a + dirBytes(path.join(videosDir, v.id)), 0);
  return {
    totalBytes: u.totalBytes,
    usedBytes: u.usedBytes,
    freeBytes: u.freeBytes,
    usedPct: u.usedPct,
    level: levelFor(u.usedPct),
    alert: alertFor(u.usedPct),
    noticePct: NOTICE_PCT,
    warnPct: WARN_PCT,
    criticalPct: CRITICAL_PCT,
    temporaryBytes: videos.reduce((a, v) => a + (fs.existsSync(path.join(videosDir, v.id, 'work')) ? dirBytes(path.join(videosDir, v.id, 'work')) : 0), 0),
    orphans: orphanReport({ videosDir, videos }),
    videoCount: videos.length,
    videoBytes,
    keepLatest: KEEP_LATEST,
    autoEligible: autoCandidates(videos).length,
    serverOnlyOld: serverOnlyOld(videos).length,
    manualEligible: manualCandidates(videos).length,
    manualEligibleBytes: manualCandidates(videos).reduce((a, v) => a + dirBytes(path.join(videosDir, v.id)), 0),
  };
}

module.exports = {
  KEEP_LATEST, WARN_PCT, CRITICAL_PCT, JOB_MIN_FREE_MB, ACTIVE, AUTO_STATUSES,
  usage, levelFor, dirBytes, protectedIds, hasOtherCopy, autoCandidates, serverOnlyOld, manualCandidates,
  removeLocalCopy, autoClean, ensureRoomForJob, monitor, cleanTemporary, orphanReport, alertFor, NOTICE_PCT,
};

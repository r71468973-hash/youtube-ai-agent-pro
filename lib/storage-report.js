'use strict';
/**
 * Read-only storage report for the owner's Videos tab and admin view.
 *
 * It only reads: disk usage (statfs) and folder sizes (stat, readdir). It never writes, deletes or moves anything.
 * It returns ids, statuses and sizes only. It never returns video titles, file contents, absolute paths,
 * environment values or API keys.
 */
const fs = require('fs');
const path = require('path');
const g = require('./storage-guard');

function build({ videosDir, videos, usageFn = g.usage }) {
  const u = usageFn(videosDir);
  const protectedSet = g.protectedIds(videos);
  const autoSet = new Set(g.autoCandidates(videos).map((v) => v.id));
  const manualSet = new Set(g.manualCandidates(videos).map((v) => v.id));

  let localBytes = 0;
  let temporaryBytes = 0;
  const rows = videos.map((v) => {
    const dir = path.join(videosDir, v.id);
    const workDir = path.join(dir, 'work');
    const localCopy = fs.existsSync(dir);
    const bytes = localCopy ? g.dirBytes(dir) : 0;
    const tempBytes = fs.existsSync(workDir) ? g.dirBytes(workDir) : 0;
    localBytes += bytes;
    temporaryBytes += tempBytes;
    return {
      id: v.id,
      status: v.status,
      source: v.source === 'upload' ? 'upload' : 'generated',
      createdAt: v.createdAt || null,
      localCopy,
      bytes,
      temporaryBytes: tempBytes,
      protected: protectedSet.has(v.id),
      autoCleanable: autoSet.has(v.id),
      manualDeletable: manualSet.has(v.id),
    };
  });

  const orphans = g.orphanReport({ videosDir, videos });

  return {
    checkedAt: new Date().toISOString(),
    volume: {
      totalBytes: u.totalBytes,
      usedBytes: u.usedBytes,
      freeBytes: u.freeBytes,
      usedPct: u.usedPct,
      level: g.levelFor(u.usedPct),
      alert: g.alertFor(u.usedPct),
    },
    thresholds: { noticePct: g.NOTICE_PCT, warnPct: g.WARN_PCT, criticalPct: g.CRITICAL_PCT, keepLatest: g.KEEP_LATEST },
    videos: { count: videos.length, localBytes, temporaryBytes, rows },
    orphans: { count: orphans.count, bytes: orphans.bytes, ids: orphans.ids },
    cleanup: {
      autoEligible: autoSet.size,
      serverOnlyOld: g.serverOnlyOld(videos).length,
      manualEligible: manualSet.size,
    },
  };
}

module.exports = { build };

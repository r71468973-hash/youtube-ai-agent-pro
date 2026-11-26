'use strict';
/**
 * Owner video uploads: resumable, chunked, up to 2 GB per file.
 *
 * Flow: init (checks type, size and free disk) -> chunks (each written at its offset; a repeated or
 * interrupted chunk is safe to send again) -> complete (size check, ffprobe, conversion to a playable MP4,
 * thumbnail). The original file is always kept. Uploads are never deleted automatically, except that a
 * half-finished upload left for more than 24 hours is removed as temporary data.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const MAX_FILE_BYTES = 2 * GB;
const MAX_CHUNK_BYTES = 16 * MB;
const RESERVE_BYTES = 500 * MB;        // room kept free for the playable copy, thumbnail and temporary files
const STALE_MS = 24 * 60 * 60 * 1000;
const UID_RE = /^[a-f0-9]{24}$/;
const VIDEO_ID_RE = /^[a-f0-9]{12}$/;

// Container extensions accepted for upload, with their MIME types. Actual format is detected with ffprobe.
const ALLOWED = {
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', avi: 'video/x-msvideo',
  mkv: 'video/x-matroska', webm: 'video/webm', mpeg: 'video/mpeg', mpg: 'video/mpeg', '3gp': 'video/3gpp',
};

const httpError = (code, message) => Object.assign(new Error(message), { code });

function uploadsDir(dataDir) { return path.join(dataDir, 'uploads'); }
function metaPath(dataDir, uid) { return path.join(uploadsDir(dataDir), `${uid}.json`); }
function partPath(dataDir, uid) { return path.join(uploadsDir(dataDir), `${uid}.part`); }

/** Checks the name and size from the browser. Returns the extension and MIME type, or throws. */
function validateInit({ name, size }) {
  const base = String(name || '').split(/[\\/]/).pop().trim();
  const ext = (base.includes('.') ? base.split('.').pop() : '').toLowerCase();
  if (!base || !ALLOWED[ext]) {
    throw httpError(400, `This file type is not supported. Use one of: ${Object.keys(ALLOWED).join(', ')}.`);
  }
  const bytes = Number(size);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw httpError(400, 'The file is empty or its size is unknown.');
  if (bytes > MAX_FILE_BYTES) throw httpError(413, 'The file is larger than 2 GB. Choose a smaller file.');
  return { name: base.slice(0, 180), ext, mime: ALLOWED[ext], bytes };
}

/** Free space check before any bytes are accepted: the original, the playable copy and a margin. */
function ensureRoomFor(bytes, freeBytes) {
  const need = bytes * 2 + RESERVE_BYTES;
  if (freeBytes < need) {
    const needMb = Math.ceil(need / MB);
    const freeMb = Math.floor(freeBytes / MB);
    throw httpError(507, `Not enough server storage for this upload: ${freeMb} MB free, about ${needMb} MB needed (the original, a playable copy and a safety margin). Delete old videos in the Videos tab, or increase the volume size in Railway.`);
  }
}

function readMeta(dataDir, uid) {
  if (!UID_RE.test(String(uid))) throw httpError(404, 'Upload not found.');
  try { return JSON.parse(fs.readFileSync(metaPath(dataDir, uid), 'utf8')); } catch (e) { throw httpError(404, 'Upload not found.'); }
}
function writeMeta(dataDir, meta) {
  fs.mkdirSync(uploadsDir(dataDir), { recursive: true });
  const tmp = `${metaPath(dataDir, meta.uid)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta));
  fs.renameSync(tmp, metaPath(dataDir, meta.uid));
}

/** Starts an upload. Returns the upload id that the chunks are sent to. */
function startUpload(dataDir, { name, size, freeBytes }) {
  const v = validateInit({ name, size });
  ensureRoomFor(v.bytes, freeBytes);
  const uid = crypto.randomBytes(12).toString('hex');
  const meta = { uid, name: v.name, ext: v.ext, mime: v.mime, size: v.bytes, received: 0, createdAt: new Date().toISOString() };
  writeMeta(dataDir, meta);
  fs.writeFileSync(partPath(dataDir, uid), Buffer.alloc(0));
  return { uid, size: v.bytes, received: 0 };
}

function uploadStatus(dataDir, uid) {
  const m = readMeta(dataDir, uid);
  return { uid, size: m.size, received: m.received };
}

/**
 * Writes one chunk at `offset`. The offset must equal what the server already has, so a resend after a
 * dropped connection continues cleanly and a duplicate is never written twice. Resolves with the new total.
 * `length` (from Content-Length) is optional: without it the chunk is counted and capped at MAX_CHUNK_BYTES.
 */
function receiveChunk(dataDir, uid, offset, length, stream) {
  return new Promise((resolve, reject) => {
    let meta;
    try { meta = readMeta(dataDir, uid); } catch (e) { return reject(e); }
    if (!Number.isSafeInteger(offset) || offset < 0) return reject(httpError(400, 'Invalid chunk position.'));
    if (offset !== meta.received) return reject(Object.assign(httpError(409, 'Chunk out of order. Resume from the position the server reports.'), { received: meta.received }));
    const expected = Number.isSafeInteger(length) && length > 0 ? length : null;
    if (expected !== null && expected > MAX_CHUNK_BYTES) return reject(httpError(413, 'Chunk is too large.'));
    if (expected !== null && offset + expected > meta.size) return reject(httpError(400, 'Chunk goes past the declared file size.'));
    const limit = expected !== null ? expected : Math.min(MAX_CHUNK_BYTES, meta.size - offset);

    const out = fs.createWriteStream(partPath(dataDir, uid), { flags: offset === 0 ? 'w' : 'r+', start: offset });
    let got = 0;
    let done = false;
    const fail = (e) => { if (done) return; done = true; stream.unpipe && stream.unpipe(out); out.destroy(); reject(e); };
    stream.on('data', (c) => { got += c.length; if (got > limit) { stream.destroy(); fail(httpError(400, 'Chunk longer than allowed.')); } });
    stream.on('aborted', () => fail(httpError(400, 'Upload interrupted. Resend this chunk.')));
    stream.on('error', (e) => fail(e));
    out.on('error', (e) => fail(e));
    out.on('finish', () => {
      if (done) return;
      if (got === 0) return fail(httpError(400, 'Empty chunk.'));
      if (expected !== null && got !== expected) return fail(httpError(400, 'Chunk length did not match.'));
      done = true;
      try {
        const fresh = readMeta(dataDir, uid);
        if (fresh.received !== offset) return reject(Object.assign(httpError(409, 'Chunk out of order.'), { received: fresh.received }));
        fresh.received = offset + got;
        writeMeta(dataDir, fresh);
        resolve({ uid, size: fresh.size, received: fresh.received });
      } catch (e) { reject(e); }
    });
    stream.pipe(out);
  });
}

function run(cmd, args, { timeoutMs = 3600000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve({ out, err }) : reject(Object.assign(new Error(`${cmd} exited with ${code}`), { stderr: err })); });
  });
}

/** Reads container and stream details with ffprobe. */
async function probe(file) {
  const { out } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 120000 });
  const info = JSON.parse(out);
  const v = (info.streams || []).find((s) => s.codec_type === 'video');
  const a = (info.streams || []).find((s) => s.codec_type === 'audio');
  if (!v) throw httpError(400, 'This file has no video track.');
  return {
    container: String((info.format && info.format.format_name) || '').split(',')[0],
    durationSec: Number((info.format && info.format.duration) || v.duration || 0),
    width: Number(v.width) || null,
    height: Number(v.height) || null,
    videoCodec: v.codec_name || null,
    audioCodec: a ? a.codec_name : null,
  };
}

/**
 * Builds the playable MP4. A file that is already H.264 (with AAC or no audio) is copied without re-encoding;
 * anything else is converted. Output goes to a temporary name and is renamed only when complete.
 */
async function makePlayable({ input, output, info }) {
  const tmp = `${output}.tmp.mp4`;
  const h264 = info.videoCodec === 'h264';
  const aacOrNone = !info.audioCodec || info.audioCodec === 'aac';
  let args;
  if (h264 && aacOrNone) args = ['-y', '-i', input, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', tmp];
  else if (h264) args = ['-y', '-i', input, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', tmp];
  else args = ['-y', '-i', input, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', tmp];
  try {
    await run('ffmpeg', args, { timeoutMs: 3 * 3600000 });
    fs.renameSync(tmp, output);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { mode: h264 && aacOrNone ? 'copy' : 'convert' };
}

async function makeThumb({ input, output, durationSec }) {
  const at = durationSec > 2 ? 1 : 0;
  await run('ffmpeg', ['-y', '-ss', String(at), '-i', input, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', output], { timeoutMs: 120000 });
}

/** Removes the temporary part file and the request record of a finished or cancelled upload. */
function discardUpload(dataDir, uid) {
  if (!UID_RE.test(String(uid))) return;
  fs.rmSync(partPath(dataDir, uid), { force: true });
  fs.rmSync(metaPath(dataDir, uid), { force: true });
}

/**
 * Turns a complete upload into a playable video folder: videoDir/<id>/original.<ext>, video.mp4, thumb.jpg.
 * The caller records the result. Errors are returned, not thrown, so one bad file cannot stop the server.
 */
async function finishUpload({ dataDir, uid, videoId, videoDir, title }) {
  const meta = readMeta(dataDir, uid);
  if (meta.received !== meta.size) throw httpError(400, `Upload is incomplete: ${meta.received} of ${meta.size} bytes received.`);
  const dir = videoDir(videoId);
  fs.mkdirSync(dir, { recursive: true });
  const original = path.join(dir, `original.${meta.ext}`);
  fs.renameSync(partPath(dataDir, uid), original);
  fs.rmSync(metaPath(dataDir, uid), { force: true });
  const info = await probe(original);
  const playable = path.join(dir, 'video.mp4');
  const mode = (await makePlayable({ input: original, output: playable, info })).mode;
  await makeThumb({ input: playable, output: path.join(dir, 'thumb.jpg'), durationSec: info.durationSec }).catch(() => {});
  const stat = fs.statSync(playable);
  return {
    file: { originalName: meta.name, originalExt: meta.ext, container: info.container, videoCodec: info.videoCodec, audioCodec: info.audioCodec, width: info.width, height: info.height, bytes: meta.size, playableBytes: stat.size, conversion: mode, durationSec: Math.round(info.durationSec * 10) / 10 },
    duration: Math.round(info.durationSec),
    title: title || meta.name.replace(/\.[^.]+$/, '').slice(0, 120),
  };
}

/** Removes temporary upload files that were never completed and are older than 24 hours. */
function cleanupStaleUploads(dataDir, now = Date.now()) {
  const dir = uploadsDir(dataDir);
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      if (now - fs.statSync(p).mtimeMs > STALE_MS) { fs.rmSync(p, { force: true }); removed += 1; }
    } catch (e) { /* removed meanwhile */ }
  }
  return removed;
}

function newVideoId() { return crypto.randomBytes(6).toString('hex'); }

module.exports = {
  newVideoId, MAX_FILE_BYTES, MAX_CHUNK_BYTES, RESERVE_BYTES, ALLOWED, VIDEO_ID_RE,
  validateInit, ensureRoomFor, startUpload, uploadStatus, receiveChunk, probe, makePlayable, makeThumb,
  finishUpload, discardUpload, cleanupStaleUploads, readMeta,
};

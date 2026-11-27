'use strict';
/* AI Video Studio dashboard. All DOM is built with textContent (no innerHTML) so user text cannot inject markup. */
(() => {
  const $app = document.getElementById('app');
  const $toasts = document.getElementById('toasts');
  const state = { csrf: null, overview: null, videos: [], view: 'create', keys: [], settings: null, form: null, timer: null };

  /* ---------------------------------------------------------------- helpers */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const svg = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true'); const p = document.createElementNS(s.namespaceURI, 'path'); p.setAttribute('d', d); s.append(p); return s; };
  const ICONS = { create: 'M12 5v14M5 12h14', library: 'M4 6h16M4 12h16M4 18h10', queue: 'M4 7h16M4 12h10M4 17h7', cloud: 'M7 18a4.5 4.5 0 110-9 6 6 0 0111.7 1.5A4 4 0 0118 18z', settings: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z' };

  function toast(msg, ms = 4000) {
    const t = h('div', { class: 'toast' }, msg);
    $toasts.append(t);
    setTimeout(() => t.remove(), ms);
  }

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json', ...(state.csrf ? { 'x-csrf-token': state.csrf } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && path !== '/api/login') { state.csrf = null; render(); throw new Error('Please sign in.'); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  const ACTIVE = ['queued', 'generating', 'uploading', 'processing'];
  const STATUS = {
    queued: ['Queued', 'brand'], generating: ['Generating', 'brand'], ready: ['Awaiting your approval', 'warn'],
    uploading: ['Uploading to YouTube', 'brand'], scheduled: ['Scheduled', 'brand'], published: ['Published', 'ok'], failed: ['Failed', 'err'], rejected: ['Rejected', ''],
    processing: ['Converting upload', 'brand'], uploaded: ['Uploaded', 'ok'],
  };
  const badge = (s) => { const [t, c] = STATUS[s] || [s, '']; return h('span', { class: `badge ${c}` }, t); };
  const fmtDur = (s) => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}` : '–');
  const fmtSize = (b) => (b ? `${(b / 1048576).toFixed(1)} MB` : '–');
  const fmtDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  /* --------------------------------------------------------------- loading */
  async function refreshVideos() {
    state.videos = (await api('GET', '/api/videos')).videos;
    try { state.monitor = (await api('GET', '/api/storage/monitor')).monitor; } catch { state.monitor = null; } // optional panel
    try { state.stats = await api('GET', '/api/admin/stats'); } catch { state.stats = null; } // owner statistics, optional
    schedulePoll();
  }
  async function loadAll() {
    const [ov, vids, keys, st] = await Promise.all([api('GET', '/api/overview'), api('GET', '/api/videos'), api('GET', '/api/keys'), api('GET', '/api/settings')]);
    Object.assign(state, { overview: ov, videos: vids.videos, keys: keys.keys, settings: st.settings });
    try { state.monitor = (await api('GET', '/api/storage/monitor')).monitor; } catch { state.monitor = null; } // optional panel
    try { state.stats = await api('GET', '/api/admin/stats'); } catch { state.stats = null; } // owner statistics, optional
    schedulePoll();
  }
  function schedulePoll() {
    clearTimeout(state.timer);
    if (state.videos.some((v) => ACTIVE.includes(v.status))) {
      state.timer = setTimeout(async () => {
        try { await refreshVideos(); if (state.csrf && !document.querySelector('.modal-bg') && state.view === 'library') render(); else updateOpenModal(); } catch { /* retry next tick */ }
      }, 2500);
    }
  }

  /* ----------------------------------------------------------------- views */
  function renderLogin(err) {
    const pw = h('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true, 'aria-describedby': 'loginerr' });
    const msg = h('p', { id: 'loginerr', class: 'notice err', hidden: !err }, err || '');
    $app.replaceChildren(h('div', { class: 'login' }, h('form', { class: 'card', onsubmit: async (e) => {
      e.preventDefault();
      try {
        const r = await api('POST', '/api/login', { password: pw.value });
        state.csrf = r.csrf;
        await loadAll();
        render();
      } catch (ex) { renderLogin(ex.message); }
    } },
    h('div', { class: 'row' }, h('span', { class: 'logo' }, '▶'), h('div', {}, h('h2', {}, 'AI Video Studio'), h('p', { class: 'muted small' }, 'Sign in to your dashboard'))),
    msg,
    h('label', {}, 'Password', pw),
    h('button', { class: 'btn primary', type: 'submit' }, 'Sign in'))));
    pw.focus();
  }

  function shell(content) {
    const tabs = [['create', 'Create'], ['library', 'Videos'], ['queue', 'Queue'], ['cloud', 'Cloud'], ['settings', 'Settings']];
    const go = (v) => () => { state.view = v; render(); window.scrollTo(0, 0); };
    const waiting = state.videos.filter((v) => v.status === 'ready').length;
    return h('div', { class: 'shell' },
      h('header', { class: 'topbar' },
        h('span', { class: 'logo' }, '▶'), h('span', { class: 'brand' }, 'AI Video Studio'),
        h('nav', { class: 'nav', 'aria-label': 'Main' }, tabs.map(([id, label]) => h('button', { type: 'button', 'aria-current': state.view === id ? 'page' : null, onclick: go(id) }, label, id === 'library' && waiting ? ` (${waiting})` : ''))),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn small', type: 'button', onclick: async () => { try { await api('POST', '/api/logout'); } catch { /* ignore */ } state.csrf = null; render(); } }, 'Sign out')),
      h('main', {}, content),
      h('nav', { class: 'tabbar', 'aria-label': 'Main' }, tabs.map(([id, label]) => h('button', { type: 'button', 'aria-current': state.view === id ? 'page' : null, onclick: go(id) }, svg(ICONS[id]), label + (id === 'library' && waiting ? ` (${waiting})` : '')))));
  }

  function seg(name, options, value, onchange, disabled = []) {
    return h('div', { class: 'seg', role: 'radiogroup' }, options.map(([v, label]) => {
      const input = h('input', { type: 'radio', name, value: v, checked: v === value, disabled: disabled.includes(v), onchange: () => onchange(v) });
      return h('label', {}, input, h('span', {}, label));
    }));
  }

  /* Daily publishing status: next video made, next time a video becomes public (India time), recent notices. */
  const istAt = (iso) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(iso)) + ' IST';
  function dailyCard(ov) {
    const d = ov.daily || {};
    const recent = (ov.notifications || []).slice(0, 5);
    return h('div', { class: 'card stack', 'aria-label': 'Daily publishing' },
      h('h3', {}, 'Daily publishing'),
      h('p', { class: 'small' }, d.message || ''),
      h('p', {}, h('strong', {}, 'Next publish: '), d.nextPublishAt ? `${istAt(d.nextPublishAt)}${d.nextPublishVideo ? ` · ${d.nextPublishVideo.title}` : ''}` : 'not scheduled yet'),
      h('p', {}, h('strong', {}, 'Next video made: '), d.nextCreateAt ? istAt(d.nextCreateAt) : 'daily videos are off'),
      (d.slots || []).map((x) => h('p', { class: 'small' }, h('strong', {}, `${x.label}: `), `made at ${x.createAt ? istAt(x.createAt) : 'off'} · publishes ${x.publishTime} IST${x.lastVideo ? ` · last: ${x.lastVideo.title}${x.lastVideo.youtubeUrl ? ' (uploaded)' : ''}` : ''}`)),
      (d.history || []).length ? h('div', { class: 'stack' }, h('strong', {}, 'Daily history'), d.history.slice(0, 6).map((x) => h('p', { class: 'small' }, `${x.slot} · ${x.date} · ${x.status} · ${x.title}`))) : null,
      d.lastError ? h('p', { class: 'notice warn' }, `Last daily error: ${d.lastError.message}`) : null,
      recent.length
        ? h('div', { class: 'stack' }, h('strong', {}, 'Recent notices'), recent.map((n) => h('p', { class: 'small' }, h('strong', {}, `${istAt(n.at)} · `), n.title)))
        : h('p', { class: 'small muted' }, 'No notices yet.'));
  }

  function viewCreate() {
    const ov = state.overview;
    const f = (state.form = state.form || { title: '', story: '', language: 'en', format: 'shorts', voiceGender: 'female', captions: true, music: 'ambient-calm', mode: '2d-cartoon' });
    f.mode = '2d-cartoon';
    const anim = ov.animation || { selected: 'local-2d', providers: [] };
    const animOk = (anim.providers.find((p) => p.id === anim.selected) || {}).ok;
    const notes = [];
    if (ov.daily) notes.push(dailyCard(ov));
    if (!animOk) notes.push(h('p', { class: 'notice warn' }, '2D Cartoon Video Generation is unavailable: ' + ((anim.providers.find((p) => p.id === anim.selected) || {}).reason || 'unknown') + '.'));
    if (!ov.tts) notes.push(h('p', { class: 'notice warn' }, 'No text-to-speech key is set. Videos will have captions and music but no spoken voice. Add an OpenAI, ElevenLabs or Google key in Settings.'));
    if (!ov.ai.scenes) notes.push(h('p', { class: 'notice' }, 'Tip: add an Anthropic key in Settings for smarter scene planning. Without it the story is split by sentences.'));
    const story = h('textarea', { id: 'story', placeholder: f.language === 'hi' ? 'अपनी कहानी यहाँ लिखें…' : 'Paste or write your story here…', oninput: (e) => { f.story = e.target.value; counter.textContent = `${f.story.length} / ${ov.limits.storyMax}`; } });
    story.value = f.story;
    const counter = h('span', { class: 'muted small' }, `${f.story.length} / ${ov.limits.storyMax}`);
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Generate video');

    const form = h('form', { class: 'card stack', onsubmit: async (e) => {
      e.preventDefault();
      submit.disabled = true;
      try {
        await api('POST', '/api/videos', f);
        state.form = null;
        await refreshVideos();
        state.view = 'library';
        toast('Generating. You will review it before anything goes to YouTube.');
        render();
      } catch (ex) { toast(ex.message, 6000); submit.disabled = false; }
    } },
    h('h2', {}, 'New video'),
    h('label', {}, 'Title (optional)', h('input', { type: 'text', maxlength: 100, value: f.title, oninput: (e) => { f.title = e.target.value; } })),
    h('label', {}, 'Story', story, counter),
    h('div', { class: 'cols2' },
      h('label', {}, 'Language', seg('language', [['en', 'English'], ['hi', 'हिन्दी']], f.language, (v) => { f.language = v; story.placeholder = v === 'hi' ? 'अपनी कहानी यहाँ लिखें…' : 'Paste or write your story here…'; })),
      h('label', {}, 'Voice', seg('voice', [['female', 'Female'], ['male', 'Male']], f.voiceGender, (v) => { f.voiceGender = v; }))),
    h('label', {}, 'Format', seg('format', [['shorts', 'Short 9:16'], ['long', 'Long 16:9']], f.format, (v) => { f.format = v; })),
    h('div', { class: 'card' }, h('strong', {}, '2D Cartoon Video Generation'), h('p', { class: 'small muted' }, 'Hand-drawn style cartoon characters walk, talk, blink and show emotions on Indian village, forest, river and house backgrounds.')),
    h('label', {}, 'Background music', h('select', { onchange: (e) => { f.music = e.target.value; } }, ov.music.map((m) => h('option', { value: m.id, selected: m.id === f.music }, m.name)))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: f.captions, onchange: (e) => { f.captions = e.target.checked; } }), 'Add subtitles'),
    submit);

    const side = h('div', { class: 'stack' },
      h('div', { class: 'card stack' }, h('h3', {}, 'Status'),
        statusLine('2D Cartoon Video Generation', animOk ? 'Ready' : 'Unavailable', !!animOk),
        statusLine('Voiceover', ov.tts ? `On (${ov.tts})` : 'Not configured', !!ov.tts),
        statusLine('Scene planning', ov.ai.scenes ? 'AI' : 'Simple splitting', ov.ai.scenes),
        statusLine('Cloud storage', ov.storage.configured ? 'Connected' : 'Local only', ov.storage.configured),
        statusLine('YouTube', ov.youtube.connected ? (ov.youtube.channel ? ov.youtube.channel.title : 'Connected') : 'Not connected', ov.youtube.connected)),
      h('div', { class: 'card stack' }, h('h3', {}, 'How it works'),
        h('p', { class: 'small muted' }, '1. Write a story, pick language and format.'),
        h('p', { class: 'small muted' }, '2. The studio narrates, captions and renders it.'),
        h('p', { class: 'small muted' }, '3. You watch it, then approve. Nothing is uploaded to YouTube without your approval.')));
    return h('div', { class: 'stack' }, notes, h('div', { class: 'grid2' }, form, side));
  }
  const statusLine = (k, v, ok) => h('div', { class: 'row' }, h('span', { class: `badge ${ok ? 'ok' : ''}` }, ok ? 'On' : 'Off'), h('span', {}, h('strong', {}, k), ' · ', v));

  /* Storage monitor: total, used and free space, with a warning at 80% and a critical warning at 90%. */
  function storageMonitor() {
    const m = state.monitor;
    if (!m) return null;
    const alertClass = m.level === 'critical' ? 'notice err' : m.level === 'warning' ? 'notice warn' : 'notice';
    const warn = m.alert ? h('p', { class: alertClass, role: m.level === 'critical' ? 'alert' : 'status' }, m.alert) : null;
    const temp = m.temporaryBytes ? h('p', { class: 'small muted' }, `Temporary render files: ${fmtSize(m.temporaryBytes)} (removed automatically after each video).`) : null;
    const orphan = m.orphans && m.orphans.count ? h('p', { class: 'small muted' }, `${m.orphans.count} folder(s) on the server have no record in the app (${fmtSize(m.orphans.bytes)}). They are kept for you to review.`) : null;
    const serverOnly = m.serverOnlyOld ? h('p', { class: 'small muted' }, `${m.serverOnlyOld} old video(s) exist only on this server, so they are not deleted automatically. Delete them below if you no longer need them.`) : null;
    const bulk = m.manualEligible
      ? h('button', { class: 'btn danger', type: 'button', onclick: deleteOldVideos }, `Delete all old videos (${m.manualEligible})`)
      : h('p', { class: 'small muted' }, 'No old videos to delete. The newest 5 videos and any video in progress are always kept.');
    return h('div', { class: 'card stack', 'aria-label': 'Server storage' },
      h('h3', {}, 'Server storage'),
      h('progress', { max: 100, value: m.usedPct, 'aria-label': 'Share of server storage used' }),
      h('p', { class: 'small' }, `${m.usedPct}% used · ${fmtSize(m.usedBytes)} used of ${fmtSize(m.totalBytes)} · ${fmtSize(m.freeBytes)} free`),
      h('p', { class: 'small muted' }, `${m.videoCount} video(s) on this server use ${fmtSize(m.videoBytes)}.`),
      warn, temp, orphan, serverOnly, bulk);
  }

  async function deleteOldVideos() {
    const m = state.monitor;
    if (!confirm(`Delete ${m.manualEligible} old video(s)? Their files on this server and their cloud copies are permanently deleted. The newest 5 videos and videos in progress are kept. YouTube is not changed.`)) return;
    try {
      const r = await api('POST', '/api/videos/cleanup', { confirm: true });
      toast(`Deleted ${r.deleted} video(s), freed ${r.freedMb} MB`);
      await refreshVideos();
      render();
    } catch (e) { toast(e.message, 6000); }
  }

  async function deleteVideo(v) {
    if (!confirm(`Delete "${v.title}" permanently? Its files on this server and its cloud copy are removed. This cannot be undone.`)) return;
    try {
      await api('DELETE', `/api/videos/${v.id}`);
      await refreshVideos();
      render();
    } catch (e) { toast(e.message, 6000); }
  }

  /* ---- Owner uploads (chunked, resumable, up to 2 GB) ---- */
  const UPLOAD_CHUNK = 8 * 1048576;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  function sendChunk(uid, offset, blob, u) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      u.xhr = xhr;
      xhr.open('PUT', `/api/uploads/${uid}/chunk?offset=${offset}`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.setRequestHeader('x-csrf-token', state.csrf || '');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) { u.pct = ((offset + e.loaded) / u.size) * 100; u.text = `Uploading ${fmtSize(offset + e.loaded)} of ${fmtSize(u.size)}`; paintUpload(); } };
      xhr.onload = () => { let data = {}; try { data = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ } resolve({ status: xhr.status, data }); };
      xhr.onerror = () => resolve({ status: 0, data: {} });
      xhr.onabort = () => resolve({ status: 0, data: { error: 'cancelled' } });
      xhr.send(blob);
    });
  }

  async function uploadFile(file) {
    if (state.upload && !state.upload.done) { toast('Wait for the current upload to finish.'); return; }
    const u = { name: file.name, size: file.size, pct: 0, text: 'Starting…', done: false, cancelled: false, uid: null, xhr: null };
    state.upload = u;
    paintUpload();
    try {
      const init = await api('POST', '/api/uploads', { name: file.name, size: file.size });
      u.uid = init.uid;
      let offset = init.received;
      while (offset < file.size && !u.cancelled) {
        const end = Math.min(offset + UPLOAD_CHUNK, file.size);
        const r = await sendChunk(u.uid, offset, file.slice(offset, end), u);
        if (u.cancelled) break;
        if (r.status === 200) offset = end;
        else if (r.status === 409 && typeof r.data.received === 'number') offset = r.data.received; // resume where the server is
        else {
          u.failures = (u.failures || 0) + 1;
          if (u.failures > 5) throw new Error(r.data.error || 'The connection kept failing. Choose the file again to continue.');
          u.text = `Connection problem. Retrying (${u.failures} of 5)…`;
          paintUpload();
          await sleepMs(1000 * u.failures * u.failures);
          continue;
        }
        u.failures = 0;
      }
      if (u.cancelled) {
        if (u.uid) await api('DELETE', `/api/uploads/${u.uid}`).catch(() => {});
        u.text = 'Upload cancelled. Nothing was kept.';
        u.done = true; paintUpload(); return;
      }
      u.text = 'Upload complete. Converting to a playable MP4…';
      u.pct = 100;
      paintUpload();
      await api('POST', `/api/uploads/${u.uid}/complete`, { title: file.name.replace(/\.[^.]+$/, '') });
      u.done = true;
      u.text = 'Received. It will appear in the list when it is ready.';
      paintUpload();
      toast('Upload received. Converting…');
      await refreshVideos();
      render();
    } catch (e) {
      u.done = true;
      u.text = e.message || 'Upload failed.';
      toast(u.text, 7000);
      paintUpload();
    }
  }

  function cancelUpload() {
    const u = state.upload;
    if (!u || u.done) return;
    u.cancelled = true;
    if (u.xhr) u.xhr.abort();
    u.text = 'Cancelling…';
    paintUpload();
  }

  function uploadBar() {
    const input = h('input', { type: 'file', accept: 'video/*,.mp4,.mov,.avi,.mkv,.webm,.m4v,.3gp,.mpeg,.mpg', hidden: true, 'aria-label': 'Choose a video file to upload', onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) uploadFile(f); } });
    return h('div', { class: 'row upload-bar' }, input,
      h('button', { class: 'btn primary', type: 'button', onclick: () => input.click() }, 'Upload video'),
      h('span', { class: 'small muted' }, 'MP4, MOV, AVI, MKV or WebM, up to 2 GB.'));
  }

  /* Progress panel. Repainted in place so it keeps working while the upload runs. */
  function paintUpload(target) {
    const el = target || document.getElementById('upload-panel');
    if (!el) return;
    const u = state.upload;
    el.replaceChildren();
    if (!u) return;
    el.append(
      h('div', { class: 'card stack', role: 'status' },
        h('strong', {}, u.name),
        h('progress', { max: 100, value: Math.round(u.pct || 0), 'aria-label': 'Upload progress' }),
        h('p', { class: 'small muted' }, u.text || ''),
        u.done ? null : h('button', { class: 'btn small danger', type: 'button', onclick: cancelUpload }, 'Cancel upload')));
  }

  /* ---- Share: opens the owner's file link. The link works only for a signed-in owner. ---- */
  async function shareVideo(v) {
    const url = new URL(`/api/videos/${v.id}/file`, location.origin).href;
    try {
      if (navigator.share) { await navigator.share({ title: v.title, url }); return; }
      await navigator.clipboard.writeText(url);
      toast('Link copied. It opens only when you are signed in to this studio.', 5000);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      toast('Could not share here. Open the video and copy the link from the address bar.', 6000);
    }
  }

  /* ---- Videos dashboard: search, filter, sort ---- */
  const LIBRARY_FILTERS = [['all', 'All videos'], ['generated', 'Generated'], ['uploaded', 'Uploaded'], ['processing', 'Converting'], ['ready', 'Awaiting approval'], ['published', 'Published'], ['failed', 'Failed']];
  const LIBRARY_SORTS = [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['title', 'Title A–Z'], ['largest', 'Largest file'], ['longest', 'Longest']];

  function visibleVideos() {
    const f = state.libFilter || { q: '', status: 'all', sort: 'newest' };
    const q = (f.q || '').trim().toLowerCase();
    let list = state.videos.filter((v) => {
      if (q && !String(v.title || '').toLowerCase().includes(q)) return false;
      if (f.status === 'all') return true;
      if (f.status === 'generated') return v.source !== 'upload';
      if (f.status === 'uploaded') return v.source === 'upload';
      return v.status === f.status;
    });
    const by = {
      newest: (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
      oldest: (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
      title: (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'en'),
      largest: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0),
      longest: (a, b) => (b.duration || 0) - (a.duration || 0),
    };
    return list.sort(by[f.sort] || by.newest);
  }

  function videoCard(v) {
    const thumb = h('div', { class: 'thumb' });
    if (v.hasFile && v.status !== 'queued' && v.status !== 'generating') thumb.append(h('img', { src: `/api/videos/${v.id}/thumb`, alt: '', loading: 'lazy' }));
    else thumb.append(v.status === 'failed' ? 'Failed' : v.localRemoved ? 'Saved in cloud' : v.status === 'processing' ? 'Converting…' : 'Working…');
    const active = ACTIVE.includes(v.status);
    const label = v.file ? String(v.file.originalExt || '').toUpperCase() : (v.format === 'shorts' ? '9:16' : '16:9');
    const size = v.sizeBytes ? fmtSize(v.sizeBytes) : (v.file && v.file.bytes ? fmtSize(v.file.bytes) : '–');
    const date = v.createdAt ? new Date(v.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const open = h('button', { class: 'vopen', type: 'button', onclick: () => openVideo(v.id), 'aria-label': `Open ${v.title}` },
      thumb,
      h('div', {}, h('strong', {}, v.title)),
      h('div', { class: 'row' }, badge(v.status), h('span', { class: 'small muted' }, `${v.source === 'upload' ? 'Uploaded' : 'Generated'} · ${label}`)),
      h('div', { class: 'small muted' }, `${fmtDur(v.duration)} · ${size}${date ? ' · ' + date : ''}`),
      active ? h('div', {}, h('div', { class: 'progress' }, h('i', { style: `width:${Math.round((v.progress || 0) * 100)}%` })), h('p', { class: 'small muted' }, v.stage || '')) : null);
    const del = h('button', { class: 'btn small danger', type: 'button', disabled: active, title: active ? 'Wait until this video finishes' : 'Delete this video', 'aria-label': `Delete ${v.title}`, onclick: () => deleteVideo(v) }, 'Delete');
    return h('div', { class: 'card vcard' }, open, h('div', { class: 'row' }, h('span', { class: 'spacer' }), del));
  }

  /* Owner statistics: visible only after sign-in (the stats API is behind the owner login). */
  function ownerStats() {
    const st = state.stats;
    if (!st) return null;
    const cell = (label, value) => h('div', { class: 'stat' }, h('strong', {}, String(value)), h('span', { class: 'small muted' }, label));
    return h('div', { class: 'card stack', 'aria-label': 'Owner statistics' },
      h('h3', {}, 'Owner statistics (private)'),
      h('div', { class: 'stats-grid' },
        cell('Accounts (single owner login)', st.accounts),
        cell('Generated videos', st.generatedTotal),
        cell('Uploaded videos', st.uploadedVideos),
        cell('Generation errors', st.generationErrors),
        cell('Upload errors', st.uploadErrors),
        cell('Storage total', fmtSize(st.storage.totalBytes)),
        cell(`Storage used (${st.storage.usedPct}%)`, fmtSize(st.storage.usedBytes)),
        cell('Storage free', fmtSize(st.storage.freeBytes))));
  }

  function viewLibrary() {
    const f = state.libFilter || (state.libFilter = { q: '', status: 'all', sort: 'newest' });
    const grid = h('div', { class: 'vgrid' });
    const paintGrid = () => {
      const list = visibleVideos();
      grid.replaceChildren(...list.map(videoCard));
      if (!list.length) grid.append(h('p', { class: 'card empty small muted' }, state.videos.length ? 'No videos match this search or filter.' : 'No videos yet.'));
    };
    const search = h('input', { type: 'search', placeholder: 'Search by title', value: f.q, 'aria-label': 'Search videos', oninput: (e) => { f.q = e.target.value; paintGrid(); } });
    const filter = h('select', { 'aria-label': 'Filter videos', onchange: (e) => { f.status = e.target.value; paintGrid(); } },
      LIBRARY_FILTERS.map(([val, text]) => h('option', { value: val, selected: f.status === val }, text)));
    const sort = h('select', { 'aria-label': 'Sort videos', onchange: (e) => { f.sort = e.target.value; paintGrid(); } },
      LIBRARY_SORTS.map(([val, text]) => h('option', { value: val, selected: f.sort === val }, text)));
    paintGrid();
    const controls = h('div', { class: 'row library-controls' }, search, filter, sort);
    const panel = h('div', { id: 'upload-panel' });
    paintUpload(panel);
    const top = [uploadBar(), panel, storageMonitor(), ownerStats()];
    if (!state.videos.length) return h('div', { class: 'stack' }, h('h2', {}, 'Videos'), ...top, grid, h('p', { class: 'small muted' }, 'Create your first video from the Create tab, or upload one.'));
    return h('div', { class: 'stack' }, h('h2', {}, 'Videos'), ...top, controls, grid);
  }

  /* -------------------------------------------------------------- settings */
  function viewSettings() {
    const yt = state.overview.youtube;
    const s = state.settings;
    const stg = s.storage;

    const ytCard = h('div', { class: 'card stack' },
      h('h3', {}, 'YouTube'),
      yt.connected
        ? h('p', { class: 'notice ok', role: 'status' }, h('span', { class: 'badge ok' }, 'Connected'), yt.channel ? ` ${yt.channel.title}` : '')
        : h('p', { class: 'notice' }, yt.configured ? 'Not connected yet.' : 'Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in Railway, or add them below.'),
      yt.configured ? h('p', { class: 'small muted' }, `OAuth client read from: ${yt.credentialsFrom === 'environment' ? 'Railway environment variables' : 'Settings (saved in the encrypted vault)'}`) : null,
      yt.channelError ? h('p', { class: 'notice err' }, yt.channelError) : null,
      yt.connected && yt.channel ? channelBlock(yt.channel) : null,
      yt.connected && yt.channel ? h('p', { class: 'small muted' }, 'Uploads go only to this channel.') : null,
      h('p', { class: 'small muted' }, 'Redirect URI to register in Google Cloud Console:'),
      h('code', { class: 'small', style: 'word-break:break-all' }, yt.redirectUri),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', type: 'button', disabled: !yt.configured, onclick: async () => { try { const r = await api('POST', '/api/youtube/connect'); location.href = r.url; } catch (e) { toast(e.message, 6000); } } }, yt.connected ? 'Reconnect' : 'Connect YouTube'),
        yt.connected ? h('button', { class: 'btn danger', type: 'button', onclick: async () => { if (!confirm('Disconnect YouTube? Stored tokens will be deleted and revoked.')) return; await api('POST', '/api/youtube/disconnect'); await loadAll(); render(); } }, 'Disconnect') : null));

    const LABELS = {
      GEMINI_API_KEY: ['Google Gemini API key', 'Gemini Omni 1.2 Flash video generation (paid; asks approval first)'],
      REPLICATE_API_TOKEN: ['Replicate API token', 'Replicate video and image models'],
      ANTHROPIC_API_KEY: ['Anthropic', 'Smarter scene planning'], OPENAI_API_KEY: ['OpenAI', 'Voiceover (TTS) and optional AI images'],
      ELEVENLABS_API_KEY: ['ElevenLabs', 'Voiceover (TTS)'], GOOGLE_TTS_API_KEY: ['Google Cloud TTS', 'Voiceover (TTS)'],
      YOUTUBE_CLIENT_ID: ['Google OAuth client ID', 'For YouTube'], YOUTUBE_CLIENT_SECRET: ['Google OAuth client secret', 'For YouTube'],
      S3_ACCESS_KEY_ID: ['Storage access key ID', 'Cloud storage'], S3_SECRET_ACCESS_KEY: ['Storage secret access key', 'Cloud storage'],
      NOTIFY_WEBHOOK_URL: ['Notification webhook URL', 'Message sent when a video is ready'],
    };
    // Any key the server returns without a label still shows, so a new key name can never crash this page.
    const labelOf = (n) => LABELS[n] || [n, 'Optional key'];
    const GROUPS = [
      ['Google Gemini API', 'Key for Gemini Omni 1.2 Flash. Paid: each clip needs your approval of its exact cost.', ['GEMINI_API_KEY']],
      ['Video generation', 'Replicate and Gemini video models. The free 2D renderer needs no key.', ['REPLICATE_API_TOKEN']],
      ['Image generation', 'Optional AI images.', ['OPENAI_API_KEY']],
      ['Voice and text-to-speech', 'Hindi narration. The free voices need no key.', ['ELEVENLABS_API_KEY', 'GOOGLE_TTS_API_KEY']],
      ['YouTube OAuth and upload', 'Google OAuth client used to connect and upload to your channel.', ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET']],
      ['Cloud storage', 'S3-compatible storage (Cloudflare R2 and others).', ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']],
      ['Scene planning and alerts', '', ['ANTHROPIC_API_KEY', 'NOTIFY_WEBHOOK_URL']],
    ];
    const byName = Object.fromEntries(state.keys.map((k) => [k.name, k]));
    const testResult = h('p', { class: 'small', role: 'status', 'aria-live': 'polite' });
    const keyRow = (k) => {
      const [title, purpose] = labelOf(k.name);
      const input = h('input', { type: 'password', autocomplete: 'off', placeholder: k.configured ? 'Enter a new value to replace' : 'Paste key', 'aria-label': title });
      const test = k.configured ? h('button', { class: 'btn small', type: 'button', onclick: async (e) => {
        const b = e.currentTarget; b.disabled = true;
        try { const r = await api('POST', `/api/keys/${k.name}/test`); testResult.className = `small ${r.ok ? 'ok' : 'err'}`; testResult.textContent = `${title}: ${r.message}`; }
        catch (ex) { testResult.className = 'small err'; testResult.textContent = `${title}: ${ex.message}`; }
        finally { b.disabled = false; }
      } }, 'Test') : null;
      return h('div', { class: 'keyrow' },
        h('div', { class: 'row' }, h('strong', {}, title), k.configured ? h('span', { class: 'badge ok' }, `Saved ${k.hint}${k.source === 'env' ? ' (env)' : ''}`) : h('span', { class: 'badge' }, 'Not set'), h('span', { class: 'small muted' }, purpose)),
        h('form', { onsubmit: async (e) => { e.preventDefault(); if (!input.value.trim()) return; try { const r = await api('PUT', `/api/keys/${k.name}`, { value: input.value.trim() }); input.value = ''; state.keys = r.keys; await loadAll(); toast('Saved'); render(); } catch (ex) { toast(ex.message, 6000); } } },
          input, h('button', { class: 'btn small primary', type: 'submit' }, 'Save'), test,
          k.source === 'vault' ? h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (!confirm(`Remove ${title}?`)) return; const r = await api('DELETE', `/api/keys/${k.name}`); state.keys = r.keys; await loadAll(); render(); } }, 'Remove') : null));
    };
    const grouped = new Set(GROUPS.flatMap((g) => g[2]));
    const keysCard = h('div', { class: 'card stack' },
      h('div', {}, h('h3', {}, 'API keys'), h('p', { class: 'small muted' }, 'Keys are encrypted on the server and never shown again after saving. Only the last 4 characters are displayed. Test makes one free, read-only call to the service and never spends money.')),
      GROUPS.map(([title, note, names]) => {
        const rows = names.filter((n) => byName[n]).map((n) => keyRow(byName[n]));
        return rows.length ? h('div', { class: 'stack', 'data-group': title }, h('h4', {}, title), note ? h('p', { class: 'small muted' }, note) : null, rows) : null;
      }),
      state.keys.filter((k) => !grouped.has(k.name)).map(keyRow),
      testResult);

    const f = { endpoint: stg.endpoint, region: stg.region, bucket: stg.bucket, prefix: stg.prefix, pathStyle: stg.pathStyle };
    const storageCard = h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault(); try { const r = await api('PUT', '/api/settings', { storage: f }); state.settings = r.settings; await loadAll(); toast('Storage settings saved'); render(); } catch (ex) { toast(ex.message, 6000); } } },
      h('div', {}, h('h3', {}, 'Cloud storage'), h('p', { class: 'small muted' }, 'Any S3-compatible service (Cloudflare R2, AWS S3, Backblaze B2, Supabase…). Add the access key ID and secret above.')),
      h('label', {}, 'Endpoint', h('input', { type: 'url', placeholder: 'https://<account>.r2.cloudflarestorage.com', value: f.endpoint, oninput: (e) => { f.endpoint = e.target.value; } })),
      h('div', { class: 'cols2' },
        h('label', {}, 'Bucket', h('input', { type: 'text', value: f.bucket, oninput: (e) => { f.bucket = e.target.value; } })),
        h('label', {}, 'Region', h('input', { type: 'text', value: f.region, oninput: (e) => { f.region = e.target.value; } }))),
      h('label', {}, 'Folder prefix', h('input', { type: 'text', value: f.prefix, oninput: (e) => { f.prefix = e.target.value; } })),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: f.pathStyle, onchange: (e) => { f.pathStyle = e.target.checked; } }), 'Path-style URLs (leave on for R2, MinIO, B2)'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Save storage settings'));

    const prefs = {
      ttsProvider: s.ttsProvider, imageMode: s.imageMode, markSyntheticMedia: s.markSyntheticMedia,
      dailyEnabled: !!s.dailyEnabled, dailyAutoUpload: !!s.dailyAutoUpload,
      dailyHour: s.dailyHour ?? 4, dailyPublishHour: s.dailyPublishHour ?? 6, dailyPublishMinute: s.dailyPublishMinute ?? 30,
      dailyPublic: !!s.dailyPublic, dailyPublicConsent: false,
    };
    const consentGiven = !!s.dailyPublicConsentAt;
    const prefCard = h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault(); try { const r = await api('PUT', '/api/settings', prefs); state.settings = r.settings; await loadAll(); toast('Saved'); render(); } catch (ex) { toast(ex.message, 6000); } } },
      h('h3', {}, 'Generation'),
      h('label', {}, 'Voiceover provider', h('select', { onchange: (e) => { prefs.ttsProvider = e.target.value; } }, [['auto', 'Automatic (free voice first)'], ['edge', 'Free: Microsoft Edge neural (Hindi male default)'], ['piper', 'Free: Piper (offline Hindi)'], ['elevenlabs', 'ElevenLabs'], ['openai', 'OpenAI'], ['google', 'Google Cloud TTS'], ['none', 'No voice (captions only)']].map(([v, l]) => h('option', { value: v, selected: v === prefs.ttsProvider }, l)))),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: prefs.markSyntheticMedia, onchange: (e) => { prefs.markSyntheticMedia = e.target.checked; } }), 'Label uploads as AI-generated on YouTube'),
      h('h3', {}, 'Daily video'),
      h('p', { class: 'small muted' }, `Twice a day, India time: a new original Hindi cartoon Short is made at ${String(prefs.dailyHour).padStart(2, '0')}:00 (morning, published ${String(prefs.dailyPublishHour).padStart(2, '0')}:${String(prefs.dailyPublishMinute).padStart(2, '0')}) and at ${String(prefs.dailyEveningHour ?? 16).padStart(2, '0')}:00 (evening, published ${String(prefs.dailyEveningPublishHour ?? 18).padStart(2, '0')}:${String(prefs.dailyPublishMinute).padStart(2, '0')}). Nothing is uploaded unless you turn on daily upload below.`),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: prefs.dailyEnabled, onchange: (e) => { prefs.dailyEnabled = e.target.checked; } }), 'Make daily videos (morning and evening)'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: prefs.dailyAutoUpload, onchange: (e) => { prefs.dailyAutoUpload = e.target.checked; } }), 'Upload each daily video to my YouTube channel'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: prefs.dailyPublic, onchange: (e) => { prefs.dailyPublic = e.target.checked; } }), 'Make each daily video public on YouTube at the publish time below (otherwise it stays PRIVATE)'),
      h('p', { class: 'small muted' }, 'Publish time (India time, IST)'),
      h('div', { class: 'row' },
        h('input', { type: 'number', min: 0, max: 23, value: prefs.dailyPublishHour, 'aria-label': 'Publish hour', oninput: (e) => { prefs.dailyPublishHour = Number(e.target.value); } }),
        h('span', {}, ':'),
        h('input', { type: 'number', min: 0, max: 59, value: prefs.dailyPublishMinute, 'aria-label': 'Publish minute', oninput: (e) => { prefs.dailyPublishMinute = Number(e.target.value); } })),
      consentGiven
        ? h('p', { class: 'small muted' }, `Public publishing consent given on ${new Date(s.dailyPublicConsentAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST. Turning public publishing off clears it.`)
        : h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: prefs.dailyPublicConsent, onchange: (e) => { prefs.dailyPublicConsent = e.target.checked; } }), 'I confirm: each daily video will become public on my channel at that time without another approval. This is asked once.'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Save'));

    const anim = state.overview.animation || { selected: 'local-2d', providers: [] };
    const animCard = h('div', { class: 'card stack' },
      h('div', {}, h('h3', {}, '2D Cartoon Video Generation'), h('p', { class: 'small muted' }, 'The renderer runs on this server for free. No paid video service or key is used.')),
      anim.providers.map((p) => h('div', { class: 'row' }, h('span', { class: `badge ${p.ok ? 'ok' : ''}` }, p.ok ? 'Ready' : 'Not ready'), h('span', { class: 'small' }, h('strong', {}, p.id), ' · ', p.reason))));
    const musicCard = musicLibraryCard();
    return h('div', { class: 'stack' }, h('h2', {}, 'Settings'), h('div', { class: 'grid2' }, h('div', { class: 'stack' }, ytCard, keysCard), h('div', { class: 'stack' }, storageCard, animCard, prefCard, musicCard)));
  }

  function musicLibraryCard() {
    const list = h('div', { class: 'stack' });
    const load = async () => {
      const r = await api('GET', '/api/music');
      list.replaceChildren(...(r.music.length ? r.music.map((m) => h('div', { class: 'row' }, h('span', {}, m.name), h('span', { class: 'small muted' }, fmtSize(m.size)), h('span', { class: 'spacer' }), h('button', { class: 'btn small danger', type: 'button', onclick: async () => { await api('DELETE', `/api/music/${m.id}`); await loadAll(); load(); } }, 'Delete'))) : [h('p', { class: 'small muted' }, 'No uploaded tracks.')]));
    };
    load().catch(() => {});
    const file = h('input', { type: 'file', accept: '.mp3,.wav,.m4a,.ogg,audio/*', class: 'sr', id: 'musicfile', onchange: async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const res = await fetch('/api/music', { method: 'POST', headers: { 'x-csrf-token': state.csrf, 'x-filename': encodeURIComponent(f.name), 'content-type': 'application/octet-stream' }, body: f });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error);
        await loadAll(); await load(); toast('Track added');
      } catch (ex) { toast(ex.message, 6000); }
      e.target.value = '';
    } });
    return h('div', { class: 'card stack' }, h('div', {}, h('h3', {}, 'Your music'), h('p', { class: 'small muted' }, 'Only upload music you have the rights to use. Max 30 MB.')), list, file, h('label', { for: 'musicfile', class: 'btn', role: 'button', tabindex: 0, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); file.click(); } } }, 'Upload track'));
  }

  /* ------------------------------------------------------------ video modal */
  let openId = null;
  async function openVideo(id) {
    openId = id;
    await drawModal();
  }
  function closeModal() { openId = null; document.querySelector('.modal-bg')?.remove(); render(); }
  async function updateOpenModal() { if (openId && document.querySelector('.modal-bg')) { const v = state.videos.find((x) => x.id === openId); const cur = document.querySelector('.modal'); if (v && cur && cur.dataset.status !== v.status) drawModal(); else if (v && ACTIVE.includes(v.status)) { const bar = document.querySelector('.modal .progress > i'); if (bar) bar.style.width = `${Math.round((v.progress || 0) * 100)}%`; const st = document.querySelector('.modal [data-stage]'); if (st) st.textContent = v.stage || ''; } } }

  async function drawModal() {
    let v;
    try { v = (await api('GET', `/api/videos/${openId}`)).video; } catch (e) { toast(e.message); closeModal(); return; }
    document.querySelector('.modal-bg')?.remove();
    const yt = state.overview.youtube;
    const body = [];
    body.push(h('div', { class: 'row' }, h('h2', {}, v.title), h('span', { class: 'spacer' }), h('button', { class: 'btn small', type: 'button', onclick: closeModal }, 'Close')));
    body.push(h('div', { class: 'row' }, badge(v.status), h('span', { class: 'small muted' }, `${v.format === 'shorts' ? 'Short 9:16' : 'Long 16:9'} · ${v.language === 'hi' ? 'Hindi' : 'English'} · ${fmtDur(v.duration)} · ${fmtSize(v.sizeBytes)}`)));
    if (v.hasFile) body.push(h('div', { class: 'row' }, h('a', { class: 'btn small', href: `/api/videos/${v.id}/file?download=1`, download: '' }, 'Download'), h('button', { class: 'btn small', type: 'button', onclick: () => shareVideo(v) }, 'Share')));
    if (v.error) body.push(h('p', { class: 'notice err' }, v.error));
    for (const w of v.warnings || []) body.push(h('p', { class: 'notice warn' }, w));
    if (ACTIVE.includes(v.status)) body.push(h('div', {}, h('div', { class: 'progress' }, h('i', { style: `width:${Math.round((v.progress || 0) * 100)}%` })), h('p', { class: 'small muted', 'data-stage': true }, v.stage || '')));
    if (v.hasFile || v.inCloud) body.push(h('div', { class: v.format === 'shorts' ? 'thumb tall' : '' }, h('video', { class: 'player', controls: true, playsinline: true, preload: 'metadata', src: `/api/videos/${v.id}/file`, poster: `/api/videos/${v.id}/thumb` })));
    if (v.status === 'published' && v.youtube) body.push(h('p', { class: 'notice ok' }, 'Uploaded as ', v.youtube.privacy, ': ', h('a', { href: v.youtube.url, target: '_blank', rel: 'noopener noreferrer' }, v.youtube.url)));

    if (v.status === 'ready') body.push(approvalForm(v, yt));
    const actions = [];
    if (v.hasFile || v.inCloud) actions.push(h('a', { class: 'btn', href: `/api/videos/${v.id}/file?download=1` }, 'Download'));
    if (['ready', 'failed', 'rejected'].includes(v.status) && v.status !== 'rejected') actions.push(h('button', { class: 'btn', type: 'button', onclick: async () => { try { await api('POST', `/api/videos/${v.id}/retry`); await refreshVideos(); await drawModal(); } catch (e) { toast(e.message, 6000); } } }, 'Regenerate'));
    if (!ACTIVE.includes(v.status)) actions.push(h('button', { class: 'btn danger', type: 'button', onclick: async () => { if (!confirm('Delete this video from the server and cloud storage?')) return; try { await api('DELETE', `/api/videos/${v.id}`); await refreshVideos(); closeModal(); } catch (e) { toast(e.message, 6000); } } }, 'Delete'));
    if (actions.length) body.push(h('div', { class: 'row' }, actions));
    body.push(h('details', {}, h('summary', {}, `Scenes (${v.scenes.length})`), h('ol', {}, v.scenes.map((s) => h('li', {}, s.narration)))));
    body.push(h('dl', { class: 'kv' }, h('dt', {}, 'Created'), h('dd', {}, fmtDate(v.createdAt)), h('dt', {}, 'Cloud copy'), h('dd', {}, v.inCloud ? 'Saved' : 'Not saved')));

    const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': v.title, 'data-status': v.status }, body);
    const bg = h('div', { class: 'modal-bg', onclick: (e) => { if (e.target === bg) closeModal(); } }, modal);
    document.body.append(bg);
    schedulePoll();
  }

  function approvalForm(v, yt) {
    const m = { title: v.title, description: '', tags: '', privacy: 'private', ok: false, publishAt: '', consent: false };
    const go = h('button', { class: 'btn primary', type: 'submit', disabled: true }, 'Approve and upload to YouTube');
    const consentBox = h('input', { type: 'checkbox', onchange: (e) => { m.consent = e.target.checked; } });
    const ack = h('input', { type: 'checkbox', onchange: (e) => { m.ok = e.target.checked; go.disabled = !m.ok || !yt.connected; } });
    return h('form', { class: 'card stack', onsubmit: async (e) => {
      e.preventDefault();
      if (!m.ok) return;
      // Public right away needs its own explicit confirmation (the server checks publicNowConsent too).
      if (m.privacy === 'public' && !m.publishAt && !confirm('Make this video PUBLIC on YouTube now? Anyone can watch it as soon as it is uploaded.')) return;
      go.disabled = true;
      try {
        const body = { confirm: true, title: m.title, description: m.description, tags: m.tags, privacy: m.privacy };
        if (m.publishAt) Object.assign(body, { publishAt: m.publishAt, publicAtTimeConsent: m.consent });
        else if (m.privacy === 'public') body.publicNowConsent = true;
        await api('POST', `/api/videos/${v.id}/approve`, body);
        toast(m.publishAt ? 'Scheduled. YouTube will publish it at the chosen India time.' : 'Approved. Uploading to YouTube…');
        await refreshVideos();
        await drawModal();
      } catch (ex) { toast(ex.message, 7000); go.disabled = false; }
    } },
    h('h3', {}, 'Review and approve'),
    !yt.connected ? h('p', { class: 'notice warn' }, 'Connect YouTube in Settings before you can upload.')
      : h('div', { class: 'card stack' }, h('strong', {}, 'This video will be uploaded to:'), yt.channel ? channelBlock(yt.channel) : h('span', { class: 'small' }, 'connected channel'), h('p', { class: 'small muted' }, 'Nothing is uploaded until you tick the box and approve.')),
    h('label', {}, 'YouTube title', h('input', { type: 'text', maxlength: 100, value: m.title, required: true, oninput: (e) => { m.title = e.target.value; } })),
    h('label', {}, 'Description', h('textarea', { style: 'min-height:90px', oninput: (e) => { m.description = e.target.value; } })),
    h('label', {}, 'Tags (comma separated)', h('input', { type: 'text', oninput: (e) => { m.tags = e.target.value; } })),
    h('label', {}, 'Visibility', h('select', { onchange: (e) => { m.privacy = e.target.value; } }, [['private', 'Private (recommended for first upload)'], ['unlisted', 'Unlisted'], ['public', 'Public']].map(([val, l]) => h('option', { value: val }, l)))),
    h('label', {}, 'Publish at (India time, optional)', h('input', { type: 'datetime-local', oninput: (e) => { m.publishAt = e.target.value; } })),
    h('p', { class: 'small muted' }, 'Leave empty to upload now using the visibility above. With a time, the video is held on YouTube and becomes public at that time. Visibility is then ignored.'),
    h('label', { class: 'check' }, consentBox, 'Make this video public on YouTube at the chosen time (only if a time is set).'),
    h('label', { class: 'check' }, ack, 'I have watched this video and approve uploading it.'),
    h('div', { class: 'row' }, go, h('button', { class: 'btn', type: 'button', onclick: async () => { try { await api('POST', `/api/videos/${v.id}/reject`); await refreshVideos(); await drawModal(); } catch (e) { toast(e.message, 6000); } } }, 'Reject')));
  }

  /* ------------------------------------------------------------------ queue */
  const istText = (iso) => `${new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(iso))} IST`;

  function queueRow(it) {
    const when = it.publishAt ? `Publishes ${istText(it.publishAt)}` : (it.publishedAt ? `Published ${istText(it.publishedAt)}` : '');
    // Changing the time only works while YouTube still holds the video privately; the server checks that.
    const reschedule = async (publishAt, msg) => {
      try { await api('POST', `/api/videos/${it.id}/reschedule`, { publishAt, publicAtTimeConsent: true }); toast(msg); render(); } catch (e) { toast(e.message, 6000); }
    };
    const when2 = h('input', { type: 'datetime-local', 'aria-label': 'New publish time (India time)' });
    const editBox = h('div', { class: 'row', hidden: true }, when2, h('button', { class: 'btn', type: 'button', onclick: () => {
      if (!when2.value) return toast('Choose a date and time (India time).');
      if (!confirm(`Change the publish time to ${when2.value} IST? The video becomes public on YouTube at that time.`)) return;
      reschedule(when2.value, 'Publish time changed.');
    } }, 'Save time'));
    const controls = it.status === 'scheduled' ? [
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', type: 'button', onclick: () => {
          if (!confirm('Publish now? This video becomes public on YouTube in about 3 minutes.')) return;
          reschedule(new Date(Date.now() + 180000).toISOString(), 'Will publish in about 3 minutes.');
        } }, 'Publish now'),
        h('button', { class: 'btn', type: 'button', onclick: () => { editBox.hidden = !editBox.hidden; } }, 'Edit time')),
      editBox,
    ] : [];
    return h('div', { class: 'card stack' },
      h('div', { class: 'row' }, badge(it.status), h('strong', {}, it.title)),
      when ? h('p', { class: 'small' }, when) : null,
      it.attempts ? h('p', { class: 'small muted' }, `Upload attempts: ${it.attempts}`) : null,
      it.error ? h('p', { class: 'notice err' }, it.error) : null,
      it.thumbnailError ? h('p', { class: 'notice warn' }, `Thumbnail not set on YouTube: ${it.thumbnailError}`) : null,
      ...controls,
      it.url ? h('a', { href: it.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open on YouTube') : null);
  }

  function viewQueue() {
    const list = h('div', { class: 'stack', 'aria-live': 'polite' }, h('p', { class: 'small muted' }, 'Loading the publishing queue…'));
    api('GET', '/api/schedule').then((r) => {
      const items = r.items || [];
      list.replaceChildren(...(items.length
        ? items.map(queueRow)
        : [h('p', { class: 'small muted' }, 'Nothing is scheduled yet. Open a video in Videos and choose a publish time.')]));
    }).catch((e) => list.replaceChildren(h('p', { class: 'notice err' }, e.message)));
    return h('div', { class: 'stack' },
      h('h2', {}, 'Publishing queue'),
      h('p', { class: 'small muted' }, 'Times are India time (IST). YouTube makes a scheduled video public at its time, even when this app is switched off.'),
      list);
  }

  /* ------------------------------------------------------------------ YouTube channel */
  /** Profile picture, name, channel ID and channel URL of the connected channel. */
  function channelBlock(ch) {
    return h('div', { class: 'row', style: 'align-items:center' },
      ch.thumbnail ? h('img', { src: ch.thumbnail, alt: `Profile picture of ${ch.title}`, width: 56, height: 56, style: 'border-radius:50%', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
      h('div', { class: 'stack' },
        h('strong', {}, ch.title),
        h('span', { class: 'small muted' }, `Channel ID: ${ch.id}`),
        h('a', { href: ch.url, target: '_blank', rel: 'noopener noreferrer' }, ch.url)));
  }

  /* ------------------------------------------------------------------ cloud storage */
  const bytesText = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

  function viewCloud() {
    const body = h('div', { class: 'stack', 'aria-live': 'polite' }, h('p', { class: 'small muted' }, 'Checking cloud storage…'));
    const load = () => {
      body.replaceChildren(h('p', { class: 'small muted' }, 'Checking cloud storage…'));
      api('GET', '/api/storage').then((s) => body.replaceChildren(...cloudPanels(s, load))).catch((e) => body.replaceChildren(h('p', { class: 'notice err' }, e.message)));
    };
    load();
    return h('div', { class: 'stack' },
      h('h2', {}, 'Cloud storage'),
      h('p', { class: 'small muted' }, 'Finished videos are saved to Cloudflare R2 and confirmed in the bucket before they count as saved.'),
      body);
  }

  function cloudPanels(s, reload) {
    const out = [];
    const u = s.usage;
    if (!s.configured) {
      out.push(h('p', { class: 'notice warn' }, 'Cloud storage is NOT connected. New videos stay on this server only. Add the R2 variables in Railway: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_ENDPOINT.'));
      if (s.missing.length) out.push(h('p', { class: 'small muted' }, `Missing: ${s.missing.join(', ')}`));
    }
    out.push(h('div', { class: 'card stack' },
      h('h3', {}, 'Connection'),
      statusLine('Status', !s.configured ? 'Not connected' : s.usageError ? 'Connected, but the bucket could not be read' : 'Connected', s.configured && !s.usageError),
      statusLine('Bucket', s.bucket || '–', !!s.bucket),
      statusLine('Endpoint', s.endpointHost || '–', !!s.endpointHost),
      statusLine('Configured from', s.source === 'environment' ? 'Railway variables' : (s.source || '–'), !!s.configured)));

    if (u) {
      const pct = Math.min(100, Math.round((u.bytes / u.freeTierBytes) * 100));
      const row = (label, n) => h('div', { class: 'row' }, h('strong', {}, label), h('span', {}, String(n)));
      out.push(h('div', { class: 'card stack' },
        h('h3', {}, 'Storage usage'),
        h('p', {}, h('strong', {}, bytesText(u.bytes)), ` of ${bytesText(u.freeTierBytes)} free tier (${pct}%)`),
        h('progress', { max: 100, value: pct, 'aria-label': 'Share of free storage used' }),
        row('Uploaded videos', u.counts.videos),
        row('Audio files', u.counts.audio),
        row('Thumbnails', u.counts.thumbnails),
        row('Subtitle files', u.counts.subtitles),
        row('Scene images', u.counts.images),
        row('Metadata files', u.counts.metadata),
        row('Total files', u.objects),
        ...u.warnings.map((w) => h('p', { class: 'notice warn' }, w)),
        h('p', { class: 'small muted' }, 'Monthly request counts are shown in your Cloudflare dashboard, not here.')));
    } else if (s.usageError) {
      out.push(h('p', { class: 'notice err' }, `Could not read the bucket: ${s.usageError}`));
    }

    out.push(h('div', { class: 'card stack' },
      h('h3', {}, 'Upload errors'),
      (s.recentErrors || []).length
        ? s.recentErrors.map((e) => h('p', { class: 'small' }, h('strong', {}, `${new Date(e.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} · ${e.where}: `), e.message))
        : h('p', { class: 'small muted' }, 'No storage errors recorded since the server started.')));

    const result = h('div', { class: 'stack', 'aria-live': 'polite' });
    const testBtn = h('button', {
      class: 'btn primary', type: 'button', disabled: !s.configured,
      onclick: async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        result.replaceChildren(h('p', { class: 'small muted' }, 'Running the test…'));
        try {
          const r = await api('POST', '/api/storage/test');
          result.replaceChildren(h('p', { class: 'notice ok' }, 'Test passed: uploaded, confirmed, downloaded, compared and deleted the test file.'), h('ol', { class: 'small' }, ...r.steps.map((t) => h('li', {}, t))));
        } catch (ex) {
          result.replaceChildren(h('p', { class: 'notice err' }, `Test failed: ${ex.message}`));
        }
        b.disabled = !s.configured;
      },
    }, 'Test connection');
    const days = h('input', { type: 'number', min: 1, max: 3650, value: 30, 'aria-label': 'Days' });
    const cleanBtn = h('button', {
      class: 'btn danger', type: 'button', disabled: !s.configured,
      onclick: async () => {
        const n = Number(days.value);
        if (!confirm(`Delete videos saved to cloud more than ${n} days ago? Their cloud files and local copies are removed. Videos already on YouTube are kept.`)) return;
        try {
          const r = await api('POST', '/api/storage/cleanup', { olderThanDays: n, confirm: true });
          toast(`Deleted ${r.deleted} old video(s)`);
          reload();
        } catch (ex) { toast(ex.message, 6000); }
      },
    }, 'Delete old files');
    out.push(h('div', { class: 'card stack' },
      h('h3', {}, 'Actions'),
      h('div', { class: 'row' }, testBtn, h('button', { class: 'btn', type: 'button', onclick: reload }, 'Refresh')),
      result,
      h('label', {}, 'Delete videos saved to cloud older than (days)', days),
      cleanBtn));
    return out;
  }

  /* ------------------------------------------------------------------ main */
  function render() {
    if (!state.csrf) return renderLogin();
    const views = { create: viewCreate, library: viewLibrary, queue: viewQueue, cloud: viewCloud, settings: viewSettings };
    $app.replaceChildren(shell(views[state.view]()));
  }

  async function boot() {
    const q = new URLSearchParams(location.search);
    try {
      const s = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      if (s.authenticated) { state.csrf = s.csrf; await loadAll(); }
    } catch { /* show login */ }
    if (q.has('youtube')) {
      state.view = 'settings';
      history.replaceState(null, '', '/');
      setTimeout(() => toast(q.get('msg') || (q.get('youtube') === 'connected' ? 'YouTube connected' : 'YouTube connection failed'), 7000), 100);
    }
    render();
  }
  boot();
})();

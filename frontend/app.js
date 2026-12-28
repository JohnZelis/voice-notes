'use strict';
/* Voice Notes — standalone front end.
 *
 * Talks to the small backend in ../backend (records, replies, triage),
 * and holds everything else on the device: settings, which replies were
 * heard in full, an in-progress playback record, and the safety draft of
 * a recording in progress (IndexedDB) so a take survives the page dying.
 */

// ---------------------------------------------------------------- state
var LS_SETTINGS = 'vn.settings';
var LS_HEARD = 'vn.heard';
var LS_PROGRESS = 'vn.playProgress';
var LS_BOOT = 'vn.bootCount';

var settings = loadJson(LS_SETTINGS, { baseUrl: '', token: '' });
var heard = loadJson(LS_HEARD, {});
var bootCount = (parseInt(localStorage.getItem(LS_BOOT) || '0', 10) || 0) + 1;
localStorage.setItem(LS_BOOT, String(bootCount));

var notes = [];               // server records, chronological
var noteEls = new Map();      // id -> {root, sig}
var seenPending = new Set();  // ids seen waiting/working this page session
var loadedClip = null;        // {noteId, which, url} — one clip held at a time
var backendOk = null;         // null unknown, true/false after a fetch
var lastHeardId = null;

function loadJson(key, fallback) {
  try {
    var raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) { return fallback; }
}
function saveJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function fmtDur(ms) {
  if (ms == null) return '';
  var s = Math.round(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function fmtWhen(iso) {
  var d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' · ' +
    d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function fmtElapsed(ms) {
  // Round-trip time for the reply bubble's "answered in …" line:
  // seconds under a minute ("31s"), minutes+seconds above ("5m 23s").
  if (ms == null || isNaN(ms) || ms < 0) return '';
  var s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
}

// ---------------------------------------------------------------- api
function apiUrl(path) { return settings.baseUrl.replace(/\/+$/, '') + path; }
function apiHeaders(extra) {
  var h = extra || {};
  if (settings.token) h['X-VN-Token'] = settings.token;
  return h;
}
async function apiGet(path) {
  var res = await fetch(apiUrl(path), { headers: apiHeaders() });
  if (!res.ok) throw new Error('backend ' + res.status);
  return res.json();
}
async function fetchNotes() {
  if (!settings.baseUrl) { backendOk = null; renderConn(); return; }
  try {
    var data = await apiGet('/api/notes?limit=200');
    backendOk = true;
    notes = data.notes || [];
    renderThread();
    clearWaitingBannerIfDone();
    checkAutoSpeak();
    maybeResumePlayback();
  } catch (e) {
    backendOk = false;
  }
  renderConn();
  renderDiag();
}

function clearWaitingBannerIfDone() {
  // The composer banner (#recStatus) is written only by the recorder
  // and send handlers; nothing in the poll cycle ever cleared it, so a
  // "Waiting for Muse…" line outlived the reply it was waiting for.
  // Once no listed note is waiting or working, restore the idle text.
  // Only a waiting text is replaced — recording, review, and error
  // states write different text and are left alone.
  var pending = notes.some(function (n) {
    return n.status === 'waiting' || n.status === 'working';
  });
  if (pending) return;
  var el = $('recStatus');
  if (el && /Waiting for Muse/.test(el.textContent)) {
    setRecStatus('Tap the mic, talk, tap again to stop', false);
  }
}

// ---------------------------------------------------------------- drafts
// A recording in progress is persisted chunk by chunk (250 ms slices) to
// IndexedDB as raw ArrayBuffers. If the page dies mid-take — reload,
// discard, crash — the next load offers the take back instead of losing
// it. The draft is cleared only when a send succeeds.
var idbPromise = null;
function idb() {
  if (!idbPromise) {
    idbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open('voice-notes', 1);
      req.onupgradeneeded = function () {
        req.result.createObjectStore('drafts');
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  return idbPromise;
}
function idbTx(mode, fn) {
  return idb().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction('drafts', mode);
      var store = tx.objectStore('drafts');
      var out = fn(store);
      tx.oncomplete = function () { resolve(out && out._value); };
      tx.onerror = function () { reject(tx.error); };
    });
  }).catch(function () { return null; });
}
function draftSave(buffers, mimeType, startedAt, durationMs) {
  return idbTx('readwrite', function (store) {
    store.put({
      buffers: buffers, mimeType: mimeType,
      startedAt: startedAt, durationMs: durationMs
    }, 'current');
  });
}
function draftLoad() {
  return idb().then(function (db) {
    return new Promise(function (resolve) {
      var tx = db.transaction('drafts', 'readonly');
      var req = tx.objectStore('drafts').get('current');
      req.onsuccess = function () { resolve(req.result || null); };
      req.onerror = function () { resolve(null); };
    });
  }).catch(function () { return null; });
}
function draftClear() {
  return idbTx('readwrite', function (store) { store.delete('current'); });
}

// ------------------------------------------------------- record sounds
// A short WhatsApp-style blip when recording starts (and a softer one
// when it stops), generated with WebAudio — no audio file, no asset.
// iOS only unlocks audio inside a user gesture, so the context is
// created/resumed in the mic tap handler itself; the start tone then
// plays the moment the recorder is actually running.
var audioCtx = null;
function unlockAudio() {
  try {
    if (!audioCtx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) { /* sound is a nicety; recording must never depend on it */ }
}
function playBlip(freqFrom, freqTo, peak, durMs) {
  if (!audioCtx) return;
  try {
    var t0 = audioCtx.currentTime;
    var osc = audioCtx.createOscillator();
    var gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqFrom, t0);
    osc.frequency.exponentialRampToValueAtTime(freqTo, t0 + durMs / 1000);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durMs / 1000);
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.start(t0); osc.stop(t0 + durMs / 1000 + 0.02);
  } catch (e) { /* ignore — see unlockAudio */ }
}
function playStartNote(startOffset, freq, peak, durMs) {
  var t0 = audioCtx.currentTime + startOffset;
  var osc = audioCtx.createOscillator();
  var gain = audioCtx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, t0);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.010);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durMs / 1000);
  osc.connect(gain); gain.connect(audioCtx.destination);
  osc.start(t0); osc.stop(t0 + durMs / 1000 + 0.02);
}
function playRecStartBlip() {
  if (!audioCtx) return;
  try {
    playStartNote(0,    392.00, 0.055, 110);  // G4
    playStartNote(0.07, 587.33, 0.065, 130);  // D5, a fifth up, 70 ms later
  } catch (e) { /* ignore — see unlockAudio */ }
}
function playRecStopBlip() { playBlip(520, 340, 0.06, 80); }

// ---------------------------------------------------------------- recorder
var stream = null, recorder = null, recChunks = [], recBuffers = [];
var recMime = '', recStartedAt = 0, recTimer = null;
var currentTake = null;   // {blob, durationMs} waiting in the review row
var recoveredDraft = null;

function pickMime() {
  var candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', ''];
  for (var i = 0; i < candidates.length; i++) {
    if (!candidates[i] || (window.MediaRecorder && MediaRecorder.isTypeSupported(candidates[i]))) {
      return candidates[i];
    }
  }
  return '';
}
function streamLive() {
  return !!(stream && stream.getAudioTracks().some(function (t) { return t.readyState === 'live'; }));
}
async function ensureStream() {
  if (streamLive()) return stream;
  stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  return stream;
}
function setRecStatus(text, recording) {
  var el = $('recStatus');
  el.textContent = text;
  el.className = recording ? 'recording' : '';
}
async function startRecording() {
  if (recoveredDraft) {
    setRecStatus('Send or discard the recovered recording first', false);
    return;
  }
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    setRecStatus('This browser does not expose a microphone recorder here', false);
    return;
  }
  try {
    await ensureStream();
  } catch (e) {
    setRecStatus('Microphone unavailable: ' + e.message, false);
    return;
  }
  recMime = pickMime();
  try {
    recorder = recMime ? new MediaRecorder(stream, { mimeType: recMime }) : new MediaRecorder(stream);
  } catch (e) {
    setRecStatus('Recorder could not start: ' + e.message, false);
    return;
  }
  recChunks = []; recBuffers = [];
  recStartedAt = Date.now();
  recorder.ondataavailable = function (ev) {
    if (!ev.data || !ev.data.size) return;
    recChunks.push(ev.data);
    ev.data.arrayBuffer().then(function (buf) {
      recBuffers.push(buf);
      draftSave(recBuffers.slice(), recorder.mimeType || recMime,
        recStartedAt, Date.now() - recStartedAt);
    });
  };
  recorder.onstop = onRecordStop;
  recorder.start(250);
  playRecStartBlip();
  $('micBtn').classList.add('recording');
  $('micBtn').innerHTML = '&#9632;';
  setRecStatus('Recording 0:00 — tap to stop & send', true);
  recTimer = setInterval(function () {
    setRecStatus('Recording ' + fmtDur(Date.now() - recStartedAt) + ' — tap to stop & send', true);
  }, 200);
  renderDiag();
}
function stopRecording() {
  if (recorder && recorder.state === 'recording') recorder.stop();
}
function onRecordStop() {
  playRecStopBlip();
  clearInterval(recTimer); recTimer = null;
  $('micBtn').classList.remove('recording');
  $('micBtn').innerHTML = '&#127908;';
  var type = (recorder && recorder.mimeType) || recMime || 'audio/webm';
  var blob = new Blob(recChunks, { type: type });
  currentTake = { blob: blob, durationMs: Date.now() - recStartedAt };
  $('reviewDur').textContent = fmtDur(currentTake.durationMs);
  $('reviewRow').hidden = false;
  $('sendBtn').disabled = !settings.baseUrl;
  setRecStatus(settings.baseUrl ? 'Ready — send it, or discard' : 'Recorded. Add the backend address in Settings to send', false);
  renderDiag();
}
async function sendTake(blob, durationMs) {
  var res = await fetch(apiUrl('/api/notes'), {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': blob.type || 'audio/webm', 'X-Duration-Ms': String(durationMs || 0) }),
    body: blob
  });
  if (!res.ok) throw new Error('send failed: backend ' + res.status);
  var data = await res.json();
  if (data.note && data.note.id != null) seenPending.add(data.note.id);
  return data;
}
$('micBtn').addEventListener('click', function () {
  unlockAudio();  // the tap is the gesture iOS requires to unlock audio
  if (recorder && recorder.state === 'recording') stopRecording();
  else startRecording();
});
$('previewBtn').addEventListener('click', function () {
  if (!currentTake) return;
  playBlob(currentTake.blob);
});
$('discardBtn').addEventListener('click', function () {
  currentTake = null;
  $('reviewRow').hidden = true;
  draftClear();
  setRecStatus('Discarded. Tap the mic to record', false);
});
$('sendBtn').addEventListener('click', async function () {
  if (!currentTake) return;
  $('sendBtn').disabled = true;
  setRecStatus('Sending…', false);
  try {
    await sendTake(currentTake.blob, currentTake.durationMs);
    currentTake = null;
    $('reviewRow').hidden = true;
    await draftClear();
    setRecStatus('Sent. Waiting for Muse…', false);
    fetchNotes();
  } catch (e) {
    setRecStatus('Send failed — the take is still safe on this device. ' + e.message, false);
    $('sendBtn').disabled = false;
  }
});

// A throwaway <audio> for previews and one-off playback.
var scratchAudio = new Audio();
function playBlob(blob) {
  var url = URL.createObjectURL(blob);
  scratchAudio.src = url;
  scratchAudio.play().catch(function () {});
  scratchAudio.onended = function () { URL.revokeObjectURL(url); };
}

// ---------------------------------------------------------------- recovered offer
async function showRecoveredIfAny() {
  var draft = await draftLoad();
  var slot = $('recoveredSlot');
  slot.innerHTML = '';
  recoveredDraft = null;
  if (!draft || currentTake) return;
  recoveredDraft = draft;
  var blob = new Blob(draft.buffers, { type: draft.mimeType || 'audio/webm' });
  var div = document.createElement('div');
  div.className = 'offer';
  div.innerHTML = '<span class="grow"><strong>Recovered recording</strong> · ' +
    esc(fmtDur(draft.durationMs)) + ' — a take that was interrupted. It is safe here.</span>';
  var hear = document.createElement('button');
  hear.className = 'pill'; hear.textContent = '▶ Hear it';
  hear.addEventListener('click', function () { playBlob(blob); });
  var send = document.createElement('button');
  send.className = 'pill primary'; send.textContent = 'Send';
  send.disabled = !settings.baseUrl;
  send.addEventListener('click', async function () {
    send.disabled = true;
    try {
      await sendTake(blob, draft.durationMs);
      await draftClear();
      recoveredDraft = null;
      slot.innerHTML = '';
      setRecStatus('Recovered take sent. Waiting for Muse…', false);
      fetchNotes();
    } catch (e) {
      send.disabled = false;
      setRecStatus('Send failed — the recovered take is still safe here', false);
    }
  });
  var drop = document.createElement('button');
  drop.className = 'pill danger'; drop.textContent = 'Discard';
  drop.addEventListener('click', async function () {
    await draftClear();
    recoveredDraft = null;
    slot.innerHTML = '';
    setRecStatus('Recovered take discarded', false);
  });
  div.appendChild(hear); div.appendChild(send); div.appendChild(drop);
  slot.appendChild(div);
}

// ---------------------------------------------------------------- thread rendering
var CLASS_LABEL = {
  fix: 'Fix', do: 'To do', reminder: 'Reminder', remember: 'Remember',
  bug: 'Fix', request: 'To do', decision: 'Remember', fact: 'Remember'
};
function chipHtml(triage) {
  if (!triage) return '';
  var label = CLASS_LABEL[triage.class] || triage.class;
  var text, cls = 'chip';
  if (triage.state === 'done') { text = '✓ Done · ' + label; cls += ' done'; }
  else if (triage.state === 'picked_up') { text = '✓ Picked up · ' + label; }
  else { text = '→ In main chat · ' + label; }
  return '<div class="' + cls + '">' + esc(text) + '</div>';
}
function noteSignature(n) {
  // Build 5: the image fields ride the signature — hasReplyImage and
  // the dimensions per the design §3, and replyImageAt per Skeptic
  // C6: a REPLACED image with the same presence and dimensions must
  // still re-render, and only the landing stamp changes then.
  return JSON.stringify([n.status, n.transcript, n.reply, n.hasNoteAudio,
    n.hasReplyAudio, n.audioExpired, n.statusText, n.repliedAt,
    n.kind, n.hasReplyImage, n.replyImageWidth, n.replyImageHeight,
    n.replyImageAt,
    n.triage ? [n.triage.class, n.triage.state] : null]);
}
function clipButtonHtml(kind, durMs) {
  var label = kind === 'note' ? '▶ Voice note' : "▶ Muse's voice";
  return '<button class="clipbtn" type="button">' + label +
    (durMs ? ' · ' + esc(fmtDur(durMs)) : '') + '</button>';
}
// ------------------------------------------------------- pictures (Build 5)
// A reply may carry one picture inline (the Engineer's images design,
// Art Desk §3): image first in the bubble, then the reply text, the
// play button unmoved, the when line last. A standalone picture item
// (kind 'image') is the same bubble holding only the picture, an
// optional caption, and a plain timestamp. The picture loads through
// the token'd fetch → blob URL pattern the clips use — the token
// never appears in an <img src>.
var imgUrls = {};   // noteId -> blob URL, revoked when the element goes

function imageBlockHtml(n) {
  var ratio = (n.replyImageWidth && n.replyImageHeight)
    ? (n.replyImageWidth + ' / ' + n.replyImageHeight) : '4 / 3';
  return '<div class="replyimg" data-img="' + n.id + '">' +
    '<div class="imgph" style="aspect-ratio: ' + ratio + '">' +
    'Loading picture…</div></div>';
}
async function loadNoteImage(holder, n) {
  try {
    var res = await fetch(apiUrl('/api/notes/' + n.id + '/image'),
      { headers: apiHeaders() });
    if (!res.ok) throw new Error('backend ' + res.status);
    var blob = await res.blob();
    var url = URL.createObjectURL(blob);
    if (imgUrls[n.id]) URL.revokeObjectURL(imgUrls[n.id]);
    imgUrls[n.id] = url;
    var img = document.createElement('img');
    img.src = url;
    img.alt = 'Picture from Claude';
    img.addEventListener('click', function () { openImageOverlay(url); });
    holder.innerHTML = '';
    holder.appendChild(img);
  } catch (e) {
    // §3.7: the audio pattern — one quiet italic line in place of the
    // picture; the rest of the bubble renders normally.
    holder.innerHTML = '<div class="expired">Could not load the picture</div>';
  }
}
function openImageOverlay(url) {
  var ov = $('imgOverlay');
  if (!ov) return;
  ov.querySelector('img').src = url;
  ov.hidden = false;
}
function closeImageOverlay() {
  var ov = $('imgOverlay');
  if (ov) ov.hidden = true;
}

function buildNoteEl(n) {
  var root = document.createElement('div');
  if (n.kind === 'status') {
    root.className = 'statusnote';
    root.textContent = n.statusText || '';
    return root;
  }
  if (n.kind === 'image') {
    // Build 5 §1.3/§3.5: a picture sent as its own item — the reply
    // bubble's shell, no "answered in …" line (it answers no note).
    var item = document.createElement('div');
    item.className = 'note theirs';
    var ib = document.createElement('div');
    ib.className = 'bubble';
    var iInner = '';
    if (n.hasReplyImage) iInner += imageBlockHtml(n);
    if (n.reply) iInner += '<div>' + esc(n.reply) + '</div>';
    iInner += '<div class="when">' + esc(fmtWhen(n.createdAt)) + '</div>';
    ib.innerHTML = iInner;
    item.appendChild(ib);
    root.appendChild(item);
    var iHolder = root.querySelector('[data-img]');
    if (iHolder) loadNoteImage(iHolder, n);
    return root;
  }
  var mine = document.createElement('div');
  mine.className = 'note mine';
  var bubble = document.createElement('div');
  bubble.className = 'bubble';
  var inner = '';
  if (n.audioExpired) {
    inner += '<div class="expired">Audio expired — kept for 30 days</div>';
  } else if (n.hasNoteAudio) {
    inner += '<div class="clip" data-clip="note">' + clipButtonHtml('note', n.durationMs) + '</div>';
  }
  if (n.transcript) inner += '<div class="transcript">' + esc(n.transcript) + '</div>';
  inner += '<div class="when">' + esc(fmtWhen(n.createdAt)) + '</div>';
  bubble.innerHTML = inner;
  mine.appendChild(bubble);
  var chipWrap = document.createElement('div');
  chipWrap.innerHTML = chipHtml(n.triage);
  if (chipWrap.firstChild) mine.appendChild(chipWrap.firstChild);
  if (n.status === 'waiting') {
    var st = document.createElement('div');
    st.className = 'steps'; st.textContent = 'Waiting for Muse…';
    mine.appendChild(st);
  } else if (n.status === 'working') {
    var st2 = document.createElement('div');
    st2.className = 'steps'; st2.textContent = 'Muse is answering…';
    mine.appendChild(st2);
  }
  root.appendChild(mine);

  if (n.reply) {
    var theirs = document.createElement('div');
    theirs.className = 'note theirs';
    var rb = document.createElement('div');
    rb.className = 'bubble';
    // Build 5, Art Desk §3.1 fixed order: image, text, play button,
    // when line. The image block leads when the reply carries one.
    var rInner = '';
    if (n.hasReplyImage) rInner += imageBlockHtml(n);
    rInner += '<div>' + esc(n.reply) + '</div>';
    if (n.audioExpired) {
      rInner += '<div class="expired" style="margin-top:6px">Reply audio expired — kept for 30 days</div>';
    } else if (n.hasReplyAudio) {
      rInner += '<div class="clip" data-clip="reply" style="margin-top:8px">' + clipButtonHtml('reply', null) + '</div>';
    } else {
      rInner += '<div class="clip" data-clip="device" style="margin-top:8px">' +
        '<button class="clipbtn" type="button">▶ Hear it · instant voice</button></div>';
    }
    var whenText = fmtWhen(n.repliedAt || n.createdAt);
    if (n.repliedAt && n.createdAt) {
      var elapsed = fmtElapsed(new Date(n.repliedAt) - new Date(n.createdAt));
      if (elapsed) whenText += ' · answered in ' + elapsed;
    }
    rInner += '<div class="when">' + esc(whenText) + '</div>';
    rb.innerHTML = rInner;
    theirs.appendChild(rb);
    root.appendChild(theirs);
    var rHolder = root.querySelector('[data-img]');
    if (rHolder) loadNoteImage(rHolder, n);
  }
  wireClipButtons(root, n);
  return root;
}
function wireClipButtons(root, n) {
  root.querySelectorAll('[data-clip]').forEach(function (holder) {
    var btn = holder.querySelector('.clipbtn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var which = holder.getAttribute('data-clip');
      if (which === 'device') { speakDevice(n, true); return; }
      loadAndPlayClip(holder, n, which);
    });
  });
}
function releaseLoadedClip() {
  if (!loadedClip) return;
  try { loadedClip.audio.pause(); } catch (e) {}
  URL.revokeObjectURL(loadedClip.url);
  var prev = noteEls.get(loadedClip.noteId);
  if (prev) {
    var holder = prev.root.querySelector('[data-clip="' + loadedClip.which + '"]');
    if (holder) {
      var n = notes.find(function (x) { return x.id === loadedClip.noteId; });
      holder.innerHTML = clipButtonHtml(loadedClip.which, n ? n.durationMs : null);
      wireClipButtons(prev.root, n);
    }
  }
  loadedClip = null;
}
async function loadAndPlayClip(holder, n, which) {
  releaseLoadedClip();
  holder.innerHTML = '<span style="color:var(--muted)">Loading…</span>';
  try {
    var res = await fetch(apiUrl('/api/notes/' + n.id + (which === 'note' ? '/audio' : '/reply-audio')),
      { headers: apiHeaders() });
    if (!res.ok) throw new Error('backend ' + res.status);
    var blob = await res.blob();
    var url = URL.createObjectURL(blob);
    var audio = new Audio(url);
    holder.innerHTML = '';
    audio.controls = true;
    holder.appendChild(audio);
    loadedClip = { noteId: n.id, which: which, url: url, audio: audio };
    audio.play().catch(function () {});
    if (which === 'reply') trackRecordedPlayback(n, audio, 0);
  } catch (e) {
    holder.innerHTML = '<span class="expired">Could not load the audio (' + esc(e.message) + ')</span>';
  }
}
function renderThread() {
  var thread = $('thread');
  var seen = new Set();
  var stickBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 140;
  notes.forEach(function (n) {
    seen.add(n.id);
    var sig = noteSignature(n);
    var existing = noteEls.get(n.id);
    if (existing && existing.sig === sig) return;
    var el = buildNoteEl(n);
    if (existing) thread.replaceChild(el, existing.root);
    else thread.appendChild(el);
    noteEls.set(n.id, { root: el, sig: sig });
    if (n.status === 'waiting' || n.status === 'working') seenPending.add(n.id);
  });
  // drop elements for notes no longer listed
  noteEls.forEach(function (entry, id) {
    if (!seen.has(id)) {
      entry.root.remove();
      noteEls.delete(id);
      if (imgUrls[id]) { URL.revokeObjectURL(imgUrls[id]); delete imgUrls[id]; }
    }
  });
  // keep chronological order
  var ordered = notes.map(function (n) { var e = noteEls.get(n.id); return e ? e.root : null; }).filter(Boolean);
  ordered.forEach(function (el) { thread.appendChild(el); });
  if (stickBottom) thread.scrollTop = thread.scrollHeight;
}

// ---------------------------------------------------------------- speech
// A reply counts as HEARD only when its playback finishes. Starting a
// playback opens a progress record; finishing closes it. A page that
// loads with an unfinished, still-young record resumes the reply —
// repeating a few words beats swallowing the rest of the sentence.
function estimateMs(text) {
  var words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return 2400 + words * 380; // ~2.6 words/sec speaking pace + floor
}
function openProgress(noteId, voiceKind, positionMs) {
  var note = notes.find(function (x) { return x.id === noteId; });
  saveJson(LS_PROGRESS, {
    noteId: noteId, voice: voiceKind, startedAt: Date.now(),
    positionMs: positionMs || 0,
    estMs: note ? estimateMs(note.reply) : 5000
  });
  renderDiag();
}
function updateProgress(positionMs) {
  var p = loadJson(LS_PROGRESS, null);
  if (!p) return;
  p.positionMs = positionMs;
  saveJson(LS_PROGRESS, p);
}
function completePlayback(noteId) {
  heard[noteId] = true;
  saveJson(LS_HEARD, heard);
  lastHeardId = noteId;
  var p = loadJson(LS_PROGRESS, null);
  if (p && p.noteId === noteId) localStorage.removeItem(LS_PROGRESS);
  $('resumeSlot').innerHTML = '';
  renderDiag();
}
function pickDeviceVoice() {
  var voices = (window.speechSynthesis ? speechSynthesis.getVoices() : []) || [];
  var novelty = ['albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles',
    'cellos', 'deranged', 'good news', 'hysterical', 'pipe organ',
    'trinoids', 'whisper', 'zarvox', 'junior', 'ralph', 'fred', 'kathy',
    'princess', 'bruce', 'vicki'];
  var en = voices.filter(function (v) {
    return /^en([-_]|$)/i.test(v.lang) &&
      !novelty.some(function (bad) { return v.name.toLowerCase().indexOf(bad) >= 0; });
  });
  if (!en.length) return null;
  var premium = en.find(function (v) { return /enhanced|premium/i.test(v.name); });
  if (premium) return premium;
  var named = ['aaron', 'daniel', 'alex', 'arthur', 'google uk english male', 'microsoft guy', 'microsoft davis'];
  for (var i = 0; i < named.length; i++) {
    var hit = en.find(function (v) { return v.name.toLowerCase().indexOf(named[i]) >= 0; });
    if (hit) return hit;
  }
  return en[0];
}
function speakDevice(note, manual) {
  if (!window.speechSynthesis || !note.reply) return;
  speechSynthesis.cancel();
  openProgress(note.id, 'device', 0);
  var u = new SpeechSynthesisUtterance(note.reply);
  var v = pickDeviceVoice();
  if (v) u.voice = v;
  u.rate = 1.0; u.pitch = 1.0;
  u.onend = function () { completePlayback(note.id); };
  u.onerror = function () { completePlayback(note.id); };
  speechSynthesis.speak(u);
}
function trackRecordedPlayback(note, audio, resumeFromMs) {
  openProgress(note.id, 'recorded', resumeFromMs || 0);
  var lastWrite = 0;
  audio.ontimeupdate = function () {
    var now = Date.now();
    if (now - lastWrite > 500) {
      lastWrite = now;
      updateProgress(Math.floor(audio.currentTime * 1000));
    }
  };
  audio.onended = function () { completePlayback(note.id); };
}
async function speakReply(note) {
  // Prefer Muse's recorded voice; the instant device voice is the
  // floor, never removed — it speaks whenever the recording cannot.
  if (note.hasReplyAudio && settings.baseUrl) {
    try {
      var ctrl = new AbortController();
      var killer = setTimeout(function () { ctrl.abort(); }, 6000);
      var res = await fetch(apiUrl('/api/notes/' + note.id + '/reply-audio'),
        { headers: apiHeaders(), signal: ctrl.signal });
      clearTimeout(killer);
      if (!res.ok) throw new Error('backend ' + res.status);
      var blob = await res.blob();
      releaseLoadedClip();
      var url = URL.createObjectURL(blob);
      var holder = null;
      var entry = noteEls.get(note.id);
      if (entry) holder = entry.root.querySelector('[data-clip="reply"]');
      if (holder) {
        holder.innerHTML = '';
        var audio = new Audio(url);
        audio.controls = true;
        holder.appendChild(audio);
        loadedClip = { noteId: note.id, which: 'reply', url: url, audio: audio };
        trackRecordedPlayback(note, audio, 0);
        var played = await audio.play().then(function () { return true; }).catch(function () { return false; });
        if (played) return;
      } else {
        scratchAudio.src = url;
        trackRecordedPlayback(note, scratchAudio, 0);
        var ok = await scratchAudio.play().then(function () { return true; }).catch(function () { return false; });
        if (ok) return;
      }
    } catch (e) { /* fall through to the device voice */ }
  }
  speakDevice(note, false);
}
function checkAutoSpeak() {
  notes.forEach(function (n) {
    if (n.status === 'replied' && n.reply && seenPending.has(n.id) && !heard[n.id]) {
      seenPending.delete(n.id);
      speakReply(n);
    }
  });
}
var resumeAttempted = false;
function maybeResumePlayback() {
  if (resumeAttempted) return;
  var p = loadJson(LS_PROGRESS, null);
  if (!p || heard[p.noteId]) return;
  var note = notes.find(function (x) { return x.id === p.noteId; });
  if (!note || !note.reply) return;
  resumeAttempted = true;
  var elapsed = Date.now() - p.startedAt;
  if (elapsed > p.estMs + 30000) {
    // Left unfinished so long ago it would have ended anyway: close it
    // quietly rather than speaking a stale reply out of nowhere.
    completePlayback(p.noteId);
    return;
  }
  var slot = $('resumeSlot');
  var attempt = async function () {
    slot.innerHTML = '';
    if (p.voice === 'recorded' && note.hasReplyAudio) {
      try {
        var res = await fetch(apiUrl('/api/notes/' + note.id + '/reply-audio'), { headers: apiHeaders() });
        if (!res.ok) throw new Error('backend ' + res.status);
        var blob = await res.blob();
        var url = URL.createObjectURL(blob);
        var audio = new Audio(url);
        audio.currentTime = Math.max(0, (p.positionMs - 750) / 1000);
        trackRecordedPlayback(note, audio, Math.max(0, p.positionMs - 750));
        await audio.play();
        releaseLoadedClip();
        loadedClip = { noteId: note.id, which: 'reply', url: url, audio: audio };
        var entry = noteEls.get(note.id);
        var holder = entry ? entry.root.querySelector('[data-clip="reply"]') : null;
        if (holder) { holder.innerHTML = ''; audio.controls = true; holder.appendChild(audio); }
        return;
      } catch (e) { /* fall through to the banner */ }
    } else {
      speakDevice(note, false);
      return;
    }
    showResumeBanner(note, p);
  };
  var showResumeBanner = function (note2) {
    slot.innerHTML = '';
    var div = document.createElement('div');
    div.className = 'offer';
    div.innerHTML = '<span class="grow">A reply was cut off mid-sentence.</span>';
    var btn = document.createElement('button');
    btn.className = 'pill primary'; btn.textContent = '▶ Hear the rest';
    btn.addEventListener('click', function () { slot.innerHTML = ''; speakReply(note2); });
    div.appendChild(btn);
    slot.appendChild(div);
  };
  attempt();
}

// ---------------------------------------------------------------- chrome: conn, diag, settings
function renderConn() {
  var el = $('connState');
  if (!settings.baseUrl) { el.textContent = 'not set up'; el.className = 'conn'; }
  else if (backendOk === true) { el.textContent = 'connected'; el.className = 'conn ok'; }
  else if (backendOk === false) { el.textContent = 'backend unreachable'; el.className = 'conn bad'; }
  else { el.textContent = 'connecting…'; el.className = 'conn'; }
  $('setupBanner').hidden = !!settings.baseUrl;
}
function renderDiag() {
  var p = loadJson(LS_PROGRESS, null);
  var voice;
  if (p && !heard[p.noteId]) voice = 'reply #' + p.noteId + ' cut — will resume';
  else if (lastHeardId) voice = 'last reply heard in full: #' + lastHeardId;
  else {
    var heardIds = Object.keys(heard);
    voice = heardIds.length ? 'last reply heard in full: #' + heardIds[heardIds.length - 1]
      : 'no reply heard in full yet';
  }
  var mic = streamLive() ? 'live' : 'none';
  var be = !settings.baseUrl ? 'not set' : (backendOk === null ? '…' : backendOk ? 'ok' : 'unreachable');
  $('diag').textContent = 'page load #' + bootCount + ' · backend: ' + be +
    ' · mic: ' + mic + ' · voice: ' + voice;
}
$('settingsBtn').addEventListener('click', function () {
  $('baseUrlInput').value = settings.baseUrl;
  $('tokenInput').value = settings.token;
  $('testResult').textContent = '';
  $('settingsPanel').hidden = false;
});
$('closeSettingsBtn').addEventListener('click', function () {
  $('settingsPanel').hidden = true;
});
$('saveSettingsBtn').addEventListener('click', function () {
  settings.baseUrl = $('baseUrlInput').value.trim().replace(/\/+$/, '');
  settings.token = $('tokenInput').value.trim();
  saveJson(LS_SETTINGS, settings);
  backendOk = null;
  renderConn();
  $('settingsPanel').hidden = true;
  fetchNotes();
  showRecoveredIfAny();
});
$('testBtn').addEventListener('click', async function () {
  var url = $('baseUrlInput').value.trim().replace(/\/+$/, '');
  var out = $('testResult');
  if (!url) { out.textContent = 'enter an address first'; out.className = 'bad'; return; }
  out.textContent = 'testing…'; out.className = '';
  try {
    var res = await fetch(url + '/api/health');
    if (!res.ok) throw new Error('backend ' + res.status);
    out.textContent = 'reachable ✓'; out.className = 'ok';
  } catch (e) {
    out.textContent = 'unreachable: ' + e.message; out.className = 'bad';
  }
});

$('imgClose').addEventListener('click', closeImageOverlay);
$('imgOverlay').addEventListener('click', function (ev) {
  if (ev.target === $('imgOverlay')) closeImageOverlay();
});

// ---------------------------------------------------------------- boot
(function init() {
  // The backend address comes from Settings only, typed on this device.
  // It is never taken from a link: a ?backend= parameter here would let a
  // crafted link silently re-point the app (and any token typed later) to
  // someone else's server. (Engineer finding F-1, Dec 26, 2026.)
  renderConn();
  renderDiag();
  showRecoveredIfAny();
  fetchNotes();
  setInterval(function () {
    if (!document.hidden) fetchNotes();
  }, 5000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) fetchNotes();
  });
  if ('serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  if (window.speechSynthesis) {
    speechSynthesis.getVoices();
    speechSynthesis.onvoiceschanged = function () { speechSynthesis.getVoices(); };
  }
})();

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
var LS_FOLD = 'vn.foldOpen';

var settings = loadJson(LS_SETTINGS, { baseUrl: '', token: '' });
var heard = loadJson(LS_HEARD, {});
var foldOpen = loadJson(LS_FOLD, {});   // Build 6 (B-4): long replies John opened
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
    // Build 7 (§2, writer 1): whenever the app is touched, the badge
    // is set from the device's own count — the authority — and the
    // heard set syncs to the backend when it has moved.
    setBadge(unheardReplies().length);
    syncHeard();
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

// ------------------------------------------------------- level meter (S-5)
// While recording, a row of bars carries John's real mic levels — a
// scrolling history of the actual stream's RMS, tapped through an
// AnalyserNode. Real levels or nothing: if the tap can't be built,
// no meter shows. Speaking into a machine vs being listened to is
// the whole difference this makes.
var meterNodes = null, meterTap = null, meterRAF = 0, meterHist = [];
function initLevelMeter() {
  var m = $('levelMeter');
  if (!m || meterNodes) return;
  meterNodes = [];
  for (var i = 0; i < 42; i++) {
    var s = document.createElement('span');
    m.appendChild(s);
    meterNodes.push(s);
  }
}
function startLevelMeter() {
  initLevelMeter();
  var m = $('levelMeter');
  if (!m || !meterNodes || !stream) return;
  try {
    unlockAudio();
    if (!audioCtx) return;
    var src = audioCtx.createMediaStreamSource(stream);
    var an = audioCtx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    meterTap = { src: src, an: an, data: new Uint8Array(an.fftSize) };
    meterHist = [];
    m.classList.add('show');
    var loop = function () {
      if (!meterTap) return;
      meterTap.an.getByteTimeDomainData(meterTap.data);
      var sum = 0;
      for (var i = 0; i < meterTap.data.length; i++) {
        var v = (meterTap.data[i] - 128) / 128;
        sum += v * v;
      }
      var rms = Math.sqrt(sum / meterTap.data.length);
      meterHist.push(rms);
      if (meterHist.length > meterNodes.length) meterHist.shift();
      for (var j = 0; j < meterNodes.length; j++) {
        var val = meterHist[j] || 0;
        meterNodes[j].style.height =
          Math.max(2, Math.min(22, 2 + val * 90)) + 'px';
      }
      meterRAF = requestAnimationFrame(loop);
    };
    loop();
  } catch (e) { meterTap = null; }
}
function stopLevelMeter() {
  if (meterRAF) cancelAnimationFrame(meterRAF);
  meterRAF = 0;
  if (meterTap) {
    try { meterTap.src.disconnect(); } catch (e) {}
    meterTap = null;
  }
  var m = $('levelMeter');
  if (m) m.classList.remove('show');
}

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
  startLevelMeter();
  acquireWakeLock();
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
  stopLevelMeter();
  releaseWakeLock();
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
  // Build 7 (Skeptic C4): the ask-card counter — successful sends
  // only, from this code's first run onward.
  sentCount++;
  localStorage.setItem(LS_SENT, String(sentCount));
  maybeShowPushAsk();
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
// Build 6: bumped whenever the render shape changes, so an upgrade
// re-renders every note once instead of leaving stale DOM behind.
var RENDER_V = 'b6';
function noteSignature(n) {
  // Build 5: the image fields ride the signature — hasReplyImage and
  // the dimensions per the design §3, and replyImageAt per Skeptic
  // C6: a REPLACED image with the same presence and dimensions must
  // still re-render, and only the landing stamp changes then.
  // Build 6: the heard flag (S-2's dot clears without a data change)
  // and the fold state (B-4) ride along for the same reason.
  return JSON.stringify([RENDER_V, n.status, n.transcript, n.reply, n.hasNoteAudio,
    n.hasReplyAudio, n.audioExpired, n.statusText, n.repliedAt,
    n.kind, n.hasReplyImage, n.replyImageWidth, n.replyImageHeight,
    n.replyImageAt,
    n.reply && heard[n.id] ? 'heard' : '',
    n.reply && foldOpen[n.id] ? 'open' : '',
    n.triage ? [n.triage.class, n.triage.state] : null]);
}
function clipButtonHtml(kind, durMs) {
  var label = kind === 'note' ? '▶ Voice note' : "▶ Muse's voice";
  return '<button class="clipbtn" type="button">' + label +
    (durMs ? ' · ' + esc(fmtDur(durMs)) : '') + '</button>';
}
// ------------------------------------------------------- reply text (Build 6)
// B-2: a reply renders as sentence spans so playback can walk a soft
// highlight through it. The timing is an estimate by sentence length —
// there are no word timestamps, and the render says so by staying at
// sentence grain, never finer. B-4: a long reply folds to its first
// stretch with a Read more line — one tap opens it fully, remembered
// per note; the fold never applies to John's own transcripts.
var FOLD_LIMIT = 600, FOLD_SHOW = 300;
function splitSentences(text) {
  var parts = String(text || '').split(/(?<=[.!?…])\s+/);
  return parts.filter(function (s) { return s.length; });
}
function replyTextHtml(n) {
  var text = n.reply || '';
  if (text.length > FOLD_LIMIT && !foldOpen[n.id]) {
    var cut = text.slice(0, FOLD_SHOW);
    var sp = cut.lastIndexOf(' ');
    if (sp > 120) cut = cut.slice(0, sp);
    return '<div class="replytext folded">' + esc(cut) + '…' +
      '<div class="fade"></div></div>' +
      '<button class="readmore" type="button">Read more</button>';
  }
  var sents = splitSentences(text);
  if (sents.length < 2) return '<div class="replytext">' + esc(text) + '</div>';
  return '<div class="replytext">' + sents.map(function (s) {
    return '<span class="sent">' + esc(s) + '</span>';
  }).join(' ') + '</div>';
}
function sentenceFractions(text) {
  // Cumulative character-share boundaries per sentence: sentence i
  // owns the stretch of the recording proportional to its length.
  var sents = splitSentences(text);
  var total = sents.reduce(function (a, s) { return a + s.length + 1; }, 0) || 1;
  var acc = 0;
  return sents.map(function (s) {
    var start = acc / total;
    acc += s.length + 1;
    return { start: start, end: acc / total };
  });
}
function updateSentenceHighlight(n, audio, durSecs) {
  var entry = noteEls.get(n.id);
  if (!entry || !durSecs || !isFinite(durSecs)) return;
  var spans = entry.root.querySelectorAll('.sent');
  if (!spans.length) return;
  var fracs = sentenceFractions(n.reply);
  var f = audio.currentTime / durSecs;
  for (var i = 0; i < spans.length; i++) {
    var on = fracs[i] && f >= fracs[i].start && f < fracs[i].end;
    spans[i].classList.toggle('cursent', !!on);
  }
}
function clearSentenceHighlight(noteId) {
  var entry = noteEls.get(noteId);
  if (!entry) return;
  entry.root.querySelectorAll('.sent').forEach(function (s) {
    s.classList.remove('cursent');
  });
}
// S-3: the waiting/working line ticks — a live elapsed turns a frozen
// sentence ("is it stuck?") into information ("still coming, 0:12").
function stepsText(state, sinceIso) {
  var label = state === 'working' ? 'Muse is answering…' : 'Waiting for Muse…';
  var t = new Date(sinceIso).getTime();
  if (isNaN(t)) return label;
  return label + ' ' + fmtDur(Date.now() - t);
}
function tickSteps() {
  var thread = $('thread');
  if (!thread || !thread.querySelectorAll) return;
  thread.querySelectorAll('.steps').forEach(function (el) {
    if (el.vnSince) el.textContent = stepsText(el.vnState, el.vnSince);
  });
}
// S-1: day dividers — the thread gains a spine. Labels are the day's
// own name (Today / Yesterday / Tue, Dec 23), recomputed each render.
var dayDividers = new Map();   // dayKey -> element
function dayKeyOf(iso) {
  var d = new Date(iso);
  return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
}
function dayLabelOf(iso) {
  var d = new Date(iso);
  var now = new Date();
  var yest = new Date(now.getTime() - 86400000);
  if (dayKeyOf(iso) === dayKeyOf(now.toISOString())) return 'Today';
  if (dayKeyOf(iso) === dayKeyOf(yest.toISOString())) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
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
  if (n.status === 'waiting' || n.status === 'working') {
    // S-3: the line ticks (see tickSteps) — vnSince/vnState carry the
    // metadata the 1-second updater needs.
    var st = document.createElement('div');
    st.className = 'steps';
    st.vnSince = n.createdAt; st.vnState = n.status;
    st.textContent = stepsText(n.status, n.createdAt);
    mine.appendChild(st);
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
    rInner += replyTextHtml(n);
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
    // S-2: the unheard dot — a reply John hasn't heard in full says
    // so at a glance. (A standalone picture's caption has no voice to
    // hear; it never wears the dot — that branch returns earlier.)
    var dot = heard[n.id] ? '' : '<span class="unheard-dot"></span>';
    rInner += '<div class="when">' + dot + esc(whenText) + '</div>';
    rb.innerHTML = rInner;
    theirs.appendChild(rb);
    root.appendChild(theirs);
    var more = root.querySelector('.readmore');
    if (more) more.addEventListener('click', function () {
      foldOpen[n.id] = true;
      saveJson(LS_FOLD, foldOpen);
      renderThread();
    });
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
  clearSentenceHighlight(loadedClip.noteId);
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
// ------------------------------------------------------- the player (Build 6, B-1)
// Our own player, in the app's language: a round play/pause button, a
// row of bars computed from the actual audio, a sweep as it plays,
// tap-to-seek on the bars, and a speed chip for re-listening. It
// replaces the browser's native player everywhere a clip plays in the
// thread. Judged by what this conversation needs — hearing a reply
// again, finding the one sentence — not by any other app's shape.
var PEAK_BARS = 42;
var peaksCache = {};   // "id:which" -> [0..1] peaks (this page session)
async function computePeaks(blob, key) {
  if (peaksCache[key]) return peaksCache[key];
  try {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    var buf = await blob.arrayBuffer();
    var decoded = await audioCtx.decodeAudioData(buf.slice(0));
    var ch = decoded.getChannelData(0);
    var peaks = [];
    var per = Math.max(1, Math.floor(ch.length / PEAK_BARS));
    for (var i = 0; i < PEAK_BARS; i++) {
      var max = 0;
      for (var j = i * per; j < Math.min(ch.length, (i + 1) * per); j += 16) {
        var v = Math.abs(ch[j]);
        if (v > max) max = v;
      }
      peaks.push(max);
    }
    peaksCache[key] = peaks;
    return peaks;
  } catch (e) { return null; }   // undecodable here — flat bars, player still works
}
function buildPlayer(holder, n, which, blob, url, audio, opts) {
  opts = opts || {};
  var key = n.id + ':' + which;
  holder.innerHTML = '';
  var wrap = document.createElement('div');
  wrap.className = 'player';
  var btn = document.createElement('button');
  btn.className = 'pbtn'; btn.type = 'button';
  btn.setAttribute('aria-label', 'Play or pause');
  btn.textContent = '▶';
  var wave = document.createElement('div');
  wave.className = 'wave';
  var bars = [];
  for (var i = 0; i < PEAK_BARS; i++) {
    var s = document.createElement('span');
    s.style.height = '22%';
    wave.appendChild(s);
    bars.push(s);
  }
  var time = document.createElement('span');
  time.className = 'ptime';
  var speed = document.createElement('button');
  speed.className = 'speed'; speed.type = 'button';
  speed.textContent = '1×';
  wrap.appendChild(btn); wrap.appendChild(wave);
  wrap.appendChild(time); wrap.appendChild(speed);
  holder.appendChild(wrap);

  var speeds = [1, 1.5, 2], speedIdx = 0;
  speed.addEventListener('click', function () {
    speedIdx = (speedIdx + 1) % speeds.length;
    audio.playbackRate = speeds[speedIdx];
    speed.textContent = speeds[speedIdx] + '×';
  });
  btn.addEventListener('click', function () {
    if (audio.paused) audio.play().catch(function () {});
    else audio.pause();
  });
  // Effective duration: some containers (MediaRecorder webm) report
  // Infinity until they are seeked through. Fall back to what the
  // record knows — a note's stored duration, or the app's standing
  // speaking-pace estimate for a reply — so the sweep, the seek, and
  // the sentence highlight still move honestly.
  var fallbackMs = which === 'note' ? (n.durationMs || 0) : estimateMs(n.reply);
  function durS() {
    var d = audio.duration;
    if (d && isFinite(d) && d > 0) return d;
    return fallbackMs ? fallbackMs / 1000 : 0;
  }
  function paint() {
    var dur = durS();
    var cur = audio.currentTime || 0;
    var frac = dur > 0 ? cur / dur : 0;
    for (var i = 0; i < bars.length; i++) {
      bars[i].classList.toggle('on', i / bars.length <= frac);
    }
    time.textContent = fmtDur(cur * 1000) +
      (dur > 0 ? ' / ' + fmtDur(dur * 1000) : '');
    btn.textContent = audio.paused ? '▶' : '❚❚';
  }
  audio.addEventListener('timeupdate', function () {
    paint();
    if (which === 'reply') updateSentenceHighlight(n, audio, durS());
  });
  audio.addEventListener('play', paint);
  audio.addEventListener('pause', paint);
  audio.addEventListener('loadedmetadata', paint);
  audio.addEventListener('ended', function () {
    paint();
    clearSentenceHighlight(n.id);
  });
  wave.addEventListener('pointerdown', function (ev) {
    var dur = durS();
    if (!dur) return;
    var rect = wave.getBoundingClientRect();
    var f = (ev.clientX - rect.left) / rect.width;
    audio.currentTime = Math.max(0, Math.min(dur - 0.05, f * dur));
    paint();
  });
  computePeaks(blob, key).then(function (peaks) {
    if (!peaks) return;
    for (var i = 0; i < bars.length; i++) {
      bars[i].style.height = Math.max(10, Math.round(peaks[i] * 100)) + '%';
    }
  });
  paint();
  return { audio: audio };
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
    buildPlayer(holder, n, which, blob, url, audio, {});
    loadedClip = { noteId: n.id, which: which, url: url, audio: audio };
    if (which === 'reply') trackRecordedPlayback(n, audio, 0);
    audio.play().catch(function () {});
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
  // keep chronological order — with S-1's day dividers interleaved:
  // a divider rides in front of the first note of each day.
  var ordered = notes.map(function (n) { var e = noteEls.get(n.id); return e ? e.root : null; }).filter(Boolean);
  var usedDays = new Set();
  var prevDay = null;
  ordered.forEach(function (el, i) {
    var k = dayKeyOf(notes[i].createdAt);
    if (k !== prevDay) {
      prevDay = k;
      usedDays.add(k);
      var div = dayDividers.get(k);
      if (!div) {
        div = document.createElement('div');
        div.className = 'statusnote daydiv';
        dayDividers.set(k, div);
      }
      div.textContent = dayLabelOf(notes[i].createdAt);
      thread.appendChild(div);
    }
    thread.appendChild(el);
  });
  dayDividers.forEach(function (div, k) {
    if (!usedDays.has(k)) { div.remove(); dayDividers.delete(k); }
  });
  if (stickBottom) thread.scrollTop = thread.scrollHeight;
  updateEmptyState();
  updateUnheardPill();
}
// S-6: an empty thread introduces itself in one breath — what this
// place is and what to do — instead of a blank screen and an errand.
function updateEmptyState() {
  var el = $('emptyState');
  if (el) el.hidden = notes.length !== 0;
}
// B-3: "take me to what I haven't heard" — a small pill when unheard
// replies exist and the first of them is off-screen; one tap goes to
// it and plays it. Then it is quiet again.
function unheardReplies() {
  return notes.filter(function (n) {
    return n.kind !== 'image' && n.status === 'replied' && n.reply && !heard[n.id];
  });
}
function updateUnheardPill() {
  var pill = $('unheardPill');
  if (!pill) return;
  var un = unheardReplies();
  if (!un.length) { pill.hidden = true; return; }
  var show = true;
  try {
    var first = noteEls.get(un[0].id);
    if (first && first.root.getBoundingClientRect) {
      var tr = $('thread').getBoundingClientRect();
      var r = first.root.getBoundingClientRect();
      if (r.bottom > tr.top + 8 && r.top < tr.bottom - 8) show = false;
    }
  } catch (e) { /* geometry unavailable — showing the pill is the safe side */ }
  pill.textContent = '↓ ' + un.length + ' unheard';
  pill.hidden = !show;
}
function jumpToUnheard() {
  var un = unheardReplies();
  if (!un.length) return;
  var n = un[0];
  var entry = noteEls.get(n.id);
  if (entry && entry.root.scrollIntoView) {
    entry.root.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  speakReply(n);
  setTimeout(updateUnheardPill, 700);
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
  updateUnheardPill();
  // Build 7: a heard change moves the badge and the server sync.
  setBadge(unheardReplies().length);
  syncHeard();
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
        var audio = new Audio(url);
        buildPlayer(holder, note, 'reply', blob, url, audio, {});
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
        if (holder) buildPlayer(holder, note, 'reply', blob, url, audio, {});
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

// ---------------------------------------------------------------- push (Build 7)
// Web Push + the icon badge (Engineer push design §1/§2). The badge
// is the unheard-reply count — the same set unheardReplies() counts,
// so the icon, the pill, and the dots can never disagree. Heard truth
// lives here on the device; the client sets the badge from its own
// count on every contact, and syncs its heard set to the backend
// (union-merge, and the stored set is adopted back — a fresh copy
// inherits the thread's heard history, Skeptic C2).
var LS_PUSH = 'vn.push';
var LS_SENT = 'vn.sentCount';
var LS_ASKED = 'vn.pushAsked';
var pushState = loadJson(LS_PUSH, {});
var sentCount = parseInt(localStorage.getItem(LS_SENT) || '0', 10) || 0;
var lastHeardSync = '';
function pushInstalled() {
  return (window.matchMedia &&
    window.matchMedia('(display-mode: standalone)').matches) ||
    navigator.standalone === true;
}
function pushSupported() {
  return pushInstalled() && 'PushManager' in window &&
    'Notification' in window && 'serviceWorker' in navigator;
}
function setBadge(n) {
  try {
    if (!('setAppBadge' in navigator)) return;
    if (n > 0) navigator.setAppBadge(n).catch(function () {});
    else navigator.clearAppBadge().catch(function () {});
  } catch (e) { /* the badge is a surface, never a blocker */ }
}
function heardIdsList() {
  return Object.keys(heard).map(Number).filter(function (x) { return !isNaN(x); });
}
function adoptHeard(ids) {
  if (!Array.isArray(ids)) return;
  var changed = false;
  ids.forEach(function (id) {
    if (!heard[id]) { heard[id] = true; changed = true; }
  });
  if (changed) {
    saveJson(LS_HEARD, heard);
    renderThread();
  }
}
async function syncHeard(force) {
  if (!pushState.subscriptionId || !settings.baseUrl) return;
  var ids = heardIdsList();
  var key = ids.slice().sort(function (a, b) { return a - b; }).join(',');
  if (!force && key === lastHeardSync) return;
  lastHeardSync = key;
  try {
    var res = await fetch(apiUrl('/api/push/heard'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ subscriptionId: pushState.subscriptionId, heardIds: ids })
    });
    if (!res.ok) return;
    var data = await res.json();
    adoptHeard(data.heardIds);
    if (typeof data.badge === 'number') setBadge(data.badge);
  } catch (e) { lastHeardSync = ''; }
}
function urlB64ToUint8Array(b64) {
  var pad = '='.repeat((4 - (b64.length % 4)) % 4);
  var raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  var out = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
async function pushRegistration() {
  return navigator.serviceWorker.ready;
}
async function subscribeAndSync() {
  var reg = await pushRegistration();
  var keyRes = await fetch(apiUrl('/api/push/vapid-key'), { headers: apiHeaders() });
  var keyData = await keyRes.json();
  if (!keyData.publicKey) throw new Error('no push key served');
  var sub = await reg.pushManager.getSubscription();
  if (sub) {
    var current = sub.options && sub.options.applicationServerKey;
    var served = urlB64ToUint8Array(keyData.publicKey);
    var match = current && current.byteLength === served.byteLength &&
      new Uint8Array(current).every(function (v, i) { return v === served[i]; });
    if (!match) { await sub.unsubscribe(); sub = null; }
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlB64ToUint8Array(keyData.publicKey)
    });
  }
  var res = await fetch(apiUrl('/api/push/subscriptions'), {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ subscription: sub.toJSON(), heardIds: heardIdsList() })
  });
  if (!res.ok) throw new Error('subscribe failed: backend ' + res.status);
  var data = await res.json();
  pushState = { subscriptionId: data.subscriptionId, endpoint: sub.endpoint };
  saveJson(LS_PUSH, pushState);
  lastHeardSync = '';
  adoptHeard(data.heardIds);
  if (typeof data.badge === 'number') setBadge(data.badge);
  syncHeard(true);
}
async function ensurePushSubscription() {
  if (!pushSupported() || !settings.baseUrl) { renderPushRow(); return; }
  if (Notification.permission !== 'granted') { renderPushRow(); return; }
  try { await subscribeAndSync(); } catch (e) { /* next load retries */ }
  renderPushRow();
}
async function enablePush() {
  // The permission request must ride the tap itself — nothing awaits
  // before it (§1.7).
  if (!pushSupported()) return;
  var perm;
  try { perm = await Notification.requestPermission(); }
  catch (e) { perm = Notification.permission; }
  localStorage.setItem(LS_ASKED, '1');
  hidePushAsk();
  if (perm !== 'granted') { renderPushRow(); return; }
  try { await subscribeAndSync(); } catch (e) {}
  renderPushRow();
}
async function disablePush() {
  try {
    var reg = await pushRegistration();
    var sub = await reg.pushManager.getSubscription();
    var endpoint = (sub && sub.endpoint) || pushState.endpoint;
    if (sub) await sub.unsubscribe();
    if (endpoint && settings.baseUrl) {
      await fetch(apiUrl('/api/push/unsubscribe'), {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ endpoint: endpoint })
      });
    }
  } catch (e) { /* the row re-renders from live state either way */ }
  pushState = {};
  saveJson(LS_PUSH, pushState);
  setBadge(0);
  renderPushRow();
}
function renderPushRow() {
  var stateEl = $('pushState'), btn = $('pushToggle');
  if (!stateEl || !btn) return;
  if (!pushInstalled()) {
    stateEl.textContent = 'Not available in this copy — add Buzz to your ' +
      'Home Screen (Share → Add to Home Screen), then open it from there.';
    btn.hidden = true;
    return;
  }
  if (!('PushManager' in window) || !('Notification' in window)) {
    stateEl.textContent = 'Not available in this copy.';
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  if (Notification.permission === 'denied') {
    stateEl.textContent = 'Blocked — turn alerts on in iOS Settings → ' +
      'Notifications → Buzz. The app will never ask again on its own.';
    btn.hidden = true;
    return;
  }
  if (Notification.permission === 'granted' && pushState.subscriptionId) {
    stateEl.textContent = 'On — your phone buzzes when a reply lands, ' +
      'and the icon counts what you haven\'t heard.';
    btn.textContent = 'Turn off';
    btn.onclick = disablePush;
    return;
  }
  stateEl.textContent = 'Off — no buzz when a reply lands.';
  btn.textContent = 'Turn on';
  btn.onclick = enablePush;
}
// The one contextual prompt (§1.7): shown once, after the second
// note sent from the installed copy — the moment the wait for a
// reply is a felt thing. The counter (Skeptic C4) starts at 0 when
// this code first runs, on every install including John's existing
// one, so it can never fire on upgrade day. Dismissal is forever;
// the Settings row remains the standing door.
function maybeShowPushAsk() {
  var slot = $('pushAskSlot');
  if (!slot) return;
  if (!pushSupported() || localStorage.getItem(LS_ASKED) ||
      sentCount < 2 || Notification.permission !== 'default') {
    slot.innerHTML = '';
    return;
  }
  if (slot.firstChild) return;
  var div = document.createElement('div');
  div.className = 'offer';
  div.innerHTML = '<span class="grow">Want a buzz when my reply lands? ' +
    'Your phone can buzz and the icon will count what you haven\'t heard.</span>';
  var yes = document.createElement('button');
  yes.className = 'pill primary'; yes.textContent = 'Turn on reply alerts';
  yes.addEventListener('click', enablePush);
  var no = document.createElement('button');
  no.className = 'pill'; no.textContent = 'Not now';
  no.addEventListener('click', function () {
    localStorage.setItem(LS_ASKED, '1');
    hidePushAsk();
  });
  div.appendChild(yes); div.appendChild(no);
  slot.appendChild(div);
}
function hidePushAsk() {
  var slot = $('pushAskSlot');
  if (slot) slot.innerHTML = '';
}
// Rider R-1 (record limb only, Skeptic C9): a screen wake lock while
// recording, so a long take never fights the sleep timer. Acquired
// from the mic tap's gesture, released at stop, re-acquired if the
// page returns mid-take.
var wakeLock = null;
async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', function () { wakeLock = null; });
    }
  } catch (e) { /* a nicety — recording never depends on it */ }
}
function releaseWakeLock() {
  if (wakeLock) {
    try { wakeLock.release(); } catch (e) {}
    wakeLock = null;
  }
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
  var text = 'page load #' + bootCount + ' · backend: ' + be +
    ' · mic: ' + mic + ' · voice: ' + voice;
  // S-4: the machinery line lives in Settings now. On the main
  // surface it appears only when something is actually wrong — the
  // backend unreachable, or a reply cut and waiting to resume.
  var full = $('diagSettings');
  if (full) full.textContent = text;
  var alert = backendOk === false || !!(p && !heard[p.noteId]);
  $('diag').textContent = alert ? text : '';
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
  updateEmptyState();
  renderPushRow();
  ensurePushSubscription();
  maybeShowPushAsk();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (ev) {
      if (ev.data && ev.data.type === 'push-resubscribe') {
        ensurePushSubscription();
      }
    });
  }
  showRecoveredIfAny();
  fetchNotes();
  setInterval(function () {
    if (!document.hidden) fetchNotes();
  }, 5000);
  setInterval(tickSteps, 1000);
  var threadEl = $('thread');
  if (threadEl) threadEl.addEventListener('scroll', updateUnheardPill);
  var pill = $('unheardPill');
  if (pill) pill.addEventListener('click', jumpToUnheard);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      fetchNotes();
      // R-1: a take still in progress re-acquires its wake lock.
      if (recorder && recorder.state === 'recording') acquireWakeLock();
    }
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

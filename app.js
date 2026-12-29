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
var currentActivity = null;   // Build 9: the /api/activity singleton snapshot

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
// Build 8 (John's home-screen screenshot, Dec 27; Engineer §16,
// E-070): a fresh context starts with no heard set at all, so the
// ENTIRE history counted as unheard — the pill read "↓ 66 unheard"
// on first launch. The first-run baseline, as ruled:
//   - First run ⟺ vn.heard is ABSENT entirely (getItem === null).
//     A present-but-empty vn.heard is NOT a first run — no baseline.
//   - On first run, in the same task that processes the first
//     successful fetch's response and BEFORE the pill is first
//     rendered: every reply in that response is written into heard,
//     vn.heard is persisted ALWAYS (even an empty seed — first run
//     fires at most once per context), and only then syncHeard()
//     runs (seed-then-sync; the union-merge carries the baseline
//     into this install's own subscription row only).
//   - A reply first seen in any later fetch counts unheard
//     normally. The baseline derives from the thread, locally —
//     §16.3 strikes any cross-subscription adoption, and none is
//     built.
function seedHeardOnFirstRun() {
  if (localStorage.getItem(LS_HEARD) !== null) return;
  notes.forEach(function (n) {
    if (n.kind !== 'image' && n.status === 'replied' && n.reply && !heard[n.id]) {
      heard[n.id] = true;
    }
  });
  saveJson(LS_HEARD, heard);
  syncHeard();
}
async function fetchNotes() {
  if (!settings.baseUrl) { backendOk = null; renderConn(); return; }
  try {
    var data = await apiGet('/api/notes?limit=200');
    backendOk = true;
    notes = data.notes || [];
    // §16: the baseline is computed and persisted synchronously
    // here, before renderThread renders the pill for the first time.
    seedHeardOnFirstRun();
    renderThread();
    fetchActivity();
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

// ---------------------------------------------------------- activity line (Build 9)
// The line under the header says what Muse is doing right now —
// real status only, never invented: a per-note step written by the
// answering agent while that note is in flight wins; otherwise the
// /api/activity singleton, while it is fresh (15 minutes).
async function fetchActivity() {
  if (!settings.baseUrl) return;
  try {
    var data = await apiGet('/api/activity');
    currentActivity = {
      activity: data.activity || null,
      activityAt: data.activityAt || null,
      noteId: data.noteId != null ? data.noteId : null
    };
    renderActivity();
  } catch (e) { /* silent — the line just doesn't update */ }
}
function renderActivity() {
  var el = $('activityLine');
  if (!el) return;
  var text = null;
  // (1) the newest in-flight note carrying a step.
  for (var i = notes.length - 1; i >= 0; i--) {
    var n = notes[i];
    var inFlight = n.status === 'waiting' || n.status === 'working' ||
      (n.kind === 'live' && n.status === 'assembled');
    if (inFlight && n.activity) { text = n.activity; break; }
  }
  // (2) the singleton, while fresh.
  if (!text && currentActivity && currentActivity.activity &&
      currentActivity.activityAt) {
    var age = Date.now() - new Date(currentActivity.activityAt).getTime();
    if (!isNaN(age) && age <= 15 * 60000) text = currentActivity.activity;
  }
  if (text) {
    el.hidden = false;
    el.textContent = text;
  } else {
    el.hidden = true;
    el.textContent = '';
  }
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
  if (typeof live !== 'undefined' && live) {
    // L-3: one mic owner — the live session has it.
    setRecStatus('Live session in progress — tap the bar above to go back in', false);
    return;
  }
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
var RENDER_V = 'b7-live';
function noteSignature(n) {
  // Build 5: the image fields ride the signature — hasReplyImage and
  // the dimensions per the design §3, and replyImageAt per Skeptic
  // C6: a REPLACED image with the same presence and dimensions must
  // still re-render, and only the landing stamp changes then.
  // Build 6: the heard flag (S-2's dot clears without a data change)
  // and the fold state (B-4) ride along for the same reason.
  // Build 8 (§6.1 + Skeptic C9): all five live render inputs ride —
  // status, transcript presence, statusText (both already here),
  // partial, and liveProvenance.closeReason — so every live
  // transition re-renders the note once.
  return JSON.stringify([RENDER_V, n.status, n.transcript, n.reply, n.hasNoteAudio,
    n.hasReplyAudio, n.audioExpired, n.statusText, n.repliedAt,
    n.kind, n.hasReplyImage, n.replyImageWidth, n.replyImageHeight,
    n.replyImageAt,
    n.partial ? 1 : 0,
    n.liveProvenance ? (n.liveProvenance.closeReason || '') : '',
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
  // Build 8 (§6.1): a live note's pending faces ride the same ticking
  // line — Transcribing… while its transcript is owed, Muse is
  // answering… once claimed — in the existing pattern.
  var label = state === 'working' ? 'Muse is answering…'
    : state === 'live-transcribing' ? 'Transcribing…'
    : state === 'live-answer' ? 'Muse is answering…'
    : state === 'live-open' ? 'Live session in progress…'
    : 'Waiting for Muse…';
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
  // Build 8 (§13 + L-9 + A-2): a live note keys every live face on
  // kind === 'live', and on nothing else. The when line carries the
  // "Live session ·" prefix from the note's first appearance.
  var whenPrefix = n.kind === 'live' ? 'Live session · ' : '';
  var totalLoss = n.kind === 'live' && !n.transcript &&
    !!n.statusText && (n.durationMs === 0 || n.status === 'unintelligible');
  if (n.status === 'unintelligible') {
    // A-2: the terminal face — the §6.4 sentence is the bubble's
    // whole text. No waiting furniture of any kind: no steps line,
    // no reply bubble, no triage chip, no unheard machinery.
    inner += '<div>' + esc(n.statusText || '') + '</div>';
  } else {
    if (n.audioExpired) {
      inner += '<div class="expired">Audio expired — kept for 30 days</div>';
    } else if (n.hasNoteAudio) {
      inner += '<div class="clip" data-clip="note">' + clipButtonHtml('note', n.durationMs) + '</div>';
    }
    if (n.transcript) {
      inner += '<div class="transcript">' + esc(n.transcript) + '</div>';
    } else if (totalLoss) {
      // §14.10: a zero-audio record wears the no-intelligible face,
      // never the partial wording.
      inner += '<div>' + esc(n.statusText) + '</div>';
    }
  }
  inner += '<div class="when">' + esc(whenPrefix + fmtWhen(n.createdAt)) + '</div>';
  bubble.innerHTML = inner;
  mine.appendChild(bubble);
  if (n.status !== 'unintelligible') {
    var chipWrap = document.createElement('div');
    chipWrap.innerHTML = chipHtml(n.triage);
    if (chipWrap.firstChild) mine.appendChild(chipWrap.firstChild);
    // L-9: the partial face — a chip in the note's own bubble area,
    // plain words, a gap count only when the record carries one.
    // Total loss never wears it (§14.10).
    if (n.partial && !totalLoss) {
      var pchip = document.createElement('div');
      pchip.className = 'chip partial';
      var ptext = "Partial — part of this session didn't arrive";
      var gaps = n.liveProvenance && n.liveProvenance.gaps;
      if (gaps && gaps.length) {
        ptext += ' · ' + gaps.length + (gaps.length === 1 ? ' gap' : ' gaps');
      }
      pchip.textContent = ptext;
      mine.appendChild(pchip);
    }
  }
  if (n.status === 'waiting' || n.status === 'working') {
    // S-3: the line ticks (see tickSteps) — vnSince/vnState carry the
    // metadata the 1-second updater needs. A live note in 'working'
    // with no provenance is an OPEN session, not an answer in
    // flight; a claimed live note (provenance set) is Muse
    // answering, and wears the working line as usual.
    var st = document.createElement('div');
    st.className = 'steps';
    st.vnSince = n.createdAt;
    st.vnState = (n.kind === 'live' && n.status === 'working' &&
      !n.liveProvenance) ? 'live-open' : n.status;
    st.textContent = stepsText(st.vnState, n.createdAt);
    mine.appendChild(st);
  } else if (n.kind === 'live' && n.status === 'assembled') {
    // §6.1: the assembled pending face — Transcribing… until the
    // sidecar's transcript lands, Muse is answering… after.
    var lst = document.createElement('div');
    lst.className = 'steps';
    lst.vnSince = n.createdAt;
    lst.vnState = n.transcript ? 'live-answer' : 'live-transcribing';
    lst.textContent = stepsText(lst.vnState, n.createdAt);
    mine.appendChild(lst);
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
    // Build 8 (Art Desk D-2): while the reply is unheard, its when
    // row carries a Mark heard button at its right end — the dot and
    // its dismissal on the same line, in words.
    var dot = heard[n.id] ? '' : '<span class="unheard-dot"></span>';
    if (!heard[n.id]) {
      rInner += '<div class="when-row"><div class="when">' + dot +
        esc(whenText) + '</div>' +
        '<button class="markheard" type="button">Mark heard</button></div>';
    } else {
      rInner += '<div class="when">' + dot + esc(whenText) + '</div>';
    }
    rb.innerHTML = rInner;
    var mh = rb.querySelector('.markheard');
    if (mh) mh.addEventListener('click', function () { dismissHeard([n.id]); });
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
  // H-3: the pill class lands BEFORE the stick-to-bottom scroll, so
  // the landing is computed against the padded height.
  updateUnheardPill();
  if (stickBottom) thread.scrollTop = thread.scrollHeight;
  updateEmptyState();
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
  // L-3 as amended by H-3: the pill's bottom is the composer's
  // height + 12px, so it can never land on the live bar or the
  // review row; and while the pill is shown, #thread carries
  // .pill-shown (68px bottom padding) so the last bubble clears it
  // at the scroll's end stop.
  try {
    var comp = $('composer');
    if (comp && comp.offsetHeight) {
      pill.style.bottom = (comp.offsetHeight + 12) + 'px';
    }
  } catch (e) { /* the static fallback in CSS stands */ }
  var thread = $('thread');
  var un = unheardReplies();
  if (!un.length) {
    pill.hidden = true;
    if (thread) thread.classList.remove('pill-shown');
    return;
  }
  var show = true;
  try {
    var first = noteEls.get(un[0].id);
    if (first && first.root.getBoundingClientRect) {
      var tr = $('thread').getBoundingClientRect();
      var r = first.root.getBoundingClientRect();
      if (r.bottom > tr.top + 8 && r.top < tr.bottom - 8) show = false;
    }
  } catch (e) { /* geometry unavailable — showing the pill is the safe side */ }
  var main = pill.querySelector('.pill-main');
  if (main) main.textContent = '↓ ' + un.length + ' unheard';
  pill.hidden = !show;
  // H-3: the thread class follows the pill's own show/hide. If the
  // class changed while the thread was stuck to the bottom, re-land
  // the scroll against the new padded height.
  if (thread) {
    var was = thread.classList.contains('pill-shown');
    if (show && !was) {
      var stuck = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 220;
      thread.classList.add('pill-shown');
      if (stuck) thread.scrollTop = thread.scrollHeight;
    } else if (!show && was) {
      thread.classList.remove('pill-shown');
    }
  }
}
// Build 8 (Engineer §11 + Art Desk A-3): the unheard dismiss is its
// OWN local operation — set heard, persist, recount the badge, sync,
// re-render — and nothing else. It never routes through
// completePlayback, never clears the playback-progress record, and
// never touches the resume slot; the resume banner hides by its own
// render rule (it renders only for a still-unheard reply).
function dismissHeard(ids) {
  if (!ids || !ids.length) return;
  ids.forEach(function (id) { heard[id] = true; });
  saveJson(LS_HEARD, heard);
  setBadge(unheardReplies().length);
  syncHeard();
  renderThread();
  updateUnheardPill();
  renderDiag();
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
  // Build 8 (Skeptic C8, §14.8): while a live session's mic is
  // streaming, auto-speak is DEFERRED — a reply landing mid-session
  // is never played into the open recording. The id stays in
  // seenPending; the deferral releases at close, when the standing
  // path applies as usual. Build 9: the deferral also covers a
  // handed-over turn and its in-session reply playback.
  if (typeof live !== 'undefined' && live &&
      (live.streaming || live.handedOver || live.turnPlaying)) return;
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
    // A-3's render rule: the banner renders only for a reply that is
    // still unheard — a dismissed (or otherwise heard) reply never
    // keeps wearing a "Hear the rest" offer.
    if (heard[note2.id]) { slot.innerHTML = ''; return; }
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

// ---------------------------------------------------------------- live (Build 8)
// Live mode inside the app (Engineer integration spec §§3–5, §14;
// Art Desk L-1…L-9 as amended by A-1…A-8). One MediaRecorder, 1000ms
// timeslice, sequence numbers from 0, a FIFO queue with one chunk
// POST in flight, same-sequence retries, no renumbering. Captions
// are display-only: rendered here, never stored, never sent.
// The four §14.13 faces are built to Addendum 2: A-5 struggling
// (.behind, hysteresis 5-in / 2-out), A-6 the dead teardown, A-7
// caption-less (face set from the create response's captionsEnabled
// boolean, §15/E-069 — the poll never sets it), A-8 the recovery
// offer's re-presentation.
// Build 9 added the turn loop (hand-over, in-session answers).
// Build 10 removes the manual Stop from that loop: turns hand over
// on a pause (the VAD block below) and listening resumes on its own
// after each answer — the phone-call shape of John's original ask.
var LS_LIVE = 'vn.liveSession';
var LS_LIVE_SEEN = 'vn.liveOfferSeen';
var live = null;          // the open session's client state, or null
var livePanelOpen = false;
var recoveryCtx = null;   // {marker, action: 'close'|'goto'}

function liveMarkerSave() {
  if (!live) return;
  saveJson(LS_LIVE, {
    sessionId: live.sessionId, noteId: live.noteId,
    startedAt: live.startedAt, lastSeq: live.nextSeq - 1,
    mimeType: live.mimeType
  });
}
function liveMarkerLoad() { return loadJson(LS_LIVE, null); }
function liveMarkerClear() { localStorage.removeItem(LS_LIVE); }
function liveSleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function liveApi(method, path, body, contentType) {
  var opts = { method: method, headers: apiHeaders() };
  if (body !== undefined && body !== null) {
    opts.body = body;
    if (contentType) opts.headers['Content-Type'] = contentType;
  }
  return fetch(apiUrl(path), opts);
}

// ---------------------------------------------------------- live band
function setLiveBand(mode, text) {
  var band = $('liveBand');
  if (!band) return;
  band.className = 'live-band' + (mode ? ' ' + mode : '');
  if (mode === 'dead') {
    // A-6: the dot is removed from the DOM, not hidden — a mic
    // capturing nothing may not wear a live signifier of any kind.
    band.innerHTML = '<span id="liveBandText"></span>';
  } else if (!band.querySelector('.band-dot')) {
    band.innerHTML = '<span class="band-dot"></span><span id="liveBandText"></span>';
  }
  $('liveBandText').textContent = text;
}
function liveElapsedMs() {
  return live ? Date.now() - live.startedAt : 0;
}
function renderLiveBand() {
  if (!live) return;
  var clock = $('liveClock');
  var elapsed = fmtDur(liveElapsedMs());
  if (liveElapsedMs() >= 9 * 60000 && !live.dead) {
    clock.innerHTML = esc(elapsed) + ' <span class="cap">· ends at 10:00</span>';
  } else {
    clock.textContent = elapsed;
  }
  if (live.dead) return;   // A-6: the clock stopped at the final time
  if (live.closing) { setLiveBand('ready', 'Saving your note…'); return; }
  if (live.outageSince) {
    setLiveBand('out', 'Connection out — still recording on your phone · out ' +
      fmtDur(Date.now() - live.outageSince));
    return;
  }
  if (live.pendingTurnSeq != null) {
    setLiveBand('ready', live.turnPostFailed
      ? "That turn didn't get through — still trying…"
      : 'Sending your turn…');
    return;
  }
  if (live.handedOver) {
    setLiveBand('steady', 'Muse is answering… ' +
      fmtDur(Date.now() - live.awaitingSince));
    return;
  }
  if (live.streaming && live.behind) {
    setLiveBand('behind', "Live — I'm listening · sending is behind " +
      fmtDur(liveQueueDepth() * 1000));
    return;
  }
  if (live.streaming) { setLiveBand('', "Live — I'm listening · I'll answer when you pause"); return; }
  if (live.created) { setLiveBand('ready', 'Ready — tap Talk, then just talk'); return; }
  setLiveBand('ready', 'Starting the live session…');
}
function renderLiveBar() {
  var bar = $('liveBar');
  if (!bar) return;
  if (!live) { bar.hidden = true; return; }
  if (live.dead && live.deadDismissed) { bar.hidden = true; return; }
  if (livePanelOpen) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.classList.toggle('dead', !!live.dead);
  bar.classList.toggle('out', !live.dead && !!live.outageSince);
  var text = bar.querySelector('.lb-text');
  if (live.dead) {
    text.textContent = 'Live session ended — tap to see';
  } else if (live.outageSince) {
    text.textContent = 'Live · connection out… — tap to see';
  } else if (live.behind) {
    text.textContent = 'Live · ' + fmtDur(liveElapsedMs()) + ' — sending is behind';
  } else if (live.handedOver) {
    text.textContent = 'Live · ' + fmtDur(liveElapsedMs()) + ' — Muse is answering…';
  } else if (live.streaming) {
    text.textContent = 'Live · ' + fmtDur(liveElapsedMs()) + ' — tap to go back in';
  } else {
    text.textContent = 'Live · ' + fmtDur(liveElapsedMs()) + ' — waiting on you';
  }
  updateUnheardPill();
}
function liveQueueDepth() {
  if (!live) return 0;
  return live.queue.length + (live.inFlight ? 1 : 0);
}
function updateLiveControls() {
  var btn = $('liveBtn');
  if (btn) {
    btn.hidden = !!live;
    var noteBusy = !!((recorder && recorder.state === 'recording') ||
      currentTake || recoveredDraft);
    btn.disabled = noteBusy || !!(live && live.creating);
  }
  var mic = $('micBtn');
  if (mic) mic.disabled = !!live;
}

// ---------------------------------------------------------- captions
function liveCaptionAside(text) {
  if (!live || live.captionsEnabled === false) return;
  var wrap = $('liveCaptions');
  if (!wrap) return;
  var d = document.createElement('div');
  d.className = 'cap-aside';
  d.textContent = text;
  wrap.appendChild(d);
  liveScrollCaptions();
}
function liveScrollCaptions() {
  var wrap = $('liveCaptionsWrap');
  if (!wrap) return;
  var nearBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 60;
  if (nearBottom) wrap.scrollTop = wrap.scrollHeight;
}
function renderLiveCaptions(caps) {
  var wrap = $('liveCaptions');
  if (!wrap || !live) return;
  caps.forEach(function (c) {
    if (typeof c.phraseEndSecs === 'number' && live.talkStartedAt) {
      var lag = (Date.now() - (live.talkStartedAt + c.phraseEndSecs * 1000)) / 1000;
      if (lag > 0 && lag < 120) live.captionLags.push(Math.round(lag * 10) / 10);
    }
    var d = document.createElement('div');
    d.className = 'cap';
    d.textContent = c.text;
    wrap.appendChild(d);
    if (typeof c.index === 'number') live.captionSince = c.index;
  });
  var phrases = wrap.querySelectorAll('.cap');
  phrases.forEach(function (el, i) {
    el.className = 'cap' + (i === phrases.length - 1 ? ' latest'
      : i === phrases.length - 2 ? ' prev' : '');
  });
  liveScrollCaptions();
}
async function pollLiveCaptions() {
  if (!live || live.dead || live.closing) return;
  if (live.captionsEnabled === false) return;
  try {
    var res = await liveApi('GET',
      '/api/live/sessions/' + live.sessionId + '/captions?since=' + live.captionSince);
    if (!res.ok) return;
    var data = await res.json();
    if (data.captions && data.captions.length) renderLiveCaptions(data.captions);
  } catch (e) { /* captions lag; the next poll retries */ }
}

// ---------------------------------------------------------- the queue (§3.2)
function liveEnqueue(blob) {
  var item = { seq: live.nextSeq++, blob: blob, tries: 0, firstFailAt: 0 };
  live.queue.push(item);
  live.sent++;
  liveMarkerSave();
  pumpLiveQueue();
  updateBehind();
}
function updateBehind() {
  if (!live || live.dead) return;
  var depth = liveQueueDepth();
  if (depth > 30) {
    // §3.2: a minute of unsent audio in phone memory is a worse
    // record than an honestly partial note.
    stopLiveRecorder();
    closeLiveSession('explicit');
    return;
  }
  // A-5 hysteresis: the face appears past 5 unsent, clears at 2.
  if (!live.behind && depth > 5) {
    live.behind = true;
    liveCaptionAside('Sending is behind — captions will catch up. Keep talking.');
  } else if (live.behind && depth <= 2) {
    live.behind = false;
    liveCaptionAside('— caught up —');
  }
  renderLiveBand();
  renderLiveBar();
}
async function pumpLiveQueue() {
  if (!live || live.inFlight || !live.queue.length) return;
  var item = live.queue[0];
  live.inFlight = true;
  var t0 = performance.now();
  try {
    var res = await liveApi('POST',
      '/api/live/sessions/' + live.sessionId + '/chunks/' + item.seq,
      item.blob, item.blob.type || 'application/octet-stream');
    if (res.status >= 400 && res.status < 500) {
      // §14.1(1): any 4xx is terminal — the session is dead.
      live.inFlight = false;
      declareLiveDead();
      return;
    }
    if (!res.ok) throw new Error('chunk ' + res.status);
    live.rtts.push(Math.round(performance.now() - t0));
    live.acked++;
    live.queue.shift();
    noteLiveSuccess();
  } catch (e) {
    item.tries++;
    live.failed++;
    if (!item.firstFailAt) item.firstFailAt = Date.now();
    noteLiveFailure();
    if (Date.now() - item.firstFailAt >= 30000 && live.streaming) {
      // §14.1(2): failed chunk POSTs spanning ~30s — the session is
      // declared over, never silently drained into a dead network.
      live.inFlight = false;
      declareLiveDead();
      return;
    }
    if (item.tries > 3) {
      // Skipped, never renumbered — the hole is declared at close
      // by finalSeq and provenance records it as the gap it is.
      live.skipped++;
      live.queue.shift();
    } else {
      await liveSleep(item.tries === 1 ? 500 : 1500);
    }
  }
  live.inFlight = false;
  updateBehind();
  pumpLiveQueue();
}
function noteLiveSuccess() {
  if (!live) return;
  live.pollFails = 0;
  if (live.outageSince) {
    var outSecs = Math.round((Date.now() - live.outageSince) / 1000);
    live.outageSince = 0;
    live.outageAsideShown = false;
    liveCaptionAside('— back · ' + fmtDur(outSecs * 1000) + ' out —');
  }
  renderLiveBand();
  renderLiveBar();
}
function noteLiveFailure() {
  if (!live) return;
  if (!live.outageSince) live.outageSince = Date.now();
  renderLiveBand();
  renderLiveBar();
}

// ---------------------------------------------------------- session lifecycle
async function openLive() {
  if (live) { showLivePanel(); return; }
  if (!settings.baseUrl) {
    setRecStatus('Add the backend address in Settings first', false);
    return;
  }
  live = {
    sessionId: null, noteId: null, created: false, creating: true,
    captionsEnabled: null, streaming: false, dead: false, closing: false,
    recorder: null, mimeType: pickMime(), nextSeq: 0, queue: [],
    inFlight: false, sent: 0, acked: 0, failed: 0, skipped: 0,
    rtts: [], captionLags: [], captionSince: -1, startedAt: Date.now(),
    talkStartedAt: 0, behind: false, outageSince: 0,
    outageAsideShown: false, pollFails: 0, stopResolve: null,
    handedOver: false, turnIndex: -1, awaitingSince: 0,
    pendingTurnSeq: null, turnPollAt: 0, turnPollBusy: false,
    turnPlaying: false, turnPlayedIndex: -1, turnPostBusy: false,
    turnPostFailed: false
  };
  $('liveBackBtn').innerHTML = '&#8249; Back';
  showLivePanel();
  renderLiveBand();
  updateLiveControls();
  try {
    var res = await liveApi('POST', '/api/live/sessions',
      JSON.stringify({ mimeType: live.mimeType }), 'application/json');
    if (!res.ok) throw new Error('backend ' + res.status);
    var data = await res.json();
    live.sessionId = data.sessionId;
    live.noteId = data.noteId;
    live.created = true;
    live.creating = false;
    // §15 (E-069): captionsEnabled is read from the CREATE response
    // and the A-7 face is set now, at Ready, before Talk. The poll
    // never sets or changes this face.
    live.captionsEnabled = data.captionsEnabled;
    if (data.captionsEnabled === false) {
      $('liveCapLabel').textContent = 'NO LIVE CAPTIONS THIS SESSION';
      $('liveCapNotice').hidden = false;
    }
    if (live.noteId != null) seenPending.add(live.noteId);
    liveMarkerSave();
    renderLiveBand();
  } catch (e) {
    live.creating = false;
    setLiveBand('ready', 'Could not start the live session — check the connection, then go back and try again');
    $('talkBtn').disabled = true;
    $('endBtn').textContent = 'Back';
  }
  updateLiveControls();
}
function showLivePanel() {
  livePanelOpen = true;
  $('livePanel').hidden = false;
  renderLiveBar();
  updateUnheardPill();
}
function hideLivePanel() {
  livePanelOpen = false;
  $('livePanel').hidden = true;
  if (live && !live.dead) {
    // L-3: while the bar is up, the composer says where the session is.
    setRecStatus('Live session in progress — tap the bar above to go back in', false);
  }
  renderLiveBar();
  updateUnheardPill();
}
async function startLiveTalk() {
  if (!live || !live.created || live.streaming || live.dead || live.closing) return;
  try {
    await ensureStream();
  } catch (e) {
    setLiveBand('ready', 'Microphone unavailable: ' + e.message);
    return;
  }
  var rec;
  try {
    rec = live.mimeType ? new MediaRecorder(stream, { mimeType: live.mimeType })
      : new MediaRecorder(stream);
  } catch (e) {
    setLiveBand('ready', 'Recorder could not start: ' + e.message);
    return;
  }
  live.recorder = rec;
  live.streaming = true;
  live.handedOver = false;
  live.talkStartedAt = Date.now();
  rec.ondataavailable = function (ev) {
    if (ev.data && ev.data.size && live) liveEnqueue(ev.data);
  };
  rec.onstop = function () {
    if (live && live.stopResolve) { var r = live.stopResolve; live.stopResolve = null; r(); }
  };
  rec.onerror = function () { declareLiveDead(); };
  try {
    var track = stream.getAudioTracks()[0];
    if (track) track.addEventListener('ended', function () { declareLiveDead(); });
  } catch (e) { /* the poll bound still fences the session */ }
  rec.start(1000);
  $('liveBackBtn').innerHTML = '&#8249; Thread';
  playRecStartBlip();
  startLiveMeter();
  startLiveVad();
  acquireWakeLock();
  var tb = $('talkBtn');
  tb.textContent = '■ Hand over';
  tb.classList.add('talking');
  $('endBtn').textContent = 'End session';
  renderLiveBand();
  renderLiveBar();
}
function stopLiveRecorder() {
  if (live && live.recorder && live.recorder.state === 'recording') {
    try { live.recorder.stop(); } catch (e) { /* already stopped */ }
  }
}
// ---------------------------------------------------------- hand-over (Build 9)
// Handing a turn over does NOT end the session: it stops the
// recorder with the same settle discipline as close, drains the
// chunk queue, and posts just this turn (POST …/turn {finalSeq}).
// The session stays open; Muse's answer plays back inside it
// (L-4/L-5/L-6), and Talk re-enables when the answer finishes.
async function handOverLiveTurn() {
  if (!live || live.closing || live.dead || !live.created || !live.streaming) return;
  if (live.handedOver) return;
  stopLiveVad();
  var tb = $('talkBtn');
  tb.disabled = true;
  tb.textContent = 'Muse is answering…';
  tb.classList.remove('talking');
  if (live.recorder && live.recorder.state === 'recording') {
    await new Promise(function (resolve) {
      live.stopResolve = resolve;
      try { live.recorder.stop(); } catch (e) { resolve(); }
      setTimeout(resolve, 3000);
    });
  }
  if (!live || live.closing) return;
  live.streaming = false;
  stopLiveMeter();
  stopLevelMeter();
  releaseWakeLock();
  playRecStopBlip();
  var deadline = Date.now() + 5000;
  while ((live.queue.length || live.inFlight) && Date.now() < deadline) {
    await liveSleep(150);
  }
  if (!live || live.closing) return;
  var finalSeq = Math.max(live.nextSeq - 1, 0);
  live.pendingTurnSeq = finalSeq;
  live.turnPostFailed = false;
  renderLiveBand();
  renderLiveBar();
  ensureTurnPosted();
}
async function fetchTurnIndexBySeq(seq) {
  if (!live || live.noteId == null) return null;
  try {
    var res = await liveApi('GET', '/api/notes/' + live.noteId + '/live-turns');
    if (!res.ok) return null;
    var data = await res.json();
    var turns = data.turns || [];
    for (var i = 0; i < turns.length; i++) {
      if (turns[i].finalSeq === seq) return turns[i].turnIndex;
    }
  } catch (e) { /* the retry tick tries again */ }
  return null;
}
async function ensureTurnPosted() {
  if (!live || live.pendingTurnSeq == null || live.turnPostBusy) return;
  live.turnPostBusy = true;
  var seq = live.pendingTurnSeq;
  try {
    var res = await liveApi('POST',
      '/api/live/sessions/' + live.sessionId + '/turn',
      JSON.stringify({ finalSeq: seq }), 'application/json');
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    var idx = (data && typeof data.turnIndex === 'number') ? data.turnIndex : null;
    if (idx == null && (res.ok || res.status === 409)) {
      idx = await fetchTurnIndexBySeq(seq);
    }
    if (idx != null && (res.ok || res.status === 409)) {
      live.turnIndex = idx;
      live.handedOver = true;
      live.awaitingSince = Date.now();
      live.pendingTurnSeq = null;
      live.turnPostFailed = false;
    } else {
      // The post didn't land: pendingTurnSeq stays set and the 5s
      // session poll retries. The session audio still holds the
      // turn, so End remains a complete close either way.
      live.turnPostFailed = true;
    }
  } catch (e) {
    live.turnPostFailed = true;
  }
  live.turnPostBusy = false;
  if (live) { renderLiveBand(); renderLiveBar(); }
}
// L-5: Muse's spoken reply inside the session — no bubble: a 2px
// accent left rule, a small-caps CLAUDE label, the text in --text.
// Display-only, like the captions around it.
function renderLiveReply(turn) {
  if (!live || !turn.reply) return;
  var wrap = $('liveCaptions');
  if (!wrap) return;
  var d = document.createElement('div');
  d.className = 'cap-reply';
  var label = document.createElement('div');
  label.className = 'cap-reply-label';
  label.textContent = 'CLAUDE';
  var body = document.createElement('div');
  body.className = 'cap-reply-text';
  body.textContent = turn.reply;
  d.appendChild(label);
  d.appendChild(body);
  wrap.appendChild(d);
  liveScrollCaptions();
}
function speakTurnText(text) {
  return new Promise(function (resolve) {
    if (!window.speechSynthesis || !text) { resolve(); return; }
    var u = new SpeechSynthesisUtterance(text);
    var v = pickDeviceVoice();
    if (v) u.voice = v;
    u.rate = 1.0; u.pitch = 1.0;
    u.onend = function () { resolve(); };
    u.onerror = function () { resolve(); };
    speechSynthesis.speak(u);
  });
}
async function playLiveReplyAudio(turn) {
  try {
    var res = await fetch(apiUrl('/api/notes/' + live.noteId +
      '/live-turns/' + turn.turnIndex + '/reply-audio'),
      { headers: apiHeaders() });
    if (!res.ok) return false;
    var blob = await res.blob();
    var url = URL.createObjectURL(blob);
    scratchAudio.src = url;
    var ended = new Promise(function (resolve) {
      scratchAudio.onended = function () { resolve(true); };
      scratchAudio.onerror = function () { resolve(false); };
    });
    var started = await scratchAudio.play()
      .then(function () { return true; })
      .catch(function () { return false; });
    if (!started) { URL.revokeObjectURL(url); return false; }
    var ok = await ended;
    URL.revokeObjectURL(url);
    return ok;
  } catch (e) { return false; }
}
async function playLiveTurnReply(turn) {
  if (!live) return;
  live.turnPlaying = true;
  renderLiveBand();
  renderLiveBar();
  try {
    if (turn.hasReplyAudio) {
      var played = await playLiveReplyAudio(turn);
      if (!played && live && turn.reply) await speakTurnText(turn.reply);
    } else if (turn.reply) {
      await speakTurnText(turn.reply);
    }
  } catch (e) { /* a failed playback still finishes the turn */ }
  if (live) live.turnPlaying = false;
}
function finishLiveTurn() {
  if (!live) return;
  live.handedOver = false;
  live.turnPlaying = false;
  var tb = $('talkBtn');
  if (tb) {
    tb.disabled = false;
    tb.textContent = '● Talk';
    tb.classList.remove('talking');
  }
  renderLiveBand();
  renderLiveBar();
  // Build 10: the answer is done playing, so the floor is John's
  // again — listening resumes on its own, no tap. A phone call
  // doesn't make you press a button to keep talking. End (or the
  // session cap / reaper) is the only way the session closes.
  if (live && !live.closing && !live.dead && !live.streaming &&
      live.created) {
    startLiveTalk();
  }
}
async function pollLiveTurn() {
  if (!live || !live.handedOver || live.turnPollBusy) return;
  if (live.dead || live.closing || live.noteId == null || live.turnIndex < 0) return;
  live.turnPollBusy = true;
  live.turnPollAt = Date.now();
  try {
    var res = await liveApi('GET', '/api/notes/' + live.noteId + '/live-turns');
    if (res.ok) {
      var data = await res.json();
      var turns = data.turns || [];
      var turn = null;
      for (var i = 0; i < turns.length; i++) {
        if (turns[i].turnIndex === live.turnIndex) { turn = turns[i]; break; }
      }
      if (turn && turn.status === 'unintelligible') {
        liveCaptionAside("— didn't catch that —");
        live.turnPollBusy = false;
        finishLiveTurn();
        return;
      }
      if (turn && turn.status === 'replied' &&
          live.turnPlayedIndex !== live.turnIndex) {
        live.turnPlayedIndex = live.turnIndex;
        renderLiveReply(turn);
        live.turnPollBusy = false;
        await playLiveTurnReply(turn);
        finishLiveTurn();
        return;
      }
    }
  } catch (e) { /* the next tick retries */ }
  live.turnPollBusy = false;
}
// The ONE client close function (§3.4), used by every explicit-close
// path. finalSeq is captured only after the recorder's stop has
// fully settled (§14.5): the final dataavailable has been assigned
// a sequence and queued before "highest assigned" is read.
async function closeLiveSession(source) {
  if (!live || live.closing || !live.created) return;
  live.closing = true;
  stopLiveVad();
  renderLiveBand();
  $('talkBtn').disabled = true;
  if (live.recorder && live.recorder.state === 'recording') {
    await new Promise(function (resolve) {
      live.stopResolve = resolve;
      try { live.recorder.stop(); } catch (e) { resolve(); }
      setTimeout(resolve, 3000);
    });
  }
  live.streaming = false;
  stopLiveMeter();
  stopLevelMeter();
  releaseWakeLock();
  playRecStopBlip();
  var deadline = Date.now() + 5000;
  while ((live.queue.length || live.inFlight) && Date.now() < deadline) {
    await liveSleep(150);
  }
  var finalSeq = Math.max(live.nextSeq - 1, 0);
  var stats = {
    chunkRtts: live.rtts, chunksSent: live.sent, chunksAcked: live.acked,
    chunksFailed: live.failed, chunksSkipped: live.skipped,
    captionLags: live.captionLags, closeSource: source,
    closeAttempts: 1, finalSeq: finalSeq
  };
  var confirmed = false;
  try {
    var res = await liveApi('POST',
      '/api/live/sessions/' + live.sessionId + '/close',
      JSON.stringify({ finalSeq: finalSeq, clientStats: stats }),
      'application/json');
    // §14.3(2): a 409 means the close already landed — success.
    if (res.ok || res.status === 409) confirmed = true;
  } catch (e) { /* unconfirmed — the marker survives (§14.3(3)) */ }
  var noteId = live.noteId;
  if (confirmed) {
    liveMarkerClear();
    live = null;
    hideLivePanel();
    updateLiveControls();
    setRecStatus('Tap the mic, talk, tap again to stop', false);
    await fetchNotes();
    var entry = noteEls.get(noteId);
    if (entry && entry.root.scrollIntoView) {
      entry.root.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  } else {
    live = null;
    hideLivePanel();
    updateLiveControls();
    checkLiveRecovery();
  }
}
// §14.1: the session is declared dead while the page lives. The
// recorder stops, the live UI tears down to A-6's face, the loss is
// shown in words, and no live indicator remains.
function declareLiveDead() {
  if (!live || live.dead) return;
  live.dead = true;
  live.deadElapsed = fmtDur(liveElapsedMs());
  stopLiveRecorder();
  stopLiveVad();
  live.streaming = false;
  stopLiveMeter();
  stopLevelMeter();
  releaseWakeLock();
  $('liveClock').textContent = live.deadElapsed;
  setLiveBand('dead', 'Session ended — not recording');
  var meter = $('liveMeter');
  if (meter) { meter.classList.remove('show'); meter.innerHTML = ''; }
  $('liveCaptionsWrap').hidden = true;
  $('liveDeadBlock').hidden = false;
  $('liveDeck').hidden = true;
  $('deadDeck').hidden = false;
  // The teardown runs the single close function; if it cannot be
  // confirmed, the marker survives and the recovery offer follows
  // (§14.3(3), A-6.3). A-6's face promises nothing about it.
  var closing = live;
  (async function () {
    var finalSeq = Math.max(closing.nextSeq - 1, 0);
    try {
      var res = await liveApi('POST',
        '/api/live/sessions/' + closing.sessionId + '/close',
        JSON.stringify({ finalSeq: finalSeq, clientStats: {
          closeSource: 'explicit', closeAttempts: 1, finalSeq: finalSeq,
          chunksSent: closing.sent, chunksAcked: closing.acked,
          chunksFailed: closing.failed, chunksSkipped: closing.skipped
        } }), 'application/json');
      if (res.ok || res.status === 409) liveMarkerClear();
    } catch (e) { /* marker survives */ }
  })();
  renderLiveBar();
}
// ---------------------------------------------------------- live meter
// S-5's tap, second surface: the live screen's meter is driven by
// the same AnalyserNode the note recorder uses — real levels or
// nothing, on the session's own stream.
var liveMeterNodes = null, liveMeterRAF = 0;
function startLiveMeter() {
  var m = $('liveMeter');
  if (!m) return;
  if (!liveMeterNodes) {
    liveMeterNodes = [];
    for (var i = 0; i < 42; i++) {
      var s = document.createElement('span');
      m.appendChild(s);
      liveMeterNodes.push(s);
    }
  }
  startLevelMeter();   // builds meterTap on the shared stream
  if (!meterTap) { m.classList.remove('show'); return; }
  m.classList.add('show');
  var loop = function () {
    if (!meterTap || !liveMeterNodes) return;
    var hist = meterHist || [];
    for (var j = 0; j < liveMeterNodes.length; j++) {
      var val = hist[hist.length - liveMeterNodes.length + j] || 0;
      liveMeterNodes[j].style.height =
        Math.max(2, Math.min(28, 2 + val * 110)) + 'px';
    }
    liveMeterRAF = requestAnimationFrame(loop);
  };
  loop();
}
function stopLiveMeter() {
  if (liveMeterRAF) cancelAnimationFrame(liveMeterRAF);
  liveMeterRAF = 0;
  var m = $('liveMeter');
  if (m) m.classList.remove('show');
}
// ---------------------------------------------------------- live turn VAD (Build 10)
// [LIVE-VAD-BEGIN]
// Build 10 removes the manual Stop from the turn loop. John's
// words for Live were a phone call — he talks, Muse answers, he
// talks again — and a phone call has no per-turn button. While a
// turn records, this watcher meters the same stream the recorder
// uses (its own AnalyserNode tap, the S-5 pattern) and calls the
// existing handOverLiveTurn() itself when the turn is done:
//   - speech has actually happened (LIVE_VAD_MIN_SPEECH_MS of
//     above-threshold level accumulated), AND
//   - silence has then held for LIVE_VAD_SILENCE_MS, OR
//   - the turn has run LIVE_VAD_MAX_TURN_MS without a pause.
// The first LIVE_VAD_ARM_MS after the recorder starts is ignored
// (the start blip plays into the mic, plus handling noise), so a
// blip can never pose as a turn. The manual "■ Hand over" tap
// remains as a fallback for noisy rooms; the normal flow never
// needs it. If the tap can't be built, the watcher simply never
// fires and the fallback tap is the flow — no fake detection.
// The mic is never live while Muse answers or plays: hand-over
// stops this watcher first, and listening restarts only from
// finishLiveTurn(), after playback has ended.
var LIVE_VAD_SILENCE_MS = 1800;    // pause that hands the turn over
var LIVE_VAD_SPEECH_RMS = 0.02;    // frame level that counts as speech
var LIVE_VAD_MIN_SPEECH_MS = 600;  // real speech required before a pause counts
var LIVE_VAD_ARM_MS = 500;         // ignored window right after Talk starts
var LIVE_VAD_MAX_TURN_MS = 120000; // a turn that never pauses hands over here
var LIVE_VAD_TICK_MS = 100;
var liveVad = null;   // {timer, src, an, data, startedAt, speechMs, lastSpeechAt}
function startLiveVad() {
  stopLiveVad();
  if (!live || !stream) return;
  try {
    unlockAudio();
    if (!audioCtx) return;
    var src = audioCtx.createMediaStreamSource(stream);
    var an = audioCtx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    var vad = {
      src: src, an: an, data: new Uint8Array(an.fftSize),
      startedAt: Date.now(), speechMs: 0, lastSpeechAt: 0, timer: 0
    };
    liveVad = vad;
    vad.timer = setInterval(function () { liveVadTick(vad); }, LIVE_VAD_TICK_MS);
  } catch (e) { liveVad = null; }
}
function stopLiveVad() {
  if (!liveVad) return;
  if (liveVad.timer) clearInterval(liveVad.timer);
  try { liveVad.src.disconnect(); } catch (e) {}
  liveVad = null;
}
function liveVadTick(vad) {
  if (liveVad !== vad) return;
  // The watcher lives only while a turn is recording. Any other
  // state — handed over, answering, playing, closing, dead, gone —
  // retires it; it never runs against a silent or absent mic.
  if (!live || !live.streaming || live.handedOver || live.turnPlaying ||
      live.closing || live.dead) {
    stopLiveVad();
    return;
  }
  var now = Date.now();
  var elapsed = now - vad.startedAt;
  if (elapsed >= LIVE_VAD_MAX_TURN_MS) {
    stopLiveVad();
    handOverLiveTurn();
    return;
  }
  vad.an.getByteTimeDomainData(vad.data);
  var sum = 0;
  for (var i = 0; i < vad.data.length; i++) {
    var v = (vad.data[i] - 128) / 128;
    sum += v * v;
  }
  var rms = Math.sqrt(sum / vad.data.length);
  if (elapsed < LIVE_VAD_ARM_MS) {
    vad.lastSpeechAt = now;   // the blip window never starts the silence clock
    return;
  }
  if (rms >= LIVE_VAD_SPEECH_RMS) {
    vad.speechMs += LIVE_VAD_TICK_MS;
    vad.lastSpeechAt = now;
    return;
  }
  if (vad.speechMs >= LIVE_VAD_MIN_SPEECH_MS &&
      vad.lastSpeechAt &&
      now - vad.lastSpeechAt >= LIVE_VAD_SILENCE_MS) {
    stopLiveVad();
    handOverLiveTurn();
  }
}
// [LIVE-VAD-END]
// ---------------------------------------------------------- polls + tick
async function pollLiveSession() {
  if (!live || live.dead || live.closing || !live.created) return;
  // Build 9: a turn post that didn't land retries on this 5s tick.
  if (live.pendingTurnSeq != null) ensureTurnPosted();
  try {
    var res = await liveApi('GET', '/api/live/sessions/' + live.sessionId);
    if (!res.ok) throw new Error('poll ' + res.status);
    var data = await res.json();
    noteLiveSuccess();
    if (data.session && data.session.state === 'closed') {
      // Closed by the server (cap, or the reaper): the note is
      // already assembling server-side. Tear down and land.
      var noteId = live.noteId;
      stopLiveRecorder();
      live.streaming = false;
      stopLiveMeter();
      stopLevelMeter();
      releaseWakeLock();
      liveMarkerClear();
      live = null;
      hideLivePanel();
      updateLiveControls();
      await fetchNotes();
      var entry = noteEls.get(noteId);
      if (entry && entry.root.scrollIntoView) {
        entry.root.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  } catch (e) {
    if (!live) return;
    live.pollFails++;
    noteLiveFailure();
    // §14.1(2): failed polls spanning the ~30s bound (5s poll × 6).
    if (live.pollFails >= 6 && live.streaming) declareLiveDead();
  }
}
setInterval(function () {
  if (!live) return;
  renderLiveBand();
  renderLiveBar();
  if (live.outageSince && !live.outageAsideShown &&
      Date.now() - live.outageSince >= 5000) {
    live.outageAsideShown = true;
    liveCaptionAside("Still recording — captions will catch up when the connection's back.");
  }
  if (live.handedOver && Date.now() - live.turnPollAt >= 2000) {
    pollLiveTurn();
  }
}, 1000);
setInterval(function () { pollLiveCaptions(); }, 1000);
setInterval(function () { pollLiveSession(); }, 5000);

// ---------------------------------------------------------- recovery (§4, §14.3, A-1.3/A-8)
// The marker clears ONLY on a confirmed close or a confirmed reaped
// state. Dismissing the offer clears the offer only; an unconfirmed
// marker re-offers on the next load, in A-8's second wording, and
// the third appearance is the second verbatim.
async function checkLiveRecovery() {
  var bar = $('recoveryBar');
  if (!bar) return;
  var marker = liveMarkerLoad();
  if (!marker || live) { bar.hidden = true; return; }
  var seen = loadJson(LS_LIVE_SEEN, {});
  var presentations = seen[marker.sessionId] || 0;
  var confirmedReaped = false;
  var stillOpen = false;
  try {
    var res = await liveApi('GET', '/api/live/sessions/' + marker.sessionId);
    if (res.ok) {
      var data = await res.json();
      if (data.session && data.session.state === 'closed') {
        confirmedReaped = true;
      } else if (data.session) {
        stillOpen = true;
      }
    } else if (res.status === 404) {
      confirmedReaped = true;
    }
  } catch (e) { /* unconfirmed — the offer still shows */ }
  if (confirmedReaped) liveMarkerClear();
  seen[marker.sessionId] = presentations + 1;
  saveJson(LS_LIVE_SEEN, seen);
  recoveryCtx = {
    marker: marker,
    action: stillOpen ? 'close' : 'goto',
    noteId: marker.noteId
  };
  var text = bar.querySelector('.rb-text');
  if (stillOpen) {
    text.textContent = 'A live session was cut off — tap to close it into a note';
  } else if (presentations >= 1) {
    text.textContent = 'Still here — the cut-off note is in the thread';
  } else {
    text.textContent = "A live session was cut off — what's saved is in the thread as a partial note";
  }
  bar.hidden = false;
  updateUnheardPill();
}
async function recoveryTap() {
  var bar = $('recoveryBar');
  if (!recoveryCtx) { bar.hidden = true; return; }
  if (recoveryCtx.action === 'close') {
    var marker = recoveryCtx.marker;
    var finalSeq = Math.max(marker.lastSeq || 0, 0);
    try {
      var res = await liveApi('POST',
        '/api/live/sessions/' + marker.sessionId + '/close',
        JSON.stringify({ finalSeq: finalSeq, clientStats: {
          closeSource: 'recovery', closeAttempts: 1, finalSeq: finalSeq
        } }), 'application/json');
      if (res.ok || res.status === 409) {
        liveMarkerClear();
        bar.hidden = true;
        recoveryCtx = null;
        await fetchNotes();
        return;
      }
    } catch (e) { /* still unconfirmed — the offer stays */ }
    return;
  }
  // 'goto': the note exists; the tap retires the offer.
  var entry = noteEls.get(recoveryCtx.noteId);
  if (entry && entry.root.scrollIntoView) {
    entry.root.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  bar.hidden = true;
  recoveryCtx = null;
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
  checkLiveRecovery();
  setInterval(function () {
    if (!document.hidden) fetchNotes();
  }, 5000);
  setInterval(tickSteps, 1000);
  setInterval(updateLiveControls, 1000);
  var threadEl = $('thread');
  if (threadEl) threadEl.addEventListener('scroll', updateUnheardPill);
  // Build 8 (D-1): the pill is a shell — its two buttons wire apart.
  var pillMain = document.querySelector('#unheardPill .pill-main');
  if (pillMain) pillMain.addEventListener('click', jumpToUnheard);
  var pillX = document.querySelector('#unheardPill .pill-x');
  if (pillX) pillX.addEventListener('click', function () {
    dismissHeard(unheardReplies().map(function (n) { return n.id; }));
  });
  // Build 8: live controls (L-1, L-3, L-6, A-6, A-8).
  var liveBtn = $('liveBtn');
  if (liveBtn) liveBtn.addEventListener('click', function () {
    unlockAudio();
    openLive();
  });
  var talkBtn = $('talkBtn');
  if (talkBtn) talkBtn.addEventListener('click', function () {
    unlockAudio();
    if (!live) return;
    if (live.handedOver) return;
    if (live.streaming) handOverLiveTurn();
    else startLiveTalk();
  });
  var endBtn = $('endBtn');
  if (endBtn) endBtn.addEventListener('click', function () {
    if (!live) { hideLivePanel(); return; }
    if (!live.created) {
      // Create never landed: nothing exists server-side to close.
      live = null;
      hideLivePanel();
      updateLiveControls();
      return;
    }
    closeLiveSession('explicit');
  });
  var liveBack = $('liveBackBtn');
  if (liveBack) liveBack.addEventListener('click', function () {
    if (live && live.dead) live.deadDismissed = true;
    hideLivePanel();
  });
  var deadBack = $('deadBack');
  if (deadBack) deadBack.addEventListener('click', function () {
    if (live) live.deadDismissed = true;
    hideLivePanel();
  });
  var liveBar = $('liveBar');
  if (liveBar) liveBar.addEventListener('click', function () {
    if (live && live.dead) live.deadDismissed = false;
    showLivePanel();
  });
  var lbStop = document.querySelector('#liveBar .lb-stop');
  if (lbStop) lbStop.addEventListener('click', function (ev) {
    ev.stopPropagation();
    closeLiveSession('explicit');
  });
  var recBar = $('recoveryBar');
  if (recBar) recBar.addEventListener('click', function () { recoveryTap(); });
  var recX = document.querySelector('#recoveryBar .rb-x');
  if (recX) recX.addEventListener('click', function (ev) {
    // A-8.1: dismissing clears the offer only — never the marker.
    ev.stopPropagation();
    recBar.hidden = true;
  });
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

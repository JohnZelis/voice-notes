#!/usr/bin/env python3
"""Voice Notes live service — sessions, assembly, and the live tier.

Build 4 Pass 2 built the skeleton (session create / chunk append /
close, sequence-order assembly, C6 provenance, the reaper). Build 8
(Engineer live-app integration spec, Dec 27, 2026) adds:

- §14.4(1): an unacknowledged live-close is retried across restart —
  the manifest records a pending close; on restart (and on every
  reaper tick) the service re-sends it until the backend acknowledges
  (200, or 409 = the close already landed). A closed session never
  strands its note in 'working' with provenance null.
- §3.4: an explicit close REQUIRES finalSeq. clientStats keys are
  enumerated and text-free
  (§14.2(4)) — anything else in the payload is dropped, never stored.
- §5: the live tier — a resident faster-whisper `small` int8 model
  (cpu_threads=10, the sidecar's own VAD parameters) cuts completed
  phrases from the session's decoded stream and transcribes them
  once, serially. Captions are MEMORY-ONLY: they live in this
  process's session state, are never written to the manifest files,
  never to the session log, never toward the backend. If the model
  fails to load, sessions run caption-less — live mode degrades to
  a recorder, never to an error.
- §8 + §14.6: one JSON line per closed session to session-log.jsonl
  on this service's volume — counts, latencies, provenance summary,
  the C6 fields (caption lag from clientStats, captions-enabled
  flag, skipped-chunk count, close source + attempt count, declared
  finalSeq beside highest-received). Never caption text.
- Build 9 (Dec 29, 2026): turns. A hand-over (POST /live/sessions/
  :id/turn {finalSeq}) assembles just that turn's chunks — the
  sequence range since the previous hand-over — and lands them on
  the backend as a live_turns row on the session's note, where the
  sidecar transcribes the turn and the answering worker replies to
  it in-session. The session stays open; close still assembles the
  WHOLE session for the record. The reaper's silence close now
  measures idleness from the last chunk, the last hand-over, or the
  client's last session poll, whichever is newest: §3.5's intent is
  that a pause never closes an in-app session, and a handed-over
  session sends no chunks while Muse answers — the client's 5s
  poll is its liveness, a dead page stops polling, and the 600s cap
  still bounds everything.

The service publishes no port of its own in the compose stack — the
backend proxies to it (§1). It composes nothing and answers nothing:
the record's transcript comes only from the sidecar path, and the
reply from the §6.3 interim writer.

Run:  python3 live_service.py   (env: VN_BACKEND_URL, VN_TOKEN,
      VN_LIVE_PORT, VN_LIVE_DATA_DIR, VN_SILENCE_CLOSE_SECS,
      VN_MAX_SESSION_SECS, VN_LIVE_MODEL, VN_CPU_THREADS)
"""

import base64
import io
import json
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import av
import numpy as np

BACKEND_URL = os.environ.get(
    "VN_BACKEND_URL", "http://voice-notes-backend:8765").rstrip("/")
TOKEN = os.environ.get("VN_TOKEN", "")
PORT = int(os.environ.get("VN_LIVE_PORT", "8766"))
DATA_DIR = os.environ.get("VN_LIVE_DATA_DIR", "/live-data")
SILENCE_CLOSE = float(os.environ.get("VN_SILENCE_CLOSE_SECS", "60"))
MAX_SESSION = float(os.environ.get("VN_MAX_SESSION_SECS", "600"))
REAPER_TICK = 2.0
MAX_BODY = 25 * 1024 * 1024

# §5: the live tier reuses Pass 1(b)'s settings whole — small, int8,
# cpu_threads=10, the sidecar's VAD parameters — so its measured
# envelope (median 2.15s, p90 ~3.3s, max 4.83s per phrase) carries.
LIVE_MODEL = os.environ.get("VN_LIVE_MODEL", "small")
CPU_THREADS = int(os.environ.get("VN_CPU_THREADS", "10"))
VAD_THRESHOLD = 0.5
VAD_MIN_SPEECH_MS = 250
VAD_MIN_SILENCE_MS = 2000
VAD_PAD_MS = 400

SESSIONS_DIR = os.path.join(DATA_DIR, "sessions")
SESSION_LOG = os.path.join(DATA_DIR, "session-log.jsonl")
LOCK = threading.Lock()


def log(msg):
    print(f"[{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}] {msg}",
          flush=True)


def now_iso():
    return datetime.now(timezone.utc).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")


# -- backend client -------------------------------------------------------

def api(method, path, body=None):
    url = BACKEND_URL + path
    data = None
    headers = {"X-VN-Token": TOKEN}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers,
                                 method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw.decode("utf-8"))
        except ValueError:
            return e.code, {}


# -- session store ----------------------------------------------------------

def session_dir(sid):
    return os.path.join(SESSIONS_DIR, sid)


def manifest_path(sid):
    return os.path.join(session_dir(sid), "manifest.json")


def load_manifest(sid):
    try:
        with open(manifest_path(sid), "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_manifest(m):
    os.makedirs(session_dir(m["session_id"]), exist_ok=True)
    path = manifest_path(m["session_id"])
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(m, f)
    os.replace(tmp, path)


def chunk_path(sid, seq):
    return os.path.join(session_dir(sid), f"chunk-{seq}.bin")


# -- audio (D3: PyAV straight to a float32 array) ---------------------------

def decode_bytes(data):
    with tempfile.NamedTemporaryFile(suffix=".audio", delete=False) as tf:
        tf.write(data)
        path = tf.name
    try:
        return decode_file(path)
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def decode_file(path):
    container = av.open(path)
    stream = container.streams.audio[0]
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    chunks = []
    for frame in container.decode(stream):
        for r in resampler.resample(frame):
            chunks.append(r.to_ndarray().reshape(-1))
    try:
        for r in resampler.resample(None):
            chunks.append(r.to_ndarray().reshape(-1))
    except Exception:
        pass
    container.close()
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    data = np.concatenate(chunks)
    return data.astype(np.float32) / 32768.0


def to_wav_bytes(audio):
    pcm = np.clip(audio * 32768.0, -32768, 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def assemble(m):
    """Decode the session's chunks in sequence order. Returns the
    float32 PCM array. Byte-concat first (the chunks are one stream,
    cut); per-chunk decode is the fallback for independently complete
    chunk files."""
    seqs = sorted(int(s) for s in m["received"].keys())
    return _assemble_seqs(m, seqs)


def assemble_range(m, lo, hi):
    """Build 9: decode only the chunks of one turn — the received
    sequences in [lo, hi]. Same decode discipline as assemble()."""
    seqs = [s for s in sorted(int(s) for s in m["received"].keys())
            if lo <= s <= hi]
    return _assemble_seqs(m, seqs)


def _assemble_seqs(m, seqs):
    blobs = []
    for seq in seqs:
        with open(chunk_path(m["session_id"], seq), "rb") as f:
            blobs.append(f.read())
    joined = b"".join(blobs)
    if joined:
        try:
            return decode_bytes(joined)
        except Exception as e:
            log(f"session {m['session_id']}: concat decode failed ({e});"
                " falling back to per-chunk decode")
    parts = []
    for blob in blobs:
        try:
            parts.append(decode_bytes(blob))
        except Exception as e:
            log(f"session {m['session_id']}: chunk decode failed: {e}")
    if not parts:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(parts)


# -- provenance (C6) ---------------------------------------------------------

def compute_provenance(m, final_seq, close_reason, duration_ms):
    received = sorted(int(s) for s in m["received"].keys())
    arrival = m["arrival"]
    reordered = []
    seen, max_seen = set(), None
    for seq in arrival:
        if seq in seen:
            continue
        seen.add(seq)
        if max_seen is not None and seq < max_seen:
            reordered.append(seq)
        if max_seen is None or seq > max_seen:
            max_seen = seq
    if received:
        # Anchor (Engineer check condition 1, Dec 27): chunks of a session
        # are numbered from 0 by the client, so when the client declares its
        # final sequence the expected range starts at 0 — a withheld first
        # chunk is a gap, not a clean start. Without a declared final, the
        # first received sequence is the only honest anchor available.
        lo = 0 if final_seq is not None else received[0]
        hi = final_seq if final_seq is not None else received[-1]
        hi = max(hi, received[-1])
        gaps = [s for s in range(lo, hi + 1) if s not in received]
        expected = [lo, hi]
    else:
        gaps, expected = [], None
    empty = duration_ms == 0
    return {
        "received": received,
        "arrivalOrder": arrival,
        "expectedRange": expected,
        "gaps": gaps,
        "duplicatesDiscarded": sorted(m["duplicates"]),
        "reordered": sorted(reordered),
        "chunkCount": len(received),
        "assembledDurationMs": duration_ms,
        "empty": empty,
        "partial": bool(gaps) or empty,
        "closeReason": close_reason,
    }


# -- clientStats (§14.2(4): enumerated keys, text-free) ----------------------

def sanitize_client_stats(raw):
    """The complete clientStats key set. No key carries text of any
    kind — no caption text, no transcript fragment, no free-form
    string. Anything outside the set is dropped, never stored."""
    if not isinstance(raw, dict):
        return None
    out = {}

    def num_list(key):
        v = raw.get(key)
        if isinstance(v, list):
            vals = [float(x) for x in v
                    if isinstance(x, (int, float))
                    and not isinstance(x, bool)]
            if vals:
                out[key] = vals[:2000]

    def int_val(key):
        v = raw.get(key)
        if isinstance(v, int) and not isinstance(v, bool) and v >= 0:
            out[key] = v

    num_list("chunkRtts")
    num_list("captionLags")
    int_val("chunksSent")
    int_val("chunksAcked")
    int_val("chunksFailed")
    int_val("chunksSkipped")
    int_val("closeAttempts")
    int_val("finalSeq")
    src = raw.get("closeSource")
    if src in ("explicit", "recovery"):
        out["closeSource"] = src
    return out


def _median(vals):
    if not vals:
        return None
    s = sorted(vals)
    n = len(s)
    return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2.0


def _p90(vals):
    if not vals:
        return None
    s = sorted(vals)
    return s[min(len(s) - 1, int(0.9 * len(s)))]


# -- the session log (§8 + §14.6: counts and latencies, never text) ----------

def write_session_log(m, provenance, stats):
    st = CSTATE.get(m["session_id"], {})
    phrases = st.get("phrase_meta", [])
    received = sorted(int(s) for s in m["received"].keys())
    pending = m.get("close_pending") or {}
    line = {
        "sessionId": m["session_id"],
        "noteId": m["note_id"],
        "closedAt": now_iso(),
        "closeReason": provenance["closeReason"],
        "closeSource": pending.get("source", "reaper"),
        "closeAttempts": pending.get("attempts", 1),
        "finalSeqDeclared": pending.get("final_seq"),
        "highestReceived": received[-1] if received else None,
        "chunksSent": stats.get("chunksSent") if stats else None,
        "chunksAcked": stats.get("chunksAcked") if stats else None,
        "chunksFailed": stats.get("chunksFailed") if stats else None,
        "chunksSkipped": stats.get("chunksSkipped") if stats else None,
        "chunkRttMedian": _median(stats.get("chunkRtts", []))
        if stats else None,
        "chunkRttP90": _p90(stats.get("chunkRtts", []))
        if stats else None,
        "gaps": provenance["gaps"],
        "duplicatesDiscarded": len(provenance["duplicatesDiscarded"]),
        "reorderings": len(provenance["reordered"]),
        "chunkCount": provenance["chunkCount"],
        "assembledDurationMs": provenance["assembledDurationMs"],
        "partial": provenance["partial"],
        "empty": provenance["empty"],
        "phrases": phrases,
        "captionCount": len(st.get("captions", [])),
        "captionsEnabled": CAPTIONS_ENABLED,
        "captionLagP90": _p90(stats.get("captionLags", []))
        if stats else None,
    }
    with open(SESSION_LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(line) + "\n")


# -- the live tier (§5: resident small model, memory-only captions) ----------
#
# CSTATE lives only in this process's memory. Caption TEXT exists
# here and in the live screen's DOM — nowhere else, ever (C2).

CAPTIONS_ENABLED = False
CAPTION_MODEL = None
CSTATE = {}   # sid -> {captions, phrase_meta, last_end, last_check,
              #         last_chunk_count, decode_cum}


def caption_worker():
    global CAPTIONS_ENABLED, CAPTION_MODEL
    try:
        from faster_whisper import WhisperModel
        t0 = time.time()
        CAPTION_MODEL = WhisperModel(
            LIVE_MODEL, device="cpu", compute_type="int8",
            cpu_threads=CPU_THREADS)
        CAPTIONS_ENABLED = True
        log(f"live tier: model {LIVE_MODEL} loaded in "
            f"{time.time() - t0:.2f}s (int8, cpu_threads={CPU_THREADS})")
    except Exception as e:
        CAPTIONS_ENABLED = False
        log(f"live tier: model failed to load ({e}) — sessions run"
            " caption-less; live mode degrades to a recorder")
        return
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    vad = VadOptions(
        threshold=VAD_THRESHOLD,
        min_speech_duration_ms=VAD_MIN_SPEECH_MS,
        min_silence_duration_ms=VAD_MIN_SILENCE_MS,
        speech_pad_ms=VAD_PAD_MS)
    while True:
        try:
            _caption_pass(vad, get_speech_timestamps)
        except Exception as e:
            log(f"live tier: caption pass failed: {e}")
        time.sleep(1.0)


def _caption_pass(vad, get_speech_timestamps):
    # Serial, one worker, in session order (§5): the live tier queues
    # rather than parallelizes — the sidecar's turbo model on the same
    # box is the record's path and must not be starved by captions.
    if not os.path.isdir(SESSIONS_DIR):
        return
    for sid in sorted(os.listdir(SESSIONS_DIR)):
        with LOCK:
            m = load_manifest(sid)
        if not m or m["state"] != "open":
            continue
        st = CSTATE.setdefault(sid, {
            "captions": [], "phrase_meta": [], "last_end": 0,
            "last_check": 0.0, "last_chunk_count": -1, "decode_cum": 0.0})
        now = time.time()
        if now - st["last_check"] < 1.5:
            continue
        if len(m["received"]) == st["last_chunk_count"]:
            continue
        st["last_check"] = now
        st["last_chunk_count"] = len(m["received"])
        t0 = time.time()
        audio = assemble(m)
        st["decode_cum"] += time.time() - t0
        if audio.size == 0:
            continue
        segments = get_speech_timestamps(audio, vad_options=vad)
        for seg in segments:
            start, end = int(seg["start"]), int(seg["end"])
            if start < st["last_end"]:
                continue
            # A phrase is complete only when the full min-silence has
            # been observed after it in the decoded stream.
            if audio.size - end < (VAD_MIN_SILENCE_MS * 16):
                continue
            phrase = audio[start:end]
            if phrase.size == 0:
                st["last_end"] = end
                continue
            t1 = time.time()
            try:
                segs, _info = CAPTION_MODEL.transcribe(
                    phrase, language="en", beam_size=1, vad_filter=False)
                text = "".join(s.text for s in segs).strip()
            except Exception as e:
                log(f"live tier: phrase transcription failed: {e}")
                st["last_end"] = end
                continue
            latency = time.time() - t1
            dur = phrase.size / 16000.0
            idx = len(st["captions"])
            if text:
                st["captions"].append({
                    "index": idx, "text": text,
                    "phraseSecs": round(dur, 2),
                    "latencySecs": round(latency, 2),
                    "phraseEndSecs": round(end / 16000.0, 2),
                    "at": now_iso()})
            st["phrase_meta"].append({
                "durationSecs": round(dur, 2),
                "latencySecs": round(latency, 2),
                "xRealtime": round(dur / latency, 2) if latency > 0
                else None,
                "decodeCumulativeSecs": round(st["decode_cum"], 2)})
            st["last_end"] = end


# -- session lifecycle -------------------------------------------------------

def create_session(mime_type):
    status, resp = api("POST", "/api/live-notes",
                       {"mimeType": mime_type or "audio/wav"})
    if status != 201:
        raise RuntimeError(f"backend live-note create HTTP {status}")
    note_id = resp["note"]["id"]
    sid = uuid.uuid4().hex
    ts = time.time()
    m = {
        "session_id": sid,
        "note_id": note_id,
        "mime_type": mime_type or "audio/wav",
        "created_at": now_iso(),
        "created_ts": ts,
        "last_chunk_ts": ts,
        "state": "open",
        "received": {},
        "arrival": [],
        "duplicates": [],
        "provenance": None,
        "close_pending": None,
        "close_ack": False,
        "log_written": False,
        # Build 9: turn state — turn_base is the first sequence of
        # the current (not yet handed-over) turn; turns records each
        # landed hand-over. Older manifests lack both; every reader
        # uses .get with these defaults.
        "turn_base": 0,
        "turns": [],
        "last_turn_ts": None,
    }
    save_manifest(m)
    log(f"session {sid}: created (note {note_id})")
    return m


def append_chunk(m, seq, data):
    """Caller holds LOCK. Returns True if the chunk was a duplicate."""
    m["arrival"].append(seq)
    m["last_chunk_ts"] = time.time()
    if str(seq) in m["received"]:
        m["duplicates"].append(seq)
        save_manifest(m)
        return True
    with open(chunk_path(m["session_id"], seq), "wb") as f:
        f.write(data)
    m["received"][str(seq)] = {"bytes": len(data)}
    save_manifest(m)
    return False


def close_session(m, close_reason, final_seq=None, client_stats=None,
                  source=None):
    """Caller holds LOCK. Lands the assembled session on its note via
    live-close. §14.4(1): if the backend call fails — or this process
    dies before it lands — the manifest's close_pending survives and
    the close is re-sent until acknowledged (200, or 409 = already
    landed). Idempotent once acknowledged: returns the recorded
    provenance and posts nothing twice."""
    if m.get("close_ack"):
        return m["provenance"]
    if not m.get("close_pending"):
        audio = assemble(m)
        duration_ms = int(round(len(audio) / 16.0))
        provenance = compute_provenance(m, final_seq, close_reason,
                                        duration_ms)
        m["close_pending"] = {
            "close_reason": close_reason,
            "final_seq": final_seq,
            "client_stats": sanitize_client_stats(client_stats),
            "source": source or (
                "reaper" if close_reason in ("silence", "max_length")
                else "explicit"),
            "attempts": 0,
            "duration_ms": duration_ms,
            "provenance": provenance,
        }
        save_manifest(m)
    pending = m["close_pending"]
    provenance = pending["provenance"]
    audio = assemble(m)
    status_text = (
        "Live session — no intelligible audio was captured."
        if provenance["empty"] else None
    )
    body = {
        "audioBase64": base64.b64encode(to_wav_bytes(audio)).decode(),
        "mimeType": "audio/wav",
        "durationMs": pending["duration_ms"],
        "partial": provenance["partial"],
        "liveProvenance": provenance,
        "statusText": status_text,
    }
    pending["attempts"] += 1
    save_manifest(m)
    status, _resp = api("POST", f"/api/notes/{m['note_id']}/live-close",
                        body)
    if status not in (200, 409):
        raise RuntimeError(f"backend live-close HTTP {status}")
    m["state"] = "closed"
    m["closed_at"] = now_iso()
    m["close_reason"] = pending["close_reason"]
    m["provenance"] = provenance
    m["close_ack"] = True
    save_manifest(m)
    if not m.get("log_written"):
        write_session_log(m, provenance, pending.get("client_stats"))
        m["log_written"] = True
        save_manifest(m)
    log(f"session {m['session_id']}: closed"
        f" ({pending['close_reason']}, attempt {pending['attempts']}) — "
        f"{provenance['chunkCount']} chunks, gaps {provenance['gaps']},"
        f" partial {provenance['partial']}")
    return provenance


# Build 9: client session-poll liveness, in memory only (sid ->
# epoch). A restart forgets it and the reaper falls back to chunk /
# turn times — conservative in the right direction.
LAST_POLL = {}


def post_turn(m, final_seq):
    """Caller holds LOCK. Build 9: assemble the turn that just ended
    — the received chunks in [turn_base, final_seq] — and land it on
    the backend as a live_turns row on the session's note. The
    backend fences the create (409 = already recorded), so a retry
    after an ambiguous failure advances the turn base exactly once.
    Returns the turn index."""
    turn_index = len(m.get("turns", []))
    lo = m.get("turn_base", 0)
    audio = assemble_range(m, lo, final_seq)
    duration_ms = int(round(len(audio) / 16.0))
    body = {
        "turnIndex": turn_index,
        "audioBase64": base64.b64encode(to_wav_bytes(audio)).decode(),
        "mimeType": "audio/wav",
        "durationMs": duration_ms,
        "finalSeq": final_seq,
    }
    status, _resp = api("POST", f"/api/notes/{m['note_id']}/live-turns",
                        body)
    if status not in (201, 409):
        raise RuntimeError(f"backend live-turn create HTTP {status}")
    m.setdefault("turns", []).append(
        {"index": turn_index, "finalSeq": final_seq})
    m["turn_base"] = final_seq + 1
    m["last_turn_ts"] = time.time()
    save_manifest(m)
    log(f"session {m['session_id']}: turn {turn_index} handed over"
        f" (seqs {lo}..{final_seq}, {duration_ms}ms)")
    return turn_index


def retry_pending_closes():
    """§14.4(1): re-send every unacknowledged close. Runs at startup
    and on every reaper tick."""
    if not os.path.isdir(SESSIONS_DIR):
        return
    for sid in os.listdir(SESSIONS_DIR):
        with LOCK:
            m = load_manifest(sid)
            if not m or not m.get("close_pending") or m.get("close_ack"):
                continue
            try:
                close_session(m, m["close_pending"]["close_reason"])
                log(f"session {sid}: pending close acknowledged on"
                    " retry")
            except Exception as e:
                log(f"session {sid}: pending close retry failed: {e}")


def reaper():
    retry_pending_closes()
    while True:
        try:
            retry_pending_closes()
            now = time.time()
            if os.path.isdir(SESSIONS_DIR):
                for sid in os.listdir(SESSIONS_DIR):
                    with LOCK:
                        m = load_manifest(sid)
                        if not m or m["state"] != "open":
                            continue
                        if m.get("close_pending"):
                            continue
                        try:
                            if now - m["created_ts"] >= MAX_SESSION:
                                close_session(m, "max_length")
                            elif now - max(
                                    m["last_chunk_ts"],
                                    LAST_POLL.get(sid, 0),
                                    m.get("last_turn_ts") or 0,
                            ) >= SILENCE_CLOSE:
                                # Build 9: idleness is measured
                                # from the newest sign of life —
                                # a chunk, a hand-over, or the
                                # client's session poll (§3.5: a
                                # pause never closes an in-app
                                # session; a handed-over session
                                # sends no chunks while Muse
                                # answers, and a dead page stops
                                # polling).
                                close_session(m, "silence")
                        except Exception as e:
                            log(f"reaper: session {sid} close failed:"
                                f" {e}")
        except Exception as e:
            log(f"reaper pass failed: {e}")
        time.sleep(REAPER_TICK)


# -- HTTP surface -------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(),
                                        fmt % args))

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _error(self, code, message):
        self._send_json(code, {"ok": False, "error": message})

    def _authed(self):
        if not TOKEN:
            return False  # no token configured ⇒ nobody is authed (F-2)
        return self.headers.get("X-VN-Token", "") == TOKEN

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            return None
        return self.rfile.read(length) if length else b""

    def _read_json(self):
        raw = self._read_body()
        if raw is None:
            return None
        try:
            return json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError):
            return None

    def do_GET(self):
        parts = [p for p in self.path.split("?")[0].split("/") if p]
        if parts == ["health"]:
            return self._send_json(200, {"ok": True})
        if not self._authed():
            return self._error(401, "bad or missing token")
        if len(parts) == 3 and parts[:2] == ["live", "sessions"]:
            m = load_manifest(parts[2])
            if m is None:
                return self._error(404, "no such session")
            LAST_POLL[m["session_id"]] = time.time()
            return self._send_json(200, {"ok": True, "session": {
                "sessionId": m["session_id"],
                "noteId": m["note_id"],
                "state": m["state"],
                "createdAt": m["created_at"],
                "received": sorted(int(s) for s in m["received"].keys()),
                "provenance": m["provenance"],
                "captionsEnabled": CAPTIONS_ENABLED,
                # Build 9: turn state rides the session poll.
                "turnBase": m.get("turn_base", 0),
                "turns": m.get("turns", []),
            }})
        if (len(parts) == 4 and parts[:2] == ["live", "sessions"]
                and parts[3] == "captions"):
            m = load_manifest(parts[2])
            if m is None:
                return self._error(404, "no such session")
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            since = -1
            for pair in query.split("&"):
                if pair.startswith("since="):
                    try:
                        since = int(pair.split("=", 1)[1])
                    except ValueError:
                        since = -1
            st = CSTATE.get(parts[2], {"captions": []})
            caps = [c for c in st["captions"] if c["index"] > since]
            return self._send_json(200, {
                "ok": True, "captionsEnabled": CAPTIONS_ENABLED,
                "captions": caps})
        return self._error(404, "not found")

    def do_POST(self):
        parts = [p for p in self.path.split("?")[0].split("/") if p]
        if not self._authed():
            return self._error(401, "bad or missing token")
        if parts == ["live", "sessions"]:
            payload = self._read_json()
            if payload is None:
                return self._error(400, "JSON body required")
            try:
                m = create_session(payload.get("mimeType"))
            except Exception as e:
                return self._error(502, str(e))
            return self._send_json(201, {
                "ok": True, "sessionId": m["session_id"],
                "noteId": m["note_id"],
                # §15 (E-069): the captions-enabled boolean rides the
                # create response — the service's actual model-loaded
                # state at create time, never a default. The client
                # reads it here and sets the A-7 face at Ready; the
                # poll never sets or changes the face.
                "captionsEnabled": CAPTIONS_ENABLED})
        if len(parts) == 4 and parts[:2] == ["live", "sessions"]:
            sid, action = parts[2], parts[3]
            with LOCK:
                m = load_manifest(sid)
                if m is None:
                    return self._error(404, "no such session")
                if action == "chunks":
                    return self._append(m)
                if action == "close":
                    return self._close(m)
                if action == "turn":
                    return self._turn(m)
        return self._error(404, "not found")

    def _append(self, m):
        if m["state"] != "open":
            return self._error(409, "session already closed")
        seq_raw = self.headers.get("X-Chunk-Seq")
        try:
            seq = int(seq_raw)
            if seq < 0:
                raise ValueError
        except (TypeError, ValueError):
            return self._error(400, "X-Chunk-Seq header (int ≥ 0)"
                                    " required")
        data = self._read_body()
        if data is None:
            return self._error(413, "chunk too large")
        if not data:
            return self._error(400, "empty chunk")
        duplicate = append_chunk(m, seq, data)
        return self._send_json(200, {
            "ok": True, "received": seq, "duplicate": duplicate})

    def _turn(self, m):
        # Build 9: the hand-over. finalSeq is required and names the
        # last chunk of the turn that just ended — the same discipline
        # as close (§3.4). Idempotent at this layer too: a retry of a
        # hand-over whose response was lost (same finalSeq as the
        # last landed turn) returns that turn instead of erroring, so
        # the client's retry loop always converges.
        if m["state"] != "open":
            return self._error(409, "session already closed")
        payload = self._read_json()
        if payload is None:
            return self._error(400, "JSON body required")
        if payload.get("finalSeq") is None:
            return self._error(400, "finalSeq required on hand-over")
        try:
            final_seq = int(payload["finalSeq"])
        except (TypeError, ValueError):
            return self._error(400, "finalSeq must be an int")
        turns = m.get("turns", [])
        if turns and final_seq == turns[-1]["finalSeq"]:
            return self._send_json(200, {
                "ok": True, "noteId": m["note_id"],
                "turnIndex": turns[-1]["index"],
                "finalSeq": final_seq, "duplicate": True})
        if final_seq < m.get("turn_base", 0):
            return self._error(
                400, "finalSeq precedes the current turn base")
        try:
            turn_index = post_turn(m, final_seq)
        except Exception as e:
            return self._error(502, str(e))
        return self._send_json(200, {
            "ok": True, "noteId": m["note_id"],
            "turnIndex": turn_index, "finalSeq": final_seq})

    def _close(self, m):
        payload = self._read_json()
        if payload is None:
            return self._error(400, "JSON body required")
        # §3.4 + §14.5: an explicit close REQUIRES finalSeq, captured
        # by the client only after its recorder's stop has settled.
        # Reaper closes are internal and never pass through here.
        if payload.get("finalSeq") is None:
            return self._error(400, "finalSeq required on explicit"
                                    " close")
        try:
            final_seq = int(payload["finalSeq"])
        except (TypeError, ValueError):
            return self._error(400, "finalSeq must be an int")
        stats = sanitize_client_stats(payload.get("clientStats"))
        source = (stats or {}).get("closeSource", "explicit")
        try:
            provenance = close_session(m, "explicit", final_seq, stats,
                                       source)
        except Exception as e:
            return self._error(502, str(e))
        return self._send_json(200, {
            "ok": True, "noteId": m["note_id"],
            "provenance": provenance})


def main():
    if not TOKEN:
        sys.exit(
            "VN_TOKEN is not set — refusing to start. The live service"
            " never runs unauthenticated (F-2 discipline).")
    os.makedirs(SESSIONS_DIR, exist_ok=True)
    threading.Thread(target=reaper, daemon=True).start()
    threading.Thread(target=caption_worker, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    log(f"voice-notes live service on :{PORT}, data dir {DATA_DIR},"
        f" silence close {SILENCE_CLOSE}s, max session {MAX_SESSION}s")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

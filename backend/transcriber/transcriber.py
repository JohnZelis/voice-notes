#!/usr/bin/env python3
"""Voice Notes transcriber sidecar — the NAS-resident transcriber.

Engineer design D1–D5 (engineer-voice-notes-transcription-design-
2026-12-27.md), built under Skeptic conditions C1–C7. One job: watch the
backend for notes that have no transcript yet, transcribe them with a
resident faster-whisper model, and store the text through the backend's
transcript endpoint. It never composes replies, never changes a status,
never touches reply audio — it integrates through the API only (D1).

Standing rules carried from the design:
- D2: model resident, loaded once (large-v3-turbo int8, cpu_threads=10
  in production); HF cache on the /models volume so a restart reloads
  from disk, never re-downloads.
- D3: decode-to-array. Audio is decoded to a float32 array via PyAV
  directly (the proven bench2.py path) and the ARRAY is handed to
  model.transcribe. faster-whisper's own file-path decode is never
  used: faster-whisper 1.2.1 + PyAV 19.1.0 is broken on that call
  (Engineer finding E-049). Both versions are pinned in the Dockerfile.
- D5 + C2: per-note try/except — a failed note is skipped by identity
  and the pass continues; the per-note attempt cap (3 passes per note
  per hour) persists across restarts in a state file on the /state
  volume, capped note ids included.
- The API token arrives via the VN_TOKEN environment variable and is
  never logged.

Build 9 (Dec 29, 2026): turns. A handed-over turn of a live session
is transcribed the same way, off its own doorbell
(GET /api/live-turns-pending): the turn's audio comes from
GET /api/notes/:id/live-turns/:idx/audio, its text lands through
POST .../live-turns/:idx/transcript, and an empty result lands
POST .../live-turns/:idx/no-intelligible — again a handled outcome,
never counted against the cap. Turn attempts are capped under their
own state keys, so a poisoned turn can neither starve the notes
queue nor retry forever.

Run:  python3 transcriber.py            (the poll loop)
      python3 transcriber.py --clip F   (one-off: decode + transcribe a
                                         file through the exact loop
                                         code path; acceptance use)
"""

import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request

import av
import numpy as np
from faster_whisper import WhisperModel

BACKEND_URL = os.environ.get(
    "VN_BACKEND_URL", "http://voice-notes-backend:8765").rstrip("/")
TOKEN = os.environ.get("VN_TOKEN", "")
MODEL_NAME = os.environ.get("VN_MODEL", "large-v3-turbo")
CPU_THREADS = int(os.environ.get("VN_CPU_THREADS", "10"))
POLL_SECS = float(os.environ.get("VN_POLL_SECS", "2"))
STATE_DIR = os.environ.get("VN_STATE_DIR", "/state")
ATTEMPT_CAP = 3          # D5: at most 3 passes per note …
ATTEMPT_WINDOW = 3600    # … per hour, then leave it to fallback routes

STATE_PATH = os.path.join(STATE_DIR, "attempts.json")


def log(msg):
    print(f"[{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}] {msg}",
          flush=True)


# -- attempt state (C2: persists across restarts, capped ids included) --

def load_state():
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.replace(tmp, STATE_PATH)


def attempt_gate(state, note_id):
    """True if this note may be attempted now. Resets an expired window."""
    entry = state.get(str(note_id))
    if not entry:
        return True
    if time.time() - entry.get("window_start", 0) >= ATTEMPT_WINDOW:
        entry["count"] = 0
        entry["window_start"] = time.time()
        entry["capped"] = False
        return True
    return not entry.get("capped")


def record_failure(state, note_id):
    key = str(note_id)
    entry = state.get(key)
    now = time.time()
    if not entry or now - entry.get("window_start", 0) >= ATTEMPT_WINDOW:
        entry = {"count": 0, "window_start": now, "capped": False}
    entry["count"] += 1
    if entry["count"] >= ATTEMPT_CAP:
        entry["capped"] = True
    state[key] = entry
    save_state(state)
    return entry


def record_success(state, note_id):
    if str(note_id) in state:
        del state[str(note_id)]
        save_state(state)


# -- audio decode (D3: PyAV straight to a float32 array, bench2 path) --

def load_audio_bytes(data):
    with tempfile.NamedTemporaryFile(suffix=".audio", delete=False) as tf:
        tf.write(data)
        path = tf.name
    try:
        return load_audio_file(path)
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def load_audio_file(path):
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


def transcribe(model, audio):
    segments, _info = model.transcribe(
        audio, language="en", beam_size=1, vad_filter=True)
    return "".join(s.text for s in segments).strip()


# -- backend client ------------------------------------------------------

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
            raw = resp.read()
            return resp.status, raw
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def fetch_audio(note_id):
    status, raw = api("GET", f"/api/notes/{note_id}/audio")
    if status != 200:
        raise RuntimeError(f"audio fetch HTTP {status}")
    return raw


# -- the loop --------------------------------------------------------------

def process_live_note(model, state, note):
    """Build 8 (§6.2): a closed live session, gated on 'assembled' —
    the gate is load-bearing: an OPEN live session is also 'working'
    with no audio on the record, and an ungated widening would burn
    this note's attempt cap against a session that has not closed.
    An empty result here is a HANDLED outcome, not a failed attempt:
    the note transitions to 'unintelligible' via the backend's
    conditional endpoint and is never counted against the cap."""
    note_id = note["id"]
    t0 = time.time()
    data = fetch_audio(note_id)
    audio = load_audio_bytes(data)
    text = transcribe(model, audio) if audio.size else ""
    if not text:
        status, _raw = api(
            "POST", f"/api/notes/{note_id}/no-intelligible", {})
        elapsed = time.time() - t0
        if status == 200:
            record_success(state, note_id)
            log(f"live note {note_id}: no intelligible audio in"
                f" {elapsed:.2f}s — transitioned to unintelligible")
        elif status == 409:
            record_success(state, note_id)
            log(f"live note {note_id}: no-intelligible refused (409)"
                " — another writer settled it, standing down")
        else:
            raise RuntimeError(f"no-intelligible POST HTTP {status}")
        return
    status, _raw = api("POST", f"/api/notes/{note_id}/transcript",
                       {"transcript": text})
    elapsed = time.time() - t0
    if status == 200:
        record_success(state, note_id)
        log(f"live note {note_id}: transcribed in {elapsed:.2f}s "
            f"({len(text)} chars)")
    elif status == 409:
        record_success(state, note_id)
        log(f"live note {note_id}: transcript already set (409),"
            " standing down")
    else:
        raise RuntimeError(f"transcript POST HTTP {status}")


def process_turn(model, state, turn):
    """Build 9: one handed-over live turn, end to end —
    process_live_note's shape on the turn endpoints. An empty result
    is a HANDLED outcome (the turn lands 'unintelligible' and the
    client hands the floor back to John), never a failed attempt."""
    note_id = turn["noteId"]
    idx = turn["turnIndex"]
    key = f"turn-{note_id}-{idx}"
    t0 = time.time()
    status, raw = api(
        "GET", f"/api/notes/{note_id}/live-turns/{idx}/audio")
    if status != 200:
        raise RuntimeError(f"turn audio fetch HTTP {status}")
    audio = load_audio_bytes(raw)
    text = transcribe(model, audio) if audio.size else ""
    if not text:
        status, _raw = api(
            "POST",
            f"/api/notes/{note_id}/live-turns/{idx}/no-intelligible",
            {})
        elapsed = time.time() - t0
        if status == 200:
            record_success(state, key)
            log(f"turn {idx} of note {note_id}: no intelligible audio"
                f" in {elapsed:.2f}s — landed unintelligible")
        elif status == 409:
            record_success(state, key)
            log(f"turn {idx} of note {note_id}: no-intelligible"
                " refused (409) — settled elsewhere, standing down")
        else:
            raise RuntimeError(f"turn no-intelligible POST HTTP {status}")
        return
    status, _raw = api(
        "POST", f"/api/notes/{note_id}/live-turns/{idx}/transcript",
        {"transcript": text})
    elapsed = time.time() - t0
    if status == 200:
        record_success(state, key)
        log(f"turn {idx} of note {note_id}: transcribed in"
            f" {elapsed:.2f}s ({len(text)} chars)")
    elif status == 409:
        record_success(state, key)
        log(f"turn {idx} of note {note_id}: transcript already set"
            " (409), standing down")
    else:
        raise RuntimeError(f"turn transcript POST HTTP {status}")


def process_note(model, state, note):
    note_id = note["id"]
    t0 = time.time()
    data = fetch_audio(note_id)
    audio = load_audio_bytes(data)
    if audio.size == 0:
        raise RuntimeError("decoded to zero samples")
    text = transcribe(model, audio)
    if not text:
        raise RuntimeError("empty transcript")
    status, _raw = api("POST", f"/api/notes/{note_id}/transcript",
                       {"transcript": text})
    elapsed = time.time() - t0
    if status == 200:
        record_success(state, note_id)
        log(f"note {note_id}: transcribed in {elapsed:.2f}s "
            f"({len(text)} chars)")
    elif status == 409:
        # A worker's transcript landed first; the field is fenced and
        # the note is served. Not a failure — stop tracking it.
        record_success(state, note_id)
        log(f"note {note_id}: transcript already set (409), standing down")
    else:
        raise RuntimeError(f"transcript POST HTTP {status}")


def main_loop():
    if not TOKEN:
        sys.exit("VN_TOKEN is not set — refusing to start (F-2 discipline)")
    log(f"loading model {MODEL_NAME} (int8, cpu_threads={CPU_THREADS})")
    t0 = time.time()
    model = WhisperModel(MODEL_NAME, device="cpu", compute_type="int8",
                         cpu_threads=CPU_THREADS)
    log(f"model loaded in {time.time() - t0:.2f}s; polling {BACKEND_URL} "
        f"every {POLL_SECS}s")
    state = load_state()
    capped = [k for k, v in state.items() if v.get("capped")]
    if capped:
        log(f"attempt state restored: capped note ids {capped}")
    while True:
        try:
            status, raw = api("GET", "/api/notes?limit=10")
            if status == 200:
                notes = json.loads(raw.decode("utf-8")).get("notes", [])
                for note in notes:
                    # Build 8 (§6.2): the kind widening is exactly one
                    # clause — kind 'live' with status 'assembled'
                    # joins the ordinary path below. Everything else
                    # about the filter is unchanged.
                    is_live = (note.get("kind") == "live"
                               and note.get("status") == "assembled")
                    if not is_live:
                        if note.get("kind") != "note":
                            continue
                        if note.get("status") not in ("waiting",
                                                      "working"):
                            continue
                    if note.get("transcript") is not None:
                        continue
                    note_id = note["id"]
                    if not attempt_gate(state, note_id):
                        continue
                    try:
                        if is_live:
                            process_live_note(model, state, note)
                        else:
                            process_note(model, state, note)
                    except Exception as e:  # C2: isolate, count, move on
                        entry = record_failure(state, note_id)
                        log(f"note {note_id}: attempt "
                            f"{entry['count']}/{ATTEMPT_CAP} failed: {e}"
                            + (" — CAPPED for this window"
                               if entry["capped"] else ""))
            else:
                log(f"list poll HTTP {status}; backing off one cycle")
            # Build 9: the turns pass, same discipline — its own
            # doorbell, its own attempt keys, per-turn isolation.
            tstatus, traw = api("GET", "/api/live-turns-pending")
            if tstatus == 200:
                turns = json.loads(
                    traw.decode("utf-8")).get("turns", [])
                for turn in turns:
                    key = (f"turn-{turn['noteId']}"
                           f"-{turn['turnIndex']}")
                    if not attempt_gate(state, key):
                        continue
                    try:
                        process_turn(model, state, turn)
                    except Exception as e:  # C2: isolate, count, on
                        entry = record_failure(state, key)
                        log(f"{key}: attempt "
                            f"{entry['count']}/{ATTEMPT_CAP} failed: {e}"
                            + (" — CAPPED for this window"
                               if entry["capped"] else ""))
        except Exception as e:  # a backend outage must not kill the loop
            log(f"poll pass failed: {e}")
        time.sleep(POLL_SECS)


def clip_mode(path):
    if not os.path.exists(path):
        sys.exit(f"no such file: {path}")
    t0 = time.time()
    model = WhisperModel(MODEL_NAME, device="cpu", compute_type="int8",
                         cpu_threads=CPU_THREADS)
    print(f"LOAD {MODEL_NAME} int8 threads={CPU_THREADS}: "
          f"{time.time() - t0:.2f}s", flush=True)
    t1 = time.time()
    audio = load_audio_file(path)
    text = transcribe(model, audio)
    print(f"CLIP {path}: {time.time() - t1:.2f}s :: {text}", flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--clip":
        clip_mode(sys.argv[2])
    else:
        main_loop()

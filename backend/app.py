#!/usr/bin/env python3
"""Voice Notes backend — a small, dependency-free service.

One job: hold the Voice Notes thread's record and hand it to the two
clients that use it — John's phone (the PWA front end) and Muse's agent
pipeline (watcher / woken agent). It is a one-user tool: no accounts, no
database server. Records live in a SQLite file; audio lives as files.

Record shape is the Voice Notes Space's, field for field:
  id, kind ('note' | 'status' | 'live'), status ('waiting' | 'working' |
  'replied'), createdAt, repliedAt, durationMs, mimeType, transcript,
  reply, statusText, triage {class, statement, excerpt, state,
  flaggedAt} | null
  Live sessions (Build 4, Dec 27, 2026) add two fields: partial (a
  live session whose record is incomplete, marked on its face) and
  liveProvenance (the session's assembly record: received sequence
  set, gaps, duplicates discarded, reorderings corrected).
  Build 9 (Dec 29, 2026) adds: live turns — a handed-over turn inside
  an open live session is its own record (live_turns: its audio, the
  sidecar's transcript, the answering worker's reply and reply audio),
  answered in-session through the same claim/reply discipline as
  notes; and the activity line — a per-note activity/activityAt pair
  (the answering agent's current real step, mirroring the Space's
  setActivity) plus a singleton current-activity record so work that
  outlives a note's reply stays visible in the app.
  Pictures (Build 5, Dec 27, 2026) add: replyImageMime, replyImageAt,
  replyImageWidth, replyImageHeight, hasReplyImage — a reply may carry
  one picture inline, and a kind 'image' note is a picture sent as
  its own thread item (born 'replied', its caption in the reply field).

Retention: transcripts and reply text are kept forever; audio (the note
clip and the reply recording) is kept 30 days, then reads as expired.
Pictures are kept forever (John's ruling, Dec 27, 2026 — the same
standing as the words; there is no image expiry and no image sweep).

Run:  python3 app.py            (env: VN_HOST, VN_PORT, VN_DATA_DIR, VN_TOKEN)
Auth: VN_TOKEN is REQUIRED — with no token set the server refuses to
      start (Engineer finding F-2, Dec 26, 2026: an unauthenticated
      default is not a safe default). Every /api call except /api/health
      and /api/waiting (a bare waiting-count, no content) must carry the
      header  X-VN-Token: <token>.  The token is generated
      on the host at deploy time and typed into the PWA's settings on
      the phone. It is never stored in the repo.
"""

import base64
import json
import os
import sqlite3
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("VN_HOST", "0.0.0.0")
PORT = int(os.environ.get("VN_PORT", "8765"))
DATA_DIR = os.environ.get("VN_DATA_DIR", "/data")
TOKEN = os.environ.get("VN_TOKEN", "")

# Build 7 (Engineer push design, Dec 27, 2026): Web Push + the icon
# badge. The backend stays stdlib-pure — it holds subscription
# records, computes the badge, builds the payload, and hands send
# jobs to the sibling voice-notes-push service (the only container
# with the crypto dependency). VN_PUSH_ENABLED is the kill switch:
# the build lands dark (default off); with it off the trigger is a
# no-op while the subscription endpoints still work.
PUSH_ENABLED = os.environ.get("VN_PUSH_ENABLED", "").lower() in (
    "1", "true", "yes", "on")
PUSH_URL = os.environ.get(
    "VN_PUSH_URL", "http://voice-notes-push:8767").rstrip("/")
# Build 8 (Engineer live-app integration spec §1, Dec 27, 2026): the
# backend proxies to the live service over the compose network. The
# live service publishes no port and speaks no CORS; the backend
# already terminates the token fence and the CORS allowlist, so the
# client keeps exactly one base URL and one token.
LIVE_URL = os.environ.get(
    "VN_LIVE_URL", "http://voice-notes-live:8766").rstrip("/")
VAPID_PUBLIC_KEY = os.environ.get("VN_VAPID_PUBLIC_KEY", "")
APP_URL = "https://johnzelis.github.io/voice-notes/"
PUSH_TTL_SECS = 24 * 3600
RETENTION_DAYS = int(os.environ.get("VN_AUDIO_RETENTION_DAYS", "30"))
MAX_UPLOAD = 25 * 1024 * 1024

AUDIO_DIR = os.path.join(DATA_DIR, "audio")
IMAGES_DIR = os.path.join(DATA_DIR, "images")
DB_PATH = os.path.join(DATA_DIR, "notes.db")

# Build 5 (Engineer images design §1.1): the picture door. JPEG/PNG/
# WebP only — SVG is script-bearing and refused, GIF is animation and
# refused. The backend is dependency-free and does not transcode, so
# both bounds are enforced at the door: decoded size ≤ 8 MB, longest
# side ≤ 2048 px (dimensions read from the bytes themselves).
IMAGE_MIME_EXT = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}
IMAGE_MAX_BYTES = 8 * 1024 * 1024
IMAGE_MAX_SIDE = 2048

EXT_BY_MIME = {
    "audio/webm": "webm",
    "audio/mp4": "m4a",
    "audio/m4a": "m4a",
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
}


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def ext_for(mime, default="bin"):
    if not mime:
        return default
    return EXT_BY_MIME.get(mime.split(";")[0].strip().lower(), default)


def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    os.makedirs(AUDIO_DIR, exist_ok=True)
    os.makedirs(IMAGES_DIR, exist_ok=True)
    with db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS notes (
                id INTEGER PRIMARY KEY,
                kind TEXT NOT NULL DEFAULT 'note',
                status TEXT NOT NULL DEFAULT 'waiting',
                created_at TEXT NOT NULL,
                replied_at TEXT,
                reply_audio_at TEXT,
                duration_ms INTEGER,
                mime_type TEXT,
                transcript TEXT,
                transcript_source TEXT,
                transcript_at TEXT,
                transcript_superseded TEXT,
                reply TEXT,
                status_text TEXT,
                triage_json TEXT,
                partial INTEGER NOT NULL DEFAULT 0,
                live_provenance TEXT,
                reply_image_mime TEXT,
                reply_image_at TEXT,
                reply_image_width INTEGER,
                reply_image_height INTEGER
            )
            """
        )
        # Migration for stores created before the transcriber build
        # (Dec 27, 2026): transcript provenance columns (Skeptic C1).
        # Additive only — old rows keep NULL provenance, old code ignores
        # the columns entirely.
        cols = {r[1] for r in conn.execute("PRAGMA table_info(notes)")}
        for col in ("transcript_source", "transcript_at",
                    "transcript_superseded"):
            if col not in cols:
                conn.execute(f"ALTER TABLE notes ADD COLUMN {col} TEXT")
        # Migration for stores created before Build 3 (Dec 27, 2026):
        # reply_audio_at — the moment the reply audio actually landed
        # (Engineer speed design R1 as reshaped by Skeptic C2(a): the
        # honest clock). Additive only — old rows keep NULL, old code
        # ignores the column entirely.
        if "reply_audio_at" not in cols:
            conn.execute(
                "ALTER TABLE notes ADD COLUMN reply_audio_at TEXT")
        # Migration for stores created before Build 4 (Dec 27, 2026):
        # live-session fields — partial (the C6 face mark) and
        # live_provenance (the assembly record). Additive only — old
        # rows keep partial=0 / NULL provenance, old code ignores both.
        if "partial" not in cols:
            conn.execute(
                "ALTER TABLE notes ADD COLUMN partial"
                " INTEGER NOT NULL DEFAULT 0")
        if "live_provenance" not in cols:
            conn.execute(
                "ALTER TABLE notes ADD COLUMN live_provenance TEXT")
        # Migration for stores created before Build 5 (Dec 27, 2026):
        # the reply-image fields (Engineer images design §1.1 + the
        # Art Desk's dimension columns, §3.6). Additive only — old rows
        # keep NULLs, old code ignores the columns entirely.
        for col, decl in (
            ("reply_image_mime", "TEXT"),
            ("reply_image_at", "TEXT"),
            ("reply_image_width", "INTEGER"),
            ("reply_image_height", "INTEGER"),
        ):
            if col not in cols:
                conn.execute(
                    f"ALTER TABLE notes ADD COLUMN {col} {decl}")
        # Build 7: push subscriptions (Engineer push design §1.3).
        # A new table; no existing column touched. heard_json is the
        # client's synced heard set — union-merged on every sync,
        # never replaced (Skeptic C2: heard is monotonic, and a fresh
        # copy must be able to adopt this history back).
        # Migration for stores created before Build 9 (Dec 29, 2026):
        # the per-note activity line — activity/activity_at, mirroring
        # the Space's schema (server/src/schema.ts): the answering
        # agent's current step, written via POST /api/notes/:id/
        # activity while the note is in flight; the write is refused
        # once the note is replied (its activity line is closed).
        # Additive only — old rows keep NULLs, old code ignores both.
        for col in ("activity", "activity_at"):
            if col not in cols:
                conn.execute(f"ALTER TABLE notes ADD COLUMN {col} TEXT")
        # Build 9: live turns. One row per handed-over turn of a live
        # session: the turn's assembled audio (a file beside the
        # record), the sidecar's transcript of that turn, and the
        # answering worker's reply + reply audio. The session's note
        # remains the record of the whole conversation; turns are how
        # it was answered while it was still happening.
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS live_turns (
                id INTEGER PRIMARY KEY,
                note_id INTEGER NOT NULL,
                turn_index INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'awaiting',
                created_at TEXT NOT NULL,
                claimed_at TEXT,
                duration_ms INTEGER,
                mime_type TEXT,
                final_seq INTEGER,
                transcript TEXT,
                transcript_source TEXT,
                transcript_at TEXT,
                reply TEXT,
                replied_at TEXT,
                reply_audio_at TEXT,
                UNIQUE(note_id, turn_index)
            )
            """
        )
        # Build 9: the singleton current-activity record — what Muse
        # is doing NOW, including follow-on work that outlives the
        # note that asked for it (the per-note line closes at reply;
        # this one is written and cleared by whichever agent is doing
        # the work). Exactly one row, id = 1, created lazily.
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS current_activity (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                activity TEXT,
                activity_at TEXT,
                note_id INTEGER
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                id INTEGER PRIMARY KEY,
                endpoint TEXT NOT NULL UNIQUE,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                heard_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                last_seen_at TEXT,
                last_push_at TEXT,
                last_error TEXT
            )
            """
        )


def note_audio_path(note_id, mime):
    return os.path.join(AUDIO_DIR, f"note-{note_id}.{ext_for(mime, 'webm')}")


def reply_audio_path(note_id, mime):
    return os.path.join(AUDIO_DIR, f"reply-{note_id}.{ext_for(mime, 'mp3')}")


def find_file(prefix, note_id):
    for name in os.listdir(AUDIO_DIR):
        if name.startswith(f"{prefix}-{note_id}."):
            return os.path.join(AUDIO_DIR, name)
    return None


def find_image_file(note_id):
    if not os.path.isdir(IMAGES_DIR):
        return None
    for name in os.listdir(IMAGES_DIR):
        if name.startswith(f"reply-image-{note_id}."):
            return os.path.join(IMAGES_DIR, name)
    return None


# Build 9: live-turn audio files. The turn's own audio is
# turn-<noteId>-<turnIndex>.<ext>; the worker's reply audio for the
# turn is turnreply-<noteId>-<turnIndex>.<ext>. Neither prefix can
# collide with find_file's "note-<id>." / "reply-<id>." lookups.
def turn_audio_path(note_id, turn_index, mime):
    return os.path.join(
        AUDIO_DIR, f"turn-{note_id}-{turn_index}.{ext_for(mime, 'wav')}")


def turn_reply_audio_path(note_id, turn_index, mime):
    return os.path.join(
        AUDIO_DIR,
        f"turnreply-{note_id}-{turn_index}.{ext_for(mime, 'mp3')}")


def find_turn_file(prefix, note_id, turn_index):
    if not os.path.isdir(AUDIO_DIR):
        return None
    head = f"{prefix}-{note_id}-{turn_index}."
    for name in os.listdir(AUDIO_DIR):
        if name.startswith(head):
            return os.path.join(AUDIO_DIR, name)
    return None


def row_to_turn(row):
    return {
        "noteId": row["note_id"],
        "turnIndex": row["turn_index"],
        "status": row["status"],
        "createdAt": row["created_at"],
        "claimedAt": row["claimed_at"],
        "durationMs": row["duration_ms"],
        "finalSeq": row["final_seq"],
        "transcript": row["transcript"],
        "transcriptSource": row["transcript_source"],
        "transcriptAt": row["transcript_at"],
        "reply": row["reply"],
        "repliedAt": row["replied_at"],
        "replyAudioAt": row["reply_audio_at"],
        "hasReplyAudio": bool(
            find_turn_file("turnreply", row["note_id"],
                           row["turn_index"])),
    }


def turns_for_note(note_id):
    with db() as conn:
        rows = conn.execute(
            "SELECT * FROM live_turns WHERE note_id = ?"
            " ORDER BY turn_index", (note_id,)).fetchall()
    return [row_to_turn(r) for r in rows]


def image_dimensions(data, mime):
    """Pixel dimensions read from the image bytes themselves, for the
    three accepted formats; None when the bytes do not parse as the
    claimed format. Dependency-free by design (the backend never
    transcodes; it only reads headers)."""
    try:
        if mime == "image/png":
            if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
                return None
            width = int.from_bytes(data[16:20], "big")
            height = int.from_bytes(data[20:24], "big")
            return (width, height) if width and height else None
        if mime == "image/jpeg":
            if len(data) < 4 or data[:2] != b"\xff\xd8":
                return None
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    return None
                marker = data[i + 1]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                seglen = int.from_bytes(data[i + 2:i + 4], "big")
                if seglen < 2:
                    return None
                # SOF0–SOF15 carry the frame size, except DHT (C4),
                # JPG (C8) and DAC (CC).
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    height = int.from_bytes(data[i + 5:i + 7], "big")
                    width = int.from_bytes(data[i + 7:i + 9], "big")
                    return (width, height) if width and height else None
                i += 2 + seglen
            return None
        if mime == "image/webp":
            if len(data) < 30 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
                return None
            chunk = data[12:16]
            if chunk == b"VP8X":
                width = int.from_bytes(data[24:27], "little") + 1
                height = int.from_bytes(data[27:30], "little") + 1
                return (width, height)
            if chunk == b"VP8 ":
                width = int.from_bytes(data[26:28], "little") & 0x3FFF
                height = int.from_bytes(data[28:30], "little") & 0x3FFF
                return (width, height) if width and height else None
            if chunk == b"VP8L":
                if data[20] != 0x2F:
                    return None
                b = data[21:25]
                width = (b[0] | ((b[1] & 0x3F) << 8)) + 1
                height = (((b[1] >> 6) | (b[2] << 2)
                           | ((b[3] & 0x0F) << 10)) + 1)
                return (width, height)
            return None
    except (IndexError, TypeError):
        return None
    return None


def validate_image(data, mime):
    """The §1.1 door, checked in one place for every image write.
    Returns (ok, reason, width, height): ok False carries the refusal
    reason; the caller decides whether a refusal is a 400 (the
    standalone endpoints) or a degraded text-only landing (the
    single-trip reply path, Skeptic C1)."""
    if mime not in IMAGE_MIME_EXT:
        return (False, f"mime type not accepted: {mime or '(none)'}",
                None, None)
    if not data:
        return (False, "empty image", None, None)
    if len(data) > IMAGE_MAX_BYTES:
        return (False, f"image over the 8 MB cap ({len(data)} bytes)",
                None, None)
    dims = image_dimensions(data, mime)
    if dims is None:
        return (False, "image bytes do not parse as the claimed format",
                None, None)
    width, height = dims
    if max(width, height) > IMAGE_MAX_SIDE:
        return (False,
                f"longest side {max(width, height)}px over the 2048px cap",
                None, None)
    return (True, None, width, height)


def decode_image_payload(image_b64, mime_raw):
    """Shared first step of every image write: normalize the claimed
    MIME and decode the base64 strictly. Returns (data, mime, reason)
    — data None carries the refusal reason."""
    mime = (mime_raw or "").split(";")[0].strip().lower()
    if not image_b64:
        return (None, mime, "imageBase64 required")
    try:
        data = base64.b64decode(image_b64, validate=True)
    except (ValueError, TypeError):
        return (None, mime, "imageBase64 not decodable")
    return (data, mime, None)


def store_image_file(note_id, data, mime):
    """Write the image bytes beside the record, replacing any earlier
    image for the note (the §1.2 re-post precedent). Returns the
    stored path."""
    old = find_image_file(note_id)
    if old:
        try:
            os.remove(old)
        except OSError:
            pass
    path = os.path.join(
        IMAGES_DIR, f"reply-image-{note_id}.{IMAGE_MIME_EXT[mime]}")
    with open(path, "wb") as f:
        f.write(data)
    return path


def is_expired(created_at):
    try:
        created = datetime.fromisoformat(created_at.replace("Z", "+00:00"))
    except ValueError:
        return False
    return datetime.now(timezone.utc) - created > timedelta(days=RETENTION_DAYS)


def row_to_note(row):
    note_file = find_file("note", row["id"])
    reply_file = find_file("reply", row["id"])
    image_file = find_image_file(row["id"])
    expired = is_expired(row["created_at"])
    return {
        "id": row["id"],
        "kind": row["kind"],
        "status": row["status"],
        "createdAt": row["created_at"],
        "repliedAt": row["replied_at"],
        "replyAudioAt": row["reply_audio_at"],
        "durationMs": row["duration_ms"],
        "mimeType": row["mime_type"],
        "transcript": row["transcript"],
        "transcriptSource": row["transcript_source"],
        "transcriptAt": row["transcript_at"],
        "transcriptSuperseded": (
            json.loads(row["transcript_superseded"])
            if row["transcript_superseded"] else None
        ),
        "reply": row["reply"],
        "statusText": row["status_text"],
        # Build 9: the per-note activity line (see init_db). Present
        # on every note; NULL unless an agent has reported a step.
        "activity": row["activity"],
        "activityAt": row["activity_at"],
        # Build 9: a live session's turns ride its note serialization
        # — the close-time writer composes the note's reply from them
        # (the replies as actually played), and the thread's record
        # shows how the session was answered. Other kinds carry an
        # empty list.
        "liveTurns": (
            turns_for_note(row["id"]) if row["kind"] == "live" else []
        ),
        "partial": bool(row["partial"]),
        "liveProvenance": (
            json.loads(row["live_provenance"])
            if row["live_provenance"] else None
        ),
        "replyImageMime": row["reply_image_mime"],
        "replyImageAt": row["reply_image_at"],
        "replyImageWidth": row["reply_image_width"],
        "replyImageHeight": row["reply_image_height"],
        # Pictures are kept forever (John's ruling, Dec 27, 2026):
        # presence is the file's existence, never an expiry check.
        "hasReplyImage": bool(image_file),
        "hasNoteAudio": bool(note_file) and not expired,
        "hasReplyAudio": bool(reply_file) and not expired,
        "audioExpired": expired,
        "triage": json.loads(row["triage_json"]) if row["triage_json"] else None,
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # -- plumbing ---------------------------------------------------------
    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # CORS is an allowlist, not "*": the only browser origin that should
    # ever read this API is the PWA itself (GitHub Pages in production;
    # localhost for local development). Agent clients (curl, the Python
    # pipeline) are not browsers and do not need CORS at all. F-2.
    ALLOWED_ORIGINS = {
        "https://johnzelis.github.io",
        "http://127.0.0.1:8765",
        "http://localhost:8765",
    }

    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin in self.ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, X-VN-Token, X-Duration-Ms",
        )

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, code, data, mime):
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _error(self, code, message):
        self._send_json(code, {"ok": False, "error": message})

    def _authed(self):
        if not TOKEN:
            return False  # no token configured ⇒ nobody is authed (F-2)
        return self.headers.get("X-VN-Token", "") == TOKEN

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_UPLOAD:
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

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    # -- routing ----------------------------------------------------------
    def do_GET(self):
        parts = [p for p in self.path.split("?")[0].split("/") if p]
        if parts == ["api", "health"]:
            return self._send_json(200, {"ok": True})
        if parts == ["api", "waiting"]:
            with db() as conn:
                count = conn.execute(
                    "SELECT COUNT(*) FROM notes WHERE status = 'waiting'"
                ).fetchone()[0]
            return self._send_json(200, {"ok": True, "waiting": count})
        if not self._authed():
            return self._error(401, "bad or missing token")
        if parts == ["api", "push", "vapid-key"]:
            return self._send_json(200, {"publicKey": VAPID_PUBLIC_KEY})
        if parts == ["api", "activity"]:
            return self._get_activity()
        if parts == ["api", "live-awaiting"]:
            return self._live_awaiting()
        if parts == ["api", "live-turns-awaiting"]:
            return self._live_turns_awaiting()
        if parts == ["api", "live-turns-pending"]:
            return self._live_turns_pending()
        if len(parts) == 4 and parts[:2] == ["api", "notes"] \
                and parts[3] == "live-turns":
            return self._list_turns(parts[2])
        if len(parts) == 6 and parts[:2] == ["api", "notes"] \
                and parts[3] == "live-turns" and parts[5] == "audio":
            return self._get_turn_audio(parts[2], parts[4])
        if len(parts) == 6 and parts[:2] == ["api", "notes"] \
                and parts[3] == "live-turns" \
                and parts[5] == "reply-audio":
            return self._get_turn_reply_audio(parts[2], parts[4])
        if len(parts) == 4 and parts[:3] == ["api", "live", "sessions"]:
            return self._proxy_live("GET", "/live/sessions/" + parts[3],
                                    None, None, 10)
        if (len(parts) == 5 and parts[:3] == ["api", "live", "sessions"]
                and parts[4] == "captions"):
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            suffix = ("?since=" + query.split("since=", 1)[1].split("&")[0]
                      if "since=" in query else "")
            return self._proxy_live(
                "GET", "/live/sessions/" + parts[3] + "/captions" + suffix,
                None, None, 10)
        if parts == ["api", "notes"]:
            return self._list_notes()
        if len(parts) == 3 and parts[:2] == ["api", "notes"]:
            return self._get_note(parts[2])
        if len(parts) == 4 and parts[:2] == ["api", "notes"] and parts[3] == "audio":
            return self._get_audio(parts[2], "note")
        if len(parts) == 4 and parts[:2] == ["api", "notes"] and parts[3] == "reply-audio":
            return self._get_audio(parts[2], "reply")
        if len(parts) == 4 and parts[:2] == ["api", "notes"] and parts[3] == "image":
            return self._get_image(parts[2])
        return self._error(404, "not found")

    def do_POST(self):
        parts = [p for p in self.path.split("?")[0].split("/") if p]
        if not self._authed():
            return self._error(401, "bad or missing token")
        if parts == ["api", "notes"]:
            return self._create_note()
        if parts == ["api", "live-notes"]:
            return self._create_live_note()
        if parts == ["api", "live", "sessions"]:
            body = self._read_body()
            if body is None:
                return self._error(413, "request too large")
            return self._proxy_live("POST", "/live/sessions", body,
                                    "application/json", 10)
        if len(parts) >= 5 and parts[:3] == ["api", "live", "sessions"]:
            sid = parts[3]
            if len(parts) == 6 and parts[4] == "chunks":
                try:
                    seq = int(parts[5])
                    if seq < 0:
                        raise ValueError
                except ValueError:
                    return self._error(400, "chunk sequence must be an"
                                            " integer >= 0")
                body = self._read_body()
                if body is None:
                    return self._error(413, "chunk too large")
                return self._proxy_live(
                    "POST", "/live/sessions/" + sid + "/chunks", body,
                    self.headers.get("Content-Type")
                    or "application/octet-stream", 10,
                    extra_headers={"X-Chunk-Seq": str(seq)})
            if len(parts) == 5 and parts[4] == "close":
                body = self._read_body()
                if body is None:
                    return self._error(413, "request too large")
                return self._proxy_live(
                    "POST", "/live/sessions/" + sid + "/close", body,
                    "application/json", 30)
            if len(parts) == 5 and parts[4] == "turn":
                # Build 9: the hand-over. The live service assembles
                # the turn and lands it on the backend as a live_turns
                # row; the proxy stays dumb, as with close.
                body = self._read_body()
                if body is None:
                    return self._error(413, "request too large")
                return self._proxy_live(
                    "POST", "/live/sessions/" + sid + "/turn", body,
                    "application/json", 30)
            return self._error(404, "not found")
        if parts == ["api", "activity"]:
            return self._post_activity()
        if len(parts) == 6 and parts[:2] == ["api", "notes"] \
                and parts[3] == "live-turns":
            action = parts[5]
            if action == "claim":
                return self._live_turn_claim(parts[2], parts[4])
            if action == "reply":
                return self._live_turn_reply(parts[2], parts[4])
            if action == "transcript":
                return self._live_turn_transcript(parts[2], parts[4])
            if action == "no-intelligible":
                return self._live_turn_no_intelligible(parts[2], parts[4])
            return self._error(404, "not found")
        if parts == ["api", "status-notes"]:
            return self._create_status_note()
        if parts == ["api", "images"]:
            return self._create_image_note()
        if parts == ["api", "import", "notes"]:
            return self._import_notes()
        if parts == ["api", "push", "subscriptions"]:
            return self._push_subscribe()
        if parts == ["api", "push", "heard"]:
            return self._push_heard()
        if parts == ["api", "push", "unsubscribe"]:
            return self._push_unsubscribe()
        if len(parts) == 4 and parts[:2] == ["api", "notes"]:
            action = parts[3]
            if action == "activity":
                return self._post_note_activity(parts[2])
            if action == "live-turns":
                return self._create_live_turn(parts[2])
            if action == "working":
                return self._mark_working(parts[2])
            if action == "live-close":
                return self._live_close(parts[2])
            if action == "live-claim":
                return self._live_claim(parts[2])
            if action == "no-intelligible":
                return self._no_intelligible(parts[2])
            if action == "transcript":
                return self._post_transcript(parts[2])
            if action == "reply":
                return self._post_reply(parts[2])
            if action == "reply-audio":
                return self._post_reply_audio(parts[2])
            if action == "reply-image":
                return self._post_reply_image(parts[2])
            if action == "flag":
                return self._flag(parts[2])
            if action == "triage-state":
                return self._triage_state(parts[2])
        return self._error(404, "not found")

    # -- handlers ---------------------------------------------------------
    def _list_notes(self):
        query = self.path.split("?", 1)[1] if "?" in self.path else ""
        params = dict(p.split("=", 1) for p in query.split("&") if "=" in p)
        limit = int(params.get("limit", "200"))
        with db() as conn:
            rows = conn.execute(
                "SELECT * FROM notes ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        notes = [row_to_note(r) for r in reversed(rows)]
        return self._send_json(200, {"ok": True, "notes": notes})

    def _fetch_row(self, note_id):
        try:
            nid = int(note_id)
        except (TypeError, ValueError):
            return None
        with db() as conn:
            return conn.execute("SELECT * FROM notes WHERE id = ?", (nid,)).fetchone()

    def _get_note(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _get_audio(self, note_id, which):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if is_expired(row["created_at"]):
            stale = find_file(which, row["id"])
            if stale:
                try:
                    os.remove(stale)
                except OSError:
                    pass
            return self._error(410, "audio expired (kept 30 days)")
        path = find_file(which, row["id"])
        if not path:
            return self._error(404, "no audio stored")
        with open(path, "rb") as f:
            data = f.read()
        mime = row["mime_type"] if which == "note" else "audio/mpeg"
        if which == "reply":
            mime = {
                "mp3": "audio/mpeg", "m4a": "audio/mp4", "webm": "audio/webm",
                "ogg": "audio/ogg", "wav": "audio/wav",
            }.get(path.rsplit(".", 1)[-1], "audio/mpeg")
        return self._send_bytes(200, data, mime)

    def _get_image(self, note_id):
        # Build 5 (§1.2): serve the stored picture with its stored
        # MIME. Pictures are kept forever (John's ruling, Dec 27,
        # 2026) — there is no expiry branch here, deliberately.
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        path = find_image_file(row["id"])
        if not path:
            return self._error(404, "no image stored")
        with open(path, "rb") as f:
            data = f.read()
        return self._send_bytes(200, data, row["reply_image_mime"])

    def _set_image_columns(self, note_id, mime, width, height, at):
        with db() as conn:
            conn.execute(
                "UPDATE notes SET reply_image_mime = ?,"
                " reply_image_at = ?, reply_image_width = ?,"
                " reply_image_height = ? WHERE id = ?",
                (mime, at, width, height, note_id),
            )

    def _post_reply_image(self, note_id):
        # Build 5 (§1.2): the separate image path — the picture that
        # is ready after the text was. Strict door (Skeptic C1): any
        # invalid payload is a 400 and the record stays byte-
        # unchanged. A re-post replaces the file and re-stamps
        # reply_image_at (Skeptic C6: the stamp is what the thread's
        # re-render keys on).
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        payload = self._read_json()
        if payload is None:
            return self._error(400, "JSON body required")
        data, mime, reason = decode_image_payload(
            payload.get("imageBase64"), payload.get("mimeType"))
        if data is not None:
            ok, reason, width, height = validate_image(data, mime)
            if ok:
                store_image_file(row["id"], data, mime)
                self._set_image_columns(
                    row["id"], mime, width, height, now_iso())
                row = self._fetch_row(note_id)
                return self._send_json(
                    200, {"ok": True, "note": row_to_note(row)})
        return self._error(400, reason or "image refused")

    def _create_image_note(self):
        # Build 5 (§1.3): a picture sent as its own thread item. The
        # row is born 'replied' (the status-note precedent: an agent-
        # originated item is complete at birth, never 'waiting', so
        # the wake hook can never try to answer it), replied_at equal
        # to created_at (Skeptic C4: the row carries the reply
        # fields' shape, not just their status), and the caption —
        # when present — in the existing reply field. Strict door:
        # the payload is fully validated before any row exists, so a
        # refusal leaves no trace.
        payload = self._read_json()
        if payload is None:
            return self._error(400, "JSON body required")
        data, mime, reason = decode_image_payload(
            payload.get("imageBase64"), payload.get("mimeType"))
        if data is not None:
            ok, reason, width, height = validate_image(data, mime)
        else:
            ok = False
        if not ok:
            return self._error(400, reason or "image refused")
        caption = payload.get("caption")
        if caption is not None and not isinstance(caption, str):
            return self._error(400, "caption must be a string")
        created = now_iso()
        with db() as conn:
            cur = conn.execute(
                "INSERT INTO notes (kind, status, created_at, replied_at,"
                " reply) VALUES ('image', 'replied', ?, ?, ?)",
                (created, created, caption),
            )
            note_id = cur.lastrowid
        store_image_file(note_id, data, mime)
        self._set_image_columns(note_id, mime, width, height, created)
        # Build 7 (§1.4): a picture arriving as its own item fires too
        # — it is a new arrival from Claude in the thread, with the
        # picture wording (§1.5).
        self._notify_reply_landed(True)
        row = self._fetch_row(note_id)
        return self._send_json(201, {"ok": True, "note": row_to_note(row)})

    # -- push (Build 7) ---------------------------------------------------
    # The subscription door, the badge, and the send trigger. Wording
    # policy lives here and nowhere else (§1.5): the notification says
    # THAT Muse answered, never what — no content ever rides to the
    # lock screen.
    @staticmethod
    def _badge_for(conn, heard_ids):
        # §2's one definition, in the frontend's exact shape (Skeptic
        # C5(ii)): an exclusion, not a kind whitelist, so a future
        # kind cannot silently split the surfaces.
        heard = {int(h) for h in heard_ids}
        rows = conn.execute(
            "SELECT id FROM notes WHERE kind != 'image'"
            " AND status = 'replied' AND reply IS NOT NULL"
        ).fetchall()
        return sum(1 for r in rows if r[0] not in heard)

    @staticmethod
    def _heard_set(row):
        try:
            return {int(h) for h in json.loads(row["heard_json"] or "[]")}
        except (ValueError, TypeError):
            return set()

    def _push_subscribe(self):
        payload = self._read_json()
        sub = (payload or {}).get("subscription") or {}
        endpoint = sub.get("endpoint") or ""
        keys = sub.get("keys") or {}
        # Skeptic C7: endpoints are validated at the door — the push
        # service only ever POSTs where this door has admitted.
        parsed = urllib.parse.urlparse(endpoint)
        host = parsed.hostname or ""
        if (parsed.scheme != "https" or not (
                host == "web.push.apple.com"
                or host.endswith(".push.apple.com"))):
            return self._error(400, "subscription endpoint refused")
        if not keys.get("p256dh") or not keys.get("auth"):
            return self._error(400, "subscription keys required")
        heard_in = (payload or {}).get("heardIds") or []
        now = now_iso()
        with db() as conn:
            row = conn.execute(
                "SELECT * FROM push_subscriptions WHERE endpoint = ?",
                (endpoint,)).fetchone()
            if row is None:
                cur = conn.execute(
                    "INSERT INTO push_subscriptions (endpoint, p256dh,"
                    " auth, heard_json, created_at, last_seen_at)"
                    " VALUES (?, ?, ?, '[]', ?, ?)",
                    (endpoint, keys["p256dh"], keys["auth"], now, now))
                sub_id = cur.lastrowid
                heard = set()
            else:
                sub_id = row["id"]
                heard = self._heard_set(row)
                conn.execute(
                    "UPDATE push_subscriptions SET p256dh = ?, auth = ?,"
                    " last_seen_at = ? WHERE id = ?",
                    (keys["p256dh"], keys["auth"], now, sub_id))
            # Skeptic C2: heard sync is union-merge, never replace —
            # and the stored set rides the response back, so a fresh
            # copy adopts the thread's heard history (see _push_heard).
            heard |= {int(h) for h in heard_in
                      if isinstance(h, int) or str(h).isdigit()}
            conn.execute(
                "UPDATE push_subscriptions SET heard_json = ?"
                " WHERE id = ?",
                (json.dumps(sorted(heard)), sub_id))
            badge = self._badge_for(conn, heard)
        return self._send_json(200, {
            "ok": True, "subscriptionId": sub_id, "badge": badge,
            "heardIds": sorted(heard)})

    def _push_heard(self):
        payload = self._read_json()
        sub_id = (payload or {}).get("subscriptionId")
        heard_in = (payload or {}).get("heardIds") or []
        with db() as conn:
            row = conn.execute(
                "SELECT * FROM push_subscriptions WHERE id = ?",
                (sub_id,)).fetchone()
            if row is None:
                return self._error(404, "no such subscription")
            heard = self._heard_set(row)
            heard |= {int(h) for h in heard_in
                      if isinstance(h, int) or str(h).isdigit()}
            conn.execute(
                "UPDATE push_subscriptions SET heard_json = ?,"
                " last_seen_at = ? WHERE id = ?",
                (json.dumps(sorted(heard)), now_iso(), row["id"]))
            badge = self._badge_for(conn, heard)
        return self._send_json(200, {
            "ok": True, "badge": badge, "heardIds": sorted(heard)})

    def _push_unsubscribe(self):
        payload = self._read_json()
        endpoint = (payload or {}).get("endpoint") or ""
        with db() as conn:
            conn.execute(
                "DELETE FROM push_subscriptions WHERE endpoint = ?",
                (endpoint,))
        return self._send_json(200, {"ok": True})

    @staticmethod
    def _push_payload(badge, picture):
        # §1.5: one payload shape for both iOS paths. app_badge rides
        # at the root AND inside the notification — the sources
        # disagreed about the location, so both carry it and the
        # on-device battery rules. Body strings are the only wording:
        # content-free by construction.
        if picture:
            body, tag = "Muse sent a picture", "buzz-picture"
        elif badge > 1:
            body, tag = f"{badge} replies are waiting", "buzz-reply"
        else:
            body, tag = "Muse replied to your note", "buzz-reply"
        badge = str(badge)
        return {
            "web_push": 8030,
            "notification": {
                "title": "Buzz",
                "body": body,
                "navigate": APP_URL,
                "tag": tag,
                "app_badge": badge,
            },
            "app_badge": badge,
            "mutable": True,
        }

    def _notify_reply_landed(self, picture=False):
        # §1.4's choke point: called from _post_reply's success path
        # and from _create_image_note — nowhere else. (_post_reply_
        # audio, _post_reply_image, _post_transcript, status notes,
        # _live_close, and _import_notes deliberately never fire: the
        # reply's landing is the one buzz-worthy event, and a bulk
        # import must never buzz per row — Skeptic C5(i).)
        # §1.8: with the kill switch off this is a no-op; otherwise it
        # only starts a daemon thread — the reply response never waits
        # on push.
        if not PUSH_ENABLED:
            return
        with db() as conn:
            subs = conn.execute(
                "SELECT * FROM push_subscriptions").fetchall()
            jobs = []
            for row in subs:
                badge = self._badge_for(conn, self._heard_set(row))
                jobs.append({
                    "subscriptionId": row["id"],
                    "subscription": {
                        "endpoint": row["endpoint"],
                        "keys": {"p256dh": row["p256dh"],
                                 "auth": row["auth"]},
                    },
                    "payload": self._push_payload(badge, picture),
                    "ttl": PUSH_TTL_SECS,
                })
        if not jobs:
            return
        threading.Thread(
            target=self._push_send, args=(jobs,), daemon=True).start()

    def _push_send(self, jobs):
        # Skeptic C3: this thread AWAITS the push service's response
        # (inside the 2-second timeout) and processes the results
        # itself — 404/410 deletes the row, success stamps
        # last_push_at, anything else stamps last_error. Nothing
        # discards the results; a failure is a log line and a stamp,
        # never a failed reply and never a retry.
        try:
            req = urllib.request.Request(
                PUSH_URL + "/send",
                data=json.dumps({"jobs": jobs}).encode(),
                headers={"Content-Type": "application/json",
                         "X-VN-Token": TOKEN},
                method="POST")
            with urllib.request.urlopen(req, timeout=2) as resp:
                results = json.loads(resp.read()).get("results", [])
        except Exception as e:
            print(f"push: send failed: {e}", file=sys.stderr, flush=True)
            self._push_stamp(jobs, None, f"transport-error: {e}")
            return
        by_id = {r.get("subscriptionId"): r for r in results}
        for job in jobs:
            r = by_id.get(job["subscriptionId"])
            if r is None:
                self._push_stamp([job], None, "no result from push service")
            elif r.get("status") in (404, 410):
                with db() as conn:
                    conn.execute(
                        "DELETE FROM push_subscriptions WHERE id = ?",
                        (job["subscriptionId"],))
            elif isinstance(r.get("status"), int) and r["status"] < 300:
                self._push_stamp([job], now_iso(), None)
            else:
                self._push_stamp(
                    [job], None,
                    f"status {r.get('status')}: {r.get('detail', '')}"[:300])

    @staticmethod
    def _push_stamp(jobs, pushed_at, error):
        with db() as conn:
            for job in jobs:
                if error:
                    conn.execute(
                        "UPDATE push_subscriptions SET last_error = ?"
                        " WHERE id = ?",
                        (error, job["subscriptionId"]))
                else:
                    conn.execute(
                        "UPDATE push_subscriptions SET last_push_at = ?,"
                        " last_error = NULL WHERE id = ?",
                        (pushed_at, job["subscriptionId"]))

    def _create_note(self):
        body = self._read_body()
        if body is None:
            return self._error(413, "upload too large")
        if not body:
            return self._error(400, "empty upload")
        mime = (self.headers.get("Content-Type") or "audio/webm").split(",")[0]
        duration = self.headers.get("X-Duration-Ms")
        duration_ms = int(duration) if duration and duration.isdigit() else None
        created = now_iso()
        with db() as conn:
            cur = conn.execute(
                "INSERT INTO notes (kind, status, created_at, duration_ms, mime_type)"
                " VALUES ('note', 'waiting', ?, ?, ?)",
                (created, duration_ms, mime),
            )
            note_id = cur.lastrowid
        with open(note_audio_path(note_id, mime), "wb") as f:
            f.write(body)
        row = self._fetch_row(note_id)
        return self._send_json(201, {"ok": True, "note": row_to_note(row)})

    def _create_live_note(self):
        # Build 4 (Engineer live design §3.1): a live session is a note
        # from its first moment — kind 'live', created directly in
        # 'working' so it never enters the waiting count and the hook
        # can never answer it. The live service owns the session; the
        # assembled audio and provenance land via live-close at close.
        payload = self._read_json()
        if payload is None:
            return self._error(400, "JSON body required")
        mime = payload.get("mimeType") or "audio/wav"
        duration = payload.get("durationMs")
        duration_ms = (
            int(duration) if isinstance(duration, (int, float))
            else None
        )
        with db() as conn:
            cur = conn.execute(
                "INSERT INTO notes (kind, status, created_at, duration_ms,"
                " mime_type) VALUES ('live', 'working', ?, ?, ?)",
                (now_iso(), duration_ms, mime),
            )
            note_id = cur.lastrowid
        row = self._fetch_row(note_id)
        return self._send_json(201, {"ok": True, "note": row_to_note(row)})

    def _live_close(self, note_id):
        # Build 4: the live service lands the assembled session on its
        # note — audio, duration, the C6 partial mark, and the full
        # assembly provenance. Fenced like the transcript endpoint: a
        # session closes once; a second close returns 409 and changes
        # nothing (the provenance of record is the first assembly's).
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if row["kind"] != "live":
            return self._error(400, "note is not a live session")
        if row["live_provenance"] is not None:
            return self._error(409, "live session already closed")
        payload = self._read_json()
        if payload is None or not payload.get("audioBase64"):
            return self._error(400, "audioBase64 required")
        try:
            data = base64.b64decode(payload["audioBase64"])
        except (ValueError, TypeError):
            return self._error(400, "audioBase64 not decodable")
        mime = payload.get("mimeType") or row["mime_type"] or "audio/wav"
        duration = payload.get("durationMs")
        duration_ms = (
            int(duration) if isinstance(duration, (int, float))
            else row["duration_ms"]
        )
        provenance = payload.get("liveProvenance")
        if not isinstance(provenance, dict):
            return self._error(400, "liveProvenance object required")
        old = find_file("note", row["id"])
        if old:
            try:
                os.remove(old)
            except OSError:
                pass
        with open(note_audio_path(row["id"], mime), "wb") as f:
            f.write(data)
        # Build 8 (§6.1): the close transition rides the SAME update —
        # status moves working -> assembled as the audio, duration,
        # partial mark, and provenance land. No live note may rest in
        # 'working' after close.
        with db() as conn:
            conn.execute(
                "UPDATE notes SET mime_type = ?, duration_ms = ?,"
                " partial = ?, live_provenance = ?, status_text = ?,"
                " status = 'assembled'"
                " WHERE id = ? AND status = 'working'",
                (mime, duration_ms, 1 if payload.get("partial") else 0,
                 json.dumps(provenance), payload.get("statusText"),
                 row["id"]),
            )
        # Build 9 (Pass 6): if the session was answered in turns, the
        # note's reply audio is those replies as actually played —
        # the turn reply audios concatenated in turn order. The reply
        # TEXT is not set here: the note still travels the standing
        # path (sidecar transcript, live-awaiting, one claim, one
        # reply POST carrying the played replies' text + triage).
        # Concatenation is byte-level and only attempted when every
        # turn reply audio shares one format; a mixed set leaves the
        # note without assembled audio rather than a corrupt file
        # (the per-turn audios stay on their turn records either way).
        self._assemble_turn_reply_audio(row["id"])
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _assemble_turn_reply_audio(self, note_id):
        with db() as conn:
            turns = conn.execute(
                "SELECT * FROM live_turns WHERE note_id = ?"
                " AND status = 'replied' ORDER BY turn_index",
                (note_id,)).fetchall()
        paths = []
        for t in turns:
            p = find_turn_file("turnreply", note_id, t["turn_index"])
            if p:
                paths.append(p)
        if not paths:
            return
        exts = {p.rsplit(".", 1)[-1].lower() for p in paths}
        if len(exts) != 1:
            return
        mime = {
            "mp3": "audio/mpeg", "m4a": "audio/mp4",
            "webm": "audio/webm", "ogg": "audio/ogg",
            "wav": "audio/wav",
        }.get(exts.pop())
        if mime is None:
            return
        data = b""
        for p in paths:
            with open(p, "rb") as f:
                data += f.read()
        old = find_file("reply", note_id)
        if old:
            try:
                os.remove(old)
            except OSError:
                pass
        with open(reply_audio_path(note_id, mime), "wb") as f:
            f.write(data)
        with db() as conn:
            conn.execute(
                "UPDATE notes SET reply_audio_at = ? WHERE id = ?",
                (now_iso(), note_id),
            )

    # -- Build 8: the live proxy (§1) ------------------------------------
    def _proxy_live(self, method, path, body, content_type, timeout,
                    extra_headers=None):
        # The proxy is dumb: one attempt, status and body returned
        # verbatim. No proxy-side retry — the client's same-sequence
        # retry is the recovery, and the live service's duplicate
        # handling is what makes it safe. A timeout is a 504 and a
        # connection failure a 502, both in the backend's error shape,
        # never a hung request.
        headers = {"X-VN-Token": TOKEN}
        if content_type:
            headers["Content-Type"] = content_type
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(
            LIVE_URL + path, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
                return self._send_bytes(resp.status, data,
                                        "application/json")
        except urllib.error.HTTPError as e:
            return self._send_bytes(e.code, e.read(), "application/json")
        except TimeoutError:
            return self._error(504, "live service unreachable")
        except urllib.error.URLError:
            return self._error(502, "live service unreachable")

    # -- Build 8: the live record (§6) ------------------------------------
    def _live_awaiting(self):
        # §6.3's doorbell poll + §14.4(2)'s stale-working surfacing.
        # The payload carries record fields only — note id, status,
        # the transcript OF RECORD, and the fields the worker composes
        # from. No caption text, no caption field, in any shape (C2).
        with db() as conn:
            rows = conn.execute(
                "SELECT * FROM notes WHERE kind = 'live'"
                " AND status = 'assembled' AND transcript IS NOT NULL"
                " AND reply IS NULL ORDER BY id").fetchall()
            claimed = conn.execute(
                "SELECT * FROM notes WHERE kind = 'live'"
                " AND status = 'working'"
                " AND live_provenance IS NOT NULL").fetchall()
            stale = conn.execute(
                "SELECT * FROM notes WHERE kind = 'live'"
                " AND status = 'working'"
                " AND live_provenance IS NULL").fetchall()
        now = datetime.now(timezone.utc)
        findings = []
        for r in claimed:
            # A claimed note with no reply after 5 minutes is surfaced
            # (§6.3's stuck-claim recovery — a finding, not a routine).
            try:
                created = datetime.fromisoformat(
                    r["created_at"].replace("Z", "+00:00"))
            except ValueError:
                continue
            if (now - created).total_seconds() > 300:
                findings.append({"noteId": r["id"], "kind": "claimed-stale"})
        for r in stale:
            # An open-session note older than the 600s cap plus margin
            # whose session never closed (§14.4(2)).
            try:
                created = datetime.fromisoformat(
                    r["created_at"].replace("Z", "+00:00"))
            except ValueError:
                continue
            if (now - created).total_seconds() > 660:
                findings.append({"noteId": r["id"], "kind": "never-closed"})
        return self._send_json(200, {
            "ok": True, "count": len(rows),
            "notes": [row_to_note(r) for r in rows],
            "findings": findings})

    def _live_claim(self, note_id):
        # §6.3 + §14.4(4): the claim is ONE conditional UPDATE and the
        # rowcount is the verdict — no fetch-then-act shape. Exactly
        # one claim can ever succeed, so exactly one worker answers.
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        with db() as conn:
            cur = conn.execute(
                "UPDATE notes SET status = 'working' WHERE id = ?"
                " AND status = 'assembled' AND transcript IS NOT NULL"
                " AND reply IS NULL", (row["id"],))
            claimed = cur.rowcount
        if claimed == 0:
            return self._error(409, "note is not claimable")
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _no_intelligible(self, note_id):
        # §6.2 + §14.4(5): the sidecar's empty result on a live note
        # is a handled outcome, landed by ONE conditional UPDATE —
        # the §6.4 sentence becomes statusText (only if not already
        # set) and the status moves to the terminal 'unintelligible'
        # in the same statement. Any other state: 409, writes nothing.
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        sentence = "Live session — no intelligible audio was captured."
        with db() as conn:
            cur = conn.execute(
                "UPDATE notes SET status = 'unintelligible',"
                " status_text = CASE WHEN status_text IS NULL OR"
                " status_text = '' THEN ? ELSE status_text END"
                " WHERE id = ? AND kind = 'live'"
                " AND status = 'assembled' AND transcript IS NULL",
                (sentence, row["id"]))
            moved = cur.rowcount
        if moved == 0:
            return self._error(409, "note is not an assembled live note"
                                    " without a transcript")
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    # -- Build 9: the activity line ------------------------------------
    # The Space's setActivity, ported: the agent working a note writes
    # its current REAL step; the page never invents one. The per-note
    # line closes at reply (the Space's rule, kept); follow-on work
    # rides the singleton below, which any working agent may write
    # and clear.
    def _post_note_activity(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if row["status"] == "replied":
            return self._error(
                409, "note already replied — its activity line is closed")
        payload = self._read_json()
        activity = (payload or {}).get("activity")
        if not isinstance(activity, str) or not activity.strip():
            return self._error(400, "activity required")
        if len(activity) > 200:
            return self._error(400, "activity over the 200-char cap")
        with db() as conn:
            conn.execute(
                "UPDATE notes SET activity = ?, activity_at = ?"
                " WHERE id = ?",
                (activity, now_iso(), row["id"]),
            )
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _get_activity(self):
        with db() as conn:
            row = conn.execute(
                "SELECT * FROM current_activity WHERE id = 1").fetchone()
        if row is None:
            return self._send_json(200, {
                "ok": True, "activity": None, "activityAt": None,
                "noteId": None})
        return self._send_json(200, {
            "ok": True, "activity": row["activity"],
            "activityAt": row["activity_at"], "noteId": row["note_id"]})

    def _post_activity(self):
        # Set-or-clear in one door: a non-empty activity string sets
        # the singleton (with an optional originating note id);
        # anything else — null, missing, empty — clears it. Clearing
        # is the landing act: work that is done or reported stops
        # claiming the line.
        payload = self._read_json()
        if payload is None:
            return self._error(400, "JSON body required")
        activity = payload.get("activity")
        note_id = payload.get("noteId")
        if not isinstance(note_id, int) or isinstance(note_id, bool):
            note_id = None
        with db() as conn:
            if isinstance(activity, str) and activity.strip():
                if len(activity) > 200:
                    return self._error(
                        400, "activity over the 200-char cap")
                conn.execute(
                    "INSERT INTO current_activity (id, activity,"
                    " activity_at, note_id) VALUES (1, ?, ?, ?)"
                    " ON CONFLICT(id) DO UPDATE SET activity ="
                    " excluded.activity, activity_at ="
                    " excluded.activity_at, note_id = excluded.note_id",
                    (activity, now_iso(), note_id),
                )
            else:
                conn.execute(
                    "INSERT INTO current_activity (id, activity,"
                    " activity_at, note_id) VALUES (1, NULL, NULL, NULL)"
                    " ON CONFLICT(id) DO UPDATE SET activity = NULL,"
                    " activity_at = NULL, note_id = NULL")
        return self._get_activity()

    # -- Build 9: live turns --------------------------------------------
    def _fetch_turn(self, note_id, turn_index):
        try:
            nid, idx = int(note_id), int(turn_index)
        except (TypeError, ValueError):
            return None
        with db() as conn:
            return conn.execute(
                "SELECT * FROM live_turns WHERE note_id = ?"
                " AND turn_index = ?", (nid, idx)).fetchone()

    def _create_live_turn(self, note_id):
        # The live service lands a handed-over turn on the session's
        # note: the turn's assembled audio + its place in the session.
        # Fenced like live-close: a turn lands once — a second create
        # for the same (note, turn) is a 409 and changes nothing,
        # which is what makes the client's hand-over retry safe.
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if row["kind"] != "live":
            return self._error(400, "note is not a live session")
        payload = self._read_json()
        if payload is None or not payload.get("audioBase64"):
            return self._error(400, "audioBase64 required")
        turn_index = payload.get("turnIndex")
        if not isinstance(turn_index, int) or isinstance(
                turn_index, bool) or turn_index < 0:
            return self._error(400, "turnIndex (int >= 0) required")
        try:
            data = base64.b64decode(payload["audioBase64"])
        except (ValueError, TypeError):
            return self._error(400, "audioBase64 not decodable")
        if self._fetch_turn(row["id"], turn_index) is not None:
            return self._error(409, "turn already recorded")
        mime = payload.get("mimeType") or "audio/wav"
        duration = payload.get("durationMs")
        duration_ms = (
            int(duration) if isinstance(duration, (int, float)) else None)
        final_seq = payload.get("finalSeq")
        if not isinstance(final_seq, int) or isinstance(final_seq, bool):
            final_seq = None
        with open(turn_audio_path(row["id"], turn_index, mime), "wb") as f:
            f.write(data)
        try:
            with db() as conn:
                conn.execute(
                    "INSERT INTO live_turns (note_id, turn_index,"
                    " status, created_at, duration_ms, mime_type,"
                    " final_seq) VALUES (?, ?, 'awaiting', ?, ?, ?, ?)",
                    (row["id"], turn_index, now_iso(), duration_ms, mime,
                     final_seq),
                )
        except sqlite3.IntegrityError:
            return self._error(409, "turn already recorded")
        turn = self._fetch_turn(row["id"], turn_index)
        return self._send_json(
            201, {"ok": True, "turn": row_to_turn(turn)})

    def _list_turns(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        return self._send_json(
            200, {"ok": True, "turns": turns_for_note(row["id"])})

    def _live_turns_pending(self):
        # The sidecar's doorbell: turns whose audio has landed and
        # whose transcript has not — the turn mirror of its notes
        # filter. Record fields only, no audio, no text.
        with db() as conn:
            rows = conn.execute(
                "SELECT * FROM live_turns WHERE status = 'awaiting'"
                " ORDER BY note_id, turn_index").fetchall()
        return self._send_json(200, {
            "ok": True, "count": len(rows),
            "turns": [{
                "noteId": r["note_id"], "turnIndex": r["turn_index"],
                "createdAt": r["created_at"],
                "durationMs": r["duration_ms"],
            } for r in rows]})

    def _live_turns_awaiting(self):
        # The answering worker's doorbell for turns, in _live_
        # awaiting's shape: transcribed turns with no reply, oldest
        # first, plus the stuck-claim finding (a turn claimed more
        # than 5 minutes ago with no reply — surfaced, never silently
        # re-claimed).
        with db() as conn:
            rows = conn.execute(
                "SELECT * FROM live_turns WHERE status = 'transcribed'"
                " AND transcript IS NOT NULL AND reply IS NULL"
                " ORDER BY note_id, turn_index").fetchall()
            claimed = conn.execute(
                "SELECT * FROM live_turns WHERE status = 'claimed'"
                " AND reply IS NULL").fetchall()
        now = datetime.now(timezone.utc)
        findings = []
        for r in claimed:
            try:
                at = datetime.fromisoformat(
                    (r["claimed_at"] or "").replace("Z", "+00:00"))
            except ValueError:
                continue
            if (now - at).total_seconds() > 300:
                findings.append({
                    "noteId": r["note_id"], "turnIndex": r["turn_index"],
                    "kind": "turn-claimed-stale"})
        return self._send_json(200, {
            "ok": True, "count": len(rows),
            "turns": [row_to_turn(r) for r in rows],
            "findings": findings})

    def _live_turn_claim(self, note_id, turn_index):
        # _live_claim's discipline, one conditional UPDATE: exactly
        # one worker can hold a turn, so exactly one answer is ever
        # composed for it.
        turn = self._fetch_turn(note_id, turn_index)
        if turn is None:
            return self._error(404, "no such turn")
        with db() as conn:
            cur = conn.execute(
                "UPDATE live_turns SET status = 'claimed',"
                " claimed_at = ? WHERE note_id = ? AND turn_index = ?"
                " AND status = 'transcribed'"
                " AND transcript IS NOT NULL AND reply IS NULL",
                (now_iso(), turn["note_id"], turn["turn_index"]))
            claimed = cur.rowcount
        if claimed == 0:
            return self._error(409, "turn is not claimable")
        turn = self._fetch_turn(note_id, turn_index)
        return self._send_json(200, {"ok": True, "turn": row_to_turn(turn)})

    def _live_turn_transcript(self, note_id, turn_index):
        # The sidecar's one write for a turn, fenced exactly like the
        # note transcript's: only into an empty field on an awaiting
        # turn; a second write is a 409 and changes nothing.
        turn = self._fetch_turn(note_id, turn_index)
        if turn is None:
            return self._error(404, "no such turn")
        payload = self._read_json()
        transcript = (payload or {}).get("transcript")
        if not isinstance(transcript, str) or not transcript.strip():
            return self._error(400, "transcript required")
        with db() as conn:
            cur = conn.execute(
                "UPDATE live_turns SET transcript = ?,"
                " transcript_source = 'sidecar', transcript_at = ?,"
                " status = 'transcribed' WHERE note_id = ?"
                " AND turn_index = ? AND transcript IS NULL"
                " AND status = 'awaiting'",
                (transcript, now_iso(), turn["note_id"],
                 turn["turn_index"]))
            if cur.rowcount == 0:
                return self._error(409, "transcript already set")
        turn = self._fetch_turn(note_id, turn_index)
        return self._send_json(200, {"ok": True, "turn": row_to_turn(turn)})

    def _live_turn_no_intelligible(self, note_id, turn_index):
        # The sidecar's empty result on a turn is a handled outcome,
        # landed by one conditional UPDATE — the turn mirror of
        # _no_intelligible. The client reads the state and hands the
        # turn back to John ("didn't catch that") instead of an
        # answer composed from nothing.
        turn = self._fetch_turn(note_id, turn_index)
        if turn is None:
            return self._error(404, "no such turn")
        with db() as conn:
            cur = conn.execute(
                "UPDATE live_turns SET status = 'unintelligible'"
                " WHERE note_id = ? AND turn_index = ?"
                " AND status = 'awaiting' AND transcript IS NULL",
                (turn["note_id"], turn["turn_index"]))
            moved = cur.rowcount
        if moved == 0:
            return self._error(409, "turn is not an awaiting turn"
                                    " without a transcript")
        turn = self._fetch_turn(note_id, turn_index)
        return self._send_json(200, {"ok": True, "turn": row_to_turn(turn)})

    def _live_turn_reply(self, note_id, turn_index):
        # The worker's answer to a turn. Exactly-once by the same
        # conditional-write discipline as _post_reply. Deliberately
        # NOT a push trigger (§1.4's choke point): the reply is
        # played inside the live session the phone is already
        # watching; the note's own reply at close is the buzz-worthy
        # landing.
        turn = self._fetch_turn(note_id, turn_index)
        if turn is None:
            return self._error(404, "no such turn")
        payload = self._read_json()
        reply = (payload or {}).get("reply")
        if not isinstance(reply, str) or not reply.strip():
            return self._error(400, "reply required")
        replied = now_iso()
        with db() as conn:
            cur = conn.execute(
                "UPDATE live_turns SET reply = ?, replied_at = ?,"
                " status = 'replied' WHERE note_id = ?"
                " AND turn_index = ? AND reply IS NULL"
                " AND status IN ('transcribed', 'claimed')",
                (reply, replied, turn["note_id"], turn["turn_index"]))
            if cur.rowcount == 0:
                return self._error(409, "turn already replied")
        audio_b64 = payload.get("replyAudioBase64")
        if audio_b64:
            try:
                data = base64.b64decode(audio_b64)
            except (ValueError, TypeError):
                data = None
            if data:
                old = find_turn_file(
                    "turnreply", turn["note_id"], turn["turn_index"])
                if old:
                    try:
                        os.remove(old)
                    except OSError:
                        pass
                path = turn_reply_audio_path(
                    turn["note_id"], turn["turn_index"],
                    payload.get("replyAudioMimeType") or "audio/mpeg")
                with open(path, "wb") as f:
                    f.write(data)
                with db() as conn:
                    conn.execute(
                        "UPDATE live_turns SET reply_audio_at = ?"
                        " WHERE note_id = ? AND turn_index = ?",
                        (replied, turn["note_id"], turn["turn_index"]))
        turn = self._fetch_turn(note_id, turn_index)
        return self._send_json(200, {"ok": True, "turn": row_to_turn(turn)})

    def _get_turn_audio(self, note_id, turn_index):
        # The sidecar's fetch for a turn, with _get_audio's expiry
        # discipline: turn audio is session audio, kept 30 days.
        note = self._fetch_row(note_id)
        turn = self._fetch_turn(note_id, turn_index)
        if note is None or turn is None:
            return self._error(404, "no such turn")
        if is_expired(note["created_at"]):
            stale = find_turn_file("turn", turn["note_id"],
                                   turn["turn_index"])
            if stale:
                try:
                    os.remove(stale)
                except OSError:
                    pass
            return self._error(410, "audio expired (kept 30 days)")
        path = find_turn_file("turn", turn["note_id"], turn["turn_index"])
        if not path:
            return self._error(404, "no turn audio stored")
        with open(path, "rb") as f:
            data = f.read()
        return self._send_bytes(200, data, turn["mime_type"])

    def _get_turn_reply_audio(self, note_id, turn_index):
        # The client's in-session playback fetch for a turn reply.
        turn = self._fetch_turn(note_id, turn_index)
        if turn is None:
            return self._error(404, "no such turn")
        path = find_turn_file("turnreply", turn["note_id"],
                              turn["turn_index"])
        if not path:
            return self._error(404, "no turn reply audio stored")
        with open(path, "rb") as f:
            data = f.read()
        mime = {
            "mp3": "audio/mpeg", "m4a": "audio/mp4",
            "webm": "audio/webm", "ogg": "audio/ogg",
            "wav": "audio/wav",
        }.get(path.rsplit(".", 1)[-1], "audio/mpeg")
        return self._send_bytes(200, data, mime)

    def _create_status_note(self):
        payload = self._read_json()
        if payload is None or not payload.get("statusText"):
            return self._error(400, "statusText required")
        with db() as conn:
            cur = conn.execute(
                "INSERT INTO notes (kind, status, created_at, status_text)"
                " VALUES ('status', 'replied', ?, ?)",
                (now_iso(), payload["statusText"]),
            )
            note_id = cur.lastrowid
        row = self._fetch_row(note_id)
        return self._send_json(201, {"ok": True, "note": row_to_note(row)})

    def _mark_working(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if row["status"] == "waiting":
            with db() as conn:
                conn.execute(
                    "UPDATE notes SET status = 'working' WHERE id = ?", (row["id"],)
                )
            row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _post_transcript(self, note_id):
        # The NAS sidecar's one write (Engineer design D4, Dec 27, 2026):
        # set the transcript ONLY if it is still null, and record who
        # wrote it and when (Skeptic C1). A second write returns 409 and
        # changes nothing — the correction path is the reply POST below,
        # never a rewrite here.
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        payload = self._read_json()
        transcript = (payload or {}).get("transcript")
        if not isinstance(transcript, str) or not transcript.strip():
            return self._error(400, "transcript required")
        if row["transcript"] is not None:
            return self._error(409, "transcript already set")
        # Build 8 (§14.4(7)): the write is conditional in the same
        # spirit as Build 7's reply fence — a transcript can never
        # land beside the terminal 'unintelligible' state, so the
        # no-intelligible race has exactly one winner by construction.
        with db() as conn:
            cur = conn.execute(
                "UPDATE notes SET transcript = ?, transcript_source ="
                " 'sidecar', transcript_at = ? WHERE id = ?"
                " AND transcript IS NULL AND status != 'unintelligible'",
                (transcript, now_iso(), row["id"]),
            )
            if cur.rowcount == 0:
                return self._error(409, "transcript already set")
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _post_reply(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        # Build 3 fence (Skeptic C3 on R2): a note already replied can
        # never be reply-posted a second time. When the worker's direct
        # post has an ambiguous outcome and it falls back to the relay,
        # this check is what makes a double answer impossible instead
        # of merely unlikely — the second POST is refused, in the open.
        if row["status"] == "replied":
            return self._error(409, "note already replied")
        payload = self._read_json()
        if payload is None or "transcript" not in payload or "reply" not in payload:
            return self._error(400, "transcript and reply required")
        replied = now_iso()
        triage_json = row["triage_json"]
        triage = payload.get("triage")
        if triage:
            triage_json = json.dumps({
                "class": triage.get("class"),
                "statement": triage.get("statement"),
                "excerpt": triage.get("excerpt"),
                "state": "flagged",
                "flaggedAt": replied,
            })
        # C1 (Skeptic, Dec 27, 2026): the reply-carried transcript is
        # authoritative. When it differs from a transcript already on the
        # note (in practice the sidecar's), the reply's text supersedes —
        # and the supersede is recorded, not silent: the old text, its
        # source and its write time move to transcript_superseded, and
        # the note's provenance becomes the worker's. When the texts
        # agree, the existing provenance stands (the reply confirms the
        # sidecar's write; nothing is rewritten).
        new_transcript = payload["transcript"]
        old_transcript = row["transcript"]
        t_source = row["transcript_source"]
        t_at = row["transcript_at"]
        t_superseded = row["transcript_superseded"]
        if old_transcript is None:
            t_source, t_at = "worker", replied
        elif new_transcript != old_transcript:
            t_superseded = json.dumps({
                "transcript": old_transcript,
                "source": t_source,
                "at": t_at,
                "supersededAt": replied,
                "supersededBy": "worker-reply",
            })
            t_source, t_at = "worker", replied
        # Build 7 (Skeptic C1): the write itself is conditional, so
        # exactly-once holds against racing posts by construction,
        # not by the check above (which two racing POSTs could both
        # pass). Only a rowcount of 1 proceeds — image handling, the
        # response, and the push trigger all hang off it; a rowcount
        # of 0 IS the 409 path. (Named honestly: across a backend
        # crash in the commit→trigger window the guarantee is
        # at-most-once — one banner may be lost; the badge self-heals
        # on next contact, §2.)
        with db() as conn:
            cur = conn.execute(
                "UPDATE notes SET status = 'replied', replied_at = ?,"
                " transcript = ?, transcript_source = ?,"
                " transcript_at = ?, transcript_superseded = ?,"
                " reply = ?, triage_json = ? WHERE id = ?"
                " AND status != 'replied'",
                (replied, new_transcript, t_source, t_at, t_superseded,
                 payload["reply"], triage_json, row["id"]),
            )
            if cur.rowcount == 0:
                return self._error(409, "note already replied")
        audio_b64 = payload.get("replyAudioBase64")
        if audio_b64 and self._store_reply_audio(
                row["id"], audio_b64, payload.get("replyAudioMimeType")):
            # Audio landed inside the reply POST itself: stamp it with
            # the reply's own timestamp (Build 3, honest clock).
            with db() as conn:
                conn.execute(
                    "UPDATE notes SET reply_audio_at = ? WHERE id = ?",
                    (replied, row["id"]),
                )
        # Build 5 (§1.2 single-trip + Skeptic C1 GATE): a picture may
        # ride inside this POST, landing with the reply — reply_image_at
        # takes the reply's own timestamp. An invalid, oversize, or
        # undecodable image NEVER takes the text down with it: the
        # reply has already landed above; the image degrades to absent
        # and the refusal reason rides the response as imageRefused,
        # so the answering agent's report can name the failure. (The
        # byte-unchanged 400 refusal applies to /reply-image and
        # /api/images only.)
        image_refused = None
        if payload.get("replyImageBase64") is not None:
            data, mime, reason = decode_image_payload(
                payload.get("replyImageBase64"),
                payload.get("replyImageMimeType"))
            if data is not None:
                ok, reason, width, height = validate_image(data, mime)
                if ok:
                    store_image_file(row["id"], data, mime)
                    self._set_image_columns(
                        row["id"], mime, width, height, replied)
                else:
                    image_refused = reason
            else:
                image_refused = reason
        # Build 7 (§1.4): the reply has landed — the one push trigger
        # on this path. Fire-and-forget (§1.8); the response below is
        # composed exactly as before whether push is up, down, or off.
        self._notify_reply_landed(False)
        row = self._fetch_row(note_id)
        resp = {"ok": True, "note": row_to_note(row)}
        if image_refused:
            resp["imageRefused"] = image_refused
        return self._send_json(200, resp)

    def _store_reply_audio(self, note_id, audio_b64, mime):
        try:
            data = base64.b64decode(audio_b64)
        except (ValueError, TypeError):
            return False
        old = find_file("reply", note_id)
        if old:
            try:
                os.remove(old)
            except OSError:
                pass
        with open(reply_audio_path(note_id, mime or "audio/mpeg"), "wb") as f:
            f.write(data)
        return True

    def _post_reply_audio(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        payload = self._read_json()
        if payload is None or not payload.get("audioBase64"):
            return self._error(400, "audioBase64 required")
        if not self._store_reply_audio(
                row["id"], payload["audioBase64"], payload.get("mimeType")):
            return self._error(400, "audioBase64 not decodable")
        # Build 3 (R1, honest clock): stamp the moment the voice
        # actually landed — segment D stops being unknown here.
        with db() as conn:
            conn.execute(
                "UPDATE notes SET reply_audio_at = ? WHERE id = ?",
                (now_iso(), row["id"]),
            )
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _flag(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if row["triage_json"]:
            return self._error(409, "note already carries a triage flag")
        payload = self._read_json()
        if payload is None or not payload.get("class"):
            return self._error(400, "class, statement and excerpt required")
        triage = {
            "class": payload.get("class"),
            "statement": payload.get("statement"),
            "excerpt": payload.get("excerpt"),
            "state": payload.get("state", "flagged"),
            "flaggedAt": now_iso(),
        }
        with db() as conn:
            conn.execute(
                "UPDATE notes SET triage_json = ? WHERE id = ?",
                (json.dumps(triage), row["id"]),
            )
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _triage_state(self, note_id):
        row = self._fetch_row(note_id)
        if row is None:
            return self._error(404, "no such note")
        if not row["triage_json"]:
            return self._error(409, "note carries no triage flag")
        payload = self._read_json()
        state = (payload or {}).get("state")
        if state not in ("flagged", "picked_up", "done"):
            return self._error(400, "state must be flagged, picked_up or done")
        triage = json.loads(row["triage_json"])
        triage["state"] = state
        with db() as conn:
            conn.execute(
                "UPDATE notes SET triage_json = ? WHERE id = ?",
                (json.dumps(triage), row["id"]),
            )
        row = self._fetch_row(note_id)
        return self._send_json(200, {"ok": True, "note": row_to_note(row)})

    def _import_notes(self):
        payload = self._read_json()
        if payload is None or not isinstance(payload.get("notes"), list):
            return self._error(400, "notes array required")
        imported = []
        for item in payload["notes"]:
            triage_json = (
                json.dumps(item["triage"]) if item.get("triage") else None
            )
            with db() as conn:
                conn.execute(
                    "INSERT OR REPLACE INTO notes (id, kind, status, created_at,"
                    " replied_at, duration_ms, mime_type, transcript, reply,"
                    " status_text, triage_json)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        item["id"], item.get("kind", "note"),
                        item.get("status", "replied"), item["createdAt"],
                        item.get("repliedAt"), item.get("durationMs"),
                        item.get("mimeType"), item.get("transcript"),
                        item.get("reply"), item.get("statusText"), triage_json,
                    ),
                )
            if item.get("noteAudioBase64"):
                with open(
                    note_audio_path(item["id"], item.get("mimeType")), "wb"
                ) as f:
                    f.write(base64.b64decode(item["noteAudioBase64"]))
            if item.get("replyAudioBase64"):
                self._store_reply_audio(
                    item["id"], item["replyAudioBase64"],
                    item.get("replyAudioMimeType"),
                )
            imported.append(item["id"])
        return self._send_json(200, {"ok": True, "imported": imported})


def main():
    if not TOKEN:
        sys.exit(
            "VN_TOKEN is not set — refusing to start. The backend never "
            "runs unauthenticated (F-2); set VN_TOKEN at deploy time."
        )
    init_db()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"voice-notes backend on {HOST}:{PORT}, data dir {DATA_DIR}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

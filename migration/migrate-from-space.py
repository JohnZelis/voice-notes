#!/usr/bin/env python3
"""migrate-from-space.py — import the Voice Notes Space's history into
the standalone backend. **Prepared for cutover; do not run until the
deployment exists and John's Phase 4 verdict has passed.**

Reads an export directory (see README.md in this folder for how the
export is assembled):

  <export-dir>/notes.json   — array of note records in the backend's
                              import shape (ids and timestamps preserved)
  <export-dir>/note-<id>.webm    — note clips (optional per note)
  <export-dir>/reply-<id>.mp3    — reply recordings (optional per note)

Audio files are attached by id automatically when present. The payload
goes to POST <backend>/api/import/notes, which inserts records with
their original ids, so the triage ledger and the last-handled watermark
stay meaningful after the move.

Usage:
  migrate-from-space.py <export-dir> [--backend-url URL] [--dry-run]

--dry-run assembles the payload and prints what would be sent, but
posts nothing. Token: env VN_BACKEND_TOKEN, if the deployment uses one.
"""

import argparse
import base64
import json
import os
import sys
import urllib.request

REPLY_MIME = {".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".webm": "audio/webm"}


def b64_file(path):
    with open(path, "rb") as f:
        return base64.b64encode(f.read()).decode()


def find_one(export_dir, prefix, note_id):
    for name in sorted(os.listdir(export_dir)):
        if name.startswith(f"{prefix}-{note_id}."):
            return os.path.join(export_dir, name)
    return None


def assemble(export_dir):
    with open(os.path.join(export_dir, "notes.json"), encoding="utf-8") as f:
        records = json.load(f)
    notes = []
    attached = {"noteAudio": 0, "replyAudio": 0}
    for rec in records:
        item = dict(rec)
        clip = find_one(export_dir, "note", rec["id"])
        if clip:
            item["noteAudioBase64"] = b64_file(clip)
            attached["noteAudio"] += 1
        reply = find_one(export_dir, "reply", rec["id"])
        if reply:
            item["replyAudioBase64"] = b64_file(reply)
            item["replyAudioMimeType"] = REPLY_MIME.get(
                os.path.splitext(reply)[1].lower(), "audio/mpeg")
            attached["replyAudio"] += 1
        notes.append(item)
    return notes, attached


def main(argv):
    parser = argparse.ArgumentParser(prog="migrate-from-space.py")
    parser.add_argument("export_dir")
    parser.add_argument("--backend-url",
                        default=os.environ.get("VN_BACKEND_URL", ""))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv[1:])

    notes, attached = assemble(args.export_dir)
    ids = [n["id"] for n in notes]
    print(f"export: {len(notes)} records, ids {min(ids)}..{max(ids)}, "
          f"note audio attached: {attached['noteAudio']}, "
          f"reply audio attached: {attached['replyAudio']}")
    flagged = [n["id"] for n in notes if n.get("triage")]
    print(f"records carrying triage: {flagged}")

    if args.dry_run:
        print("dry run — nothing posted")
        return 0
    if not args.backend_url:
        raise SystemExit("no backend URL: pass --backend-url or set VN_BACKEND_URL")
    payload = json.dumps({"notes": notes}).encode()
    headers = {"Content-Type": "application/json"}
    token = os.environ.get("VN_BACKEND_TOKEN", "")
    if token:
        headers["X-VN-Token"] = token
    req = urllib.request.Request(
        args.backend_url.rstrip("/") + "/api/import/notes",
        data=payload, method="POST", headers=headers)
    with urllib.request.urlopen(req, timeout=300) as r:
        result = json.loads(r.read() or b"{}")
    print("import result:", result)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

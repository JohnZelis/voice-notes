#!/usr/bin/env python3
"""backend-client.py — the agent pipeline's hands on the standalone
Voice Notes backend. Every subcommand is one backend call, mirroring a
Space action the pipeline used to call:

  status <id>                      ~ getNoteStatus
  list [--limit N]                 ~ listNotes (metadata only)
  post-reply <id> --transcript T --reply R
      [--reply-audio FILE] [--triage-class C --triage-statement S
       --triage-excerpt E]         ~ postReply (audio rides the same call)
  post-reply-audio <id> FILE       ~ postReplyAudio
  flag <id> --class C --statement S --excerpt E
                                   ~ flagNote
  triage-state <id> <state>        ~ setTriageState (flagged|picked_up|done)
  status-note TEXT                 ~ addNote (kind 'status')
  resolve <id> --text TEXT         ~ resolveNote: status bubble + triage done
  activity <id> TEXT               write the note's activity line (its
                                   current real step; refused once the
                                   note is replied)
  activity-now TEXT [--note-id N]  set the singleton current-activity
                                   record (follow-on work's live line)
  activity-clear                   clear the singleton record
  live-turns <id>                  a live session's turns (metadata +
                                   transcripts + replies)
  live-turns-awaiting              turns ready to answer + findings
  live-turn-claim <id> <idx>       claim one turn (exactly one holder)
  live-turn-reply <id> <idx> --reply R [--reply-audio FILE]
                                   answer a turn in-session

Config: --backend-url URL or env VN_BACKEND_URL (required);
        env VN_BACKEND_TOKEN if the backend was deployed with a token.
Output: the backend's JSON, pretty-printed. Exit 0 on success.
"""

import argparse
import base64
import json
import os
import sys
import urllib.error
import urllib.request

MIME_BY_EXT = {
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".webm": "audio/webm",
    ".ogg": "audio/ogg", ".wav": "audio/wav",
}


class Client:
    def __init__(self, base, token):
        self.base = base.rstrip("/")
        self.token = token

    def call(self, method, path, payload=None):
        data = None
        headers = {}
        if self.token:
            headers["X-VN-Token"] = self.token
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace")
            raise SystemExit(f"backend {e.code}: {body}")


def audio_payload(path):
    with open(path, "rb") as f:
        data = f.read()
    mime = MIME_BY_EXT.get(os.path.splitext(path)[1].lower(), "audio/mpeg")
    return base64.b64encode(data).decode(), mime


def main(argv):
    parser = argparse.ArgumentParser(prog="backend-client.py")
    parser.add_argument("--backend-url", default=os.environ.get("VN_BACKEND_URL", ""))
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("status"); p.add_argument("id", type=int)
    p = sub.add_parser("list"); p.add_argument("--limit", type=int, default=200)

    p = sub.add_parser("post-reply")
    p.add_argument("id", type=int)
    p.add_argument("--transcript", required=True)
    p.add_argument("--reply", required=True)
    p.add_argument("--reply-audio")
    p.add_argument("--triage-class", dest="triage_class")
    p.add_argument("--triage-statement", dest="triage_statement")
    p.add_argument("--triage-excerpt", dest="triage_excerpt")

    p = sub.add_parser("post-reply-audio")
    p.add_argument("id", type=int); p.add_argument("file")

    p = sub.add_parser("flag")
    p.add_argument("id", type=int)
    p.add_argument("--class", dest="cls", required=True)
    p.add_argument("--statement", required=True)
    p.add_argument("--excerpt", required=True)

    p = sub.add_parser("triage-state")
    p.add_argument("id", type=int)
    p.add_argument("state", choices=["flagged", "picked_up", "done"])

    p = sub.add_parser("status-note"); p.add_argument("text")

    p = sub.add_parser("resolve")
    p.add_argument("id", type=int)
    p.add_argument("--text", required=True)

    p = sub.add_parser("activity")
    p.add_argument("id", type=int); p.add_argument("text")

    p = sub.add_parser("activity-now")
    p.add_argument("text"); p.add_argument("--note-id", type=int)

    p = sub.add_parser("activity-clear")

    p = sub.add_parser("live-turns"); p.add_argument("id", type=int)

    p = sub.add_parser("live-turns-awaiting")

    p = sub.add_parser("live-turn-claim")
    p.add_argument("id", type=int); p.add_argument("idx", type=int)

    p = sub.add_parser("live-turn-reply")
    p.add_argument("id", type=int); p.add_argument("idx", type=int)
    p.add_argument("--reply", required=True)
    p.add_argument("--reply-audio")

    args = parser.parse_args(argv[1:])
    if not args.backend_url:
        raise SystemExit("no backend URL: pass --backend-url or set VN_BACKEND_URL")
    client = Client(args.backend_url, os.environ.get("VN_BACKEND_TOKEN", ""))

    if args.cmd == "status":
        out = client.call("GET", f"/api/notes/{args.id}")
    elif args.cmd == "list":
        out = client.call("GET", f"/api/notes?limit={args.limit}")
    elif args.cmd == "post-reply":
        payload = {"transcript": args.transcript, "reply": args.reply}
        if args.reply_audio:
            b64, mime = audio_payload(args.reply_audio)
            payload["replyAudioBase64"] = b64
            payload["replyAudioMimeType"] = mime
        triage_bits = [args.triage_class, args.triage_statement, args.triage_excerpt]
        if any(triage_bits) and not all(triage_bits):
            raise SystemExit("triage needs class, statement and excerpt together")
        if all(triage_bits):
            payload["triage"] = {
                "class": args.triage_class,
                "statement": args.triage_statement,
                "excerpt": args.triage_excerpt,
            }
        out = client.call("POST", f"/api/notes/{args.id}/reply", payload)
    elif args.cmd == "post-reply-audio":
        b64, mime = audio_payload(args.file)
        out = client.call("POST", f"/api/notes/{args.id}/reply-audio",
                          {"audioBase64": b64, "mimeType": mime})
    elif args.cmd == "flag":
        out = client.call("POST", f"/api/notes/{args.id}/flag", {
            "class": args.cls, "statement": args.statement, "excerpt": args.excerpt})
    elif args.cmd == "triage-state":
        out = client.call("POST", f"/api/notes/{args.id}/triage-state",
                          {"state": args.state})
    elif args.cmd == "status-note":
        out = client.call("POST", "/api/status-notes", {"statusText": args.text})
    elif args.cmd == "resolve":
        client.call("POST", "/api/status-notes", {"statusText": args.text})
        note = client.call("GET", f"/api/notes/{args.id}")["note"]
        if note.get("triage"):
            out = client.call("POST", f"/api/notes/{args.id}/triage-state",
                              {"state": "done"})
        else:
            out = {"ok": True, "note": note}
    elif args.cmd == "activity":
        out = client.call("POST", f"/api/notes/{args.id}/activity",
                          {"activity": args.text})
    elif args.cmd == "activity-now":
        payload = {"activity": args.text}
        if args.note_id is not None:
            payload["noteId"] = args.note_id
        out = client.call("POST", "/api/activity", payload)
    elif args.cmd == "activity-clear":
        out = client.call("POST", "/api/activity", {"activity": None})
    elif args.cmd == "live-turns":
        out = client.call("GET", f"/api/notes/{args.id}/live-turns")
    elif args.cmd == "live-turns-awaiting":
        out = client.call("GET", "/api/live-turns-awaiting")
    elif args.cmd == "live-turn-claim":
        out = client.call(
            "POST", f"/api/notes/{args.id}/live-turns/{args.idx}/claim", {})
    elif args.cmd == "live-turn-reply":
        payload = {"reply": args.reply}
        if args.reply_audio:
            b64, mime = audio_payload(args.reply_audio)
            payload["replyAudioBase64"] = b64
            payload["replyAudioMimeType"] = mime
        out = client.call(
            "POST", f"/api/notes/{args.id}/live-turns/{args.idx}/reply",
            payload)
    else:  # pragma: no cover
        raise SystemExit(f"unknown command {args.cmd}")

    print(json.dumps(out, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

# Voice Notes backend

A small, dependency-free Python service that holds the Voice Notes
thread's record for the standalone PWA. One user, no accounts, no
database server: records in SQLite, audio as files, on one data volume.

## Run it (local check)

```sh
VN_TOKEN=<any-local-value> VN_DATA_DIR=/tmp/vn-data VN_PORT=8765 python3 app.py
curl http://127.0.0.1:8765/api/health
```

`VN_TOKEN` is required — the server refuses to start without one (F-2).

## Run it (Docker / Portainer on the NAS)

```sh
docker compose up -d --build
```

Data persists in the `voice-notes-data` volume. `VN_TOKEN` must be set
in the environment at deploy time (compose refuses to start without
one), and the published port binds only the interface named by
`VN_BIND` (default 127.0.0.1; the NAS deploy uses the tailnet address).
The same token is typed into the PWA's Settings on the phone.
Never commit a token to this repo.

## API

All responses are JSON. Every `/api` call except
`GET /api/health` needs the header `X-VN-Token: <token>` (VN_TOKEN is
required; the server will not start without one).

| Call | What it does |
| --- | --- |
| `GET /api/health` | Liveness. |
| `POST /api/notes` | Create a note. Raw audio as the request body, `Content-Type` = the clip's mime type, optional `X-Duration-Ms` header. Returns the note (status `waiting`). |
| `GET /api/notes?limit=200` | The thread, chronological, **metadata only** — no audio bytes ever ride the list (that load is what used to kill the phone webview). |
| `GET /api/notes/<id>` | One note's metadata. |
| `GET /api/notes/<id>/audio` | The note's clip. `410` once the clip is past the 30-day retention. |
| `GET /api/notes/<id>/reply-audio` | Muse's recorded reply. Same retention. |
| `POST /api/notes/<id>/working` | Agent side: mark a waiting note as being worked on. |
| `POST /api/notes/<id>/reply` | Agent side: `{transcript, reply, replyAudioBase64?, replyAudioMimeType?, triage?{class, statement, excerpt}}`. Marks the note replied; a triage lands in state `flagged`. |
| `POST /api/notes/<id>/reply-audio` | Agent side: `{audioBase64, mimeType}` — attach the reply recording after a text-only reply. |
| `POST /api/notes/<id>/flag` | Agent side: `{class, statement, excerpt, state?}` — store a triage flag after the fact. `409` if one exists. |
| `POST /api/notes/<id>/triage-state` | `{state: flagged \| picked_up \| done}` — advance a flag. |
| `POST /api/status-notes` | `{statusText}` — append a centered status bubble (the thread's loop-closing lines). |
| `POST /api/import/notes` | Migration only: `{notes: [...]}` inserts full records preserving their original ids and timestamps. |

## The record

```json
{
  "id": 24, "kind": "note", "status": "replied",
  "createdAt": "2026-12-26T03:49:08.515Z",
  "repliedAt": "2026-12-26T03:49:34.779Z",
  "durationMs": 10524, "mimeType": "audio/webm;codecs=opus",
  "transcript": "…", "reply": "…", "statusText": null,
  "hasNoteAudio": true, "hasReplyAudio": true, "audioExpired": false,
  "triage": { "class": "fix", "statement": "…", "excerpt": "…",
              "state": "picked_up", "flaggedAt": "2026-12-26T03:49:34.763Z" }
}
```

Identical in shape to the Voice Notes Space's record, so the watcher,
the woken-agent flow, and the triage ledger keep working against it
(see `../agent/`). Retention: transcripts and reply text forever;
audio 30 days (`VN_AUDIO_RETENTION_DAYS`), after which audio reads
return `410` and the thread shows the "kept for 30 days" marker.

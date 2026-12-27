# Agent pipeline — standalone edition

How the pipeline that answers John's voice notes maps from the Voice
Notes Space onto the standalone backend. Same flow, same record, new
store. **Nothing here is live until cutover** (see watcher-brief.md).

| Space era | Standalone era |
| --- | --- |
| `savenote` wakes a background agent at save time | No save-time wake exists. The 1-minute watcher is the wake; it completes notes itself. Round trip ≈ 1–2 min instead of the Space's best ~30 s — the price of leaving the shell, paid knowingly. |
| `getNote` (marks working, returns audio) | `complete-note.py <id>` — GET the record, POST `working`, GET the audio, then the identical warm/cold transcription on the Workhorse. |
| `postReply` (transcript + reply + reply audio + triage, one call) | `backend-client.py post-reply` — same one-call shape against `POST /api/notes/<id>/reply`. |
| `postReplyAudio` | `backend-client.py post-reply-audio` |
| `getNoteStatus` / `listNotes` | `backend-client.py status` / `list` |
| `flagNote` | `backend-client.py flag` |
| `setTriageState` | `backend-client.py triage-state` |
| `resolveNote` (status bubble + flag → done) | `backend-client.py resolve` |
| `addNote` (status bubble) | `backend-client.py status-note` |

Files:
- `complete-note.py` — the transcription leg. Prints the verbatim
  transcript on stdout; diagnostics on stderr. Warm path first
  (VoiceWarm on the Workhorse via the NAS relay), one health check +
  restart, cold faster-whisper fallback — unchanged from the Space era,
  including its kill criterion's spirit: if the scripted flow produces a
  transcript error, fall back to doing the steps by hand and say so.
- `backend-client.py` — every other call, one subcommand each.
- `watcher-brief.md` — the retargeted watcher cron body, ready to
  paste in at cutover. It contains the full answering procedure (the
  "woken flow"): the watcher performs it, since nothing else wakes.

Config: `VN_BACKEND_URL` (and `VN_BACKEND_TOKEN` if the deployment
uses one) in the environment. Tokens are never written into these
files.

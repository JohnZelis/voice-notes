# Voice Notes — standalone

Speak a note, get a spoken reply, and anything that needs doing rides
along as a flag. This is the Voice Notes thread rebuilt as a standalone
stack — a home-screen web app and a small backend — so the recorder no
longer lives inside another app's webview shell. (Why: that shell
cleanly reloads the page at note-lifecycle moments and view switches,
and every reload costs a microphone re-prompt and risks the take. The
full reasoning is in the build spec this repo was made from.)

## Pieces

- **`frontend/`** — the PWA. Thread, recorder, playback, triage chips,
  recovered-recording safety net, speak-to-completion reply playback.
  Static files only; hosted on GitHub Pages and added to the phone's
  home screen. The backend address and its token are set in its
  Settings and stored only on the device.
- **`backend/`** — a dependency-free Python service holding the
  record: notes, transcripts, replies, reply audio, triage. SQLite +
  files on one data volume; a Dockerfile and compose file for the NAS.
  Transcripts and reply text are kept forever; audio for 30 days.
- **`agent/`** — Muse's side of the pipeline, retargeted from the old
  Space actions onto the backend's API: the transcription leg
  (`complete-note.py`, warm Workhorse transcriber + cold fallback), the
  API client (`backend-client.py`), and the watcher brief that ties
  them together. Inert until cutover.
- **`migration/`** — the one-time import of the existing thread's
  history from the old Space, ids and triage states preserved.
  Prepared, not run.

## Publishing the front end (GitHub Pages)

The front end publishes from a `gh-pages` branch whose root is the
contents of `frontend/`:

- `main` holds the whole project (this tree).
- `gh-pages` holds only `frontend/`'s files, at the branch root —
  `index.html` included — which GitHub Pages serves at
  `https://<owner>.github.io/voice-notes/`.

One wrinkle: the connector's snapshot-push route carries text files
only, so the two PNG icons (`icon-192.png`, `icon-512.png`) can't ride
it — they're in this tree and land with any full git push. Until then
the app installs with the SVG icon where supported, and iOS falls back
to a page thumbnail for the home-screen icon. Cosmetic only.

## The record

One shape everywhere — front end, backend, agent tools, ledger:

```json
{ "id": 24, "kind": "note", "status": "replied",
  "createdAt": "…", "repliedAt": "…", "durationMs": 10524,
  "mimeType": "audio/webm;codecs=opus",
  "transcript": "…", "reply": "…", "statusText": null,
  "triage": { "class": "fix", "statement": "…", "excerpt": "…",
              "state": "picked_up", "flaggedAt": "…" } }
```

## No secrets here

Nothing in this repo is a credential. The backend requires a token;
it is generated on the host at deploy time and typed into the app's
Settings on the phone; it is never committed.

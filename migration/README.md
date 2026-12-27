# Migration — Space history into the standalone backend

**Status: prepared, NOT run.** The migration runs once, at cutover,
after the backend is deployed and before the standalone watcher is
activated. The existing Space, its watcher, and VoiceWarm stay exactly
as they are until then.

## What moves

Every note in the Space's thread: id, timestamps, status, duration,
transcript, reply text, triage (class, statement, excerpt, state,
flaggedAt) — plus the audio that still exists (note clips and reply
recordings). Ids are preserved, so `triage-ledger.jsonl` and the
`last-handled.txt` watermark carry over without translation.

## Assembling the export (agent procedure, at cutover time)

The export directory holds `notes.json` plus one audio file per note
that has one. Two sources, both already in the house:

1. **Records** — from the Space's actions, which are the authority for
   text and triage:
   - `listNotes` (slug `voice-note-test`) for the thread: id, kind,
     transcript, reply, statusText, triage per note.
   - `getNoteStatus` per note for the fields the list trims:
     createdAt, repliedAt, durationMs, mimeType, status.
   - Write them into `notes.json` in the backend's import shape (the
     record shape in `../backend/README.md`), one object per note,
     status notes (kind `status`) included.
2. **Audio** — from the pipeline's own local files in
   `~/workspace/voice-note-test/`, which are the same bytes the Space
   holds (the watcher/woken flow saved them as it worked):
   - `note-<id>.webm` → copy to the export dir under the same name.
   - `reply-<id>.mp3` → copy likewise.
   - Any note whose clip is missing locally falls back to the Space's
     `getNoteAudio` action (base64) — decode it into the export dir.
   - Reply recordings exist locally for every replied note the
     pipeline voiced; a note with no local reply file imports without
     reply audio (its reply text still moves, and the thread will offer
     the instant device voice for it).

## Running it

```sh
# 1. assemble <export-dir> as above
# 2. prove the payload without posting anything:
python3 migrate-from-space.py <export-dir> --dry-run
# 3. import into the deployed backend:
VN_BACKEND_URL=<deployed address> python3 migrate-from-space.py <export-dir>
# 4. verify: backend-client.py list — count and spot-check records
#    against the Space thread (ids, triage states, a clip fetch).
```

## After the import verifies

- Point the standalone watcher (agent/watcher-brief.md) at the backend
  and activate it; stand the Space-era watcher down in the same motion
  (never both live — two watchers would double-answer).
- The Space stays up as the read-only archive of the webview era
  unless John rules otherwise.

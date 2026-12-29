#!/usr/bin/env python3
"""complete-note.py (standalone backend edition) — transcription leg for a
Voice Notes note served by the standalone backend (../backend).

Same warm/cold transcription machinery as the Space-era script — the
Workhorse's resident VoiceWarm transcriber first, a fresh faster-whisper
run as the cold fallback — but the clip comes from the backend instead
of a Space action:

  GET  <backend>/api/notes/<id>          (read the record)
  POST <backend>/api/notes/<id>/working  (mark it being worked on)
  GET  <backend>/api/notes/<id>/audio    (the clip itself)
  -> save ~/workspace/voice-note-test/note-<id>.webm
  -> scp to the Workhorse warm inbox (connection-reuse, NAS relay)
  -> poll 20s for the transcript .txt
  -> on timeout: ONE VoiceWarm health check; restart it if down, poll 20s
  -> still nothing: cold route (fresh faster-whisper, mom2-transcribe venv)
  -> print the verbatim transcript to stdout (and nothing else there)

Diagnostics go to stderr as KEY=value lines. Exit 0 = transcript printed.
Exit 2 = usage error. Exit 3 = fetch or every transcription route failed.

Usage:
  complete-note.py <id> [--backend-url URL] [--data-dir DIR]

Backend URL: --backend-url, else env VN_BACKEND_URL. Token (only if the
backend was deployed with one): env VN_BACKEND_TOKEN, sent as X-VN-Token.
Never hardcode a token here.

Posting the reply afterwards is backend-client.py's job (post-reply).
"""

import base64
import json
import os
import subprocess
import sys
import time
import urllib.request

HOME = "/home/hatch"
NOTE_DIR = os.path.join(HOME, "workspace", "voice-note-test")
KEY = os.path.join(HOME, ".ssh", "id_ed25519")
KNOWN_HOSTS = os.path.join(HOME, ".ssh", "known_hosts")
PROXY = f"python3 {HOME}/workspace/.tools/tun.py 100.66.163.8 2225"
CONTROL_PATH = os.path.join(HOME, "workspace", ".tools", "cm-voicewarm")
HOST = "100.66.163.8"
USER = "John"

WIN_INBOX = r"C:\Users\John\voice-warm\inbox"
WIN_MOM2 = r"C:\Users\John\mom2-transcribe"
WIN_VENV_PY = WIN_MOM2 + r"\venv\Scripts\python.exe"

SCP_INBOX = "C:/Users/John/voice-warm/inbox"
SCP_MOM2 = "C:/Users/John/mom2-transcribe"

SSH_BASE = [
    "-i", KEY,
    "-o", "IdentitiesOnly=yes",
    "-o", f"UserKnownHostsFile={KNOWN_HOSTS}",
    "-o", f"ProxyCommand={PROXY}",
    "-o", "ConnectTimeout=60",
    "-o", "ControlMaster=auto",
    "-o", f"ControlPath={CONTROL_PATH}",
    "-o", "ControlPersist=600",
]

COLD_TEMPLATE = r'''
import os, sys
os.environ["HF_HOME"] = r"C:\Users\John\mom2-transcribe\hf"
os.environ["HF_HUB_DISABLE_XET"] = "1"
def _nvidia_bin_dirs():
    dirs = []
    try:
        import importlib.util
        for name in ("nvidia.cublas", "nvidia.cudnn", "nvidia.cuda_nvrtc"):
            spec = importlib.util.find_spec(name)
            if spec and spec.submodule_search_locations:
                for loc in spec.submodule_search_locations:
                    b = os.path.join(loc, "bin")
                    if os.path.isdir(b):
                        dirs.append(b)
    except Exception as e:
        print(f"warn: find_spec: {e}", file=sys.stderr)
    if not dirs:
        import site
        for sp in site.getsitepackages():
            for sub in (r"nvidia\cublas\bin", r"nvidia\cudnn\bin", r"nvidia\cuda_nvrtc\bin"):
                b = os.path.join(sp, sub)
                if os.path.isdir(b):
                    dirs.append(b)
    return dirs
for _d in _nvidia_bin_dirs():
    try:
        os.add_dll_directory(_d)
    except Exception as e:
        print(f"warn: add_dll_directory {_d}: {e}", file=sys.stderr)
    os.environ["PATH"] = _d + os.pathsep + os.environ.get("PATH", "")
from faster_whisper import WhisperModel
_inbox_path = r"C:\Users\John\voice-warm\inbox\note-__ID__.webm"
_done_path = r"C:\Users\John\voice-warm\done\note-__ID__.webm"
path = _inbox_path if os.path.exists(_inbox_path) else _done_path
out_path = r"C:\Users\John\voice-warm\inbox\note-__ID__.txt"
model = WhisperModel("large-v3-turbo", device="cuda", compute_type="float16")
segs, info = model.transcribe(path, beam_size=5, vad_filter=True, vad_parameters=dict(min_silence_duration_ms=500))
text = "".join(s.text for s in segs).strip()
print(text)
with open(out_path, "w", encoding="utf-8") as f:
    f.write(text + "\n")
'''.lstrip()


def diag(msg):
    print(msg, file=sys.stderr, flush=True)


def run(cmd, timeout=120, stdin_data=None):
    return subprocess.run(cmd, capture_output=True, timeout=timeout,
                          input=stdin_data)


def ssh(ps_command, timeout=120):
    """Run a PowerShell command on the Workhorse over the muxed connection."""
    cmd = ["ssh"] + SSH_BASE + ["-p", "2225", "-l", USER, HOST, ps_command]
    return run(cmd, timeout=timeout)


def scp_upload(local_path, remote_win_path, timeout=120):
    cmd = (["scp"] + SSH_BASE +
           ["-P", "2225", local_path, f"{USER}@{HOST}:{remote_win_path}"])
    return run(cmd, timeout=timeout)


def scp_download(remote_win_path, local_path, timeout=60):
    cmd = (["scp"] + SSH_BASE +
           ["-P", "2225", f"{USER}@{HOST}:{remote_win_path}", local_path])
    return run(cmd, timeout=timeout)


def poll_transcript(note_id, seconds):
    """Poll the warm inbox for note-<id>.txt; return transcript or None."""
    remote_txt = f"{SCP_INBOX}/note-{note_id}.txt"
    local_txt = os.path.join(NOTE_DIR, f"note-{note_id}.txt")
    tmp = local_txt + ".tmp"
    deadline = time.time() + seconds
    while True:
        r = scp_download(remote_txt, tmp, timeout=30)
        if r.returncode == 0 and os.path.isfile(tmp) and os.path.getsize(tmp) > 0:
            with open(tmp, "r", encoding="utf-8", errors="replace") as f:
                text = f.read().strip()
            if text:
                os.replace(tmp, local_txt)
                return text
        if os.path.isfile(tmp):
            os.remove(tmp)
        if time.time() >= deadline:
            return None
        time.sleep(2)


def health_check():
    """Return (state, heartbeat_age_seconds) for VoiceWarm, or (None, None)."""
    ps = ('$t=(Get-ScheduledTask -TaskName VoiceWarm).State; '
          '$age=-1; '
          'if (Test-Path C:\\Users\\John\\voice-warm\\heartbeat.txt) { '
          '$age=[int]((Get-Date)-(Get-Item C:\\Users\\John\\voice-warm\\heartbeat.txt)'
          '.LastWriteTime).TotalSeconds }; '
          '"STATE=$t HBAGE=$age"')
    r = ssh(ps, timeout=60)
    out = (r.stdout or b"").decode("utf-8", "replace")
    state, age = None, None
    for token in out.replace("\r", " ").split():
        if token.startswith("STATE="):
            state = token[len("STATE="):]
        elif token.startswith("HBAGE="):
            try:
                age = int(token[len("HBAGE="):])
            except ValueError:
                pass
    return state, age


def cold_route(note_id):
    """Fresh faster-whisper run on the Workhorse; return transcript or None."""
    script_local = os.path.join(NOTE_DIR, f".cold-note-{note_id}.py")
    with open(script_local, "w", encoding="utf-8") as f:
        f.write(COLD_TEMPLATE.replace("__ID__", str(note_id)))
    remote_name = f"transcribe_note{note_id}_auto.py"
    r = scp_upload(script_local, f"{SCP_MOM2}/{remote_name}")
    if r.returncode != 0:
        diag(f"COLD_UPLOAD_FAILED rc={r.returncode}")
        return None
    ps = f"& {WIN_VENV_PY} {WIN_MOM2}\\{remote_name}"
    r = ssh(ps, timeout=600)
    out = (r.stdout or b"").decode("utf-8", "replace").strip()
    if r.returncode == 0 and out:
        # The script also wrote the inbox .txt; keep the local copy in sync.
        local_txt = os.path.join(NOTE_DIR, f"note-{note_id}.txt")
        with open(local_txt, "w", encoding="utf-8") as f:
            f.write(out + "\n")
        return out
    diag(f"COLD_RUN_FAILED rc={r.returncode} "
         f"stderr={(r.stderr or b'').decode('utf-8', 'replace')[-300:]}")
    return None




def post_activity(backend, token, note_id, text):
    """Build 9: report the note's current real step on its activity
    line. Best-effort by design — the line is a window onto the work,
    never a gate on it; a failed write is a diag line, not a stop."""
    try:
        backend_req("POST", f"{backend}/api/notes/{note_id}/activity",
                    token, {"activity": text})
    except Exception as e:
        diag(f"ACTIVITY_WRITE_FAILED {text!r} {e!r}")


def backend_req(method, url, token, payload=None):
    data = None
    headers = {}
    if token:
        headers["X-VN-Token"] = token
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status, r.read()


def main(argv):
    t0 = time.time()
    args = argv[1:]
    if not args:
        diag("usage: complete-note.py <id> [--backend-url URL]")
        return 2
    try:
        note_id = int(args[0])
    except ValueError:
        diag("note id must be an integer")
        return 2
    backend = os.environ.get("VN_BACKEND_URL", "")
    if "--backend-url" in args:
        backend = args[args.index("--backend-url") + 1]
    if not backend:
        diag("NO_BACKEND_URL (pass --backend-url or set VN_BACKEND_URL)")
        return 2
    backend = backend.rstrip("/")
    token = os.environ.get("VN_BACKEND_TOKEN", "")

    try:
        _, raw = backend_req("GET", f"{backend}/api/notes/{note_id}", token)
        record = json.loads(raw)["note"]
    except Exception as e:
        diag(f"FETCH_FAILED {e!r}")
        return 3
    diag(f"NOTE status={record.get('status')} durationMs={record.get('durationMs')}")
    try:
        backend_req("POST", f"{backend}/api/notes/{note_id}/working", token, {})
    except Exception as e:
        diag(f"MARK_WORKING_FAILED {e!r}")
    post_activity(backend, token, note_id, "Listening to your note…")
    try:
        _, audio = backend_req("GET", f"{backend}/api/notes/{note_id}/audio", token)
    except Exception as e:
        diag(f"AUDIO_FETCH_FAILED {e!r}")
        return 3
    if not audio:
        diag("AUDIO_EMPTY")
        return 3

    local_webm = os.path.join(NOTE_DIR, f"note-{note_id}.webm")
    with open(local_webm, "wb") as f:
        f.write(audio)
    diag(f"AUDIO_SAVED bytes={len(audio)} path={local_webm}")

    remote_webm = f"{SCP_INBOX}/note-{note_id}.webm"
    r = scp_upload(local_webm, remote_webm)
    if r.returncode != 0:
        diag(f"UPLOAD_RETRY first_rc={r.returncode}")
        try:
            os.remove(CONTROL_PATH)
        except OSError:
            pass
        r = scp_upload(local_webm, remote_webm)
        if r.returncode != 0:
            diag(f"UPLOAD_FAILED rc={r.returncode} "
                 f"stderr={(r.stderr or b'').decode('utf-8', 'replace')[-300:]}")
            return 3
    diag(f"UPLOADED t={time.time() - t0:.1f}s")
    post_activity(backend, token, note_id, "Transcribing your recording…")

    transcript = poll_transcript(note_id, 20)
    route = "warm"
    if transcript is None:
        state, age = health_check()
        diag(f"HEALTH state={state} heartbeat_age={age}")
        warm_down = (state != "Running") or (age is None) or (age > 90)
        if warm_down:
            diag("WARM_DOWN restarting VoiceWarm")
            ssh("Start-ScheduledTask -TaskName VoiceWarm", timeout=60)
            time.sleep(10)
            transcript = poll_transcript(note_id, 20)
            route = "warm-after-restart"
        if transcript is None:
            transcript = poll_transcript(note_id, 5)
            if transcript is not None:
                route = "warm-late"
        if transcript is None:
            diag("COLD_ROUTE starting")
            transcript = cold_route(note_id)
            route = "cold"
    if transcript is None:
        diag("ALL_ROUTES_FAILED")
        return 3

    diag(f"ROUTE={route}")
    diag(f"ELAPSED={time.time() - t0:.1f}s")
    sys.stdout.write(transcript.strip() + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

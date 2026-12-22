#!/usr/bin/env python3
"""Local launcher for omp sessions, used by collab-hub over a Unix socket."""
import base64
import fcntl
import json
import os
import re
import shlex
import shutil
import sqlite3
import signal
import socket
import socketserver
import subprocess
import sys
import time
import uuid

OMP_HOME = os.environ.get("OMP_HOME", "/home/omp")
SOCKET_PATH = os.environ.get("LAUNCHER_SOCKET", os.path.join(OMP_HOME, ".omp/run/collab-launcher.sock"))
SESSIONS_DIR = os.environ.get("OMP_SESSIONS_DIR", os.path.join(OMP_HOME, ".omp/agent/sessions"))
REG_DIR = os.environ.get("OMP_REGISTRY_DIR", os.path.join(OMP_HOME, ".omp/run/collab-hosts"))
REPOS_DIR = os.environ.get("REPOS_DIR", os.path.join(OMP_HOME, "repos"))
OMP_BIN = os.environ.get("OMP_BIN", os.path.join(OMP_HOME, ".local/bin/omp"))
TMUX_BIN = os.environ.get("TMUX_BIN", "/usr/bin/tmux")
OWNER_DIR = os.path.join(OMP_HOME, ".omp/run/session-owners")
HISTORY_DB = os.path.join(OMP_HOME, ".omp/agent/history.db")

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SESSION_SUFFIX_RE = re.compile(r"_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$")
THINKING_LEVELS = {"off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"}
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
MAX_REQUEST_BYTES = 48 * 1024 * 1024


class LauncherError(Exception):
    pass


def session_dir_name(cwd):
    rel = cwd[len(OMP_HOME):] if cwd == OMP_HOME or cwd.startswith(OMP_HOME + "/") else cwd
    return rel.replace("/", "-")


def is_under(path, base):
    try:
        return os.path.commonpath([os.path.realpath(path), os.path.realpath(base)]) == os.path.realpath(base)
    except ValueError:
        return False


def read_session_cwd(path):
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for _ in range(40):
                line = fh.readline()
                if not line:
                    break
                if '"type":"session"' not in line and '"type": "session"' not in line:
                    continue
                try:
                    entry = json.loads(line)
                except Exception:
                    continue
                cwd = entry.get("cwd")
                if isinstance(cwd, str) and cwd.startswith("/"):
                    return cwd
    except OSError:
        pass
    return None


def find_session_file(session_id, cwd):
    direct = os.path.join(SESSIONS_DIR, session_dir_name(cwd))
    try:
        for name in os.listdir(direct):
            if name.endswith("_" + session_id + ".jsonl"):
                return os.path.join(direct, name)
    except OSError:
        pass
    try:
        for entry in os.listdir(SESSIONS_DIR):
            d = os.path.join(SESSIONS_DIR, entry)
            if not os.path.isdir(d):
                continue
            try:
                for name in os.listdir(d):
                    if name.endswith("_" + session_id + ".jsonl"):
                        return os.path.join(d, name)
            except OSError:
                pass
    except OSError:
        pass
    return None


def has_history(cwd):
    d = os.path.join(SESSIONS_DIR, session_dir_name(cwd))
    try:
        return any(SESSION_SUFFIX_RE.search(n) for n in os.listdir(d))
    except OSError:
        return False


def tmux_has_session(name):
    r = subprocess.run([TMUX_BIN, "has-session", "-t", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return r.returncode == 0


def tmux_error_output(name):
    try:
        r = subprocess.run(
            [TMUX_BIN, "capture-pane", "-p", "-t", name, "-S", "-30"],
            capture_output=True, text=True, timeout=3,
        )
        out = r.stdout.strip()
        return out[-1200:] if out else ""
    except Exception:
        return ""


def config_default_thinking(workdir):
    """Read the effective defaultThinkingLevel, including project config."""
    env = os.environ.copy()
    env["HOME"] = OMP_HOME
    try:
        r = subprocess.run(
            [OMP_BIN, "config", "get", "defaultThinkingLevel", "--json"],
            cwd=workdir, env=env, capture_output=True, text=True, timeout=5,
        )
    except Exception:
        return None
    if r.returncode != 0:
        return None
    try:
        data = json.loads(r.stdout)
    except Exception:
        return None
    value = data.get("value") if isinstance(data, dict) else None
    return value if isinstance(value, str) and value in THINKING_LEVELS else None


def start_session(req):
    if not isinstance(req, dict) or req.get("op") != "start":
        raise LauncherError("unsupported request")

    create = req.get("create")
    resume = req.get("resume")
    cwd = req.get("cwd")
    temp = req.get("temp")
    if temp is not None and temp is not True:
        raise LauncherError("invalid temp flag")

    if temp is True:
        if create is not None or resume is not None or cwd is not None:
            raise LauncherError("temp cannot be combined with cwd/resume/create")
        cwd = "/tmp"
        if not os.path.isdir(cwd):
            raise LauncherError("temporary folder is missing")
        session_id = str(uuid.uuid4())
        args = [OMP_BIN, f"--session-id={session_id}"]
        resumed = False
    elif create is not None:
        if cwd is not None or resume is not None:
            raise LauncherError("create cannot be combined with cwd/resume")
        if not isinstance(create, str) or not SLUG_RE.match(create):
            raise LauncherError("invalid folder name")
        base = os.path.realpath(REPOS_DIR)
        target = os.path.realpath(os.path.join(base, create))
        if not is_under(target, base):
            raise LauncherError("folder escapes repos")
        try:
            os.makedirs(target, mode=0o755, exist_ok=True)
        except OSError as exc:
            raise LauncherError(f"cannot create folder: {exc.strerror or exc}")
        if not os.path.isdir(target):
            raise LauncherError("target is not a directory")
        cwd = target
        session_id = str(uuid.uuid4())
        args = [OMP_BIN, f"--session-id={session_id}"]
        resumed = False
    else:
        if not isinstance(cwd, str) or not cwd.startswith("/") or len(cwd) > 4096 or any(ch in cwd for ch in "\x00\r\n"):
            raise LauncherError("invalid cwd")
        cwd = os.path.realpath(cwd)
        if not os.path.isdir(cwd):
            raise LauncherError("project folder does not exist")
        if resume is not None:
            if not isinstance(resume, str) or not UUID_RE.match(resume):
                raise LauncherError("invalid session id")
            session_file = find_session_file(resume, cwd)
            if not session_file:
                raise LauncherError("session not found")
            actual_cwd = read_session_cwd(session_file)
            if not actual_cwd:
                raise LauncherError("session has no cwd")
            actual_cwd = os.path.realpath(actual_cwd)
            if actual_cwd != cwd:
                raise LauncherError("session belongs to another folder")
            cwd = actual_cwd
            session_id = resume
            args = [OMP_BIN, f"--resume={resume}"]
            resumed = True
        else:
            if not (is_under(cwd, REPOS_DIR) or cwd == "/tmp" or has_history(cwd)):
                raise LauncherError("new sessions are only allowed in ~/repos or existing projects")
            session_id = str(uuid.uuid4())
            args = [OMP_BIN, f"--session-id={session_id}"]
            resumed = False

    # OMP resumes a session's saved thinking_level_change (often "high")
    # instead of applying defaultThinkingLevel; pass the config value explicitly
    # so the hub's Continue/New Session follow ~/.omp/agent/config.yml.
    thinking = config_default_thinking(cwd)
    if thinking:
        args.append(f"--thinking={thinking}")

    tmux_name = "collab-" + session_id.replace("-", "")[:10]
    if tmux_has_session(tmux_name):
        raise LauncherError("session is already running")

    command = shlex.join(args)
    try:
        r = subprocess.run(
            [TMUX_BIN, "new-session", "-d", "-s", tmux_name, "-c", cwd, command],
            capture_output=True, text=True, timeout=10,
        )
    except Exception as exc:
        raise LauncherError(f"tmux failed: {exc}")
    if r.returncode != 0:
        raise LauncherError("tmux failed: " + (r.stderr.strip()[-400:] or "unknown error"))

    subprocess.run([TMUX_BIN, "set-option", "-t", tmux_name, "remain-on-exit", "on"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.5)
    dead = subprocess.run(
        [TMUX_BIN, "display-message", "-p", "-t", tmux_name, "#{pane_dead}"],
        capture_output=True, text=True, timeout=5,
    )
    if dead.returncode != 0:
        raise LauncherError("tmux session disappeared immediately")
    if dead.stdout.strip() == "1":
        output = tmux_error_output(tmux_name)
        subprocess.run([TMUX_BIN, "kill-session", "-t", tmux_name],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        raise LauncherError("omp exited during startup" + (": " + output if output else ""))
    subprocess.run([TMUX_BIN, "set-option", "-t", tmux_name, "remain-on-exit", "off"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return {
        "ok": True,
        "tmux": tmux_name,
        "sessionId": session_id,
        "cwd": cwd,
        "resumed": resumed,
    }


def find_meta(instance_id):
    best = None
    try:
        names = os.listdir(REG_DIR)
    except OSError:
        return None
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(REG_DIR, name), "r", encoding="utf-8") as fh:
                meta = json.load(fh)
        except Exception:
            continue
        if not isinstance(meta, dict) or meta.get("instanceId") != instance_id:
            continue
        pid = meta.get("pid")
        if not isinstance(pid, int) or pid <= 1:
            continue
        created = meta.get("createdAt") if isinstance(meta.get("createdAt"), (int, float)) else 0
        if best is None or created > best[0]:
            best = (created, pid)
    return best[1] if best else None


def proc_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as fh:
            state = fh.read().rsplit(")", 1)[1].split()[0]
        return state != "Z"
    except OSError:
        return False


def stop_session(req):
    if not isinstance(req, dict) or req.get("op") != "stop":
        raise LauncherError("unsupported request")
    instance_id = req.get("instanceId")
    if not isinstance(instance_id, str) or not re.match(r"^[a-z0-9-]{8,64}$", instance_id):
        raise LauncherError("invalid instance id")
    pid = find_meta(instance_id)
    if pid is None:
        raise LauncherError("session not found in registry")
    try:
        st = os.stat(f"/proc/{pid}")
        if st.st_uid != os.getuid():
            raise LauncherError("process belongs to another user")
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            argv0 = fh.read().split(b"\0", 1)[0].decode("utf-8", "replace")
        if os.path.basename(argv0) != "omp":
            raise LauncherError("registry pid is not an omp process")
    except FileNotFoundError:
        return {"ok": True, "pid": pid, "already": True}
    except LauncherError:
        raise
    except OSError as exc:
        raise LauncherError(f"cannot inspect omp process: {exc.strerror or exc}")

    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return {"ok": True, "pid": pid, "already": True}
    except OSError as exc:
        raise LauncherError(f"cannot signal omp: {exc.strerror or exc}")

    deadline = time.time() + 8.0
    while time.time() < deadline:
        if not proc_alive(pid):
            return {"ok": True, "pid": pid}
        time.sleep(0.2)
    raise LauncherError("omp did not exit after SIGTERM")


def find_session_files(session_id):
    files = []
    try:
        dirs = os.listdir(SESSIONS_DIR)
    except OSError:
        return files
    for entry in dirs:
        d = os.path.join(SESSIONS_DIR, entry)
        if not os.path.isdir(d):
            continue
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for name in names:
            if not name.endswith(".jsonl"):
                continue
            m = SESSION_SUFFIX_RE.search(name)
            if not m or m.group(1) != session_id:
                continue
            path = os.path.join(d, name)
            if os.path.isfile(path):
                files.append(path)
    return files


def session_active_in_registry(session_id):
    try:
        names = os.listdir(REG_DIR)
    except OSError:
        return False
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(REG_DIR, name), "r", encoding="utf-8") as fh:
                meta = json.load(fh)
        except Exception:
            continue
        if not isinstance(meta, dict) or meta.get("sessionId") != session_id:
            continue
        pid = meta.get("pid")
        if isinstance(pid, int) and pid > 1 and proc_alive(pid):
            return True
    return False


def delete_session_db(session_id):
    if not os.path.exists(HISTORY_DB):
        return
    try:
        con = sqlite3.connect(HISTORY_DB, timeout=5)
    except sqlite3.Error as exc:
        raise LauncherError(f"history database unavailable: {exc}")
    try:
        con.execute("PRAGMA busy_timeout=5000")
        statements = [
            ("DELETE FROM composer_prediction_accepts WHERE offer_id IN "
             "(SELECT id FROM composer_prediction_offers WHERE session_id=?)", (session_id,)),
            ("DELETE FROM composer_prediction_offers WHERE session_id=?", (session_id,)),
            ("DELETE FROM history WHERE session_id=?", (session_id,)),
            ("DELETE FROM session_recaps WHERE session_id=?", (session_id,)),
            ("DELETE FROM session_titles WHERE session_id=?", (session_id,)),
        ]
        with con:
            for sql, args in statements:
                try:
                    con.execute(sql, args)
                except sqlite3.OperationalError as exc:
                    if "no such table" in str(exc).lower():
                        continue
                    raise
    except sqlite3.Error as exc:
        raise LauncherError(f"history database delete failed: {exc}")
    finally:
        con.close()


def delete_session(req):
    if not isinstance(req, dict) or req.get("op") != "delete":
        raise LauncherError("unsupported request")
    session_id = req.get("sessionId")
    if not isinstance(session_id, str) or not UUID_RE.match(session_id):
        raise LauncherError("invalid session id")
    requested_cwd = req.get("cwd")
    if requested_cwd is not None:
        if (not isinstance(requested_cwd, str) or not requested_cwd.startswith("/")
                or len(requested_cwd) > 4096 or any(ch in requested_cwd for ch in "\x00\r\n")):
            raise LauncherError("invalid cwd")
    files = find_session_files(session_id)
    if not files:
        raise LauncherError("session not found")
    for path in files:
        actual_cwd = read_session_cwd(path)
        if actual_cwd and requested_cwd is not None:
            if os.path.realpath(actual_cwd) != os.path.realpath(requested_cwd):
                raise LauncherError("session belongs to another folder")

    # OMP holds a POSIX lock (lockf) on session-owners/<id>.lock while the
    # session is open, including console sessions without collab. Registry
    # metas are checked too for the brief window before the lock is taken.
    if session_active_in_registry(session_id):
        raise LauncherError("session is active; stop it first")
    lock_path = os.path.join(OWNER_DIR, session_id + ".lock")
    lock_fd = None
    try:
        try:
            lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.lockf(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise LauncherError("session is active; stop it first")
        except OSError as exc:
            raise LauncherError(f"cannot lock session: {exc.strerror or exc}")
        if session_active_in_registry(session_id):
            raise LauncherError("session is active; stop it first")

        delete_session_db(session_id)
        for path in files:
            base = path[:-len(".jsonl")]
            sidecar = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".lock.os")
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
            except OSError as exc:
                raise LauncherError(f"cannot remove session file: {exc.strerror or exc}")
            try:
                os.remove(sidecar)
            except FileNotFoundError:
                pass
            except OSError:
                pass
            if os.path.isdir(base):
                try:
                    shutil.rmtree(base)
                except OSError as exc:
                    raise LauncherError(f"cannot remove session artifacts: {exc.strerror or exc}")
            try:
                os.rmdir(os.path.dirname(path))
            except OSError:
                pass
    finally:
        if lock_fd is not None:
            try:
                fcntl.lockf(lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(lock_fd)
            except OSError:
                pass
    try:
        for name in os.listdir(OWNER_DIR):
            if name.startswith(session_id + "."):
                try:
                    os.remove(os.path.join(OWNER_DIR, name))
                except OSError:
                    pass
    except OSError:
        pass
    return {"ok": True, "sessionId": session_id}


def upload_file(req):
    if req.get("op") != "upload":
        raise LauncherError("unsupported request")
    session_id = req.get("sessionId")
    if not isinstance(session_id, str) or not UUID_RE.match(session_id):
        raise LauncherError("invalid session id")
    cwd = req.get("cwd")
    if not isinstance(cwd, str) or not os.path.isabs(cwd) or not os.path.isdir(cwd):
        raise LauncherError("invalid session cwd")
    name = req.get("name")
    data = req.get("data")
    if not isinstance(name, str) or not isinstance(data, str):
        raise LauncherError("invalid upload")
    files = find_session_files(session_id)
    if files:
        actual = read_session_cwd(files[0])
        if actual and os.path.realpath(actual) != os.path.realpath(cwd):
            raise LauncherError("session cwd mismatch")
    raw_name = os.path.basename(name.replace("\\", "/")).strip()
    raw_name = "".join(ch for ch in raw_name if ord(ch) >= 32 and ord(ch) != 127)
    if not raw_name or raw_name in (".", ".."):
        raw_name = "file"
    if len(raw_name) > 180:
        raw_name = raw_name[:180]
    try:
        payload = base64.b64decode(data, validate=True)
    except Exception:
        raise LauncherError("invalid file data")
    if len(payload) > MAX_UPLOAD_BYTES:
        raise LauncherError("file too large")
    files_dir = os.path.join(cwd, "files")
    try:
        os.makedirs(files_dir, exist_ok=True)
    except OSError as exc:
        raise LauncherError(f"cannot create files dir: {exc.strerror or exc}")
    if not os.path.isdir(files_dir):
        raise LauncherError("files path is not a directory")
    stem, ext = os.path.splitext(raw_name)
    fd = None
    final_name = None
    for index in range(10000):
        candidate = raw_name if index == 0 else f"{stem}-{index}{ext}"
        path = os.path.join(files_dir, candidate)
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            final_name = candidate
            break
        except FileExistsError:
            continue
        except OSError as exc:
            raise LauncherError(f"cannot write file: {exc.strerror or exc}")
    if fd is None or final_name is None:
        raise LauncherError("cannot choose file name")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
    except OSError as exc:
        try:
            os.remove(os.path.join(files_dir, final_name))
        except OSError:
            pass
        raise LauncherError(f"cannot write file: {exc.strerror or exc}")
    return {"ok": True, "name": final_name, "path": "./files/" + final_name, "size": len(payload)}


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        line = self.rfile.readline(MAX_REQUEST_BYTES)
        if not line or not line.endswith(b"\n"):
            return
        try:
            req = json.loads(line.decode("utf-8"))
            if isinstance(req, dict) and req.get("op") == "stop":
                resp = stop_session(req)
            elif isinstance(req, dict) and req.get("op") == "delete":
                resp = delete_session(req)
            elif isinstance(req, dict) and req.get("op") == "upload":
                resp = upload_file(req)
            else:
                resp = start_session(req)
        except LauncherError as exc:
            resp = {"ok": False, "error": str(exc)}
        except Exception as exc:
            print("launcher error:", repr(exc), file=sys.stderr, flush=True)
            resp = {"ok": False, "error": "internal launcher error"}
        self.wfile.write((json.dumps(resp) + "\n").encode("utf-8"))
        self.wfile.flush()


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    os.makedirs(os.path.dirname(SOCKET_PATH), mode=0o700, exist_ok=True)
    try:
        if os.path.lexists(SOCKET_PATH):
            os.unlink(SOCKET_PATH)
    except OSError as exc:
        print("cannot remove stale socket:", exc, file=sys.stderr, flush=True)
        return 1
    server = Server(SOCKET_PATH, Handler)
    os.chmod(SOCKET_PATH, 0o600)
    print(f"collab launcher on {SOCKET_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        try:
            os.unlink(SOCKET_PATH)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

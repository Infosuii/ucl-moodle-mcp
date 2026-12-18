"""Private connection between a local MCP process and the Moodle Chrome extension."""

import base64
import fcntl
import hashlib
import json
import os
import queue
import socket
import socketserver
import stat
import struct
import sys
import threading
import time
import uuid
from pathlib import Path

PROJECT = Path(__file__).resolve().parent
RUNTIME = PROJECT.parents[1] / "work" / "moodle" if PROJECT.parent.name == "outputs" else PROJECT / ".runtime"
SOCKET = RUNTIME / "chrome.sock"
HOST = "com.ucl_moodle.codex"
MAX_FRAME = 8 * 1024 * 1024
# A 4,000-character URL can occupy up to 48,000 bytes in ASCII JSON.
MAX_REQUEST_BYTES = 64 * 1024
TIMEOUT = 95
# Chrome budgets 50 seconds per deep pass. Keep a stuck pass within the MCP deadline.
DEEP_MATERIALS_TIMEOUT = 60


class MoodleError(Exception):
    pass


def extension_origin():
    manifest = json.loads((PROJECT / "chrome" / "manifest.json").read_text())
    digest = hashlib.sha256(base64.b64decode(manifest["key"])).hexdigest()[:32]
    extension_id = digest.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    return f"chrome-extension://{extension_id}/"


def encode(message):
    return json.dumps(message, ensure_ascii=True, separators=(",", ":")).encode("ascii")


def exchange(op, **args):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        timeout = DEEP_MATERIALS_TIMEOUT if op == "materials" and args.get("deep") else TIMEOUT
        if "budget_ms" in args:
            timeout = min(timeout, args["budget_ms"] / 1000 + 3)
        conn.settimeout(timeout)
        try:
            conn.connect(str(SOCKET))
        except (FileNotFoundError, ConnectionRefusedError):
            raise MoodleError(
                "Chrome bridge is offline. Load the UCL Moodle Bridge extension, "
                "keep Chrome running, and click its toolbar icon to connect."
            ) from None

        try:
            conn.sendall(encode({"op": op, "args": args}) + b"\n")
            with conn.makefile("rb") as stream:
                while line := stream.readline(MAX_FRAME + 1):
                    if len(line) > MAX_FRAME:
                        break
                    message = json.loads(line)
                    if "error" in message:
                        raise MoodleError(message["error"])
                    yield message
                    if "result" in message or "done" in message:
                        return
        except (OSError, ValueError):
            pass
        raise MoodleError("The Chrome bridge stopped responding. Try reconnecting the extension.")


def chrome_call(op, **args):
    for message in exchange(op, **args):
        if "result" in message:
            return message["result"]
    raise MoodleError("The Chrome bridge returned an unexpected response.")


class NativePort:
    """Route Chrome replies to the local connection that requested them."""

    def __init__(self):
        self.pending = {}
        self.pending_lock = threading.Lock()
        self.write_lock = threading.Lock()

    def send(self, message):
        payload = encode(message)
        with self.write_lock:
            sys.stdout.buffer.write(struct.pack("=I", len(payload)) + payload)
            sys.stdout.buffer.flush()

    def read(self):
        while header := sys.stdin.buffer.read(4):
            if len(header) != 4:
                break
            size = struct.unpack("=I", header)[0]
            if size > MAX_FRAME:
                break
            data = sys.stdin.buffer.read(size)
            try:
                message = json.loads(data)
            except ValueError:
                break
            if not isinstance(message, dict):
                break
            with self.pending_lock:
                replies = self.pending.get(message.get("id"))
            if replies is not None:
                replies.put(message)

    def request(self, message):
        request_id = uuid.uuid4().hex
        replies = queue.Queue()
        with self.pending_lock:
            self.pending[request_id] = replies
        completed = False
        try:
            self.send({**message, "id": request_id})
            while True:
                reply = replies.get(timeout=TIMEOUT - 5)
                reply.pop("id", None)
                completed = any(key in reply for key in ("result", "error", "done"))
                yield reply
                if completed:
                    return
        except queue.Empty:
            yield {"error": "Chrome did not reply. Check the Moodle sign-in in Chrome."}
        finally:
            with self.pending_lock:
                self.pending.pop(request_id, None)
            if not completed:
                try:
                    self.send({"cancel": request_id})
                except OSError:
                    pass


class RequestHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(TIMEOUT)
        try:
            line = self.rfile.readline(MAX_REQUEST_BYTES + 1)
            if not line:
                return
            if len(line) > MAX_REQUEST_BYTES:
                self.wfile.write(b'{"error":"The Moodle bridge request is too large."}\n')
                return
            try:
                request = json.loads(line)
            except ValueError:
                self.wfile.write(b'{"error":"The Moodle bridge request is invalid."}\n')
                return
            if not isinstance(request, dict) or request.get("op") not in {"courses", "materials", "download", "mobile_service", "assessments"}:
                self.wfile.write(b'{"error":"Unknown Moodle bridge operation."}\n')
                return
            for reply in self.server.port.request(request):
                self.wfile.write(encode(reply) + b"\n")
        except OSError:
            pass


class NativeServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


def prepare_runtime():
    RUNTIME.mkdir(mode=0o700, parents=True, exist_ok=True)
    details = RUNTIME.lstat()
    if details.st_uid != os.getuid() or not stat.S_ISDIR(details.st_mode) or details.st_mode & 0o077:
        raise SystemExit("The Moodle runtime directory must be private and owned by your user.")


def acquire_profile_lock(lock):
    # After an extension reload, the previous host may still be shutting down.
    deadline = time.monotonic() + 2
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.1)


def run_native():
    if sys.argv[1:] != [extension_origin()]:
        return 1
    os.umask(0o077)
    prepare_runtime()
    with (RUNTIME / "chrome.lock").open("a") as lock:
        if not acquire_profile_lock(lock):
            NativePort().send({"error": "The bridge is already connected in another Chrome profile."})
            return 1
        SOCKET.unlink(missing_ok=True)
        port = NativePort()
        with NativeServer(str(SOCKET), RequestHandler) as server:
            server.port = port

            def read_chrome():
                try:
                    port.read()
                finally:
                    server.shutdown()

            threading.Thread(target=read_chrome, daemon=True).start()
            try:
                port.send({"ready": True})
                server.serve_forever()
            finally:
                SOCKET.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    sys.exit(run_native())

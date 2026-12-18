"""Optional Linux Chromium lifecycle for a complete MCP operation."""
import fcntl
import os
import shutil
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

import bridge


def connected():
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(0.3)
        try:
            probe.connect(str(bridge.SOCKET))
            return True
        except OSError:
            return False


def running():
    for entry in Path("/proc").glob("[0-9]*/comm"):
        try:
            if entry.stat().st_uid == os.getuid() and entry.read_text().strip() in {
                "chrome", "chromium", "chromium-browser", "google-chrome"
            }:
                return True
        except OSError:
            continue
    return False


def enabled():
    flag = os.environ.get("UCL_MOODLE_AUTO_CHROMIUM")
    return (bridge.RUNTIME / "auto-chromium").exists() if flag is None else flag == "1"


@contextmanager
def browser_session():
    if not enabled() or sys.platform != "linux":
        yield
        return
    bridge.prepare_runtime()
    # Keep the lease through every scan and download, including worker threads.
    with (bridge.RUNTIME / "browser.lock").open("a") as lock:
        deadline = time.monotonic() + 15
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > deadline:
                    raise bridge.MoodleError("Another Moodle client is busy. Retry shortly.")
                time.sleep(0.2)
        child = None
        try:
            if not connected() and not running():
                executable = Path.home() / ".local/bin/chromium"
                program = str(executable) if executable.is_file() else shutil.which("chromium")
                if not program:
                    raise bridge.MoodleError("Install Chromium or turn off automatic launch.")
                try:
                    child = subprocess.Popen(
                        [program, "--no-first-run", "--new-window", "https://moodle.ucl.ac.uk/my/courses.php"],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                except OSError as exc:
                    raise bridge.MoodleError("Chromium failed to start.") from exc
            deadline = time.monotonic() + 20
            while not connected():
                if time.monotonic() >= deadline:
                    raise bridge.MoodleError("Open Chromium and check the UCL Moodle Bridge extension and sign-in.")
                time.sleep(0.25)
            yield
        finally:
            # Never signal a process found by name, an existing session or a process group.
            if child is not None and child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    print("Chromium is still exiting. Check the window before retrying.", file=sys.stderr)

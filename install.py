"""Install the UCL Moodle native messaging host for Chrome on macOS."""

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bridge import HOST, PROJECT, RUNTIME, extension_origin, prepare_runtime

CHROME = Path.home() / "Library" / "Application Support" / "Google" / "Chrome" / "NativeMessagingHosts"
MANIFEST = CHROME / f"{HOST}.json"


def write_atomically(path, contents, mode):
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}-", delete=False,
    ) as temp:
        pending = Path(temp.name)
        try:
            temp.write(contents)
            temp.close()
            pending.chmod(mode)
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


def configure_timeout():
    config_dir = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    config = config_dir / "config.toml"
    original = config.read_text()
    heading = re.search(r"^\[mcp_servers\.ucl_moodle\]\s*$", original, flags=re.MULTILINE)
    if not heading:
        sys.exit("Codex added the server, but its timeout could not be configured in config.toml.")
    start = original.index("\n", heading.start()) + 1
    end = original.find("\n[", start)
    end = len(original) if end < 0 else end
    table = original[start:end]
    if re.search(r"^tool_timeout_sec\s*=", table, flags=re.MULTILINE):
        return
    contents = original[:start] + "tool_timeout_sec = 180\n" + original[start:]
    write_atomically(config, contents, config.stat().st_mode & 0o777)


def install(register_codex):
    uv = shutil.which("uv")
    if not uv:
        sys.exit("Install uv before running this setup.")
    codex = shutil.which("codex") if register_codex else None
    if register_codex and not codex:
        sys.exit("Install the Codex CLI or run setup without --codex.")
    if len(bytes(RUNTIME / "chrome.sock")) >= 104:
        sys.exit("Move the project to a shorter local path before installing.")
    prepare_runtime()
    launcher = RUNTIME / "native-host"
    command = [sys.executable, "-B", str(PROJECT / "bridge.py")]
    write_atomically(launcher, "#!/bin/sh\nexec " + shlex.join(command) + ' "$@"\n', 0o700)

    CHROME.mkdir(parents=True, exist_ok=True)
    manifest = {
        "name": HOST,
        "description": "UCL Moodle Bridge",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [extension_origin()],
    }
    write_atomically(MANIFEST, json.dumps(manifest, indent=2) + "\n", 0o600)
    server_command = [uv, "run", "--no-project", "--locked", "--script", str(PROJECT / "server.py")]
    if codex:
        subprocess.run(
            [codex, "mcp", "add", "ucl_moodle", "--env", "PYTHONDONTWRITEBYTECODE=1", "--", *server_command],
            check=True,
        )
        configure_timeout()
    print(f"Local MCP server command: {shlex.join(server_command)}")
    print("In Chrome, open chrome://extensions, enable Developer mode, and choose Load unpacked.")
    print(f"Select {PROJECT / 'chrome'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", action="store_true", help="Also register the server with Codex.")
    args = parser.parse_args()
    if sys.platform != "darwin":
        sys.exit("This installer targets Google Chrome on macOS.")
    install(args.codex)

"""Install the UCL Moodle native messaging host for Chrome or Chromium."""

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

def native_manifest_path(browser):
    if sys.platform == "darwin":
        config = Path.home() / "Library" / "Application Support"
        browser_dir = {"chrome": "Google/Chrome", "chromium": "Chromium"}[browser]
    elif sys.platform == "linux":
        config = Path(
            os.environ.get("CHROME_CONFIG_HOME")
            or os.environ.get("XDG_CONFIG_HOME")
            or Path.home() / ".config"
        )
        browser_dir = {"chrome": "google-chrome", "chromium": "chromium"}[browser]
    else:
        sys.exit("This installer supports macOS and Linux.")
    return config / browser_dir / "NativeMessagingHosts" / f"{HOST}.json"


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


def install(register_codex, browser="chrome", auto_chromium=False):
    if auto_chromium and (browser != "chromium" or sys.platform != "linux"):
        sys.exit("--auto-chromium requires --browser chromium on Linux.")
    manifest_path = native_manifest_path(browser)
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

    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest = {
        "name": HOST,
        "description": "UCL Moodle Bridge",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [extension_origin()],
    }
    write_atomically(manifest_path, json.dumps(manifest, indent=2) + "\n", 0o600)
    flag = RUNTIME / "auto-chromium"
    if auto_chromium:
        write_atomically(flag, "enabled\n", 0o600)
    else:
        flag.unlink(missing_ok=True)
    server_command = [uv, "run", "--no-project", "--locked", "--script", str(PROJECT / "server.py")]
    if codex:
        subprocess.run(
            [codex, "mcp", "add", "ucl_moodle", "--env", "PYTHONDONTWRITEBYTECODE=1", "--", *server_command],
            check=True,
        )
        configure_timeout()
    print(f"Native messaging host: {manifest_path}")
    print(f"Local MCP server command: {shlex.join(server_command)}")
    print(f"In {browser.title()}, open chrome://extensions, enable Developer mode, and choose Load unpacked.")
    print(f"Select {PROJECT / 'chrome'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", action="store_true", help="Also register the server with Codex.")
    parser.add_argument("--browser", choices=("chrome", "chromium"), default="chrome",
                        help="Browser to register the host for (default: chrome).")
    parser.add_argument("--auto-chromium", action="store_true",
                        help="Open Chromium for each tool call on Linux if closed, then close that instance.")
    args = parser.parse_args()
    install(args.codex, args.browser, args.auto_chromium)

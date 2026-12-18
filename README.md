# UCL Moodle MCP

Unofficial UCL Moodle integration. Find course files by module, week, or title and download them to `~/Downloads/Moodle MCP`.

The server works with AI clients that can launch a local MCP server over standard input/output (`stdio`). Agents with local terminal access can also call the same tools from the shell. Moodle access comes from your signed-in Chrome profile. Your AI client's login is separate, and your Moodle cookies and session key stay in Chrome.

## Linux quick start

For Chromium on CachyOS, install the dependencies and clone the Linux branch.

```sh
sudo pacman -S --needed chromium python uv git
git clone --branch linux https://github.com/Infosuii/ucl-moodle-mcp.git
cd ucl-moodle-mcp
python3 -B install.py --browser chromium --auto-chromium --codex
```

Sign into Moodle and load the extension in Chromium as described below. Restart Codex after installation. If you already have an installation, pull the Linux branch and reload the unpacked extension before restarting the client.

With `--auto-chromium`, each tool checks for the bridge. If Chromium is closed, the helper opens the existing profile and closes the instance it started when the call finishes. It leaves a browser you opened yourself running. The helper prefers `~/.local/bin/chromium` and falls back to Chromium on PATH. Run the installer again without `--auto-chromium` to disable the helper. Set `UCL_MOODLE_AUTO_CHROMIUM=1` or `0` to override the setting for a single command.

## Connect Chrome

Requires macOS or Linux (including CachyOS), desktop Google Chrome or Chromium 116 or later, Python 3.11 or later, and `uv`.

1. Clone this repository to a short local path such as `~/code/ucl-moodle-mcp`.
2. If you skipped the Linux quick start, run `python3 -B install.py` from the repository directory to register the native messaging host. Add `--browser chromium` if you use Chromium. The installer prints the manifest path and the command your MCP client should launch.
3. Sign into [UCL Moodle](https://moodle.ucl.ac.uk) in the desktop browser you selected. In that same profile, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the repository's `chrome` folder.
4. Click **UCL Moodle Bridge** in Chrome's Extensions menu if it doesn't connect automatically. The badge shows **ON** when the bridge is connected. Keep Chrome running in that profile unless you enabled automatic launch. You can close the Moodle tab.

The ChatGPT in-app browser cannot load this unpacked extension. Sign into Moodle in desktop Chrome or Chromium so the bridge can use that session.

## Connect an AI client

Run the setup commands below from the repository directory. Use the absolute `uv` and `server.py` paths that the installer prints when entering a command in another client.

**Codex**

Skip this step if you already ran the installer with `--codex`.

```sh
python3 -B install.py --codex
```

Add `--browser chromium` to the command if you use Chromium. Restart Codex so it loads `ucl_moodle`, then run `moodle_status` to verify the connection.

**Claude Code or Gemini CLI**

```sh
moodle_uv="$(command -v uv)"
moodle_server="$PWD/server.py"

# Claude Code
claude mcp add --transport stdio --scope user ucl_moodle -- \
  "$moodle_uv" run --no-project --locked --script "$moodle_server"

# Gemini CLI
gemini mcp add --transport stdio --scope user ucl_moodle \
  "$moodle_uv" run --no-project --locked --script "$moodle_server"
```

Restart your client and ask it to run `moodle_status`.

**Other MCP clients**

Add a local `stdio` server named `ucl_moodle`. Set the command to the absolute path to `uv` and supply these arguments, with your actual checkout path:

```json
[
  "run",
  "--no-project",
  "--locked",
  "--script",
  "/absolute/path/to/ucl-moodle-mcp/server.py"
]
```

The AI app must run the command on the same computer as the desktop browser. If you move the checkout, rerun the installer from its new location, reload the browser extension from that copy, and update your client launch command.

## Call tools from the shell

Use these commands from the repository directory. Each prints JSON. Tool arguments use the same schema and validation as MCP calls.

```sh
uv run --no-project --locked --script server.py --list-tools
uv run --no-project --locked --script server.py moodle_status
uv run --no-project --locked --script server.py list_courses '{"query":"ENGF0001"}'
```

## What you can do

Use `list_courses` to find the course ID. In these examples, replace 17 with that ID. Run the commands from the repository directory.

### Find files

`search_materials` recognises “Week 1”, “W01” and “Week_1” as the same week. For one course, it checks the index first. If the index misses an exact filename, the bridge checks attachments too. Set `deep` to `true` to check all supported activities or `false` for the index alone. `course_materials` lists files and activities without a search term.

```sh
uv run --no-project --locked --script server.py search_materials '{"course_id":17,"query":"week 1 slides"}'
```

Across courses, search checks the indexes by default. A long search returns a list of `remaining_course_ids`. Keep the matches already returned and pass those IDs back as `course_ids` with the same query and depth. For a single course, repeat a call that returns `scan_pending` without setting `refresh`. A fresh deep scan starts when you set `refresh` to `true`.

### Download one file or a whole week

`download_file` takes a Moodle file or File activity URL and saves it in `~/Downloads/Moodle MCP`. For a whole week, use `sync_materials`. It previews the list by default. Run the second command when you want to save the files.

```sh
uv run --no-project --locked --script server.py sync_materials '{"course_id":17,"week":1}'
uv run --no-project --locked --script server.py sync_materials '{"course_id":17,"week":1,"preview":false}'
```

- Each course gets a folder named after its module code and course ID. Week 1 files go into `Week 01`. Files without a week go into `General`.
- Omit `week` for the entire course. Use `query` to filter titles or `urls` to select files from the preview. The listing can change between calls, so pass the URLs explicitly to save a fixed selection.
- If `next_offset` has a value, repeat the call with that value as `offset`. For failed transfers, pass `failed_urls` as `urls` and start at offset zero. For a pending scan, finish the listing before downloading.
- A sync skips an intact local file when Moodle supplies the same revision. A status of `verify` means the listing lacks a reliable revision. The bridge checks a strong ETag when available. Otherwise it downloads the file and compares its SHA-256 digest. Matching files are reused. Changed files get a numbered name so your edits survive.
- The limit is 200 MiB per file. Lecturecast and SharePoint require separate access. A complete, unfiltered deep scan reports previous downloads missing from the listing under `no_longer_listed`. Sync never deletes local files.

### Check assignments and quizzes

```sh
uv run --no-project --locked --script server.py list_assessments '{"course_id":17,"limit":3}'
```

The tool reads Moodle assignment and quiz overview pages, including the activity link, visible instructions, attachment links and date labels. It never starts a quiz or submits work. A null deadline means the parser could not find one. Check the activity link for the official deadline, extensions and complete instructions. Opening a page can count as a view in Moodle.

### Local data and troubleshooting

The bridge checks your current enrolments before each tool call. Complete listings are cached for two minutes in the private runtime directory under `index.sqlite3`. Download history there includes local paths, hashes, revision information and file URLs. The history uses an account identifier when available and falls back to the current session. You can remove that database while clients are stopped to clear the index and history. Your downloads stay in place.

The extension can resume up to eight unfinished scans for five minutes after the last pass. It stores parsed page data and a session fingerprint in the browser's IndexedDB. Expired entries are discarded on the next scan. Cookies and the session key stay in the browser.

If the extension shows an exclamation mark, click it to reconnect. If you need to sign in again, open Chromium yourself and sign into UCL Moodle in the same profile. For storage redirects, allow the Moodle AWS bucket when prompted. Check warnings whenever a search or sync is incomplete.

Use course materials according to UCL's sharing terms. Keep downloaded files out of public repositories.

## Run the tests

The Python tests use the server's locked dependencies. The extension tests use Node 24.15 or newer on the 24.x line, or Node 26. They use sample pages and do not require a Moodle account.

```sh
uv venv --python 3.12
uv export --locked --script server.py -o .venv/requirements.txt
uv pip install -r .venv/requirements.txt
.venv/bin/python -m unittest discover -s tests
npm ci --ignore-scripts
npm test
```

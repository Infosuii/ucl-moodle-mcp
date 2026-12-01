# UCL Moodle MCP

Unofficial UCL Moodle integration. Find course files by module, week, or title and download them to `~/Downloads/Moodle MCP`.

The server works with AI clients that can launch a local MCP server over standard input/output (`stdio`). Agents with local terminal access can also call the same tools from the shell. Moodle access comes from your signed-in Chrome profile. Your AI client's login is separate, and your Moodle cookies and session key stay in Chrome.

## Connect Chrome

Requires macOS or Linux (including CachyOS), desktop Google Chrome or Chromium 116 or later, Python 3.11 or later, and `uv`.

1. Clone this repository to a short local path such as `~/code/ucl-moodle-mcp`.
2. Run `python3 -B install.py` from the repository directory to register the native messaging host. Add `--browser chromium` if you use Chromium. The installer prints the manifest path and the command your MCP client should launch.
3. Sign into [UCL Moodle](https://moodle.ucl.ac.uk) in the desktop browser you selected. In that same profile, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the repository's `chrome` folder.
4. Click **UCL Moodle Bridge** in Chrome's Extensions menu if it doesn't connect automatically. The badge shows **ON** when the bridge is connected. Keep Chrome running in that profile. You can close the Moodle tab.

On CachyOS, you can install the required packages with `sudo pacman -S --needed chromium python uv git`. Clone the fork's Linux branch with:

```sh
git clone --branch linux https://github.com/Infosuii/ucl-moodle-mcp.git
```

The ChatGPT in-app browser cannot load this unpacked extension. Sign into Moodle in desktop Chrome or Chromium so the bridge can use that session.

## Connect an AI client

Run the setup commands below from the repository directory. Use the absolute `uv` and `server.py` paths that the installer prints when entering a command in another client.

**Codex**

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

- **Find courses** by module code or title.
- **Find course materials** by week, filename, or assignment title. An individual course search can also check folders, books, pages, and assignment attachments. Deep searches across all courses take longer.
- **Download Moodle-hosted files** up to 200 MiB. External services such as Lecturecast and SharePoint use their own connections.

Course listings use Moodle's index by default. A search in one course checks the index first and looks inside activities if it finds no match. If you give an exact filename, that follow-up can stop once it finds the file. Set `deep: true` for a full attachment search or `deep: false` for an index-only search. Searches across all courses use their indexes by default. If an index is unavailable, the bridge reads the course sections directly.

Deep searches keep progress in the signed-in Chrome session for up to five minutes. A full search in one course can continue automatically for up to two more passes. If the response includes `scan_pending: true`, repeat the request with `refresh` omitted. A deep course listing with `refresh: true` starts a fresh scan.

Course and file visibility follows your Moodle permissions. If Moodle logs you out, sign in again in the same Chrome profile. If the extension shows an exclamation mark, click it to reconnect. Disabling the extension disconnects the bridge for every client.

Moodle can redirect downloads to its AWS storage bucket. Chrome may ask for access to that host when you reload an older extension. If a file link fails, check whether it opens in the same signed-in Chrome profile.

Use UCL materials according to their access and sharing terms. Keep downloaded course files out of public repositories.

## Codex usage for finding and downloading files

Ask Codex to find and download a Week 10 resource in ENGF0001. The MCP searches Moodle by week and downloads a matching file in the same task. For bigger searches, the bridge can check multiple Moodle pages in one tool call.

- **Tool-result tokens.** A live Week 10 run returned six matches and downloaded one file. The MCP's search and download responses totaled about 520–700 tokens. The search accounted for about 450–620 tokens. Two comparable Moodle page reads with Computer Use totaled about 2,500 tokens before downloading, so the MCP lookup used about 75–80% fewer tool-result tokens in this comparison. Counts use the `o200k_base` tokenizer.
- **Estimated Codex allowance for the full task.** With the course already identified, assume two browser reads or one MCP search, followed by one download step and a final reply in each workflow. Counting each step equally gives three steps with MCP and four with Computer Use. A task that uses 1% of the allowance with Computer Use would use about 0.75% with MCP under that estimate. Actual usage also depends on the model, context, and tool results. [How Codex counts usage](https://learn.chatgpt.com/docs/pricing#token-rates)

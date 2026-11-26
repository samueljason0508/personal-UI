# personal-UI

A local control panel for the things that are otherwise scattered across `lsof`
output, `~/git`, and dotfiles: listening ports, your local dev projects, your
shell environment and installed toolchains, every Claude, Codex and Gemini
login, the shared `AGENTS.md`, skills, and MCP servers across every agent app.

Bun server plus static ES modules (`index.html`, `ui/core.js`, `ui/app.js`,
one module per page in `ui/pages/`). No build step, no framework. The desktop
shell (`personalui.app`) is a small Swift/AppKit/WebKit native wrapper, not
Electron, compiled once with `swiftc` (ships with Xcode Command Line Tools).
It has a real menu bar (Cmd+Q, Cmd+W, Cmd+R reload, and the Edit shortcuts the
AGENTS.md editor needs), remembers its window frame, and opens any link that
leaves the panel, such as a project's `localhost` port, in the default browser.

## Run

**personalui.app** - lives in this repo but installs to `/Applications`
like any other app, so Spotlight/Launchpad/Dock find it by name and icon:

```sh
swiftc -O personalui.app/Contents/Resources/PersonalUI.swift \
  -o personalui.app/Contents/MacOS/personalui \
  -framework Cocoa -framework WebKit   # only needed after editing the Swift source
cp -R personalui.app /Applications/
```

Double-click it from there (or drag it to the Dock). It's a real native
window - a `WKWebView` with no tabs or address bar, not a browser window -
so it gets its own Dock tile with this app's icon and name instead of
showing up as whatever browser would otherwise host the page. It expects
the repo at `~/git/personal-UI` (same convention as the CLI launcher
below) and starts the server if it isn't already running. The server
itself runs as a `~/Library/LaunchAgents` LaunchAgent, independent of the
window's own lifecycle, so it also comes back up on login - later
launches just open a window against an already-running server, and
quitting the window leaves the server running in the background.

For a terminal workflow instead:

```sh
bun install
bun server.ts          # http://127.0.0.1:8777
```

Or the CLI launcher, which starts the server if needed and opens it in Orca:

```sh
omp-panel              # start + open
omp-panel stop         # stop
```

`OMP_PANEL_PORT` overrides the port (default `8777`).

## Tabs

| Page | Shows | Writes |
|---|---|---|
| Projects | Every visible folder under `~/git` with running state, listening ports, git branch and uncommitted file count, refreshed every 3 seconds while visible | starts/stops any project; saves custom start commands and linked apps to `~/.config/personalui/projects.json` |
| Ports | Listening TCP sockets grouped by process, the `~/git` project that owns each, macOS system listeners hidden by default | `kill` (SIGTERM, then SIGKILL) |
| Environment | Login shell variables with the startup file line that sets each, PATH in order (missing, duplicate, shadowing), which runtime each command resolves to and who installed it, packages from Homebrew, npm global, pipx, uv, pyenv and rustup, and per project virtualenvs, env file key names and version pins | nothing; secret values are fetched one at a time with Reveal |
| Accounts | Every Claude Code, Codex and Gemini profile (from the `claude2`, `codex2`… functions in `~/.zshrc`) and omp's own logins, merged by email, with plan, broken logins and the command that fixes each, and the latest usage limits | nothing; tokens are never sent to the page |
| AGENTS.md | `~/.agents/AGENTS.md` and every app that should read it, per `~/.agents/link.sh` | the file; links into apps (as link.sh does); adds uncovered `~/.claudeN`/`~/.codexN` profiles to link.sh |
| Skills | The hub `~/.agents/skills`, plus skills that only exist inside one app, with one chip per app | on/off (off parks the skill in `~/.agents/skills-disabled`); per app links; omp's `skills.ignoredSkills`; Share moves an app copy into the hub; Fix links does what link.sh does |
| MCP servers | Servers from omp, Claude Code, Codex, Gemini CLI, Cursor and OpenCode, one chip per app; Test runs the `initialize` and `tools/list` handshake | each app's own config: omp's `disabledServers`, Codex `enabled = false`, OpenCode `enabled`, presence for the rest; Add and Delete write every chosen app |

Everything writes the mechanism each app already reads, never a parallel
registry, and `~/.agents/link.sh` stays the one list of where shared
instructions and skills fan out to. Restart an agent for changes to take
effect.

Removing an MCP server from the only app that has it is refused; Delete is
the explicit way to remove it. Codex's TOML is edited line by line so comments
and layout survive. YAML writes go through `yaml`'s `parseDocument` for the
same reason.

## Notes

- The panel refuses to kill its own pid.
- The Ports tab lists listeners only (`lsof -sTCP:LISTEN`). A stale `CLOSE_WAIT`
  client socket can still block a `bind()` without appearing here.
- Killing (Ports) is SIGTERM, then SIGKILL if it's still alive after 3s.
- Every Projects row has a working switch. Turning one on uses the first launch
  source found: a saved custom command, a linked app, a Tauri app installed
  under its `productName`, a `dev` or `start` script in `package.json` (package
  manager picked from the lockfile), a compose file (`docker compose up`), then
  `start.sh`, `run.sh` or `dev.sh`. A folder with none of those opens its
  Command editor instead. Command buttons set a per-project start command
  (`zsh -lc` inside the folder) or link an installed `.app`; clearing both goes
  back to auto detection.
- Commands run as their own `~/Library/LaunchAgents` job, same reasoning as
  the panel's own server: a plain background child would die with this server
  on its next restart. Output goes to a log the Log button shows live.
- A project some LaunchAgent in `~/Library/LaunchAgents` already runs (its
  plist names a path inside the folder) is switched through that agent:
  off boots the job out, so a KeepAlive agent cannot respawn the process, and
  on bootstraps it again. The plist stays, so the agent comes back at login.
- Every start and stop opens a panel under the row showing each command the
  panel ran with its exit code and output, then the project's own output.
  A start is watched for 6 seconds; a project that exits with an error is
  marked crashed (red banner, sidebar count, row callout) until it is started
  again or dismissed. The Log button opens the full output, live.
- Panel started jobs load from a plist in `$TMPDIR`, never
  `~/Library/LaunchAgents`, so nothing the panel starts reruns at login.
- Turning a project off stops it however it was started: the panel's launchd
  job is booted out, a linked app is asked to quit, and whatever still matches
  the project (a server started from a terminal, leftovers) gets SIGTERM, then
  SIGKILL. The panel's own project switch is disabled so it cannot stop itself.
- Running state matches process working directories, executable paths
  (including a linked app's bundle), and absolute script paths against each
  project. Shells, terminal multiplexers, coding agents (omp, claude, codex),
  editors and pagers do not count just because their cwd is in a project.
  Matching process names and PIDs appear beneath running rows, and their
  listening ports are clickable.
- The Projects and Ports pages refresh every 3 seconds while visible; uncheck
  Live to pause, or use Refresh to sample immediately. The Running filter hides
  stopped projects.
- Git status is cached per repo until HEAD or the index changes, or for 30s,
  and runs with `--no-optional-locks` so it never rewrites the index.
- Detection requires a visible host process associated with the project. A
  remote service, or a container without a host process in the project,
  cannot be inferred from its source folder; link an app or set a command.
- The Environment tab reads an interactive login shell (`$SHELL -lic`) started
  from a bare `HOME`/`USER` environment, so it shows what a new terminal gets
  rather than the panel's own launchd environment. Values whose name has a
  secret part (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, …) and every value in a
  project env file stay on the server until you click Reveal.
- Version pins (`.nvmrc`, `.node-version`, `.python-version`, `.tool-versions`,
  `engines.node`, `requires-python`, `go.mod`, `rust-toolchain`) are checked
  against the project's own `.venv` Python when it has one, else the global
  runtime. Package listings are cached for 5 minutes and runtimes for 1 minute;
  Refresh rereads them.
- `OMP_PANEL_GIT_DIR` overrides the projects root (default `~/git`);
  `OMP_PANEL_PROJECTS_JSON` overrides the project settings file.

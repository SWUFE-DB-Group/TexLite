# Operating TexLite

This guide covers installation, configuration, service operation, and backups.
For the product's intended use and editor comparison, start with the
[README](README.md). For implementation details and trade-offs, see
[DESIGN.md](DESIGN.md).

## Requirements

- Node.js 24 or newer and npm
- `latexmk`
- At least one configured engine: `pdflatex`, `xelatex`, or `lualatex`
- `git` only when a project owner uses the optional Git/GitHub integration

Native Windows x64 compatibility is still being verified. The Windows Agent
terminal uses Windows PowerShell, CIM and a Windows Job Object to track each
TexLite-launched process tree. It will not start a CLI if Windows policy blocks
job assignment. Stop all TexLite Agent tasks before upgrading an experimental
Windows deployment: older running records without job ownership cannot be
recovered automatically. TexLite keeps those projects reserved instead of
starting another task on top of a potentially surviving process.

Native Windows compilation, Git pushes, and draw.io exports also use a Job Object. If policy
blocks job assignment, TexLite reports a failure before running the command.
draw.io exports use a separate browser profile and a DevTools pipe, not a
debugging port. TexLite waits for the browser job to stop before removing that
profile.
Local Git reads and short host-tool probes do not use this launcher. Windows
sandboxing and real CLI compatibility still need deployment verification.

ZIP imports on Windows reject conflicting or invalid paths. For example, an
archive cannot contain both `Main.tex` and `main.tex`, or a filename with a
trailing dot or a reserved device name. Use the exact casing shown in the file
tree. A rename can change only the case of a name. If a viewer or another
program blocks a rename or deletion, close it and retry; TexLite does not copy
over or recursively delete the live path as a fallback on Windows.

For native Windows x64, put the Windows executables on the `PATH` of the
account that runs TexLite, then restart TexLite if that environment changes.
Use `texlite requirements` to check the tools:

- **TeX Live:** use the [native Windows distribution](https://tug.org/texlive/).
  Install the relevant TeX Live packages for optional TeXcount, ChkTeX, BibTeX,
  Biber and MakeIndex support. SyncTeX also comes from the TeX toolchain.
- **Harper:** use `harper-cli-x86_64-pc-windows-msvc.zip` from the
  [Harper releases](https://github.com/Automattic/harper/releases).
  TexLite needs `harper-cli.exe`, not the Harper desktop app or language server.
- **PDF fonts:** use a [Windows Poppler build](https://github.com/oschwartz10612/poppler-windows/releases)
  and add the directory containing `pdffonts.exe` to `PATH`. Keep its
  accompanying DLLs in place. This is an optional host tool, not an npm package.
- **Diagram export and Git:** use a native Chromium, Chrome, or Edge
  executable for diagram PDF export, and [Git for Windows](https://gitforwindows.org/)
  for Git/GitHub backup. These tools do not require WSL.
- **Agent terminals:** install the native CLI, not just the vendor's desktop
  app. Claude Code can use PowerShell; if you configure a custom Git Bash path
  on the TexLite host, TexLite forwards `CLAUDE_CODE_GIT_BASH_PATH`.
  Agent terminals also need the optional npm module `node-pty`.

The npm package and Agent PTY are exercised on the Windows CI runner. CI also
runs the native Harper CLI and exports a diagram PDF for inspection with
Poppler. Real TeX compilation and authenticated Agent sessions are separate
deployment checks.

Check a host before initialization:

~~~bash
texlite requirements

# Equivalent individual checks:
node --version
npm --version
latexmk --version
xelatex --version
# Optional tools:
git --version
texcount -version
harper-cli --version
harper-ls --version
~~~

`texlite init`, `texlite start`, and `texlite serve` require Node.js,
`latexmk`, and every engine in `latex.allowedEngines`. The project engine
selector uses that exact list. By default it includes `pdflatex`, `xelatex`,
and `lualatex`. If only XeLaTeX is installed, set `latex.allowedEngines`
to `["xelatex"]`. The configured `latex.defaultEngine` (normally `xelatex`)
must appear in the list. If an existing project uses an engine removed from
the list, select a different engine in the project settings before compiling.

`texlite requirements` can be run before initialization: it checks commands
on `PATH` without reading a configuration file or any TexLite data. It
requires Node.js, `latexmk`, and at least one supported LaTeX engine. It
does not verify the engine list in your configuration.
`texlite doctor` presents the configured deployment checks and optional host
tools in a table with their requirement level, installation state, and
detected version. Missing optional tools never stop the editor:
Git enables local commits and optional GitHub backup, TeXcount enables document statistics, and
`harper-cli` enables spelling and grammar diagnostics. `harper-ls` is shown
for host diagnosis and external editor integrations; TexLite itself invokes
`harper-cli`.

Project owners can use **Git backup → Initialize Git** to commit and browse
history without a GitHub token. Creating a GitHub repository from the same
panel also initializes local Git if needed. Either path adds a starter LaTeX
`.gitignore` only if the project has none. It ignores common build files while
keeping source assets such as PDF figures eligible for backup. A GitHub token
is only needed for creating the remote repository and pushing to it.
When committing, you can optionally add an annotated Git tag (for example,
`v1.0.0`). Push uses `--follow-tags` to send missing annotated tags that are
reachable from the backup branch along with its commits.

Both commands report the optional browser for draw.io PDF export. The
`requirements` command searches `PATH` and standard install locations;
`doctor` honors `drawio.browserPath` when configured. Neither command launches
the browser. Initialization and startup do not check for a browser.

PDF font inspection is optional. Install Poppler's `pdffonts` command on the
server and make it available on `PATH` to use **Compile output → Fonts** or
**PDF file menu → Inspect fonts** in the file tree.
TexLite runs it on demand, against the selected PDF run or a source PDF copy;
missing tools do not prevent startup or compilation. Type 3 and non-embedded
fonts are highlighted for review, not automatically repaired.

Generating a difference PDF from two named snapshots is optional. Install
`latexdiff` on the host and make it available on `PATH`; the default underline
style also needs the LaTeX `ulem` package. The **Project snapshots → Generate
diff PDF** action compares the source retained in the two snapshots and
uses the newer snapshot's engine. Images missing from the newer snapshot are
filled in from the current project; those images may differ from the historical
versions. Track important figures before creating a snapshot to preserve them.
The comparison marks source edits, not changes inside binary images, and does
not replace the project's normal compile output.

**Git backup → History → Generate diff PDF** uses two Git tags on
different commits. The order is based on commit time, regardless of which
tag is selected first or when it was created. Both paths generate PDFs in a
temporary directory without replacing the project source or the normal compile
output. Git comparison reads only the files committed to the selected tags:
the newer tag wins for matching paths, and older-only figures can be used for marked deletions. The
currently configured engine is used; the main document is selected from each
tag, favoring the configured path when present. Git does not store TexLite's
project settings. Submodules and symbolic links are not materialized.

Both comparison drawers offer the same `latexdiff` markup settings: `UNDERLINE`
(default), `CFONT`, `FONTSTRIKE`, and `BOLD`. `BOLD` highlights additions and
hides deletions. **Advanced options** controls figure markup (`new-only`, `both`,
or `none`; `Automatic` leaves the choice to `latexdiff`) and equation granularity
(`coarse` by default, `whole`, `fine`, or `off`). Figure markup tracks changes to
LaTeX figure commands, not changes inside image files.
Downloads from both comparisons are named
`<project-name>-latexdiff-<UTC-timestamp>.pdf`.

### draw.io diagrams

Use **Files → ⋯ → draw.io diagram**, then open the `.drawio` file to edit
it in the editor pane with an embedded diagrams.net editor. The editor is not
bundled with TexLite. By default, the browser loads `https://embed.diagrams.net/`.
To use a trusted self-hosted editor, set `drawio.editorUrl` in `texlite.config.json`
and restart TexLite. For example:

```json
{ "drawio": { "editorUrl": "https://drawio.example.com/" } }
```

Use the final browser-accessible editor URL, including any deployment subpath,
without credentials, query parameters or fragments. It must use a different
origin from TexLite and HTTPS if TexLite uses HTTPS. If the editor's proxy
restricts iframe embedding, allow the TexLite origin. TexLite uses this URL for
editing and selection export; there is no fallback to the public embed server
if the configured editor is unavailable.

The editor can take longer to open the first time while the browser downloads
its assets. TexLite shows the loading, initialization and diagram-open stages
and offers a retry if the editor is not ready within 30 seconds.

Diagram data is passed directly to the iframe, not placed in its URL. Diagram
files larger than 4 MiB are not opened in the editor. Edits are saved automatically;
if a draft exceeds the limit, reduce its size before saving or exporting.
Unsaved changes require confirmation before leaving the diagram. Each file allows one editing browser tab at a time, even
for the same account. Other tabs are read-only and can use **Try editing** once
the owner closes the diagram. Different diagram files are independent.

Closing, switching files or leaving the page releases ownership. The server
sends WebSocket pings every 20 seconds; the browser's native pong renews a
60-second lease without
depending on background-tab JavaScript timers. Disconnects, revoked access,
project restore/deletion, and server shutdown release the lock. A restart never
restores locks, and old connection tokens cannot save or export. On connection
loss, the editor freezes but retains its local draft. Reacquiring a lock does
not bypass the source-version check: external host edits can still cause a save
conflict. Locked diagrams and their PDFs cannot be moved, deleted or replaced
through generic file operations until the editing tab is closed.

Diagrams use explicit saves, not Yjs real-time text editing, and are excluded
from global text search/replace. Project snapshots track diagrams by default
and can restore them, but do not show XML text diffs for them.

**Export PDF** saves the current diagram page beside the source file by default.
The attached export options switch between **Current page** and **Selected
content**, with **Content margin** from 0 to 100 px (default 0 for a tight bounding box). The menu checks
the current selection on opening and disables **Selected content** when empty.
Settings take effect immediately, remain when the menu is closed/reopened, and
never initiate an export; use the main **Export PDF** button to run it.
Output is always cropped
to content, not the drawing's paper size. Empty selections are rejected rather
than exporting the whole page. The full `.drawio` document is saved regardless
of export scope; selection export never replaces it with a subset. Existing PDFs
are replaced only after confirmation. It uses a host-installed Chromium,
Chrome or Edge, in that order; Firefox and Safari are not export backends.
If no browser is found, clicking **Export PDF** prompts you to install one on
the server. Diagram editing, startup and compilation are unaffected.
Set optional `drawio.browserPath` in `texlite.config.json` to an explicit browser
executable (relative paths resolve from that configuration file). No browser is
automatically downloaded. In Docker the browser and fonts must be installed
inside the container. Chromium's sandbox stays enabled.

Export runs with an isolated temporary browser profile, scripts disabled and
network/file requests blocked. Images and custom fonts must be embedded in the
SVG. Use fonts installed on the host for consistent output. New shapes default
to plain text labels. This reduces formatting differences but does not guarantee
font embedding or the absence of Type 3 fonts; inspect the resulting document in
**Compile output → Fonts** when needed. Exports are limited to two simultaneous
jobs per instance and 30 seconds per job, and are cancelled when the request
ends or the server shuts down.

Formatting does not require a host binary. The browser uses bundled `tex-fmt`
WASM for `.tex`, `.cls`, and `.sty`, and browser-side `bibtex-tidy` for `.bib`.

### Optional writing checks

TexLite does not bundle Harper. To enable its spelling and grammar diagnostics,
install a Harper distribution that provides `harper-cli` (the same host package
normally also provides `harper-ls`) and make it available on the TexLite service
`PATH`:

~~~bash
harper-cli --version
~~~

TexLite uses Harper by default when it detects the CLI; otherwise it uses the
browser's built-in spellchecker. Users can override the choice under
**Settings → Editor → Writing checks**. If the command becomes unavailable,
TexLite temporarily uses the browser checker instead. Browser checking does not
provide Harper's grammar diagnostics or in-editor replacement suggestions.

## Install and initialize

### Global npm installation

The published package provides the `texlite` executable. Configuration and
project data are outside the global npm installation:

~~~bash
npm install --global texlite
texlite init
texlite start
texlite status
~~~

Open <http://127.0.0.1:3000>. `init` creates the configuration if absent,
validates the environment, initializes storage, and creates the first
administrator. The server will not start without an active administrator.

The normal lifecycle commands can be run from any directory:

~~~bash
texlite stop
texlite restart
texlite logs
~~~

For a clean upgrade, restart after npm has installed the new version:

~~~bash
npm update --global texlite
texlite restart
~~~

Direct upgrades are supported from TexLite 0.2.0 onward. Back up the data
directory before upgrading; database migrations run automatically at startup.
Compilation output layouts from before 0.2.0 are no longer read. If an old
project has no PDF preview after upgrading, compile it again. This change does
not remove source files, comments, or project snapshots.

Migration 37 marks existing comment positions for verification. On first
access, TexLite checks the quoted text and surrounding context against both
disk and editor line endings. If the position is ambiguous, the discussion
remains available as a detached comment and its suggestion cannot be applied.
To roll back to a release that predates migration 37, restore the matching
pre-upgrade data backup. Older releases reject newer database schemas.

Uninstalling the package does not remove configuration or data:

~~~bash
npm uninstall --global texlite
~~~

### Update reminders

TexLite checks the official npm registry's `latest` release in the background
once every 24 hours. Only administrators see a dismissible reminder on the
dashboard, with instructions for npm or Docker. Closing it hides that release
for that administrator, across browsers and restarts, until a newer version is
published. Checks time out after five seconds; offline failures keep the cached
result and retry after one hour. No project data or credentials are sent.

Set `"updates": { "enabled": false }` in `texlite.config.json` and restart to
disable both outbound checks and reminders. Existing configurations enable the
feature by default without requiring a new entry.

For Docker, first stop the service and back up its host configuration and data
directories together. If your deployment still uses `deployment.json`, follow
the [migration guide](https://github.com/SWUFE-DB-Group/TexLite-Docker#migrate-from-deploymentjson)
before starting the new Compose configuration. Otherwise, run these commands
from the TexLite-Docker checkout:

~~~bash
git pull --ff-only
docker compose pull
docker compose up -d
~~~

The first command updates the Compose configuration. If `TEXLITE_IMAGE` pins
a version in `.env`, update it before pulling. Compose recreates the container
as needed and keeps the host directories mounted. Check
`docker compose logs -f texlite` after startup. Docker images may be published
after the npm release; the reminder reports the npm version, not a verified
Docker image version.

### Source installation

~~~bash
npm ci
cp texlite.config.example.json texlite.config.json
export TEXLITE_CONFIG="$PWD/texlite.config.json"
# Edit texlite.config.json if needed.
npm run init
npm run build
npm start
~~~

For non-interactive initialization, supply these environment variables only to
the initialization command:

~~~bash
TEXLITE_INIT_USERNAME=admin \
TEXLITE_INIT_DISPLAY_NAME=Administrator \
TEXLITE_INIT_PASSWORD='use-a-password-of-at-least-8-characters' \
npm run init
~~~

New usernames can contain only ASCII letters and digits, periods, underscores,
and hyphens, and cannot end in a period. Display names can still use Unicode.
Existing usernames can still sign in; the mention picker inserts an explicit
`@{name.}` for existing usernames that end in a period.

Avoid putting a password into shell history on a shared host.

## Command reference

| Command | Purpose |
| --- | --- |
| `texlite init` | Create configuration and the initial administrator. |
| `texlite serve` | Run in the foreground; suitable for debugging, Docker, or systemd. |
| `texlite start` / `stop` / `restart` | Manage the bundled-PM2 service. |
| `texlite status` | Show a colored, systemctl-style status view; add `--json` for scripts. |
| `texlite logs` | Stream PM2-managed logs. |
| `texlite requirements` | Check host tools without loading TexLite configuration or data. |
| `texlite doctor` | Show configuration/application checks and a table of required and optional host software. Add `--json` for scripts. |
| `texlite clean` | Clean disposable files and caches for a stopped TexLite instance. Use `--dry-run` to preview or `--json` for counts and issues. |
| `texlite config` | Print effective configuration and paths without changing them. |

### Cleaning unused files

Use `texlite clean --dry-run` to estimate what can be removed. Stop the server
with your normal service manager, then run `texlite clean` (with the same
`--config` if you use one). The command refuses to delete anything while
another TexLite process owns the data directory. It does not stop or restart
the service for you.

Cleaning is limited to this instance's data directory: temporary downloads,
upload staging files, template download caches, incremental LaTeX caches, and
unpublished compiler run directories. The latest published PDF and its run
(including SyncTeX, artifacts and submission inputs) are kept. Project files,
the database, logs, snapshots, recovery backups, agent data and host-wide
temporary directories are not touched. Cleared caches are rebuilt or fetched
again when needed.

The command reports file and directory counts and the total size of the files
removed. It prints `Nothing to clean.` when no candidates exist, and reports
skipped paths if it cannot safely finish. `--json` gives the same counts
without interactive progress output.

### Managed service

`start`, `stop`, `restart`, `status`, and `logs` use the PM2 runtime bundled
with the global npm package—no separate global PM2 install is necessary.
Managed startup waits for the HTTP health endpoint, and `restart` recreates the
managed process so it uses paths from the newly installed npm version.

Managed logs are stored under the configured `storage.dataDir`, in
`logs/stdout.log` and `logs/stderr.log`. TexLite checks at startup and every
minute, rotating files at 10 MiB and retaining three uncompressed backups per
stream (`.1` is newest). No PM2 module or host logrotate configuration is needed.
Rotation uses asynchronous copy/truncate; a small number of concurrent log
messages may be lost, and the size can exceed the threshold between checks.
Checks run inside the server, so they do not run while it is stopped or unable
to start. Foreground `serve` output is still managed by its caller.

After upgrading, run `texlite restart` to switch an existing PM2 process to
these fixed paths. Already-running `texlite start` is a no-op. Old numbered
logs in `~/.pm2/logs` and PM2's own daemon log are not deleted or rotated by
TexLite; other PM2 applications are unaffected.

`texlite status` reports the running server version from its health check.
If an older server does not report a version, it shows `unknown` and lists the
installed CLI version separately.

Before rolling back, let connected users finish and save, then stop the managed
instance cleanly and back up its data directory. Older releases cannot recover
unsaved drafts from the newer on-disk collaboration state format; they reopen
the saved project files instead.

For a source checkout, `ecosystem.config.cjs` and the `npm run pm2:*` scripts
remain available. Run exactly one forked instance: cluster mode and multiple
TexLite processes sharing one data directory are unsupported because
collaboration state, the compile queue, SQLite, and project files are local to
one process.

## Configuration

`texlite init` writes a minimal configuration, not a copy of all defaults.
Accepting the default site name and leaving optional inputs empty can produce
`{}`. Custom site/contact inputs and explicitly supplied initialization
overrides (`TEXLITE_HOST`, `TEXLITE_PORT`, `TEXLITE_BASE_PATH`, and
`TEXLITE_DATA_DIR`) are saved; other environment variables remain runtime
overrides. Omitted options use the current defaults, including after upgrades.
Use `texlite config` to inspect effective values and the example JSON as a
reference when adding overrides. Existing configuration files are left intact;
to adopt a new default, remove the corresponding explicit setting yourself.

### Where configuration and data live

Configuration path precedence:

1. `--config PATH` passed to `texlite`;
2. `TEXLITE_CONFIG`;
3. `$XDG_CONFIG_HOME/texlite/texlite.config.json`;
4. `~/.config/texlite/texlite.config.json`.

Relative paths are resolved from the configuration file. The default data
directory is `$XDG_DATA_HOME/texlite`, or `~/.local/share/texlite` when
`XDG_DATA_HOME` is unset. Set `storage.dataDir` or `TEXLITE_DATA_DIR` to move
it. The data directory contains the SQLite database, project sources, compiled
output, history objects, and encryption keys for GitHub tokens and read-only links.

Use [texlite.config.example.json](texlite.config.example.json) as a complete
starting point. It omits `storage.dataDir`, so copied configurations retain the
XDG data-directory default. A source checkout may set `.texlite` explicitly in
its ignored local configuration when repository-local development data is
preferred.

### Important settings and effective defaults

| Setting | Default | Notes |
| --- | --- | --- |
| `siteName` | `TexLite` | Site title. |
| `adminEmail` | empty | Optional administrator contact address. |
| `tikzGallery.enabled` / `tikzGallery.path` | `false` / `addon/texlite-tikz` | Optional figure gallery. A relative path is resolved from the configuration file. |
| `drawio.editorUrl` | `https://embed.diagrams.net/` | Browser-accessible URL for a trusted draw.io editor on a separate origin. |
| `drawio.browserPath` | automatic detection | Optional Chromium-family executable for diagram PDF export. Relative paths resolve from the configuration file. |
| `server.host` / `server.port` | `127.0.0.1` / `3000` | Use `0.0.0.0` to serve a trusted local network; keep localhost behind a tunnel or reverse proxy. |
| `server.basePath` | `/` | Public URL mount point, such as `/texlite` or `/tools/texlite`. |
| `storage.dataDir` | XDG data directory | Stores all persistent project data. |
| `clientDir` | Installed package's `dist/client` | Normally changed only for development or a custom deployment. |
| `sessionDays` | `14` | Login-session lifetime. |
| `uploads.maxFileSizeMB` | `50` MB | Limit for uploads, ZIP entries, and attachments. |
| `pdf.loadingStrategy` / `pdf.rangeThresholdMB` | `auto` / `2` MB | Uses full transfer through the threshold and allows PDF.js byte-range requests above it. Explicitly configured thresholds are preserved. |
| `history.maxVersions` / `history.maxStorageMB` | `0` (unlimited) / `128` MiB | Per-project ordinary-version count (`0` = unlimited) and soft limit for deduplicated files plus snapshot metadata. Over the storage limit, older history is first thinned to one version per hour after a day and one per day after a week (named, restore and checkpoint snapshots are kept); only then are the oldest versions removed. Protected snapshots may exceed the limit; shared SQLite overhead is excluded. |
| `editHistory.maxStorageMB` / `editHistory.maxSegments` | `64` MiB / `20000` | Independent per-project payload and segment-count caps for author-attributed selection edits. Retains the newest records within both limits and never consumes snapshot storage. Both settings are optional; existing explicit limits are preserved. |
| `latex.latexmk` | `latexmk` | Host command. |
| `latex.defaultEngine` | `xelatex` | Must appear in the allowed list. |
| `updates.enabled` | `true` | Background release checks and administrator dashboard reminders. Set to `false` for offline deployments. |
| `latex.allowedEngines` | `pdflatex`, `xelatex`, `lualatex` | Engines offered in the editor. All entries must be installed. Engine names in configuration are case-insensitive. |
| `latex.extraArgs` | `[]` | Additional configured compiler arguments. |
| `latex.compileTimeoutSeconds` | `600` | Per-job time limit. |
| `latex.maxCompileJobs` | `10` | Global concurrent LaTeX-process limit. |
| `latex.allowProjectLatexmkrc` | `true` | Allows project owners to opt into an existing project `latexmkrc`; the per-project selection starts off. Edit the file in the project editor. |
| `git.binary` / `git.operationTimeoutSeconds` | `git` / `120` seconds | Used only by optional Git integration. |
| `git.githubApiBaseUrl` | `https://api.github.com` | GitHub REST API endpoint. |

The current environment-variable overrides are:

~~~text
TEXLITE_CONFIG
XDG_CONFIG_HOME                 XDG_DATA_HOME
TEXLITE_SITE_NAME               TEXLITE_ADMIN_EMAIL
TEXLITE_HOST                    TEXLITE_PORT
TEXLITE_BASE_PATH
TEXLITE_DATA_DIR                TEXLITE_CLIENT_DIR
TEXLITE_SESSION_DAYS            TEXLITE_MAX_UPLOAD_SIZE_MB
TEXLITE_PDF_LOADING_STRATEGY    TEXLITE_PDF_RANGE_THRESHOLD_MB
TEXLITE_HISTORY_MAX_VERSIONS    TEXLITE_HISTORY_MAX_STORAGE_MB
TEXLITE_EDIT_HISTORY_MAX_STORAGE_MB   TEXLITE_EDIT_HISTORY_MAX_SEGMENTS
TEXLITE_LATEXMK                 TEXLITE_DEFAULT_ENGINE
TEXLITE_COMPILE_TIMEOUT         TEXLITE_MAX_COMPILE_JOBS
TEXLITE_GIT                     TEXLITE_GIT_TIMEOUT
TEXLITE_GITHUB_API_URL
~~~

Configuration is validated before TexLite opens the database or binds the HTTP
listener. Invalid JSON types, paths, limits, URLs, engine lists, timeout/queue
values, and cross-field combinations stop startup with a setting-specific,
actionable error. Explicit invalid values are never silently replaced with a
default. `texlite init` applies the same validation.

Accepted limits are: port `1–65535`, sessions `1–3650` days, upload size
`1–2048` MB, history count `0–50000` (`0` = unlimited), snapshot history size `16–102400` MB,
edit-history size `4–102400` MB and count `1–100000`, PDF range
threshold `1–2048` MB, compile timeout `1–3600` seconds, compile jobs `1–32`,
and Git timeout `1–3600` seconds.

### Reverse proxy subpath

Set `server.basePath` when TexLite shares one origin with other services:

~~~json
{
  "server": {
    "host": "127.0.0.1",
    "port": 3000,
    "basePath": "/texlite"
  }
}
~~~

The browser URL is then `https://example.com/texlite/`, project links use
`/texlite/project/...`, and API, PDF, asset, and collaboration WebSocket URLs
all use the same prefix. The npm package contains one path-independent frontend
build; changing `basePath` does not require rebuilding TexLite.

The reverse proxy must preserve the prefix when forwarding requests. For
Nginx, omitting a URI from `proxy_pass` keeps `/texlite` intact:

~~~nginx
location = /texlite {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location ^~ /texlite/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
~~~

For Caddy, use a path matcher with `reverse_proxy`; do not use `handle_path`,
because `handle_path` strips the matched prefix:

~~~caddyfile
@texlite path /texlite /texlite/*
handle @texlite {
    reverse_proxy 127.0.0.1:3000
}
~~~

Valid base paths start with `/`, contain URL-safe path segments, and have no
query, fragment, `.` or `..` segment. A trailing slash in configuration is
accepted and normalized. Restart TexLite after changing this setting.

In the editor, Ctrl+S or Cmd+S saves and compiles from LaTeX or bibliography
files and the enabled project `latexmkrc`. Other files are saved without
starting a build. Use **Compile** explicitly after editing a data file that
your document reads through a custom command.

Before every compile TexLite passes `-norc` to `latexmk`. A `.latexmkrc` or
`latexmkrc` found in a ZIP upload, Git checkout, or project file tree is ignored
until the owner enables it in Project Settings. TexLite then passes that file
with `-r`. The setting appears only when an rc file exists; the file is edited
in the project editor, not in settings. For an unconfigured project, a root
`latexmkrc` is preferred over a root `.latexmkrc` when both exist; an existing
selection is preserved. Removing an active rc file disables it. A `latexmkrc`
is executable Perl configuration; it may override the selected engine and
other compiler options, and collaborators who can edit the file can change
subsequent builds. Keep the server-level option off when project editors are
not trusted.

TexLite never runs `tlmgr` or installs TeX packages. Updating the host TeX
distribution changes the environment used by subsequent compiles.

In **Compile outputs → Artifacts → Submission package**, expand the file list to
preview what will be included. Select **Generate ZIP**, then **Download ZIP**.
The package contains the project files used by the selected main document's
last successful build.
It uses the build's retained source snapshot and the TeX and `latexmk` dependency
records. It omits unused project files, external TeX packages, the compiled PDF,
and build outputs; select **Include .bbl** if the venue requires the compiled
bibliography. Changing this option clears the prepared ZIP. Recompile to
include newer edits or to enable the feature for an older build. Review the ZIP
against the venue's requirements before submitting.

## Development and verification

Run the API/server watcher and Vite in separate terminals. The development
launcher uses `.texlite-dev/` for its configuration and data and port `3009`
for the backend, separate from the default deployed instance:

~~~bash
npm run dev:init   # once: create the development config and administrator
npm run dev        # API/server: http://127.0.0.1:3009
npm run dev:web   # Vite UI:    http://127.0.0.1:5173
~~~

To test a configured `server.basePath`, edit `.texlite-dev/texlite.config.json`
and restart both terminals. Vite reads this development configuration, serves
the matching prefix, and proxies the API, collaboration WebSockets, and MCP
to the same development server:

~~~bash
npm run dev       # API/server, for example http://127.0.0.1:3009/texlite/
npm run dev:web   # Vite UI, for example http://127.0.0.1:5173/texlite/
~~~

See [Testing TexLite locally](NPM_TESTING.md) for source checks, isolated
browser testing, native TeX Live checks, and testing the installed npm artifact
without using the deployed service's configuration or data.

## Account integrations

Open **Avatar → Integrations** to manage your GitHub token and Git commit
identity, comment notifications, or MCP tokens. A project's Git backup panel
also links directly to the GitHub settings in a separate tab.

### Discord and Feishu comment notifications

Open **Avatar → Integrations → Notifications** and select **Discord** or **Feishu**. Each
destination has separate connection and subscription settings.

For Discord, use a text channel. In **Edit Channel → Integrations → Webhooks**
(requires permission to manage webhooks), create a webhook and copy its URL.
See the [Discord webhook setup guide](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks).

In a Feishu test group, open **Settings → Group bots → Add bot → Custom bot**.
Copy its webhook URL. Under security settings, enable signature verification
and copy the signing secret; if the bot checks a message keyword, use
`TexLite`. Keep the webhook and signing secret private.

In the matching TexLite tab, enter the webhook and any Feishu signing secret,
save, and choose **Send test message**. Tests use the saved connection even
when all projects are muted. Save connection changes before testing again.
Each user can send one test every **5 seconds per channel**. The server needs
outbound HTTPS access to `discord.com` or `open.feishu.cn`. No inbound callback
or public TexLite address is needed.

If another tab changes the saved settings, TexLite blocks the stale tab from
saving, testing or removing that connection. The draft stays visible. Note any
edits you want to keep before selecting **Discard edits and load latest settings**.

Choose **Off**, **Only @mentions me** or **All comments** for each active project.
Archiving a project stops its notifications.

- **Reset to default** sets all active projects and the default for new projects
  to **Only @mentions me**. **Mute all** sets both to **Off**.
- Search appears when you have more than **8 active projects**. Both bulk
  actions still apply to every active project, including those hidden by search.
- Each user can customize up to **250 active projects per channel**. Only levels
  that differ from the channel default count. Usage appears at **225 of 250**.
  To free a slot, change one project's level back to the channel default.
  Projects using the default can still receive notifications at the limit.

Replies that explicitly mention you notify whenever a project is set to **Only
@mentions me** or **All comments**; enable **Include replies** to receive other
replies on projects set to **All comments**. TexLite skips your own activity and
sends just one mention notification when a comment both mentions you and matches
**All comments**. An edit only notifies newly added mentions. Agent review
drafts are private until published.

Messages go to the configured channel or group, not to a private chat. Use a
destination appropriate for the projects you follow: its members can see the
project name, author, and first 50 characters of the comment or reply. TexLite
does not send the selected source passage. Existing Feishu connections keep
their previous message format until you save the settings in the new dialog.

## MCP access for external agents

MCP is off by default. Administrators can enable it under **Coding Agent CLI**.
Only the owner can list or delete tokens under **Avatar → Integrations → MCP
tokens**. Each account can have up to **25 unexpired, unrevoked tokens**.
See the [MCP configuration guide](MCP.md#setup) for usage indicators,
connection settings, permissions, and tools.

When enabled, MCP is reachable on the same site as the Web interface. For
remote access, serve the site over HTTPS and have the reverse proxy forward the
MCP path, the `/mcp/downloads/pdf` route, and the `Authorization` header. The
[Nginx and Caddy examples](#reverse-proxy-subpath) forward the existing prefix,
including MCP. Remove any earlier explicit proxy block for this path if you
want remote clients to connect.

## External agent terminals

No agents are allowed by default. Administrators open **Coding Agent CLI** from the
dashboard to select allowed agents and refresh executable detection. The MCP
service switch on this page does not enable or disable the host CLIs.
Deselecting an agent stops its active executions while
preserving task context and cleanup access; other allowed agents are unaffected.
Supported launch commands are `codex`, `opencode`, `claude`, and
`agy` (Antigravity) on the TexLite service account's
`PATH`. Detection reports installation/version, not
authentication or provider quota. A PM2/systemd service may have a different
`PATH` from an interactive login shell.

The management screen is a normal page. Administrators can filter all projects'
tasks by project, user, agent, execution state, or failed cleanup,
with 50 entries per page. They can end/delete individual or selected tasks;
administrative access does not grant access to other users' terminal streams or
private project files. Other users get a personal task list from **Agent tasks**.

Users with project write access can open **Terminal** in the workspace toolbar.
Select an allowed installed agent and click **Start task** to create and launch
it in one action. The task name is optional; an omitted name receives six random
characters from uppercase/lowercase ASCII letters, digits and `-`. If launch
fails, the same task stays selected for retry.
Multiple tasks may use the same agent in the same project. A shared information
hint in the terminal heading asks users not to create new sessions inside agents,
for example with `/new` or `/clear`: commands that start a new conversation with
an empty context can bypass the task's registered session binding.
Native renaming does not change a session ID, but its title is independent of
the TexLite task name.
The resizable terminal sits below the editor. Browser tabs attach to the same running task; one tab
controls input, and another can take control. Hiding the panel, leaving a project,
disconnecting a browser, or archiving a project does not stop executions.
Agent tasks have no archive state: end an execution to free its process, or
delete a task to remove its saved conversation.

Use the terminal heading's maximize/restore button to fill the editor column's
height and return to the previous split. Dragging the separator can also collapse
the source editor. Maximizing keeps the editor and terminal mounted; it does not
restart the task or clear terminal output. Closing and reopening returns to a
split view.

Agents execute directly in the project's source directory. Only one task may
execute per project, across all users and agents (including different tasks of
the same user). Other projects are independent. An execution retains the claim
through startup, termination, and final file synchronization. Hiding a terminal or archiving a project
does not release it. Stop the active task before starting another one.
This is a source-consistency and attribution rule, not a CLI limitation or a
provider quota control. Waiting for input still counts as an active execution;
the terminal shows a reminder to use **End execution** when finished. Hiding the
terminal is deliberately separate and keeps the task running.

Pending collaboration edits are saved before launch. While the CLI runs, file
changes are synchronized into Yjs, comment anchors, edit history and snapshots,
attributed to the task owner. Autosave checks for external edits before writing;
non-overlapping human and agent changes are merged. Conflicting agent versions
are saved under `.texlite-agent-conflicts/<task-id>/` in the project, the human
draft is preserved, and execution ends with a warning. Review those files manually.
Source-tree replacement (Git checkout/restore, snapshot restore or project
deletion) ends execution and synchronizes its last writes first.

Task-specific CLI state stays under `dataDir/agent-tasks/<task-id>/state/`.
`TEXLITE_PROJECT_CONTEXT` names a JSON file containing the source directory,
configured main file, output directory, last compile result and, when the TikZ
gallery add-on is enabled and ships one, the path of its `TIKZ.md` guide.
`TEXLITE_COMPILE_LOG` names its log file; it is refreshed after compilation through
TexLite. Ask the agent to read these paths when diagnosing a compile failure.
There is no separate source copy or review/apply step.

Before an agent starts, TexLite copies its fixed English `AGENTS.md` template
into the project source root if the file is missing. It defines the agent as a
LaTeX and academic-writing assistant for this manuscript: writing, references,
typesetting, compilation diagnostics and directly related supporting scripts
are in scope; unrelated tasks and host administration should be refused before
using tools. It also covers research integrity, live collaboration, the
source/output layout and how to find compilation logs and results.
Existing instructions (even an empty file) are never overwritten. Edit the
project's copy normally to customize it; upgrades do not rewrite that file.
To adopt an updated template in an existing project, review and merge the new
guidance into its `AGENTS.md`, preserving project-specific conventions, then
start a new conversation. Running or resumed conversations are not guaranteed
to reload updated instructions.

TexLite keeps the CLIs' native project-instruction loading and does not create
a separate `CLAUDE.md` or change their settings. See the official instructions
for [Codex](https://developers.openai.com/codex/guides/agents-md/),
[OpenCode](https://opencode.ai/docs/rules/),
[Claude Code](https://code.claude.com/docs/en/memory#agents-md), and
[Antigravity](https://antigravity.google/docs/rules-workflows).
Claude Code's native `AGENTS.md` support requires a supported version and enabled
project-instruction loading; a project `CLAUDE.md` can take precedence depending
on the user's CLI settings. These instructions guide model behavior, not enforce
an OS sandbox or guarantee refusal. The trusted-user deployment model is unchanged.

**End execution** releases processes while preserving task files/context.
**Delete task** ends execution, cleans its native conversation/state and removes
only task-owned state, never project files. A failed cleanup stays visible
for retry. Apart from the per-project writer claim, there are no execution-count limits, idle expiry, task timeouts, token
budgets, or billing controls. A server restart interrupts executions; it does not
automatically restart them. Exact-context continuation depends on the adapter
being able to identify a saved native session. Starting a CLI without sending a
message may leave no conversation to resume. If the adapter confirms that its
task context has no conversation and no session ID has been saved, the same task can be
started again. Failed or ambiguous checks require a retry, not an automatic
new conversation. Once a native session ID is saved, later launches resume that
exact conversation; a failure never resets its state. Use **+** for a separate
conversation instead.

Executions started by current versions keep an `execution.json` recovery lease
under their task directory. After an abnormal shutdown, TexLite verifies the
launcher's execution marker and OS creation identity and reaps the old process
tree before permitting another task in that project. It never kills a process
solely because a saved PID matches. The task and native conversation remain
available for explicit continuation; source files left on disk are preserved
and included in project snapshots.

If stopping cannot confirm that the owned process tree is gone, or a failed
launch leaves a recovery lease, its task remains visible as
stopping with an error, and the project stays reserved. Owners or
administrators can retry **End execution**. If instructed, stop the task's
processes on the host first, then retry; do not delete its recovery file to
bypass the reservation. Deletion and source-tree replacement also require
successful recovery. This does not manage host sessions started outside TexLite
or deliberately detached processes. Stop active tasks before upgrading from a
version that did not write recovery leases; those older processes cannot be
identified retrospectively.

| Agent | Native state and continuation | Cleanup |
| --- | --- | --- |
| Codex | Task-specific `CODEX_HOME`; resume an identified transcript UUID. Use `--no-daemon` when advertised by the installed CLI. | Prefer detected native `delete --force`; remove the task-owned state directory afterward. |
| OpenCode | New V2 tasks share the host database, sign-ins and native history. Bind a separate session ID per task and use `--standalone` to own the execution process tree. Existing private conversations keep their original state. | Delete only the task's registered native session, verify deletion, then remove its task directory. Never remove the shared database or host credentials. |
| Claude Code | Share the service account's native configuration, credentials and initialization state; start with a task UUID and resume that exact ID. | Remove only the registered session's transcripts and session-scoped files; keep host settings and unrelated conversations. |

When resuming Codex, TexLite replaces the task's existing file-backed ChatGPT
login only if the service account's `auth.json` belongs to the same user and
workspace and has a newer `last_refresh`. File modification times are ignored.
This does not change the task's conversation or the host's credentials.

Task deletion records native-cleanup completion in the database before removing
the task's local files. If local removal fails or the service restarts, retrying
deletion finishes that step without needing a removed session binding or an
installed CLI. Failed native cleanup keeps its ownership information for retry.
If OpenCode used shared storage but its binding is missing, restore that binding
before retrying deletion. TexLite will not infer ownership from the current CLI
configuration or delete an unverified host session.
If an OpenCode task's project directory has been deleted, management commands
use its task-state directory while still targeting only its registered database
and session ID; the deleted project is not recreated.

Codex, OpenCode and Claude inherit the TexLite service account's `XDG_CACHE_HOME`. If unset,
the CLI uses its own default cache location. This lets model catalogs and
downloaded dependencies be reused without merging task conversations. It does
not share the mixed state/cache files inside task-specific native homes.
Different projects and native terminals may use the cache concurrently; clearing
or updating shared caches can affect all of them. Task deletion never clears the
host cache. Existing per-task cache directories are left untouched on startup
and are removed with their task on deletion. No new cache configuration is needed.

OpenCode 2 resolves the host database using `opencode debug paths db`, including
custom `OPENCODE_DB` settings. Its path and a task-specific session ID are recorded
in `agent-tasks/<task-id>/state/opencode-session.json`; no database migration or
credential copying is needed. An older task with an empty private database moves
to this layout on its next start. An existing private conversation is kept in
place to avoid losing history; use `/connect` there if needed, or create a new
task to use shared host authentication. TexLite's task pages/API show and manage
only its own registered tasks. OpenCode's native history picker inside the
terminal can also show host conversations; those are not imported into TexLite.

Claude tasks directly reuse the service account's configuration and sign-in,
including model settings, plugins and completed onboarding. Without a custom
`CLAUDE_CONFIG_DIR`, TexLite leaves that variable unset so Claude still finds its
native `~/.claude.json`; an explicitly configured directory is reused as-is.
The configuration location and task UUID are registered in
`agent-tasks/<task-id>/state/claude-session.json` before launching, so later
environment changes cannot redirect a saved conversation or its cleanup.
TexLite never imports the host's other conversations into its task list.
Deletion does not rewrite shared prompt history, settings, plugins or global
caches, and never uses project-wide `claude purge`.
Old isolated Claude tasks are not migrated; remove them before upgrading and
create new tasks to use the shared configuration.

Claude starts and resumes also inherit the current TexLite process's exported
gateway credentials and models (`ANTHROPIC_*`), supported Claude model/context
settings, cloud-provider authentication (AWS, Azure and Google), request timeout,
proxy and certificate settings. Only configuration variables are forwarded;
another Claude session's identity, nested-session markers and transcript controls
are not. Credentials are not saved in TexLite's session binding.
Each TexLite instance uses its own process environment, regardless of its port;
it never reads another instance's environment or sources shell startup files.
Export variables **before** starting TexLite. After changing a shell profile,
restart the relevant instance from a shell with those variables loaded
(`texlite restart --config /path/to/texlite.config.json`, or restart `npm run dev`
for development); refreshing the browser or restarting only the agent cannot
update its parent service's environment. Alternatively, put persistent Claude
variables in the host's `~/.claude/settings.json` under `env`, as described in
the [Claude environment-variable reference](https://code.claude.com/docs/en/env-vars).

Antigravity support is for the native Linux, macOS, and Windows `agy` CLI (tested on Linux with 1.5.11).
Sign in to Antigravity on the host as the operating-system user that runs
TexLite. AGY can reuse that user's
[Google OAuth login](https://antigravity.google/docs/install?tab=cli#local-silent-keyring-sign-in)
when the TexLite service can access the same system keyring. A different
service user, headless environment, or container may not have that access.
No API key or TexLite authentication setting is needed. TexLite does not
copy OAuth tokens. Tasks seed missing preferences from just these files in the
service user's `~/.gemini/antigravity-cli/`: `settings.json`, `keybindings.json`,
`cache/nux_state.json`, and `cache/onboarding.json` only if onboarding is
already complete on the host. Task-local changes are never overwritten.
Explicitly trusted paths in the host's settings are inherited; other paths
still prompt, and trust granted inside a task is preserved there. Signing out
inside AGY can affect the shared host login.

The project source remains the working directory, but each AGY task has a private
home directory (`HOME` and XDG directories on Linux/macOS, plus `USERPROFILE` and
`TEMP`/`TMP` on Windows) under `agent-tasks/<task-id>/state/agy-home`.
Resume targets the original conversation by ID; ending execution keeps its
history. Deleting a stopped task removes that whole private store, including
any local forks, without touching host sessions. When AGY provides a supported
noninteractive delete-by-ID operation, replace this isolation strategy for new
tasks once exact ownership and cleanup can be verified. Keep existing isolated
tasks in their original stores until deleted; do not edit AGY's shared databases.

On the first start, Codex and legacy isolated OpenCode tasks copy selected host credential/configuration
files if available; they do not copy host conversation history. Credentials
subsequently refreshed within a task are preserved. Keychain/credential formats
vary by CLI version, so an individual task may require login. Provider environment
variables supported by the adapters are passed through. CLI authentication stays
in the native terminal; TexLite does not provide an account or model. Agents may
use the same server account quota and send project contents to their providers.

Agent terminals are not OS sandboxes. Enable these terminals only for trusted writers
who may use server-side tools with the TexLite service account's permissions.
In Docker, install commands and configure credentials **inside the container**;
host executables are not automatically available there.

`node-pty` is an optional production dependency. If its native module cannot be
installed or loaded, ordinary TexLite operation remains available and the tool
page reports terminal support unavailable. Reinstall optional dependencies for
the server's Node/platform and restart before retrying. The browser's terminal
renderer is bundled and loaded only when a terminal is opened. Linux PTY I/O and
termination are covered by a local, deterministic test agent without any model
calls; platform/native-agent login behavior should also be checked when deploying.

### Ask an agent about a comment

Project editors can ask for a one-off opinion from the sparkles button on a
comment. TexLite selects the comment by project and thread ID and passes the
file path, original quote, verified current source excerpt and recent replies
to the selected CLI. If the anchor has been lost, it does not guess a new
location. The opinion follows the language of the target comment, not the
manuscript or replies. If the comment's language is unclear, the opinion uses
the interface language. The opinion is shown only in the requesting browser
view. TexLite does not post a reply, open a terminal, or issue an MCP token.

This uses Codex, Claude Code, OpenCode, or Antigravity's non-interactive mode
in a temporary working directory, subject to the Coding Agent CLI allowlist.
It does not require node-pty. The CLI must already be authenticated and support
its batch flags; choose a different enabled CLI if a host installation is
incompatible. The provider receives the supplied comment and source context.
Cancellation or leaving the project ends the request; requests time out after
two minutes. For follow-up conversations, use a regular terminal and configure
MCP explicitly if needed.

### Suggest source comments with an agent

Open **Agent review** in the project comments panel. Project editors can
choose the current source file, a LaTeX heading and its nested headings in that
file, or the project’s LaTeX sources. Choose a comment language or leave it at
the default: your last choice in this browser, or the TexLite interface language
if you have not chosen one. This affects the comment text, not the source
quotes. Optional focus areas and instructions guide the review. TexLite sends
bounded excerpts to the selected CLI; it
reports partial coverage when a scope does not fit. Section reviews do not
follow included files. A complete `abstract` environment in the current file
appears first in the section picker and can be reviewed on its own. Choose
project review or open an included file to review its contents.

Each suggestion shows the exact passage and a proposed comment. Click its
location to jump to the source; the editor selects the quote if it still
matches. Suggestions stay private until you choose **Publish comment**. The
comment is posted under your name through the normal comment flow. **Reject**
does not change the project. If the file changed in the meantime, start a fresh
review. Unpublished suggestions are temporary: they do not survive reloading
the workspace, and the server no longer accepts them after 30 minutes or a
restart.

This uses the same non-interactive CLIs, allowlist, and timeout as comment
opinions. It does not create terminal tasks, edit the source, or require MCP.

### Copying terminal text

Drag across the text, right-click the selection and choose **Copy**. If dragging
selects nothing because the CLI captures the mouse, hold `Shift` while dragging
and release it before right-clicking. On macOS that override is not available,
so text in such a CLI cannot be selected this way.

`Ctrl+C` is not a copy shortcut here: it goes to the CLI, normally as an
interrupt. While text is selected, right clicks and pointer movement are not
reported to the CLI; a left click clears the selection and restores reporting.
Text that a CLI selects and copies on its own through OSC 52 does not reach the
system clipboard.

## TikZ gallery add-on

The optional TikZ gallery is a beta feature. See [addon.md](addon.md) for
installation, configuration and use.

## Backup and security

Back up the entire configured data directory, including `texlite.db`, its WAL
files, `git-token.key`, `view-link-token.key`, `feishu-notification.key` and `discord-notification.key` (if configured),
and `projects/`. Saved GitHub tokens
and copying existing read-only links require their corresponding encryption
keys. Losing `view-link-token.key` does not invalidate distributed reader links,
but the owner must delete the link and create a new one to regain copying.
For an online copy of SQLite, include WAL files or use a SQLite-aware backup
method.

If old files cannot be cleaned up after a successful snapshot restore, TexLite
keeps the restored project live and retries cleanup of `.history-cleanup-*`
directories at startup. Do not automatically delete `.history-backup-*`
directories; they may contain the original files from an interrupted restore.

When an administrator deletes a user and their projects, a directory that
cannot be removed (for example, because another Windows process holds it open)
stays queued in SQLite. TexLite retries at startup and every minute and logs
the project ID on failure. The user and projects remain deleted in TexLite.

An HTTP source save that cannot restore the old file after a failed SQLite
commit logs the source path and recovery directory. Keep the `previous` file
in that directory until the source has been recovered.

TexLite is designed for trusted users on localhost. Shell escape is disabled by
default and compile jobs have timeouts and concurrency limits, but LaTeX itself
is not a security boundary. Before exposing it to an untrusted network, add an
isolated compiler sandbox plus appropriate authentication and network controls.

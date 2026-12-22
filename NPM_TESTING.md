# Testing TexLite locally

Run from source to test a change in the browser. Use `npm test` for automated
checks and the packed npm artifact to verify a release. Installing the tarball
into a temporary npm prefix is closer to a real global installation and leaves
the host's global npm packages untouched.

## Run from source

From the repository root, use Node.js 24 or newer and install development
dependencies. For manual compilation, put `latexmk` and every engine in
`latex.allowedEngines` on `PATH`. The default allowlist contains `pdflatex`,
`xelatex`, and `lualatex`. If initialization stops because an engine is
missing, it still creates the configuration file. For example, to test with
only XeLaTeX, add `"latex": { "defaultEngine": "xelatex", "allowedEngines": ["xelatex"] }`
to that **test** file, then retry `init`. Install `synctex` as well if you
want to test PDF/source navigation.

~~~bash
npm ci
npm run dev:init  # once: create development configuration and an administrator
~~~

Then start the backend and frontend in **separate terminals**, both from the
repository root:

~~~bash
npm run dev      # API and WebSocket server: port 3009
~~~

~~~bash
npm run dev:web  # Vite browser UI: http://127.0.0.1:5173 by default
~~~

Open the URL printed by Vite and sign in with the development administrator.
Vite forwards API, WebSocket, and MCP traffic to `127.0.0.1:3009`. It does not
fall back to the deployed server on `3000`. Use the Vite URL
for source changes; an existing build served by the backend may be stale.
Stop the two processes with Ctrl+C when finished.

For MCP testing, point the client at `http://127.0.0.1:3009/mcp` (or the Vite
URL with the same `/mcp` path). Mint the token in the development instance.
Tokens are stored with that instance and do not authenticate against another
database. If a base path is configured, include it before `/mcp`.

These commands all use `scripts/run-dev.mjs`, which deliberately sets:

| Setting | Development value |
| --- | --- |
| `TEXLITE_CONFIG` | `.texlite-dev/texlite.config.json` |
| `TEXLITE_DATA_DIR` | `.texlite-dev/data/` (SQLite database and projects) |
| `TEXLITE_PORT` | `3009` |
| `TEXLITE_DEV_SERVER_PORT` | `3009` (Vite's proxy target, not its own port) |

The paths are relative to the repository root. The launcher overrides these
four inherited settings so the development server cannot accidentally use the
regular TexLite configuration or data directory. `.texlite-dev/` is ignored by
Git but **persists across restarts**. Do not delete it to work around a port or
data-directory lock; it may contain test projects you want to keep. If a port
is already in use, check which instance owns it. For a second independent
server, use the custom setup below instead of overriding `npm run dev`.

For a quick browser check, create a disposable project, edit and save
`main.tex`, then reload to verify persistence. Compile it, check the output
and PDF preview, and try PDF/source navigation in both directions. To test
deployment under a URL prefix, set `server.basePath` in
`.texlite-dev/texlite.config.json`, restart both processes, and open that
prefix on Vite (for example, <http://127.0.0.1:5173/texlite/>).

## Run a second, isolated source instance

Use this when you need a clean database or a different port while leaving an
existing development or deployed service alone. Invoke the source CLI directly:
`npm run dev` would override your test paths and port. Build the browser UI into
the temporary directory as well; this avoids overwriting a live `dist/client`.
Use a dedicated test terminal so these settings do not carry over to normal
deployment commands. From the repository root, after `npm ci`, in a POSIX shell:

~~~bash
SOURCE_TEST_ROOT="$(mktemp -d /tmp/texlite-source-test.XXXXXX)"
export TEXLITE_CONFIG="$SOURCE_TEST_ROOT/texlite.config.json"
export TEXLITE_DATA_DIR="$SOURCE_TEST_ROOT/data"
export TEXLITE_CLIENT_DIR="$SOURCE_TEST_ROOT/client"
export TEXLITE_HOST=127.0.0.1
export TEXLITE_PORT=3301  # choose another unused port if needed
export TEXLITE_BASE_PATH=/
~~~

On Windows, use a dedicated PowerShell session and set the same variables:

~~~powershell
$sourceTestRoot = node -p "require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'texlite-source-test-'))"
$env:TEXLITE_CONFIG = Join-Path $sourceTestRoot 'texlite.config.json'
$env:TEXLITE_DATA_DIR = Join-Path $sourceTestRoot 'data'
$env:TEXLITE_CLIENT_DIR = Join-Path $sourceTestRoot 'client'
$env:TEXLITE_HOST = '127.0.0.1'
$env:TEXLITE_PORT = '3301'
$env:TEXLITE_BASE_PATH = '/'
~~~

Generate the assets and build the UI into the temporary directory (on
PowerShell, use `"$env:TEXLITE_CLIENT_DIR"` for the `--outDir` argument):

~~~bash
npm run generate:lucide-icons
npm run generate:bibtex-parser
npm run generate:latex-parser
npm exec -- vite build --outDir "$TEXLITE_CLIENT_DIR"
~~~

Initialize the new data directory and check the paths and port before
starting `serve`:

~~~bash
npm exec -- tsx src/server/cli.ts init
npm exec -- tsx src/server/cli.ts config
npm exec -- tsx src/server/cli.ts serve
~~~

Open <http://127.0.0.1:3301> (adjust if you chose another port); this build
does not need Vite running. Stop it with Ctrl+C, then remove only the
temporary instance directory when no longer needed. Two TexLite processes
must not share a data directory, even if their ports are different.

## Run automated checks from source

~~~bash
npm test -- tests/synctex.test.ts   # example: one focused test file
npm run typecheck
npm test                          # full standard suite
git diff --check
~~~

`npm test` regenerates icon and parser assets before running Vitest. Standard
tests do not use `.texlite-dev/`; API tests such as `tests/app.test.ts` use
Fastify's in-process `app.inject()` and temporary project data, not port 3009.
The opt-in test below is the one to run for real TeX Live compilation and
SyncTeX coverage on the host.

## Build and inspect the package

After the source checks, build and inspect the package from the repository
root. The build writes to `dist/`; do not rebuild in place if a running
instance is serving that directory. Use a separate checkout in that case.

~~~bash
npm run build
npm pack --dry-run --ignore-scripts
~~~

The dry run lists the files that would be published. Check that it contains the
compiled server and `dist/client`, and does not contain local databases,
projects, credentials, or development-only files.

After building, run the same automated package smoke test as Windows CI:

~~~text
npm run test:package-smoke
~~~

It packs the existing build, installs it into a temporary npm prefix, checks
the installed command, then verifies initialization, HTTP health, login and
clean shutdown on a temporary loopback port and data directory. It uses local
TeX version fixtures and checks that the server reports the configured engine
list. This does not test real TeX compilation or PM2.

The Windows process job also runs `npm test -- tests/windowsBackgroundCommands.test.ts`.
This uses a temporary console executable built by Windows PowerShell to check
that background Git, writing checks, TeXcount, font inspection and SyncTeX can
run without attaching a console. It does not require TeX Live or a visible desktop.

Windows CI checks that Harper and Poppler are available and runs Harper on a
LaTeX file. A separate, non-blocking smoke test exports a draw.io PDF with the
runner's Chromium-family browser and inspects its fonts with Poppler. A smoke
test failure remains visible as a workflow warning. To repeat both checks with
the required executables available locally, run the following in PowerShell:

~~~powershell
$env:TEXLITE_TEST_NATIVE_HOST_TOOLS = '1'
npm test -- tests/nativeHostTools.test.ts tests/nativeDrawioPdf.test.ts
Remove-Item Env:TEXLITE_TEST_NATIVE_HOST_TOOLS
~~~

## Verify native TeX Live compilation

On a host with `latexmk`, `pdflatex`, `xelatex`, `lualatex` and `synctex` on
`PATH`, run the opt-in compilation tests. They use temporary projects with
spaces and non-ASCII names and verify cache reuse, SyncTeX in both directions,
error locations, and cancellation. Standard CI still does not install TeX Live.

PowerShell:

~~~powershell
$env:TEXLITE_TEST_NATIVE_TEXLIVE = '1'
npm test -- tests/nativeTexLive.test.ts
Remove-Item Env:TEXLITE_TEST_NATIVE_TEXLIVE
~~~

POSIX shell:

~~~bash
TEXLITE_TEST_NATIVE_TEXLIVE=1 npm test -- tests/nativeTexLive.test.ts
~~~

## Install the tarball into an isolated prefix

Create a temporary directory, pack the current version, and install it without
touching the real global npm installation:

~~~bash
TEST_ROOT="$(mktemp -d /tmp/texlite-package-test.XXXXXX)"
PACKAGE_VERSION="$(node -p "require('./package.json').version")"
PACKAGE_FILE="texlite-${PACKAGE_VERSION}.tgz"

npm pack --pack-destination "$TEST_ROOT"
npm_config_cache="$TEST_ROOT/npm-cache" \
npm install --omit=dev --prefix "$TEST_ROOT/prefix" --global "$TEST_ROOT/$PACKAGE_FILE"

cd "$TEST_ROOT"
"$TEST_ROOT/prefix/bin/texlite" --version
"$TEST_ROOT/prefix/bin/texlite" --help
~~~

The version in `PACKAGE_FILE` is read from `package.json`, so the commands also
work after a version bump. These manual tarball examples use a POSIX shell;
Windows users can run `npm run test:package-smoke` for an automated package check.

Frontend libraries are development dependencies. The tarball already contains
the built application, PDF worker, formatter WASM, fonts, and generated Lucide
SVGs; the installed server must work without the frontend packages or build
tools in `node_modules`. Run the installed commands from outside the source
checkout to avoid accidentally resolving dependencies from its `node_modules`.
Check math previews, PDF preview, formatting, bibliography editing, and a custom
project icon in the browser as well as the server workflows below. Source
development and release builds still require `npm ci` with development
dependencies included.

## Test configuration, data paths, and environment checks

In the same dedicated test shell, set explicit paths and choose an unused
loopback port. Run the installed commands from outside the source checkout:

~~~bash
export TEXLITE_CONFIG="$TEST_ROOT/config/texlite.config.json"
export TEXLITE_DATA_DIR="$TEST_ROOT/data"
export TEXLITE_HOST=127.0.0.1
export TEXLITE_PORT=3300
export TEXLITE_BASE_PATH=/

"$TEST_ROOT/prefix/bin/texlite" requirements

TEXLITE_SITE_NAME='TexLite Package Test' \
TEXLITE_ADMIN_EMAIL='' \
TEXLITE_INIT_USERNAME=admin \
TEXLITE_INIT_DISPLAY_NAME=Administrator \
TEXLITE_INIT_PASSWORD='use-a-password-of-at-least-8-characters' \
"$TEST_ROOT/prefix/bin/texlite" init

"$TEST_ROOT/prefix/bin/texlite" config
"$TEST_ROOT/prefix/bin/texlite" doctor
~~~

The `config` output should show the temporary configuration and data paths,
and port `3300` (or the unused test port you selected).
The generated JSON is intentionally minimal: unspecified settings are omitted
and resolved at runtime. The explicit test site name is saved; default history,
compiler, PDF and other settings should not be copied into the file.
`requirements` is safe before initialization: it checks only default host
commands on `PATH` and does not read the temporary configuration or data.
`doctor` verifies the configuration, database, administrator, and required
host software in a table. It also reports optional Git, TeXcount,
bibliography/index, and Harper tools without treating their absence as a
failure to start TexLite.

To verify the configurable data directory explicitly:

~~~bash
TEXLITE_DATA_DIR="$TEST_ROOT/custom-data" \
"$TEST_ROOT/prefix/bin/texlite" config
~~~

## Test the foreground server

Run the installed package in the foreground:

~~~bash
"$TEST_ROOT/prefix/bin/texlite" serve
~~~

Open <http://127.0.0.1:3300> (or your selected port) and exercise login, project
creation, editing, compilation, file upload, comments, and PDF preview. Press
Ctrl+C to stop the server.

The package requires Node.js 24 or newer, `latexmk`, and each engine in
`latex.allowedEngines`.

## Test optional external agent terminals

On the isolated test installation, sign in as an administrator and open
**Coding Agent CLI**. The default agent allowlist must be empty. Confirm that missing
commands are reported without blocking normal project editing, then allow only
the agents intentionally configured for this test.

In a writable project, open **Terminal**, create a task and explicitly start it.
Verify input, resize, browser reconnect, and end execution. Make a small direct
source edit and check live editor synchronization, attributed history and comment
anchors. Another user's/agent's task in the same project must fail to start until
the first execution ends. Delete the task and verify project files remain.
Never use a real model for an automated
package smoke test; the integration tests use deterministic fake agents.

For a second package installation, `npm install --omit=dev --omit=optional` must
still allow normal startup and login; the external-tools page should report
unavailable terminal support. Terminal resources must be present in the built
browser assets even though xterm packages are development dependencies.

## Test the PM2 lifecycle in isolation

Stop the foreground server before running these commands. Keep the test
configuration, data directory and port exported as above and use a private
`PM2_HOME`. Every lifecycle command must receive the same environment so it
addresses the same test instance and PM2 daemon:

~~~bash
(
  export PM2_HOME="$TEST_ROOT/pm2"
  "$TEST_ROOT/prefix/bin/texlite" start
  "$TEST_ROOT/prefix/bin/texlite" status
  "$TEST_ROOT/prefix/bin/texlite" stop
)
~~~

The custom configuration receives a path-derived PM2 name such as
`texlite-a1b2c3d4`; the private `PM2_HOME` additionally prevents the test daemon
and logs from mixing with the normal installation.

When finished, leave the temporary directory, close the test shell so its
environment does not carry over, and remove the confirmed test directory.

# Connect agents to TexLite over MCP

TexLite exposes its project, source, comment, and compilation tools over
[MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
MCP is off by default. It uses the existing Web port and does not launch an
agent, connect to a model provider, or require a separate process.

## Setup

1. As an administrator, open **Coding Agent CLI → Enable MCP service**. This
   switch is independent of the CLI allowlist and takes effect without a restart.
2. Open **Avatar → Integrations → MCP tokens** and choose one project or **All my projects**.
   Select a lifetime of 30, 90, or 180 days, or **Never**. Copy the token while
   it is shown; TexLite does not display an existing token again.
3. Set the endpoint shown on the page in your agent's Streamable HTTP
   client. It follows the site's origin and base path: for example
   `http://127.0.0.1:3000/mcp` locally or `https://paper.example.com/texlite/mcp`
   on a remote deployment. Supply the token in the `Authorization: Bearer …` header.

While the new token is visible, **Copy config** offers templates for Claude
Code, Codex, OpenCode 2.x, and Antigravity CLI. The templates use your actual
TexLite URL, including any base path, but never include the token itself.
Merge the `texlite` entry into your existing configuration rather than
replacing the whole file. Set `TEXLITE_MCP_TOKEN` in the environment that
launches the client, except for Antigravity, which uses a token placeholder.

Do not put a secret in a URL, a shared configuration, or version control. The
**Configuration guide** link opens this page on GitHub. The MCP endpoint
accepts only MCP bearer tokens, not Web cookies or GitHub credentials.

### Claude Code

For personal use, add the entry to `~/.claude.json`. Claude Code also supports
a project-level `.mcp.json` with the same structure.
[Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

```json
{
  "mcpServers": {
    "texlite": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${TEXLITE_MCP_TOKEN}"
      }
    }
  }
}
```

### Codex

Add this TOML table to `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`
if you set `CODEX_HOME`).
[Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

```toml
[mcp_servers.texlite]
url = "http://127.0.0.1:3000/mcp"
bearer_token_env_var = "TEXLITE_MCP_TOKEN"
```

### OpenCode 2.x

Add the entry under `mcp.servers` in `~/.config/opencode/opencode.json`
or `opencode.jsonc`. This template targets OpenCode **2.x**. It disables
OAuth and uses the classic MCP initialization handshake over Streamable
HTTP.
[OpenCode MCP documentation](https://opencode.ai/docs/mcp-servers/).

```json
{
  "mcp": {
    "servers": {
      "texlite": {
        "type": "remote",
        "url": "http://127.0.0.1:3000/mcp",
        "oauth": false,
        "protocol": "legacy",
        "headers": {
          "Authorization": "Bearer {env:TEXLITE_MCP_TOKEN}"
        }
      }
    }
  }
}
```

### Antigravity CLI

Add the entry to `~/.gemini/config/mcp_config.json`. Replace
`YOUR_TEXLITE_MCP_TOKEN` with the copied token in your private user
configuration.
[Antigravity MCP documentation](https://antigravity.google/docs/mcp/).

```json
{
  "mcpServers": {
    "texlite": {
      "serverUrl": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TEXLITE_MCP_TOKEN"
      }
    }
  }
}
```

## Project access

- **One project:** Choose a project from your Active list. Project tools
  use that project automatically; do not pass a `projectId`. Archiving a
  project later does not revoke any existing tokens.
- **All my projects:** The token can access projects currently available to its
  owner, including projects added or shared later. Call `list_projects` for
  project IDs, then pass a `projectId` to each project or file tool.

Both modes inherit the account's current permission on each project. Read-only
members can read comments, inspect builds, and download permitted artifacts.
Editors and owners can also compile and modify supported files. Only the project owner can change
the configured main document. Changing or revoking project access also changes
what the token can do. There is no separate token write setting.

You can delete any of your tokens, including active and permanent tokens,
from **MCP tokens**. Deleting a token immediately blocks it and removes it
from the list. Turning the service off only pauses still-valid credentials.
If you used a pre-release token with its own read-only setting, create a new
token: old read-only credentials are revoked on upgrade rather than gaining
write access automatically.

## Tools

| Tool | What it does |
| --- | --- |
| `list_projects` | Lists accessible projects with their IDs and permissions. Only available for an all-projects token. Optional `limit` and `cursor` paginate results; pass `nextCursor` to get the next page. |
| `get_project` | Returns the project name, main file, compiler, and effective permission. |
| `set_main_document` | Owner only. Set `mainFile` to an existing LaTeX root. Pass `expectedMainFile` from `get_project` to avoid overwriting a concurrent settings change. |
| `compile_project` | Compile using the project's engine and current collaborative source. An optional `mainFile` selects a root for this run without changing the project setting. Returns the actual `runId`, outcome, and the last part of the log. |
| `get_compile_status` | Inspect the active or latest run, or pass `runId` for a specific run of the selected `mainFile`. Reports status, the log tail, and the separate `publishedPdfRunId`. To read the full retained log, pass `logOffset: 1`, then follow `nextLogOffset` using the same `runId`. |
| `download_pdf` | Return an authenticated download path for the currently published PDF, or pass `runId` to select a specific retained successful run. |
| `download_submission_package` | Preview the published build's source files and return a manual download path. Set `includeBbl: true` to include any recorded `.bbl` output (off by default). For a long preview, pass `nextOffset` as `offset`, with the same `runId`. |
| `list_files` | Lists one source directory at a time. Use `directory` to navigate and `nextCursor` for more entries. Binary assets appear as metadata only; hidden paths, sensitive configuration paths, and symbolic links are excluded. |
| `read_file` | Reads current UTF-8 source, including live collaboration changes, and returns an opaque version. Use optional one-based `startLine`, `endLine`, and `startColumn`. Pass the returned `continuation` to resume a truncated result. |
| `create_file` | Writes a new text file in an existing directory without overwriting an existing file. Requires `path`, `content`, and `idempotencyKey`. |
| `edit_file` | Applies exact, nonoverlapping replacements in a file. Requires `path`, the `expectedVersion` returned by `read_file`, `edits` with `oldText` and `newText`, and `idempotencyKey`. Each `oldText` must match exactly once. |
| `list_comments` | Lists published comment excerpts and reply counts, newest first. Optional `file` narrows the query. `status` defaults to `open`; use `resolved` or `all` for older discussions. Follow `nextCursor` with the same filters, even if a page is empty. |
| `get_comment_thread` | Reads the comment, its current source location when available, and its replies. Follow `nextCursor` with the same `commentId` to continue reading replies. |

Use a fresh idempotency key for a new write, even when switching projects. For
a lost response, retry the same request with the same key. If the result is
`VERSION_CONFLICT` or `WRITE_OUTCOME_UNCERTAIN`, reread the file before
deciding what to do; do not overwrite a collaborator's update. Reads normalize
line endings to LF and return up to 64 KiB of text per response. Text tools
accept files up to 1 MiB, or the configured editor limit if lower. Each token
supports up to 2,000 distinct writes; rotate it if it reaches the limit.

### Read comments

External MCP clients can only read published project comments. Neither a
project owner nor an editor can create, reply to, edit, resolve, or delete
comments using an MCP token. Use the TexLite workspace for these actions.

### Compile and download

1. Call `compile_project`. It waits for the shared compile queue. If your
   client times out, look up `get_compile_status` before retrying; a compile
   may continue after the request disconnects.
2. For a PDF from this build, check that `ok` and `pdfAvailable` are true,
   then pass the returned `mainFile` and `runId` to `download_pdf`. If
   compilation failed, `publishedPdfRunId` may still point to an earlier build.
   For a submission ZIP, call `download_submission_package` instead. Its preview
   does not generate anything; the subsequent GET builds the ZIP from the
   compiled snapshot, not from files edited since the build.
3. Make an HTTP GET on the MCP server's origin using the returned
   `downloadPath` and the same Bearer token. Your client needs a way to make
   an authenticated HTTP download; the MCP response does not inline binary data.

```sh
curl --fail --header "Authorization: Bearer ${TEXLITE_MCP_TOKEN}" \
  --output paper.pdf "${TEXLITE_ORIGIN}${DOWNLOAD_PATH}"
```

`TEXLITE_ORIGIN` is the scheme, host, and port. `DOWNLOAD_PATH` already
includes any TexLite base path. The URL carries no credentials. A submission
link stops working when a newer build replaces it; preview the newer build
before downloading. Submission archives that require hidden or sensitive
source paths are not exported over MCP; use the web interface to review them.

## Deployment boundaries

Local and remote clients use the same endpoint when the service is enabled.
Use **HTTPS** for remote access to keep the token and project contents private
in transit. If TexLite sits behind a [reverse proxy](OPERATIONS.md#reverse-proxy-subpath),
forward both `/mcp` and its `/mcp/downloads/` routes (under the configured
base path) with the `Authorization` header; no separate port is needed.
TexLite does not allow calls with a browser `Origin` header or provide CORS
access to its MCP endpoint. Use a native or server-side MCP client that can
send the Bearer token.

MCP does not provide remote OAuth, shell execution, or managed AI review.
It does not inject credentials into TexLite's managed terminals.
MCP limits only apply to requests made through MCP, not to an agent that already
has filesystem access through a host shell.

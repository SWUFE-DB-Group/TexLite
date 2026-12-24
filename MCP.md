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
members can read threads, preview source comments, inspect builds, and download permitted artifacts.
Editors and owners can also publish top-level comments, compile, and modify supported files. Only the project owner can change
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
| `draft_comments` | Validates proposed top-level comments against current source and returns a private list of drafts with IDs. The default maximum is 20. Set `limit` to a number from 1 to 100 for this review. |
| `publish_comments` | Publishes selected drafts as top-level source comments. Requires `reviewId`, a nonempty list of distinct `draftIds`, and an `idempotencyKey`. |

Use a fresh idempotency key for a new write, even when switching projects. For
a lost response, retry the same request with the same key. If the result is
`VERSION_CONFLICT` or `WRITE_OUTCOME_UNCERTAIN`, reread the file before
deciding what to do; do not overwrite a collaborator's update. Reads normalize
line endings to LF and return up to 64 KiB of text per response. Text tools
accept files up to 1 MiB, or the configured editor limit if lower. Each token
supports up to 2,000 distinct writes; rotate it if it reaches the limit.

### Draft and publish top-level comments

Call `draft_comments` before `publish_comments`. The server accepts only IDs
from an existing review for the same token and project. You cannot supply new
comment text at publication time.

Try asking your agent, “Review the methods in main.tex. Show me up to five
comments with the quoted text. Wait for my approval before publishing.”
Then ask, “Publish comments 2 and 4 from that preview.”

1. The external agent reads the source with `read_file` and drafts the comments.
   TexLite does not invoke a model. If there are no findings, report that and stop.
2. Call `draft_comments` with the proposals. Copy `version` from each file's
   `read_file` result into `expectedVersion`. For an account token, also pass
   `projectId` at the top level on both calls.

   ```json
   {
     "limit": 5,
     "drafts": [
       {
         "path": "main.tex",
         "expectedVersion": "<version from read_file>",
         "line": 42,
         "quote": "We excluded outliers",
         "content": "Which threshold did you use to identify outliers?"
       }
     ]
   }
   ```

   Quote exact source text (up to 600 characters). The optional one-based starting
   `line` disambiguates repeated text. If it repeats on that line, use a longer
   quote. Each comment can contain up to 1,500 characters. A preview can cover
   up to 8 MiB of source files. Over-limit batches are rejected in full.
3. Show the returned drafts in order, with numbers, locations, quotes and content.
   Wait for approval in the MCP client. Previewing creates no project comments,
   mentions or notifications. Drafts stay in server memory for up to 30 minutes
   and disappear on restart. New previews evict the oldest after eight per token
   or 64 server-wide.
4. Call `publish_comments` using the same token and project. Send only the IDs
   the user approved. To change the wording, preview again first.

   ```json
   {
     "reviewId": "<reviewId from draft_comments>",
     "draftIds": ["<approved draftId>"],
     "idempotencyKey": "methods-review-1"
   }
   ```

   TexLite checks current edit access and the versions of all selected files.
   If the source is unavailable or the quote no longer matches its original
   position, the entire batch fails with `ANCHOR_LOST`. Other changes to a
   selected file cause `VERSION_CONFLICT`. Tell the user which file and original
   line were affected and that nothing was published. Reread the source,
   call `draft_comments` again and obtain fresh approval before publishing.
   Comments appear under the token owner's name and can trigger normal
   mention notifications. Unselected drafts remain available until expiry.
   User confirmation happens in the MCP client. Configure approval for
   `publish_comments` there if you require an explicit prompt on every call.

Existing replies remain readable. Use the workspace to reply, edit, resolve,
or delete comments.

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

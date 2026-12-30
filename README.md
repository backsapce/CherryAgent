# CherryAgent

CherryAgent is a browser-based AI agent workspace. It runs as a React single-page app, stores data in the browser's Origin Private File System (OPFS), and can optionally connect to an execution sandbox for shell commands and file operations.

Hosted app: https://backsapce.github.io/CherryAgent/

## What It Does

- Start sessions with OpenAI, Anthropic, Gemini, OpenRouter, Qwen, or a custom OpenAI-compatible API.
- Run an autonomous tool loop with native provider tool calling.
- Persist sessions, settings, memory, skills, and files locally in OPFS.
- Manage local browser files or files on a connected sandbox.
- Optionally execute commands through E2B Cloud Sandbox or a self-hosted Agent Node.
- Export/import browser data as a ZIP.
- Install as a PWA.

## Privacy Model

CherryAgent does not require an application backend for normal session usage. API keys, sessions, settings, memory, skills, and managed files are stored in your browser through OPFS.

External services are contacted only when you configure them:

- LLM provider APIs for session/model requests.
- E2B when an E2B API key is enabled.
- A custom Agent Node when you add one.

## Quick Start

Use the hosted app:

```text
https://backsapce.github.io/CherryAgent/
```

For local development:

```bash
git clone https://github.com/backsapce/CherryAgent
cd CherryAgent
npm install
npm run dev
```

The dev command starts:

- Vite frontend on `https://localhost:5173`
- Local Agent Node on `http://localhost:3099`

## Commands

```bash
npm run dev          # Frontend + local Agent Node
npm run dev:front    # Frontend only
npm run dev:agent    # Agent Node only
npm run build        # Production build
npm run build:pages  # GitHub Pages build with /CherryAgent/ base path
npm run build:pages:test  # Test-site build with /CherryAgent/test/ base path (CI deploys every main commit)
npm run lint         # ESLint
npm run test:runtime # Agent runtime and managed command tests
npm run preview      # Preview dist/ on port 5173
```

## Configure An LLM

Open Settings and configure a reusable Provider connection first, then add one
or more LLMs that reference it. Provider connections own the API key and Base
URL; LLMs only choose a model and context window. The same model can therefore
be configured through multiple providers without sharing or duplicating their
credentials.

Supported provider types:

- OpenAI
- Anthropic Claude
- Google Gemini
- OpenRouter
- Qwen/DashScope
- DeepSeek
- Custom OpenAI-compatible endpoint

For **Custom OpenAI-compatible**, enter the full endpoint (for example,
`https://gateway.example/v1/responses`) to use the Responses API. A base URL
like `https://gateway.example/v1` still uses Chat Completions; a full
`/chat/completions` URL also works. Model discovery uses the sibling `/models`
endpoint. If the gateway does not expose it, enter the model ID manually.
Responses uses CherryAgent's own conversation history and sends `store: false`;
no gateway-side conversation state is required. Images and reasoning summaries
require support from the selected model and gateway.

API keys are saved in browser storage through the app config. Existing LLM
profiles are migrated automatically while keeping their IDs, so session and
agent selections continue to work.

## Sandboxes

Sandbox support is optional. CherryAgent works as a private browser session app without any sandbox connected.

### Browser vs. Sandbox Runtime

In both runtimes, `spawn_agent` delegates up to four tasks with optional shared
context and returns one result per task. Select an existing agent by ID or name,
or omit both to use the current agent. Every child uses the parent session's
model, reasoning effort and context window for the current turn. If you switch
models between turns, the next turn's children use the new model. Each child
keeps the selected agent's identity. Browser agents use their own workspaces,
while sandbox agents share the server filesystem.

Tasks for one agent run sequentially. Tasks for different agents can run in
parallel. Children cannot delegate again or schedule a wake-up. Their progress
and token usage are reported on the parent run.

| Capability | Browser runtime | Sandbox runtime |
| --- | --- | --- |
| Delegation targets | Existing browser-side agent workspaces | Current agent and agents configured for the same Sandbox endpoint |
| Child files, skills and memory | Child's OPFS workspace; sandbox commands/files use the parent's connected endpoint | Same server filesystem and `skills/` as the parent, with the selected agent's identity; no browser files or OPFS memory |
| Commands, managed jobs and sandbox files | Requires a connected command runtime; features depend on that runtime | Uses the connected CherryAgent server |
| Web search/fetch and tool switches | Search requires a configured provider; respects tool settings | Same; browser tool settings are sent on start and on each user continuation |
| Command approvals | Interactive approval for flagged commands | Unattended, with the server command blocklist |
| Wake-up and connection | Browser must be open to wake on time | Server runs and wakes independently after browser disconnect |

The sandbox executes children in the parent's run, not in a separate container
or durable session. Different agents can share files, so avoid concurrent edits
to the same paths. Closing the browser does not stop delegation; cancelling
the parent cancels its in-flight children. A server restart is not a checkpoint
for in-flight children; persisted scheduled parent wake-ups can resume.

Sandbox delegation requires **agent run protocol 5**. Update and restart
`cherry-sandbox` when upgrading the frontend. The browser sends the
session's model credentials to the selected server over the authenticated run
connection. The server stores them with durable resume state (mode `0600`)
and keeps them out of agent prompts. The delegation roster contains only
agent IDs, names and identities.

### E2B Cloud

1. Open Settings.
2. Add your E2B API key.
3. Enable E2B Cloud Sandbox.

CherryAgent keeps a sandbox ID in `localStorage` so it can reconnect after page reloads.

E2B Cloud currently provides command/file execution to the browser runtime. It
does not expose the CherryAgent background-run or managed-background-command protocols.

### Self-Hosted Agent Node

Run the Agent Node when you want CherryAgent to execute commands or manage files on a machine you control.

```bash
npm run dev:agent
```

Install the sandbox runtime from GitHub with npm and keep it in the background with PM2:

```bash
curl -fsSL https://raw.githubusercontent.com/backsapce/CherryAgent/main/script/install_sandbox_npm.sh | sh
```

The installer runs `npm install -g github:backsapce/CherryAgent`, starts the `cherry-sandbox` binary with PM2, and saves the PM2 process list. The default workspace is `~/cherry-workspace`; override it with `CHERRY_SANDBOX_WORKDIR=/path/to/workspace`. You can also run the binary yourself after installing:

```bash
npm install -g github:backsapce/CherryAgent
cherry-sandbox
```

Or run both containers with Docker Compose — see
[Self-Hosted Front](#self-hosted-front) for the full setup. The Agent Node
image alone:

```bash
mkdir -p ./cherry-workspace ./cherry-state

docker run -d \
  --name cherry-sandbox \
  --restart unless-stopped \
  -p 3099:3099 \
  -e AGENT_ALLOWED_ORIGINS=https://your-frontend-origin \
  -v "$(pwd)/cherry-workspace:/home/cherry" \
  -v "$(pwd)/cherry-state:/var/lib/cherry-sandbox" \
  backsapce/cherry-sandbox:latest
```

The sandbox container uses `/home/cherry` as its Docker `WORKDIR` and
`AGENT_WORKING_DIR`. Runtime control state is kept separately under
`/var/lib/cherry-sandbox`, so workspace cleanup commands cannot delete another
session's run, job log, or auth token. Persist both directories (absolute host
paths with plain `docker run`; Compose users get this from
`docker-compose.yml`).

Agent commands run as the container user `node` (uid/gid 1000), not root, so
bind-mounted files keep sane ownership on the host. On Linux, make sure the
mounted host directories are writable by uid 1000 (`chown -R 1000:1000`), or
start with `--user "$(id -u):$(id -g)"` and a writable pair of directories.

> **Docker upgrade:** add the `/var/lib/cherry-sandbox` bind mount or a stable
> named volume before starting the upgraded image. Docker may create an
> anonymous volume when this mount is omitted, and a later `docker run` does
> not automatically reuse that anonymous volume. Existing workspace-owned
> `.cherry-*` state is copied on the first upgraded start.

The temporary pairing token is printed in the **`cherry-sandbox`** container's
logs on first start (`docker logs cherry-sandbox`) — not in the frontend
container's logs.

### Agent runtime modes

Each Agent can use either **Browser (default)** or **Sandbox (background)** as
its runtime. Sandbox mode requires a connected self-hosted Agent Node. In that
mode the shared `runAgentLoop()` implementation executes in the Agent Node,
with only sandbox command and sandbox file tools exposed. Browser OPFS and
browser-only tools are not available to the model, and browser-backed files,
memory, skills, and identity files are not copied into the sandbox run.

The Agent Node persists run metadata, event logs, results, managed jobs, and
auth tokens under an isolated `AGENT_STATE_DIR` outside the executable
workspace. Closing the browser does not cancel the run; reopening CherryAgent
discovers the run by session ID and replays its events/result. On first upgrade,
legacy `.cherry-runs`, `.cherry-jobs`, and `.cherry-token` data is copied out of
the workspace when the corresponding explicit override is not set. Keep the
Agent Node process alive for the run to continue. Because the selected LLM
profile is sent to the runtime for model calls, use an authenticated HTTPS
connection for remote Agent Nodes.

Shell work has two execution paths. `execute_command` is a foreground tool with
a 30-second deadline for quick, bounded work. Training, servers, watchers, long
builds, downloads, and commands with uncertain duration use managed background
jobs through `start_command`, `get_command`, `wait_command`, and `stop_command`.
Background jobs continue when the browser disconnects, keep bounded incremental
logs under `AGENT_JOBS_DIR`, and are stopped as a complete process tree when
requested. Keep the Agent Node running while a job is active; after an Agent
Node restart, jobs whose completion was not observed are reported as
`interrupted`.

## Self-Hosted Front

The `cherry-agent` image serves the built frontend on port 80 and proxies
`/agent/` to an Agent Node, so the browser talks to one origin. The
recommended setup is the two containers from `docker-compose.yml`:

```bash
git clone https://github.com/backsapce/CherryAgent
cd CherryAgent
docker compose up -d
```

Open `http://localhost:3098`, then Settings → Agent Node: leave the URL empty
(it collapses to the page origin, which the image proxies) and paste the
temporary pairing token printed by the **sandbox** container:

```bash
docker compose logs cherry-sandbox
```

Without Compose, put both containers on one Docker network so the frontend can
reach the Agent Node by name:

```bash
docker network create cherry

docker run -d --name cherry-sandbox --restart unless-stopped \
  --network cherry -p 3099:3099 \
  -e AGENT_ALLOWED_ORIGINS=http://localhost:3098 \
  backsapce/cherry-sandbox:latest

docker run -d --name cherry-agent --restart unless-stopped \
  --network cherry -p 3098:80 \
  backsapce/cherry-agent:latest
```

When the Agent Node is not a container on the same network, point the proxy at
it explicitly with `-e AGENT_UPSTREAM=<host>:<port>`, e.g.
`host.docker.internal:3099` for an Agent Node on the Docker host or
`127.0.0.1:3099` with `--network host`.

Frontend image environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `AGENT_UPSTREAM` | `cherry-sandbox:3099` | Agent Node upstream for the same-origin `/agent/` proxy (WebSocket-capable). Resolved per request, so the frontend also starts fine while no Agent Node exists. |

The pairing token printed on Agent Node startup is exchanged for a long-lived
token when pasted into Settings; the frontend container itself prints no
token.

Agent Node environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `AGENT_PORT` | `3099` | Port for the WebSocket agent protocol (`/agent/ws`). Also serves a built frontend from `dist/` when one is present (local checkout, npm install). The Docker `cherry-sandbox` image ships no frontend. |
| `AGENT_WORKING_DIR` | Server process cwd | Agent workspace root. Commands run here, and file APIs use this same directory by default. |
| `AGENT_FILES_DIR` | `AGENT_WORKING_DIR` | Optional separate root for file APIs. Set this only when you intentionally want managed files isolated from the command cwd. |
| `AGENT_STATE_DIR` | Sibling `.cherry-sandbox-state/<workspace-id>` | Control-plane root kept outside the executable workspace. The installer uses `~/.local/state/cherry-sandbox`; Docker uses `/var/lib/cherry-sandbox`. |
| `AGENT_RUNS_DIR` | `<state>/runs` | Optional override for persistent metadata, event logs, and results for background sandbox Agent runs. Keep it outside `AGENT_WORKING_DIR`. |
| `AGENT_RUN_IDLE_TIMEOUT_MS` | `120000` | Fail a sandbox Agent run that emits no model or tool progress for this many milliseconds (clamped to 30 seconds–30 minutes). |
| `AGENT_JOBS_DIR` | `<state>/jobs` | Optional override for persistent metadata and bounded logs for managed background commands. Keep it outside `AGENT_WORKING_DIR`. |
| `AGENT_TOKEN_FILE` | `<state>/tokens` | Optional override for the long-lived auth-token file. Keep it outside `AGENT_WORKING_DIR`. |
| `AGENT_DISABLE_AUTH` | unset | Set to `true` only when the sandbox is already protected by another trusted boundary. When enabled, the `hello` exchange reports `needsAuth: false` and command/file APIs do not require a token. |
| `AGENT_ALLOWED_ORIGINS` | `http://localhost:5173` (Docker image: `http://localhost:3098,https://localhost:3098,http://localhost:5173,https://localhost:5173`) | Comma-separated CORS allowlist of browser origins allowed to open the agent WebSocket |
| `AGENT_SHELL` | Windows: `%ComSpec%`; other platforms: Node default | Shell used to execute commands. Set to `powershell.exe` or `pwsh.exe` when you want PowerShell syntax. |

PowerShell examples:

```powershell
$env:AGENT_SHELL = 'powershell.exe'
npm run dev:agent
```

Use PowerShell command syntax in that mode, for example:

```powershell
Get-ChildItem -LiteralPath 'D:\code\Bili23-Downloader' -File | Select-Object -ExpandProperty FullName -First 100
```

## Architecture

```text
src/components/      React UI
src/agent/           Agent loop, tools, context, memory, skills
src/models/          LLM providers, settings, sandbox client
src/vfs/opfs.js      OPFS virtual filesystem
src/config/          YAML-backed browser config
server/agent.js      Optional local/remote Agent Node
public/sw.js         PWA service worker
```

Core runtime flow:

1. The user sends a message.
2. `runAgentLoop()` builds context from session history, memory, and skills.
3. The selected provider streams model output and native tool calls.
4. Tool calls are dispatched through the tool registry.
5. Tool results are fed back to the model until the loop completes or reaches the round limit.
6. Session state is saved back to OPFS.

### Agent run events

`src/agent/events.js` is the provider-neutral event contract for a live agent
turn. The loop emits a versioned run lifecycle (`run-start` / `run-finish`),
step boundaries, text and reasoning segment boundaries, streamed tool-input
phases, tool state changes, permission decisions, and context compaction
telemetry. Its reducer builds the message snapshot used by the UI, so the same
event stream can also be replayed by debugging or persistence code.

The loop blocks a fifth consecutive identical tool call by default. Hosts that
want an approval UI can provide `runAgentLoop({ onPermissionRequest })`; only a
callback resolving to `true` permits that repeated call.

## Data Storage

Browser data lives under the OPFS root:

```text
cherry-agent/
  session.json
  sessions/
  memory/
  skills/
  files/
  workspace/
```

**Multi-device sync** keeps the latest version of each session and file.
When two devices edit the same conversation, the newer history replaces the
older one. For the same sandbox run, the server event sequence identifies
which device has received more of the reply. Otherwise the app uses session
edit times and file modification times. Keep device clocks in sync. Edits
unique to the older version are lost. Separate conversations and files are
preserved. Existing conflict backups remain available.

**Settings → Sync → Advanced settings → Yjs history retention** defaults to
30 days. Choose 7, 14, 30, 60 or 90 days, or Off (`sync.cleanupRetentionDays`
set to 0). The age is measured from the object's last modification. A successful
push or two-way sync checks periodically for unreferenced `yjs/by-hash/`
snapshots. Referenced sessions, merge baselines, concurrent versions and ordinary
files are preserved regardless of age. Checks normally run daily per device.
A backlog drains in batches of up to 256 on subsequent syncs. The app must be
running and syncing, with permission to list, read, write and delete objects.

Update and sync all clients before relying on cleanup. A long-offline client
or a delayed write from older software can still refer to retired snapshots.
New clients check deletion notices before publishing changes. Sharded storage
uses `maintenance/yjs/` under the sync prefix. Keep a separate backup if you
need older versions. Automatic cleanup does not make recovery copies.

**Settings → Sync → Advanced settings → Archive sessions in the cloud** is optional.
It uses your configured sync destination. After a successful sync, the browser
keeps the most recent 15 days of sessions by creation time by default. Set the
retention period to 0 for cloud-only storage. Session titles and sync metadata
stay local. Unsynced changes stay on the device until committed. A cloud icon
in `sessions/` identifies files that require a connection. Opening a cloud
conversation checks the remote manifest and reads its messages and embedded
images into memory. ZIP export and usage statistics also need network access
for archived conversations. Verification of existing objects on first archive
may transfer a substantial amount of data.

Before disabling the archive, disabling sync, or changing destinations, the
app restores the required files using the current destination. Keep enough
local space for this step. Update all clients before enabling cloud archival.
Do not expire live sync objects through bucket lifecycle rules.

**Settings → Data → Compress older sessions** enables lossless gzip compression
for conversations created more than the selected number of days ago (default
15). It is off by default. The app checks on startup, after sync or import,
when the setting changes, and hourly while open. Each session keeps its
existing `sessions/<id>.json` path across devices. Opening a compressed session
decodes it on demand. Turning compression off leaves existing compressed
sessions readable and compressed. Update all synced clients before enabling
this option. ZIP exports still contain ordinary JSON message arrays.

Agent Node commands and file APIs use the same workspace root: `AGENT_WORKING_DIR`. Set `AGENT_FILES_DIR` only if you want file APIs to use a different root.

## Development Notes

- Keep browser persistence inside OPFS unless a browser API specifically requires otherwise.
- Provider modules export `id`, `name`, `stream`, `listModels`, `fallbackModels`, and `defaultModel`.
- Tool schemas are filtered by availability before they are sent to providers.
- The preview server uses port `5173` so OPFS data survives switching between dev and preview.
- Service worker precache entries are injected during production builds.

## License

MIT

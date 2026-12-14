# OpenCrew v2 (Render Edition)

Self-hosted, zero-dependency **Bun + Postgres/SQLite** multi-sandbox **Agent Client Protocol (ACP)** control plane for **OpenCode** crews.

## Architecture

- **Permanent Render Hub (`src/hub.ts`):** Runs on Render Free Tier (512 MB RAM / 1 vCPU) backed by Postgres (`Bun.SQL` via `DATABASE_URL`) or local SQLite (`bun:sqlite`).
- **Hub-Owned SSH Auto-Wake (`src/ssh-wake.ts`):** When sandboxes are asleep and you message `@boss` (or `@boss` delegates to `@worker-2`), the Hub queues the prompt in `pending_dispatches`, wakes the target Instabox sandbox via SSH (`none`, `key`, or `password` auth), starts `opencrew` inside `tmux`, and delivers the queued prompt automatically once the agent connects. No sandbox ever holds SSH keys to another sandbox.
- **AES-256-GCM Vault (`src/crypto.ts`):** Encrypts SSH private keys/passwords and GitHub PATs at rest using `OPENCREW_MASTER_KEY`. Secrets are write-only and never returned to the browser.
- **Shared File Vault (`/api/files`):** Drag-and-drop upload in the Web UI (up to 10 MB/file) and `curl` upload/download from any sandbox using `$OPENCREW_HUB` and `$OPENCREW_TOKEN`. Code sharing stays on isolated Git branches (`crew/<task>`).
- **Mission Control Web UI (`web/index.html`):** Industrial dark console with Command Chat + Task Board, 4-Sandbox Live Fleet Grid (RTT `ms`, OpenCode auth status, Git setup, Wake/Stop/Probe), Shared File Vault, and Sandboxes & Secrets Control Plane.

## Quick Start (Local)

```bash
bun run hub -- --port 3100 --password my-pass --token my-agent-token
```

## Deploy on Render

Uses `Dockerfile` + `render.yaml` with:
- `OPENCREW_PASSWORD` — Human Web UI password
- `OPENCREW_TOKEN` — Shared Bearer token for sandbox agents & `curl` API calls
- `OPENCREW_MASTER_KEY` — 64-char hex AES-256-GCM master key
- `DATABASE_URL` — Render Postgres connection string
- `OPENCREW_PUBLIC_URL` — External Render URL (auto-detected from `RENDER_EXTERNAL_URL`)

## Tests

```bash
bun test
```

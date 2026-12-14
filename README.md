# OpenCrew

Self-hosted, zero-dependency multi-sandbox ACP chatroom & orchestration hub for **OpenCode** crews.

Run **1 Boss + N Workers** across separate Linux sandboxes—each with its own authenticated OpenCode account and independent quota, zero SSH keys required between sandboxes, and one live web interface where you can watch and steer every agent.

## Architecture

- **`opencrew hub`** (runs on Sandbox #1): Lightweight Bun + SQLite HTTP/WebSocket server hosting the Web UI, `#main-board`, direct agent channels (`@boss`, `@worker-2`, ...), anti-loop `@mention` routing, and an automatic Task Board.
- **`opencrew agent`** (runs on every sandbox): Connects **outbound** to the Hub over WebSocket and drives that sandbox's local `opencode acp` process over JSON-RPC stdio. Consumes **0 LLM quota while idle**.

## Quick Start (4 Sandboxes, Zero Inter-Sandbox SSH)

### Step 1: On every sandbox (1 through 4)

```bash
git clone <YOUR_OPENCREW_REPO_URL> opencrew
cd opencrew
bash install.sh

# Authenticate this sandbox's own OpenCode account (independent quota!)
opencode auth login

# Clone your target project repo on this sandbox
git clone https://github.com/<you>/<your-project>.git ~/workspace/project
```

### Step 2: Start the Hub + Boss on Sandbox #1

Open two `tmux` panes (or windows) on Sandbox #1:

```bash
# Pane 1: Start the Hub (prints your Access Token)
bun run hub -- --port 3100 --token YOUR_SECRET_TOKEN

# Pane 2: Start @boss pointing at your project folder
bun run agent -- --name boss --role boss --hub http://127.0.0.1:3100 --token YOUR_SECRET_TOKEN --cwd ~/workspace/project
```

### Step 3: Expose Sandbox #1's Hub to Sandboxes #2–4 (pick ONE)

- **Option A — Private IP / Tailscale (recommended):** Use `ws://<SANDBOX1_IP>:3100`.
- **Option B — Zero-config Cloudflare Quick Tunnel (works behind any firewall/NAT):**
  ```bash
  cloudflared tunnel --url http://127.0.0.1:3100
  ```
  This prints a temporary `https://something.trycloudflare.com` URL. Use that URL for both your browser and your workers (`--hub https://something.trycloudflare.com`).

### Step 4: Connect Sandboxes #2, #3, #4 as Workers

On each worker sandbox (inside `tmux`):

```bash
# Sandbox #2
bun run agent -- --name worker-2 --role worker --hub https://<HUB_URL> --token YOUR_SECRET_TOKEN --cwd ~/workspace/project

# Sandbox #3
bun run agent -- --name worker-3 --role worker --hub https://<HUB_URL> --token YOUR_SECRET_TOKEN --cwd ~/workspace/project

# Sandbox #4
bun run agent -- --name worker-4 --role worker --hub https://<HUB_URL> --token YOUR_SECRET_TOKEN --cwd ~/workspace/project
```

### Step 5: Open the Web UI and ship

1. Open `http://<SANDBOX1_IP>:3100` (or your `trycloudflare.com` URL, or `ssh -L 3100:127.0.0.1:3100 sandbox1` -> `http://127.0.0.1:3100`) in your browser.
2. Enter your `YOUR_SECRET_TOKEN`.
3. Confirm `@boss`, `@worker-2`, `@worker-3`, and `@worker-4` show green `idle` dots in the left sidebar.
4. Post your project goal in `#main-board` tagging `@boss`. Watch all workers code in parallel, or click any worker in the sidebar to message it directly.

## Development & Tests

```bash
bun test
```

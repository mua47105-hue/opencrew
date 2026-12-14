#!/usr/bin/env bash
set -euo pipefail

echo "==> Checking Bun..."
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
echo "    Bun $(bun --version)"

echo "==> Checking OpenCode..."
if ! command -v opencode >/dev/null 2>&1; then
  echo "    OpenCode not found. Install it with: curl -fsSL https://opencode.ai/install | bash"
  echo "    Then authenticate your account on this sandbox with: opencode auth login"
else
  echo "    OpenCode found at $(command -v opencode)"
fi

echo "==> OpenCrew ready (zero npm dependencies required)!"
echo "    Start Hub (Sandbox #1):  bun run hub"
echo "    Start Boss (Sandbox #1): bun run agent -- --name boss --role boss --hub http://127.0.0.1:3100 --token <TOKEN> --cwd /path/to/repo"
echo "    Start Worker (Sandboxes #2-4): bun run agent -- --name worker-2 --role worker --hub ws://<HUB_URL> --token <TOKEN> --cwd /path/to/repo"

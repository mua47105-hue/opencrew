#!/usr/bin/env bun
import { randomBytes } from "crypto"
import { resolve } from "path"
import { CrewAgentDaemon } from "./agent"
import { CrewHub } from "./hub"
import type { AgentRole } from "./protocol"

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("--")) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) {
      out[key] = true
    } else {
      out[key] = next
      i++
    }
  }
  return out
}

function printHelp(): void {
  console.log(`OpenCrew v2 — Render-hosted multi-sandbox ACP control plane for OpenCode crews

Usage:
  bun run hub   [--port 3100] [--host 0.0.0.0] [--token <secret>] [--password <pass>] [--db ./data/crew.db] [--max-hops 6]
  bun run agent --name <name> --role <boss|worker> --hub <ws-or-http-url> --token <secret> [--cwd <dir>] [--safe-mode]

Environment variables (Hub):
  PORT                 HTTP port (Render sets this automatically; default 3100)
  OPENCREW_PASSWORD    Human login password for Web UI (defaults to OPENCREW_TOKEN)
  OPENCREW_TOKEN       Shared Bearer token for agents & API curl calls
  OPENCREW_MASTER_KEY  AES-256-GCM master encryption key for Secrets & SSH Vault
  DATABASE_URL         Postgres connection string (optional; uses local SQLite if unset)
  OPENCREW_PUBLIC_URL  External HTTPS URL (auto-detects RENDER_EXTERNAL_URL)

Environment variables (Agent):
  OPENCREW_NAME        Agent name (boss, worker-2, worker-3, worker-4)
  OPENCREW_ROLE        boss | worker
  OPENCREW_HUB         Hub HTTPS or WSS URL
  OPENCREW_TOKEN       Shared Bearer token
  OPENCODE_PATH        Optional absolute path to opencode binary
`)
}

const [cmd, ...rest] = process.argv.slice(2)
const flags = parseFlags(rest)

if (!cmd || cmd === "help" || flags.help) {
  printHelp()
  process.exit(0)
}

if (cmd === "hub") {
  const port = Number(flags.port || process.env.PORT || process.env.OPENCREW_PORT || 3100)
  const host = String(flags.host || process.env.OPENCREW_HOST || "0.0.0.0")
  const token = String(flags.token || process.env.OPENCREW_TOKEN || randomBytes(18).toString("hex"))
  const password = String(flags.password || process.env.OPENCREW_PASSWORD || token)
  const masterKey = String(flags["master-key"] || process.env.OPENCREW_MASTER_KEY || token)
  const dbPath = resolve(String(flags.db || process.env.OPENCREW_DB || "./data/crew.db"))
  const databaseUrl = String(flags["database-url"] || process.env.DATABASE_URL || "")
  const publicUrl = String(flags["public-url"] || process.env.OPENCREW_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "")
  const maxHops = Number(flags["max-hops"] || process.env.OPENCREW_MAX_HOPS || 6)

  const hub = new CrewHub({
    port,
    host,
    token,
    password,
    masterKey,
    dbPath,
    databaseUrl,
    publicUrl,
    maxHops,
  })

  const info = await hub.start()
  console.log(`\nOpenCrew v2 Hub running at ${info.url} (storage=${info.dbKind})`)
  if (!process.env.OPENCREW_TOKEN) {
    console.log(`Generated Agent Token: ${token}`)
  }

  const shutdown = async () => {
    await hub.stop()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
} else if (cmd === "agent") {
  const name = String(flags.name || process.env.OPENCREW_NAME || "").trim()
  const role = String(flags.role || process.env.OPENCREW_ROLE || "worker").trim() as AgentRole
  const hubUrl = String(flags.hub || process.env.OPENCREW_HUB || "http://127.0.0.1:3100").trim()
  const token = String(flags.token || process.env.OPENCREW_TOKEN || "").trim()
  const cwd = resolve(String(flags.cwd || process.env.OPENCREW_CWD || process.cwd()))
  const acpCommand = flags["acp-cmd"] ? String(flags["acp-cmd"]) : undefined
  const acpArgs = flags["acp-args"] ? String(flags["acp-args"]).split(" ") : undefined
  const autoApprove = !flags["safe-mode"]

  if (!name || !token) {
    console.error("Error: --name and --token (or OPENCREW_NAME / OPENCREW_TOKEN) are required.")
    process.exit(1)
  }
  if (role !== "boss" && role !== "worker") {
    console.error("Error: --role must be 'boss' or 'worker'.")
    process.exit(1)
  }

  const daemon = new CrewAgentDaemon({
    name,
    role,
    hubUrl,
    token,
    cwd,
    acpCommand,
    acpArgs,
    autoApprove,
  })
  daemon.start()

  process.on("SIGINT", () => {
    daemon.stop()
    process.exit(0)
  })
  process.on("SIGTERM", () => {
    daemon.stop()
    process.exit(0)
  })
} else {
  console.error(`Unknown command: ${cmd}`)
  printHelp()
  process.exit(1)
}

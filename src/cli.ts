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
  console.log(`OpenCrew — Self-hosted multi-sandbox ACP chatroom for OpenCode crews

Usage:
  bun run hub   [--port 3100] [--host 0.0.0.0] [--token <secret>] [--db ./data/crew.db] [--max-hops 6]
  bun run agent --name <name> --role <boss|worker> --hub <ws-or-http-url> --token <secret> [--cwd <dir>] [--safe-mode]

Environment variables:
  OPENCREW_TOKEN   Shared secret token for Web UI and agents
  OPENCREW_HUB     Hub URL (e.g. ws://127.0.0.1:3100 or wss://your-tunnel.trycloudflare.com)
  OPENCODE_PATH    Optional absolute path to the opencode binary
`)
}

const [cmd, ...rest] = process.argv.slice(2)
const flags = parseFlags(rest)

if (!cmd || cmd === "help" || flags.help) {
  printHelp()
  process.exit(0)
}

if (cmd === "hub") {
  const port = Number(flags.port || process.env.OPENCREW_PORT || 3100)
  const host = String(flags.host || process.env.OPENCREW_HOST || "0.0.0.0")
  const token = String(flags.token || process.env.OPENCREW_TOKEN || randomBytes(18).toString("hex"))
  const dbPath = resolve(String(flags.db || process.env.OPENCREW_DB || "./data/crew.db"))
  const maxHops = Number(flags["max-hops"] || process.env.OPENCREW_MAX_HOPS || 6)

  const hub = new CrewHub({ port, host, token, dbPath, maxHops })
  const info = hub.start()

  console.log(`\nOpenCrew Hub running at ${info.url}`)
  console.log(`Access Token: ${token}`)
  console.log(`\nConnect your Boss (Sandbox #1):`)
  console.log(`  bun run agent -- --name boss --role boss --hub http://127.0.0.1:${info.port} --token ${token} --cwd /path/to/repo`)
  console.log(`\nConnect a Worker (Sandboxes #2-4):`)
  console.log(`  bun run agent -- --name worker-2 --role worker --hub ws://<HUB_HOST>:${info.port} --token ${token} --cwd /path/to/repo\n`)

  process.on("SIGINT", () => {
    hub.stop()
    process.exit(0)
  })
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
} else {
  console.error(`Unknown command: ${cmd}`)
  printHelp()
  process.exit(1)
}

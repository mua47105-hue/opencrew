#!/usr/bin/env bun
import { randomBytes } from "crypto"
import { existsSync, readFileSync } from "fs"
import { join, resolve } from "path"
import { CrewAgentDaemon } from "./agent"
import { CrewHub } from "./hub"
import type { AgentRole } from "./protocol"

function loadDotEnv(): void {
  const candidates = [join(import.meta.dir, "..", ".env"), resolve(".env")]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const text = readFileSync(file, "utf8")
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith("#")) continue
        const eq = line.indexOf("=")
        if (eq === -1) continue
        const key = line.slice(0, eq).trim()
        let val = line.slice(eq + 1).trim()
        if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
          val = val.slice(1, -1)
        }
        if (key && !(key in process.env)) {
          process.env[key] = val
        }
      }
    } catch {
      // Ignore unreadable .env
    }
  }
}

loadDotEnv()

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
  console.log(`OpenCrew v3.0 — Multi-Session ACP Mission Control for OpenCode Crews

Usage:
  bun run hub   [--port 3100] [--host 0.0.0.0] [--token <secret>] [--password <pass>] [--db ./data/crew.db] [--max-hops 6]
  bun run agent [--name <name>] [--role <boss|worker>] [--hub <url>] [--cwd <dir>] [--max-concurrent 2] [--safe-mode]
                (reads OPENCREW_TOKEN / OPENCREW_HUB / OPENCREW_NAME / OPENCREW_ROLE / OPENCREW_CWD from .env automatically)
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
  console.log(`\nOpenCrew v3.0 Hub running at ${info.url} (storage=${info.dbKind})`)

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
  const maxConcurrentSessions = flags["max-concurrent"]
    ? Number(flags["max-concurrent"])
    : Number(process.env.OPENCREW_MAX_CONCURRENT_SESSIONS || 2)

  if (!name || !token) {
    console.error("Error: OPENCREW_NAME and OPENCREW_TOKEN (via .env or flags) are required.")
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
    maxConcurrentSessions,
  })
  daemon.start()

  const stopDaemon = () => {
    daemon.stop()
    process.exit(0)
  }
  process.on("SIGINT", stopDaemon)
  process.on("SIGTERM", stopDaemon)
  process.on("SIGHUP", stopDaemon)
} else {
  console.error(`Unknown command: ${cmd}`)
  printHelp()
  process.exit(1)
}

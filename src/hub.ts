import type { ServerWebSocket } from "bun"
import { readFileSync } from "fs"
import { join } from "path"
import { CrewDB } from "./db"
import {
  extractMentions,
  type AgentInfo,
  type AgentToHubFrame,
  type ChatMessage,
  type CrewTask,
  type HubToAgentFrame,
  type HubToUiFrame,
  type TaskStatus,
  type UiToHubFrame,
} from "./protocol"

export interface HubOptions {
  port: number
  host: string
  token: string
  dbPath: string
  maxHops: number
}

interface SocketData {
  kind: "unauthenticated" | "ui" | "agent"
  agentName?: string
}

const VALID_STATUSES = new Set<TaskStatus>(["queued", "in_progress", "pr_ready", "done", "blocked"])

export function parseTaskMarkers(text: string): Array<Omit<CrewTask, "updatedAt">> {
  const results: Array<Omit<CrewTask, "updatedAt">> = []
  const markerRegex = /\[TASK\s+([^\]]+)\]/g
  for (const match of text.matchAll(markerRegex)) {
    const body = match[1]
    const fields: Record<string, string> = {}
    const kvRegex = /([a-zA-Z_]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g
    for (const kv of body.matchAll(kvRegex)) {
      fields[kv[1].toLowerCase()] = kv[2] ?? kv[3] ?? kv[4] ?? ""
    }
    if (!fields.id) continue
    const rawStatus = (fields.status || "in_progress") as TaskStatus
    results.push({
      id: fields.id,
      title: fields.title || fields.id,
      assignee: (fields.assignee || "").replace(/^@/, "").toLowerCase(),
      branch: fields.branch || "",
      status: VALID_STATUSES.has(rawStatus) ? rawStatus : "in_progress",
      prUrl: fields.pr || fields.prurl || "",
      notes: fields.notes || "",
    })
  }
  return results
}

export class CrewHub {
  readonly db: CrewDB
  readonly options: HubOptions
  private server: ReturnType<typeof Bun.serve<SocketData>> | null = null
  private uiSockets = new Set<ServerWebSocket<SocketData>>()
  private agentSockets = new Map<string, ServerWebSocket<SocketData>>()
  private webHtml: string

  constructor(options: HubOptions) {
    this.options = options
    this.db = new CrewDB(options.dbPath)
    this.db.markAllAgentsOffline()
    const htmlPath = join(import.meta.dir, "..", "web", "index.html")
    this.webHtml = readFileSync(htmlPath, "utf8")
  }

  start(): { port: number; url: string } {
    const self = this
    this.server = Bun.serve<SocketData>({
      port: this.options.port,
      hostname: this.options.host,
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === "/ws") {
          const upgraded = server.upgrade(req, { data: { kind: "unauthenticated" } })
          if (upgraded) return undefined
          return new Response("WebSocket upgrade failed", { status: 400 })
        }
        if (url.pathname === "/api/health") {
          return Response.json({
            ok: true,
            agents: self.db.listAgents().length,
            online: self.agentSockets.size,
          })
        }
        if (url.pathname === "/" || url.pathname === "/index.html") {
          return new Response(self.webHtml, {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        }
        return new Response("Not Found", { status: 404 })
      },
      websocket: {
        open(_ws) {
          // Wait for ui_auth or agent_register
        },
        message(ws, raw) {
          const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
          self.handleSocketMessage(ws, text)
        },
        close(ws) {
          self.handleSocketClose(ws)
        },
      },
    })

    const boundPort = this.server.port ?? this.options.port
    return {
      port: boundPort,
      url: `http://${this.options.host === "0.0.0.0" ? "127.0.0.1" : this.options.host}:${boundPort}`,
    }
  }

  stop(): void {
    for (const ws of this.uiSockets) ws.close()
    for (const ws of this.agentSockets.values()) ws.close()
    this.uiSockets.clear()
    this.agentSockets.clear()
    this.server?.stop(true)
    this.server = null
    this.db.close()
  }

  private sendUi(ws: ServerWebSocket<SocketData>, frame: HubToUiFrame): void {
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      // Ignore closed socket
    }
  }

  private broadcastUi(frame: HubToUiFrame): void {
    const encoded = JSON.stringify(frame)
    for (const ws of this.uiSockets) {
      try {
        ws.send(encoded)
      } catch {
        // Ignore
      }
    }
  }

  private sendAgent(name: string, frame: HubToAgentFrame): boolean {
    const ws = this.agentSockets.get(name)
    if (!ws) return false
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  private buildSnapshot(): HubToUiFrame {
    const channels = this.db.listChannels()
    const messagesByChannel: Record<string, ChatMessage[]> = {}
    for (const ch of channels) {
      messagesByChannel[ch] = this.db.getMessages(ch, 120)
    }
    return {
      type: "snapshot",
      channels,
      agents: this.db.listAgents(),
      messagesByChannel,
      tasks: this.db.listTasks(),
      maxHops: this.options.maxHops,
    }
  }

  private handleSocketClose(ws: ServerWebSocket<SocketData>): void {
    if (ws.data.kind === "ui") {
      this.uiSockets.delete(ws)
    } else if (ws.data.kind === "agent" && ws.data.agentName) {
      const name = ws.data.agentName
      if (this.agentSockets.get(name) === ws) {
        this.agentSockets.delete(name)
        this.db.setAgentStatus(name, "offline", null)
        this.broadcastUi({ type: "agents", agents: this.db.listAgents() })
      }
    }
  }

  private handleSocketMessage(ws: ServerWebSocket<SocketData>, raw: string): void {
    let frame: any
    try {
      frame = JSON.parse(raw)
    } catch {
      ws.send(JSON.stringify({ type: "error", message: "Invalid JSON frame" }))
      return
    }

    if (ws.data.kind === "unauthenticated") {
      if (frame.type === "ui_auth") {
        if (frame.token !== this.options.token) {
          this.sendUi(ws, { type: "error", message: "Invalid access token" })
          ws.close()
          return
        }
        ws.data.kind = "ui"
        this.uiSockets.add(ws)
        this.sendUi(ws, this.buildSnapshot())
        return
      }

      if (frame.type === "agent_register") {
        const reg = frame as Extract<AgentToHubFrame, { type: "agent_register" }>
        if (reg.token !== this.options.token) {
          ws.send(JSON.stringify({ type: "error", message: "Invalid access token" }))
          ws.close()
          return
        }
        const name = reg.name.trim().toLowerCase()
        if (!/^[a-z0-9_-]{1,32}$/.test(name)) {
          ws.send(JSON.stringify({ type: "error", message: "Invalid agent name" }))
          ws.close()
          return
        }

        // Replace stale connection if any
        const prev = this.agentSockets.get(name)
        if (prev && prev !== ws) {
          try {
            prev.close()
          } catch {
            // Ignore
          }
        }

        ws.data.kind = "agent"
        ws.data.agentName = name
        this.agentSockets.set(name, ws)

        const info: AgentInfo = {
          name,
          role: reg.role,
          status: "idle",
          cwd: reg.cwd,
          branch: reg.branch,
          host: reg.host,
          activeTool: null,
          lastSeen: Date.now(),
        }
        this.db.upsertAgent(info)

        ws.send(
          JSON.stringify({
            type: "registered",
            agent: info,
            maxHops: this.options.maxHops,
          } satisfies HubToAgentFrame),
        )
        this.broadcastUi({ type: "agents", agents: this.db.listAgents() })
        return
      }

      ws.send(JSON.stringify({ type: "error", message: "Authenticate first" }))
      return
    }

    if (ws.data.kind === "ui") {
      this.handleUiFrame(frame as UiToHubFrame)
      return
    }

    if (ws.data.kind === "agent" && ws.data.agentName) {
      this.handleAgentFrame(ws.data.agentName, frame as AgentToHubFrame)
    }
  }

  private handleUiFrame(frame: UiToHubFrame): void {
    switch (frame.type) {
      case "human_message": {
        const content = frame.content.trim()
        if (!content) return
        const channel = frame.channel || "main-board"
        const msg = this.db.insertMessage({
          channel,
          sender: "captain",
          senderType: "human",
          content,
          hopCount: 0,
        })
        this.broadcastUi({ type: "message", message: msg })
        this.routeMessage(msg)
        break
      }
      case "agent_control": {
        this.sendAgent(frame.agent, {
          type: "control",
          action: frame.action,
          channel: frame.channel,
        })
        break
      }
      case "task_upsert": {
        this.db.upsertTask(frame.task)
        this.broadcastUi({ type: "tasks", tasks: this.db.listTasks() })
        break
      }
      case "task_delete": {
        this.db.deleteTask(frame.id)
        this.broadcastUi({ type: "tasks", tasks: this.db.listTasks() })
        break
      }
      default:
        break
    }
  }

  private handleAgentFrame(agentName: string, frame: AgentToHubFrame): void {
    switch (frame.type) {
      case "agent_status": {
        this.db.setAgentStatus(agentName, frame.status, frame.activeTool, frame.branch)
        this.broadcastUi({ type: "agents", agents: this.db.listAgents() })
        break
      }
      case "agent_stream": {
        this.broadcastUi({ type: "stream", event: frame.event })
        break
      }
      case "task_upsert": {
        this.db.upsertTask(frame.task)
        this.broadcastUi({ type: "tasks", tasks: this.db.listTasks() })
        break
      }
      case "agent_message": {
        const content = frame.content.trim()
        if (!content) return
        const agent = this.db.listAgents().find((a) => a.name === agentName)
        const senderType = agent?.role === "boss" ? "boss" : "worker"

        // Parse any [TASK ...] markers in the agent's message
        const parsedTasks = parseTaskMarkers(content)
        if (parsedTasks.length > 0) {
          for (const t of parsedTasks) {
            this.db.upsertTask(t)
          }
          this.broadcastUi({ type: "tasks", tasks: this.db.listTasks() })
        }

        const msg = this.db.insertMessage({
          channel: frame.channel,
          sender: agentName,
          senderType,
          content,
          hopCount: frame.hopCount,
        })
        this.broadcastUi({ type: "message", message: msg })
        this.routeMessage(msg)
        break
      }
      default:
        break
    }
  }

  private routeMessage(msg: ChatMessage): void {
    const agents = this.db.listAgents()
    const onlineSet = new Set(this.agentSockets.keys())

    // Direct DM channel: dm:<agentName>
    if (msg.channel.startsWith("dm:")) {
      const target = msg.channel.slice(3)
      if (msg.sender !== target && onlineSet.has(target)) {
        this.dispatchToAgent(target, msg, agents)
      }
      return
    }

    // Group channel (#main-board or custom)
    const mentions = extractMentions(msg.content)
    const targets: string[] = []

    if (mentions.length > 0) {
      for (const m of mentions) {
        if (m === "all" && msg.senderType === "human") {
          for (const name of onlineSet) {
            if (!targets.includes(name)) targets.push(name)
          }
        } else if (onlineSet.has(m) && m !== msg.sender && !targets.includes(m)) {
          targets.push(m)
        }
      }
    } else if (msg.senderType === "human") {
      // Unmentioned human message in #main-board defaults to @boss if online
      const boss = agents.find((a) => a.role === "boss" && onlineSet.has(a.name))
      if (boss) targets.push(boss.name)
    }

    if (targets.length === 0) return

    // Anti-loop hop guard for agent-to-agent messages
    if (msg.senderType !== "human" && msg.hopCount >= this.options.maxHops) {
      const sysMsg = this.db.insertMessage({
        channel: msg.channel,
        sender: "system",
        senderType: "system",
        content: `Hop limit (${this.options.maxHops}) reached for automated agent-to-agent mentions. Mention an agent yourself to continue.`,
        hopCount: msg.hopCount,
      })
      this.broadcastUi({ type: "message", message: sysMsg })
      return
    }

    for (const target of targets) {
      this.dispatchToAgent(target, msg, agents)
    }
  }

  private dispatchToAgent(target: string, msg: ChatMessage, agents: AgentInfo[]): void {
    const recentContext = this.db.getMessages(msg.channel, 20)
    const tasks = this.db.listTasks()
    this.sendAgent(target, {
      type: "dispatch_prompt",
      channel: msg.channel,
      message: msg,
      recentContext,
      agents,
      tasks,
    })
  }
}

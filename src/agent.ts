import { execSync } from "child_process"
import { readFileSync } from "fs"
import { hostname } from "os"
import { join } from "path"
import { ACPClient, type ACPToolEvent } from "./acp-client"
import type {
  AgentInfo,
  AgentRole,
  AgentToHubFrame,
  ChatMessage,
  CrewTask,
  HubToAgentFrame,
} from "./protocol"

export interface AgentDaemonOptions {
  name: string
  role: AgentRole
  hubUrl: string
  token: string
  cwd: string
  acpCommand?: string
  acpArgs?: string[]
  autoApprove?: boolean
}

function detectGitBranch(cwd: string): string {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim()
  } catch {
    return ""
  }
}

function loadRolePrompt(role: AgentRole, name: string): string {
  const file = join(import.meta.dir, "..", "prompts", role === "boss" ? "boss.md" : "worker.md")
  try {
    return readFileSync(file, "utf8").replaceAll("{{NAME}}", name)
  } catch {
    return `You are @${name} (${role}) in OpenCrew.`
  }
}

export class CrewAgentDaemon {
  private opts: AgentDaemonOptions
  private ws: WebSocket | null = null
  private stopped = false
  private reconnectDelayMs = 1000
  private clientsByChannel = new Map<string, ACPClient>()
  private primedChannels = new Set<string>()
  private queue: Array<Extract<HubToAgentFrame, { type: "dispatch_prompt" }>> = []
  private busy = false
  private currentChannel: string | null = null
  private rolePrompt: string

  constructor(opts: AgentDaemonOptions) {
    this.opts = {
      ...opts,
      name: opts.name.trim().toLowerCase(),
    }
    this.rolePrompt = loadRolePrompt(this.opts.role, this.opts.name)
  }

  start(): void {
    this.stopped = false
    this.connectWs()
  }

  stop(): void {
    this.stopped = true
    for (const client of this.clientsByChannel.values()) {
      client.disconnect()
    }
    this.clientsByChannel.clear()
    this.primedChannels.clear()
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // Ignore
      }
      this.ws = null
    }
  }

  private normalizeWsUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, "")
    if (trimmed.startsWith("http://")) return `ws://${trimmed.slice(7)}/ws`
    if (trimmed.startsWith("https://")) return `wss://${trimmed.slice(8)}/ws`
    if (trimmed.endsWith("/ws")) return trimmed
    return `${trimmed}/ws`
  }

  private connectWs(): void {
    if (this.stopped) return
    const wsUrl = this.normalizeWsUrl(this.opts.hubUrl)
    console.log(`[agent:${this.opts.name}] Connecting to ${wsUrl} ...`)
    const ws = new WebSocket(wsUrl)
    this.ws = ws

    ws.addEventListener("open", () => {
      this.reconnectDelayMs = 1000
      this.send({
        type: "agent_register",
        token: this.opts.token,
        name: this.opts.name,
        role: this.opts.role,
        cwd: this.opts.cwd,
        branch: detectGitBranch(this.opts.cwd),
        host: hostname(),
      })
    })

    ws.addEventListener("message", (ev) => {
      try {
        const frame = JSON.parse(String(ev.data)) as HubToAgentFrame
        this.handleHubFrame(frame)
      } catch {
        // Ignore malformed frame
      }
    })

    ws.addEventListener("close", () => {
      if (this.stopped) return
      console.log(`[agent:${this.opts.name}] Disconnected. Reconnecting in ${this.reconnectDelayMs}ms...`)
      setTimeout(() => this.connectWs(), this.reconnectDelayMs)
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 15000)
    })

    ws.addEventListener("error", () => {
      // Close event handles reconnect
    })
  }

  private send(frame: AgentToHubFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame))
    }
  }

  private handleHubFrame(frame: HubToAgentFrame): void {
    switch (frame.type) {
      case "registered": {
        console.log(
          `[agent:${this.opts.name}] Online as ${frame.agent.role} (cwd=${frame.agent.cwd}, branch=${frame.agent.branch || "none"})`,
        )
        break
      }
      case "error": {
        console.error(`[agent:${this.opts.name}] Hub error: ${frame.message}`)
        break
      }
      case "control": {
        if (frame.action === "ping") {
          this.send({ type: "pong" })
          return
        }
        if (frame.action === "cancel") {
          const target = frame.channel ?? this.currentChannel
          if (target) {
            this.clientsByChannel.get(target)?.cancel()
          }
          return
        }
        if (frame.action === "reset") {
          const target = frame.channel
          if (target) {
            this.clientsByChannel.get(target)?.resetSession().catch(() => {})
            this.primedChannels.delete(target)
          } else {
            for (const client of this.clientsByChannel.values()) {
              client.resetSession().catch(() => {})
            }
            this.primedChannels.clear()
          }
          return
        }
        break
      }
      case "dispatch_prompt": {
        this.queue.push(frame)
        void this.drainQueue()
        break
      }
    }
  }

  private getOrCreateClient(channel: string): ACPClient {
    let client = this.clientsByChannel.get(channel)
    if (!client) {
      client = new ACPClient({
        cwd: this.opts.cwd,
        command: this.opts.acpCommand,
        args: this.opts.acpArgs,
        autoApprove: this.opts.autoApprove ?? true,
      })
      client.on("close", () => {
        this.primedChannels.delete(channel)
      })
      this.clientsByChannel.set(channel, client)
    }
    return client
  }

  private buildPrompt(frame: Extract<HubToAgentFrame, { type: "dispatch_prompt" }>): string {
    const isFirstTurn = !this.primedChannels.has(frame.channel)
    const parts: string[] = []

    if (isFirstTurn) {
      parts.push(this.rolePrompt)
      parts.push(`Workspace directory: ${this.opts.cwd}`)
    }

    const roster = frame.agents
      .map((a: AgentInfo) => `- @${a.name} (${a.role}, status=${a.status}, branch=${a.branch || "none"})`)
      .join("\n")
    parts.push(`Connected fleet:\n${roster}`)

    if (frame.tasks.length > 0) {
      const taskLines = frame.tasks
        .map((t: CrewTask) => `- [${t.id}] ${t.title} | assignee=@${t.assignee || "unassigned"} | branch=${t.branch || "-"} | status=${t.status}`)
        .join("\n")
      parts.push(`Current Task Board:\n${taskLines}`)
    }

    if (frame.recentContext.length > 1) {
      const history = frame.recentContext
        .slice(-10, -1)
        .map((m: ChatMessage) => `[${m.sender}]: ${m.content}`)
        .join("\n")
      if (history) {
        parts.push(`Recent messages in #${frame.channel}:\n${history}`)
      }
    }

    parts.push(`Incoming message in #${frame.channel} from ${frame.message.sender}:\n${frame.message.content}`)
    return parts.join("\n\n")
  }

  private async drainQueue(): Promise<void> {
    if (this.busy) return
    const next = this.queue.shift()
    if (!next) return

    this.busy = true
    this.currentChannel = next.channel
    const streamId = `${this.opts.name}-${Date.now()}`
    const client = this.getOrCreateClient(next.channel)

    this.send({
      type: "agent_status",
      status: "working",
      activeTool: "thinking",
      branch: detectGitBranch(this.opts.cwd),
    })
    this.send({
      type: "agent_stream",
      event: { channel: next.channel, agent: this.opts.name, streamId, kind: "start" },
    })

    const onChunk = (text: string) => {
      this.send({
        type: "agent_stream",
        event: { channel: next.channel, agent: this.opts.name, streamId, kind: "chunk", text },
      })
    }

    const onTool = (tool: ACPToolEvent) => {
      const badge = tool.detail ? `${tool.toolName}: ${tool.detail}` : tool.toolName
      this.send({
        type: "agent_status",
        status: "working",
        activeTool: tool.status === "completed" ? "thinking" : badge,
        branch: detectGitBranch(this.opts.cwd),
      })
      this.send({
        type: "agent_stream",
        event: {
          channel: next.channel,
          agent: this.opts.name,
          streamId,
          kind: "tool",
          toolName: tool.toolName,
          toolStatus: tool.status,
          toolDetail: tool.detail,
        },
      })
    }

    client.on("chunk", onChunk)
    client.on("tool", onTool)

    try {
      const promptText = this.buildPrompt(next)
      const reply = await client.prompt(promptText)
      this.primedChannels.add(next.channel)

      this.send({
        type: "agent_stream",
        event: { channel: next.channel, agent: this.opts.name, streamId, kind: "end" },
      })

      if (reply) {
        this.send({
          type: "agent_message",
          channel: next.channel,
          content: reply,
          hopCount: next.message.hopCount + 1,
        })
      }

      this.send({
        type: "agent_status",
        status: "idle",
        activeTool: null,
        branch: detectGitBranch(this.opts.cwd),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.send({
        type: "agent_stream",
        event: { channel: next.channel, agent: this.opts.name, streamId, kind: "error", text: msg },
      })
      this.send({
        type: "agent_message",
        channel: next.channel,
        content: `Error running OpenCode ACP turn: ${msg}`,
        hopCount: next.message.hopCount + 1,
      })
      this.send({
        type: "agent_status",
        status: "error",
        activeTool: null,
        branch: detectGitBranch(this.opts.cwd),
      })
    } finally {
      client.off("chunk", onChunk)
      client.off("tool", onTool)
      this.busy = false
      this.currentChannel = null
      if (this.queue.length > 0) {
        void this.drainQueue()
      }
    }
  }
}

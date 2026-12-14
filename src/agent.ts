import { execSync } from "child_process"
import { readFileSync } from "fs"
import { hostname } from "os"
import { join } from "path"
import { ACPClient, findOpencodeBinary, type ACPToolEvent } from "./acp-client"
import type {
  AgentInfo,
  AgentRole,
  AgentToHubFrame,
  AuthStatus,
  ChatMessage,
  CrewTask,
  HubToAgentFrame,
  ReasoningEffort,
  SharedFileMeta,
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
  model?: string
  reasoningEffort?: ReasoningEffort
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

function detectOpencodeAuth(acpCommand?: string): AuthStatus {
  if (acpCommand && acpCommand !== "opencode") return "ready"
  const classify = (text: string): AuthStatus => {
    if (/0 credentials|no credentials|not logged in|no authenticated integrations/i.test(text)) return "needs_login"
    if (/stored|oauth|api|token|key/i.test(text)) return "ready"
    return text.trim().length > 0 ? "needs_login" : "unknown"
  }
  try {
    const bin = findOpencodeBinary()
    const out = execSync(`"${bin}" auth list`, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    }).toString("utf8")
    return classify(out)
  } catch (err: any) {
    const combined = `${err?.stdout || ""}\n${err?.stderr || ""}`
    return classify(combined)
  }
}

function detectAvailableModels(acpCommand?: string): string[] {
  if (acpCommand && acpCommand !== "opencode") return ["mock/default"]
  try {
    const bin = findOpencodeBinary()
    const out = execSync(`"${bin}" models`, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 6000,
    }).toString("utf8")
    const found = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(l))
    return Array.from(new Set(found)).slice(0, 60)
  } catch {
    return []
  }
}

function isRateLimitError(msg: string): boolean {
  return /free usage limit|rate.?limit|quota exceeded|too many requests|\b429\b|-32603/i.test(msg)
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
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private currentModel: string
  private currentReasoning: ReasoningEffort
  private availableModels: string[] = []

  constructor(opts: AgentDaemonOptions) {
    this.opts = {
      ...opts,
      name: opts.name.trim().toLowerCase(),
    }
    this.rolePrompt = loadRolePrompt(this.opts.role, this.opts.name)
    this.currentModel = opts.model ?? process.env.OPENCODE_MODEL ?? ""
    this.currentReasoning = opts.reasoningEffort ?? "default"
  }

  start(): void {
    this.stopped = false
    this.availableModels = detectAvailableModels(this.opts.acpCommand)
    this.connectWs()

    // While actively working, ping Render /api/health every 4 minutes so free-tier hub never sleeps mid-task
    this.keepaliveTimer = setInterval(() => {
      if (!this.busy) return
      const httpBase = this.normalizeHttpUrl(this.opts.hubUrl)
      fetch(`${httpBase}/api/health`).catch(() => {})
    }, 4 * 60 * 1000)
  }

  stop(): void {
    this.stopped = true
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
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

  private normalizeHttpUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, "").replace(/\/ws$/, "")
    if (trimmed.startsWith("ws://")) return `http://${trimmed.slice(5)}`
    if (trimmed.startsWith("wss://")) return `https://${trimmed.slice(6)}`
    return trimmed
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
      const authStatus = detectOpencodeAuth(this.opts.acpCommand)
      this.send({
        type: "agent_register",
        token: this.opts.token,
        name: this.opts.name,
        role: this.opts.role,
        cwd: this.opts.cwd,
        branch: detectGitBranch(this.opts.cwd),
        host: hostname(),
        authStatus,
        model: this.currentModel,
        reasoningEffort: this.currentReasoning,
        availableModels: this.availableModels,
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

  private async applyRuntimeConfig(model?: string, reasoningEffort?: ReasoningEffort): Promise<void> {
    if (model !== undefined) this.currentModel = model.trim()
    if (reasoningEffort !== undefined) this.currentReasoning = reasoningEffort

    for (const client of this.clientsByChannel.values()) {
      if (this.currentModel) {
        await client.setModel(this.currentModel)
      }
      if (this.currentReasoning) {
        await client.setReasoningEffort(this.currentReasoning)
      }
    }

    this.send({
      type: "agent_status",
      status: this.busy ? "working" : "idle",
      activeTool: this.busy ? "running" : null,
      model: this.currentModel,
      reasoningEffort: this.currentReasoning,
      availableModels: this.availableModels,
    })
  }

  private handleHubFrame(frame: HubToAgentFrame): void {
    switch (frame.type) {
      case "registered": {
        console.log(
          `[agent:${this.opts.name}] Online as ${frame.agent.role} (cwd=${frame.agent.cwd}, branch=${frame.agent.branch || "none"}, auth=${frame.agent.authStatus}, model=${frame.agent.model || "default"})`,
        )
        if (frame.agent.model) this.currentModel = frame.agent.model
        if (frame.agent.reasoningEffort) this.currentReasoning = frame.agent.reasoningEffort
        break
      }
      case "error": {
        console.error(`[agent:${this.opts.name}] Hub error: ${frame.message}`)
        break
      }
      case "control": {
        if (frame.action === "ping") {
          this.send({ type: "pong", ts: frame.ts ?? Date.now() })
          return
        }
        if (frame.action === "set_config") {
          void this.applyRuntimeConfig(frame.model, frame.reasoningEffort)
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
      const httpHub = this.normalizeHttpUrl(this.opts.hubUrl)
      const acpArgs = this.opts.acpArgs
        ? [...this.opts.acpArgs]
        : this.currentModel
          ? ["acp", "--model", this.currentModel]
          : ["acp"]
      client = new ACPClient({
        cwd: this.opts.cwd,
        command: this.opts.acpCommand,
        args: acpArgs,
        autoApprove: this.opts.autoApprove ?? true,
        env: {
          ...process.env,
          OPENCREW_HUB: httpHub,
          OPENCREW_TOKEN: this.opts.token,
          OPENCREW_AGENT: this.opts.name,
          ...(this.currentModel ? { OPENCODE_MODEL: this.currentModel } : {}),
          ...(this.currentReasoning !== "default" ? { OPENCODE_REASONING_EFFORT: this.currentReasoning } : {}),
        },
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
    const httpHub = this.normalizeHttpUrl(this.opts.hubUrl)

    if (isFirstTurn) {
      parts.push(this.rolePrompt)
      parts.push(`Workspace directory: ${this.opts.cwd}\nHub URL: ${httpHub} (env vars OPENCREW_HUB and OPENCREW_TOKEN are set for Shared File Vault curl access)`)
    }

    if (this.currentReasoning && this.currentReasoning !== "default") {
      const guidance: Record<ReasoningEffort, string> = {
        default: "",
        low: "Reasoning effort: LOW — be concise, direct, and fast; skip long deliberation.",
        medium: "Reasoning effort: MEDIUM — balance speed and verification.",
        high: "Reasoning effort: HIGH — think step-by-step, verify edge cases, and run tests before concluding.",
        xhigh: "Reasoning effort: MAX — perform deep architectural & edge-case analysis, double-check every assumption, and run exhaustive verification.",
      }
      parts.push(`[Runtime Control] ${guidance[this.currentReasoning]}`)
    }

    const roster = frame.agents
      .map((a: AgentInfo) => `- @${a.name} (${a.role}, status=${a.status}${a.rateLimited ? ", RATE_LIMITED" : ""}, model=${a.model || "default"}, branch=${a.branch || "none"})`)
      .join("\n")
    parts.push(`Connected fleet:\n${roster}`)

    if (frame.tasks.length > 0) {
      const taskLines = frame.tasks
        .map((t: CrewTask) => `- [${t.id}] ${t.title} | assignee=@${t.assignee || "unassigned"} | branch=${t.branch || "-"} | status=${t.status}`)
        .join("\n")
      parts.push(`Current Task Board:\n${taskLines}`)
    }

    if (frame.files && frame.files.length > 0) {
      const fileLines = frame.files
        .slice(0, 15)
        .map((f: SharedFileMeta) => `- [${f.id}] ${f.filename} (${Math.ceil(f.sizeBytes / 1024)} KB, by ${f.uploadedBy}) -> curl -H "Authorization: Bearer $OPENCREW_TOKEN" "$OPENCREW_HUB/api/files/${f.id}/download" -o "${f.filename}"`)
        .join("\n")
      parts.push(`Shared File Vault:\n${fileLines}`)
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
      model: this.currentModel,
      reasoningEffort: this.currentReasoning,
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
      if (this.currentModel) await client.setModel(this.currentModel)
      if (this.currentReasoning !== "default") await client.setReasoningEffort(this.currentReasoning)

      const promptText = this.buildPrompt(next)
      const reply = await client.prompt(promptText)
      this.primedChannels.add(next.channel)

      if (client.availableModels.length > 0) {
        this.availableModels = Array.from(new Set([...client.availableModels, ...this.availableModels])).slice(0, 60)
      }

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
        availableModels: this.availableModels,
        rateLimited: false,
        lastError: null,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const rateLimited = isRateLimitError(msg)

      this.send({
        type: "agent_stream",
        event: { channel: next.channel, agent: this.opts.name, streamId, kind: "error", text: msg },
      })
      // Emit structured agent_error so Hub deduplicates storms and posts as system notice (not chatter-triggering agent_message)
      this.send({
        type: "agent_error",
        channel: next.channel,
        code: rateLimited ? "rate_limit" : "acp_error",
        message: msg,
      })
      // Return cleanly to idle (never permanently wedged in error!) while exposing rateLimited + lastError telemetry
      this.send({
        type: "agent_status",
        status: "idle",
        activeTool: null,
        branch: detectGitBranch(this.opts.cwd),
        rateLimited,
        lastError: msg.slice(0, 200),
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

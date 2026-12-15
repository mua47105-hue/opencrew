import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { hostname } from "os"
import { dirname, join } from "path"
import { ACPClient, findOpencodeBinary, type ACPToolEvent } from "./acp-client"
import type {
  AgentInfo,
  AgentRole,
  AgentToHubFrame,
  AuthStatus,
  ChatMessage,
  CrewSession,
  CrewTask,
  HubToAgentFrame,
  ReasoningEffort,
  SharedFileMeta,
} from "./protocol"

type DispatchFrame = Extract<HubToAgentFrame, { type: "dispatch_prompt" }>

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
  maxConcurrentSessions?: number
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
  private channelQueues = new Map<string, DispatchFrame[]>()
  private activeChannels = new Set<string>()
  private activeToolsByChannel = new Map<string, string>()
  private maxConcurrentSessions: number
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
    const rawCap = opts.maxConcurrentSessions ?? Number(process.env.OPENCREW_MAX_CONCURRENT_SESSIONS || 2)
    this.maxConcurrentSessions = Number.isFinite(rawCap) ? Math.max(1, Math.min(4, Math.floor(rawCap))) : 2
  }

  start(): void {
    this.stopped = false
    this.availableModels = detectAvailableModels(this.opts.acpCommand)
    this.connectWs()

    // While actively working, ping Render /api/health every 4 minutes so free-tier hub never sleeps mid-task
    this.keepaliveTimer = setInterval(() => {
      if (this.activeChannels.size === 0) return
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
    this.channelQueues.clear()
    this.activeChannels.clear()
    this.activeToolsByChannel.clear()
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

  private resolveSessionCwd(channel: string): string {
    if (!channel || channel === "main-board" || channel.startsWith("dm:")) {
      try {
        mkdirSync(this.opts.cwd, { recursive: true })
      } catch {}
      return this.opts.cwd
    }
    const safeSlug = channel.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()
    const sessionDir = join(dirname(this.opts.cwd), "sessions", safeSlug)
    try {
      mkdirSync(sessionDir, { recursive: true })
    } catch {}
    return sessionDir
  }

  /**
   * Keeps an up-to-date OpenCrew capability block inside <sessionCwd>/AGENTS.md
   * so OpenCode AND any internal sub-agents it spawns natively know all crew tools,
   * isolated-disk rules, sub-agent delegation guidance, and Live Preview commands.
   */
  private syncWorkspaceAgentsMd(channel: string, cwd: string, session?: CrewSession): void {
    // Only write inside real project/session workspaces (skip if mock ACP test without writable dir)
    if (this.opts.acpCommand && this.opts.acpCommand !== "opencode") return
    try {
      const filePath = join(cwd, "AGENTS.md")
      const startMarker = "<!-- OPENCREW:CONTEXT:START -->"
      const endMarker = "<!-- OPENCREW:CONTEXT:END -->"
      const httpHub = this.normalizeHttpUrl(this.opts.hubUrl)
      const slug = channel.startsWith("dm:") ? "main-board" : channel

      const block = [
        startMarker,
        `# OpenCrew Sandbox Context (@${this.opts.name} — ${this.opts.role})`,
        ``,
        `- **Agent:** \`@${this.opts.name}\` (${this.opts.role})`,
        `- **Session:** \`${slug}\`${session?.title ? ` — ${session.title}` : ""}`,
        `- **Workspace:** \`${cwd}\``,
        session?.repoUrl ? `- **Repo URL:** ${session.repoUrl}` : null,
        session?.previewUrl ? `- **Current Preview:** ${session.previewUrl}` : null,
        session?.brief ? `- **Session Brief:** ${session.brief}` : null,
        ``,
        `## Sandbox & Sub-Agent Capabilities`,
        `- You run in an **isolated Linux sandbox** (separate disk & network from other crew sandboxes). Other agents CANNOT see your local uncommitted files.`,
        `- **Internal Sub-Agents:** You can natively spawn OpenCode sub-agents (\`task\` / explore / general) inside this sandbox to parallelize codebase exploration, independent module implementation, or QA/review without bloating main context.`,
        `- **Handoffs:** Share code via Git branches (\`crew/<task-id>\`) or upload bundles/artifacts to the Shared File Vault.`,
        ``,
        `## OpenCrew Hub Commands (env vars \`OPENCREW_HUB\`, \`OPENCREW_TOKEN\`, \`OPENCREW_SESSION\` are pre-set)`,
        `- **Upload to File Vault:** \`curl -fsSL -X POST -H "Authorization: Bearer $OPENCREW_TOKEN" -F "file=@<path>" -F "uploadedBy=${this.opts.name}" -F "sessionSlug=${slug}" "${httpHub}/api/files"\``,
        `- **Download from File Vault:** \`curl -fsSL -H "Authorization: Bearer $OPENCREW_TOKEN" "${httpHub}/api/files/<id>/download" -o <filename>\``,
        `- **Publish Static Live Preview (dist/):** \`tar -czf /tmp/preview.tar.gz -C dist . && curl -fsSL -X POST -H "Authorization: Bearer $OPENCREW_TOKEN" -F "bundle=@/tmp/preview.tar.gz" "${httpHub}/api/sessions/${slug}/preview"\``,
        `- **Publish Single HTML Preview:** \`curl -fsSL -X POST -H "Authorization: Bearer $OPENCREW_TOKEN" -F "file=@index.html" "${httpHub}/api/sessions/${slug}/preview"\``,
        `- **Task Board Marker:** \`[TASK id=task-1 title="..." assignee=${this.opts.name} branch=crew/x status=in_progress]\``,
        `- **External Preview Marker:** \`[PREVIEW url="https://..."]\``,
        `- **Mention Discipline:** Never put \`@agent\` inside status tables or passive summaries; use plain names unless actively dispatching work.`,
        endMarker,
      ]
        .filter((line) => line !== null)
        .join("\n")

      let existing = ""
      if (existsSync(filePath)) {
        existing = readFileSync(filePath, "utf8")
      }
      const startIdx = existing.indexOf(startMarker)
      const endIdx = existing.indexOf(endMarker)
      let nextContent: string
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        nextContent = existing.slice(0, startIdx) + block + existing.slice(endIdx + endMarker.length)
      } else if (existing.trim().length > 0) {
        nextContent = `${existing.trimEnd()}\n\n${block}\n`
      } else {
        nextContent = `${block}\n`
      }
      if (nextContent !== existing) {
        writeFileSync(filePath, nextContent, "utf8")
      }
    } catch {
      // Non-fatal if workspace is read-only
    }
  }

  private emitStatusSummary(extra?: {
    branch?: string
    rateLimited?: boolean
    lastError?: string | null
    includeModels?: boolean
  }): void {
    const activeList = Array.from(this.activeChannels)
    const isWorking = activeList.length > 0
    const firstTool = isWorking
      ? Array.from(this.activeToolsByChannel.entries())
          .map(([ch, tool]) => (activeList.length > 1 ? `[#${ch}] ${tool}` : tool))
          .join(" | ") || "thinking"
      : null

    this.send({
      type: "agent_status",
      status: isWorking ? "working" : "idle",
      activeTool: firstTool,
      activeChannels: activeList,
      branch: extra?.branch ?? detectGitBranch(this.opts.cwd),
      model: this.currentModel,
      reasoningEffort: this.currentReasoning,
      ...(extra?.includeModels ? { availableModels: this.availableModels } : {}),
      ...(extra?.rateLimited !== undefined ? { rateLimited: extra.rateLimited } : {}),
      ...(extra?.lastError !== undefined ? { lastError: extra.lastError } : {}),
    })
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

    this.emitStatusSummary({ includeModels: true })
  }

  private handleHubFrame(frame: HubToAgentFrame): void {
    switch (frame.type) {
      case "registered": {
        console.log(
          `[agent:${this.opts.name}] Online as ${frame.agent.role} (cwd=${frame.agent.cwd}, maxConcurrent=${this.maxConcurrentSessions}, auth=${frame.agent.authStatus}, model=${frame.agent.model || "default"})`,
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
          if (frame.channel) {
            this.clientsByChannel.get(frame.channel)?.cancel()
          } else {
            for (const ch of this.activeChannels) {
              this.clientsByChannel.get(ch)?.cancel()
            }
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
        const list = this.channelQueues.get(frame.channel) ?? []
        list.push(frame)
        this.channelQueues.set(frame.channel, list)
        this.scheduleQueues()
        break
      }
    }
  }

  private getOrCreateClient(channel: string, sessionCwd: string): ACPClient {
    let client = this.clientsByChannel.get(channel)
    if (!client) {
      const httpHub = this.normalizeHttpUrl(this.opts.hubUrl)
      const acpArgs = this.opts.acpArgs ? [...this.opts.acpArgs] : ["acp"]
      const sessionSlug = channel.startsWith("dm:") ? "main-board" : channel
      client = new ACPClient({
        cwd: sessionCwd,
        command: this.opts.acpCommand,
        args: acpArgs,
        autoApprove: this.opts.autoApprove ?? true,
        env: {
          ...process.env,
          OPENCREW_HUB: httpHub,
          OPENCREW_TOKEN: this.opts.token,
          OPENCREW_AGENT: this.opts.name,
          OPENCREW_SESSION: sessionSlug,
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

  private buildPrompt(frame: DispatchFrame, sessionCwd: string): string {
    const isFirstTurn = !this.primedChannels.has(frame.channel)
    const parts: string[] = []
    const httpHub = this.normalizeHttpUrl(this.opts.hubUrl)
    const sessionSlug = frame.channel.startsWith("dm:") ? "main-board" : frame.channel

    if (isFirstTurn) {
      parts.push(this.rolePrompt)
      const sessionMeta = [
        `Session: #${sessionSlug}${frame.session?.title ? ` (${frame.session.title})` : ""}`,
        `Workspace directory: ${sessionCwd}`,
        `Hub URL: ${httpHub} (env vars OPENCREW_HUB, OPENCREW_TOKEN, OPENCREW_SESSION are set)`,
        frame.session?.repoUrl ? `Session Repo URL: ${frame.session.repoUrl}` : null,
        frame.session?.previewUrl ? `Current Live Preview: ${frame.session.previewUrl}` : null,
        frame.session?.brief ? `Session Brief:\n${frame.session.brief}` : null,
      ]
        .filter(Boolean)
        .join("\n")
      parts.push(sessionMeta)
    } else if (frame.session?.brief) {
      parts.push(`[Session #${sessionSlug} Brief]: ${frame.session.brief}`)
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
      .map((a: AgentInfo) => {
        const chTag = a.activeChannels && a.activeChannels.length > 0 ? `, active=[${a.activeChannels.join(",")}]` : ""
        return `- ${a.name} (${a.role}, status=${a.status}${chTag}${a.rateLimited ? ", RATE_LIMITED" : ""}, model=${a.model || "default"}, branch=${a.branch || "none"})`
      })
      .join("\n")
    parts.push(`Connected fleet (plain names — use @name ONLY when dispatching active work):\n${roster}`)

    if (frame.tasks.length > 0) {
      const taskLines = frame.tasks
        .map((t: CrewTask) => `- [${t.id}] ${t.title} | assignee=${t.assignee || "unassigned"} | branch=${t.branch || "-"} | status=${t.status}`)
        .join("\n")
      parts.push(`Session Task Board:\n${taskLines}`)
    }

    if (frame.files && frame.files.length > 0) {
      const fileLines = frame.files
        .slice(0, 15)
        .map(
          (f: SharedFileMeta) =>
            `- [vault:${f.id}] ${f.filename} (${Math.ceil(f.sizeBytes / 1024)} KB, by ${f.uploadedBy}) -> curl -fsSL -H "Authorization: Bearer $OPENCREW_TOKEN" "$OPENCREW_HUB/api/files/${f.id}/download" -o "${f.filename}"`,
        )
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

  private scheduleQueues(): void {
    if (this.stopped) return
    for (const [channel, queue] of this.channelQueues.entries()) {
      if (this.activeChannels.size >= this.maxConcurrentSessions) break
      if (this.activeChannels.has(channel)) continue
      if (queue.length === 0) continue
      const next = queue.shift()!
      void this.runChannelTurn(channel, next)
    }
  }

  private async runChannelTurn(channel: string, next: DispatchFrame): Promise<void> {
    this.activeChannels.add(channel)
    this.activeToolsByChannel.set(channel, "thinking")

    const sessionCwd = this.resolveSessionCwd(channel)
    this.syncWorkspaceAgentsMd(channel, sessionCwd, next.session)

    const streamId = `${this.opts.name}-${channel}-${Date.now()}`
    const client = this.getOrCreateClient(channel, sessionCwd)

    this.emitStatusSummary({ branch: detectGitBranch(sessionCwd) })
    this.send({
      type: "agent_stream",
      event: { channel, agent: this.opts.name, streamId, kind: "start" },
    })

    const onChunk = (text: string) => {
      this.send({
        type: "agent_stream",
        event: { channel, agent: this.opts.name, streamId, kind: "chunk", text },
      })
    }

    const onThought = (text: string) => {
      this.send({
        type: "agent_stream",
        event: { channel, agent: this.opts.name, streamId, kind: "thought", text },
      })
    }

    const onTool = (tool: ACPToolEvent) => {
      const badge = tool.detail ? `${tool.toolName}: ${tool.detail}` : tool.toolName
      this.activeToolsByChannel.set(channel, tool.status === "completed" ? "thinking" : badge)
      this.emitStatusSummary({ branch: detectGitBranch(sessionCwd) })
      this.send({
        type: "agent_stream",
        event: {
          channel,
          agent: this.opts.name,
          streamId,
          kind: "tool",
          toolCallId: tool.toolCallId,
          toolName: tool.toolName,
          toolStatus: tool.status,
          toolDetail: tool.detail,
        },
      })
    }

    client.on("chunk", onChunk)
    client.on("thought", onThought)
    client.on("tool", onTool)

    try {
      if (this.currentModel) await client.setModel(this.currentModel)
      if (this.currentReasoning !== "default") await client.setReasoningEffort(this.currentReasoning)

      const promptText = this.buildPrompt(next, sessionCwd)
      const reply = await client.prompt(promptText)
      this.primedChannels.add(channel)

      if (client.availableModels.length > 0) {
        this.availableModels = Array.from(new Set([...client.availableModels, ...this.availableModels])).slice(0, 60)
      }

      this.send({
        type: "agent_stream",
        event: { channel, agent: this.opts.name, streamId, kind: "end" },
      })

      if (reply) {
        this.send({
          type: "agent_message",
          channel,
          content: reply,
          hopCount: next.message.hopCount + 1,
        })
      }

      this.activeChannels.delete(channel)
      this.activeToolsByChannel.delete(channel)
      this.emitStatusSummary({
        branch: detectGitBranch(sessionCwd),
        includeModels: true,
        rateLimited: false,
        lastError: null,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const rateLimited = isRateLimitError(msg)

      this.send({
        type: "agent_stream",
        event: { channel, agent: this.opts.name, streamId, kind: "error", text: msg },
      })
      this.send({
        type: "agent_error",
        channel,
        code: rateLimited ? "rate_limit" : "acp_error",
        message: msg,
      })

      this.activeChannels.delete(channel)
      this.activeToolsByChannel.delete(channel)
      this.emitStatusSummary({
        branch: detectGitBranch(sessionCwd),
        rateLimited,
        lastError: msg.slice(0, 200),
      })
    } finally {
      client.off("chunk", onChunk)
      client.off("thought", onThought)
      client.off("tool", onTool)
      this.activeChannels.delete(channel)
      this.activeToolsByChannel.delete(channel)
      this.scheduleQueues()
    }
  }
}

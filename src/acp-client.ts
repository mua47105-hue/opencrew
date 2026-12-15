import { spawn, type ChildProcess } from "child_process"
import { EventEmitter } from "events"
import { existsSync } from "fs"
import { homedir } from "os"
import { join } from "path"

export interface ACPClientOptions {
  cwd: string
  command?: string
  args?: string[]
  autoApprove?: boolean
  env?: Record<string, string | undefined>
}

export interface ACPToolEvent {
  toolCallId: string
  toolName: string
  status: string
  detail?: string
}

export function findOpencodeBinary(): string {
  if (process.env.OPENCODE_PATH && existsSync(process.env.OPENCODE_PATH)) {
    return process.env.OPENCODE_PATH
  }
  const candidates = [
    join(homedir(), ".opencode", "bin", "opencode"),
    join(homedir(), ".local", "bin", "opencode"),
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return "opencode"
}

export class ACPClient extends EventEmitter {
  private proc: ChildProcess | null = null
  private reqId = 0
  private pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>()
  private buffer = ""
  private lastStderr = ""
  private sessionId: string | null = null
  private discoveredModels: string[] = []
  private currentModel: string = ""
  private currentReasoning: string = "default"
  private cwd: string
  private command: string
  private args: string[]
  private autoApprove: boolean
  private env: Record<string, string | undefined>

  constructor(options: ACPClientOptions) {
    super()
    this.cwd = options.cwd
    this.command = !options.command || options.command === "opencode"
      ? findOpencodeBinary()
      : options.command
    this.args = options.args ?? ["acp"]
    this.autoApprove = options.autoApprove ?? true
    this.env = options.env ?? process.env
  }

  get isConnected(): boolean {
    return this.proc !== null && !this.proc.killed && this.proc.exitCode === null
  }

  get currentSessionId(): string | null {
    return this.sessionId
  }

  get availableModels(): string[] {
    return this.discoveredModels
  }

  private async sendOptionalRequest(method: string, params: unknown, timeoutMs = 2500): Promise<any | null> {
    return await Promise.race([
      this.sendRequest(method, params).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ])
  }

  async setModel(model: string): Promise<boolean> {
    this.currentModel = model
    if (!this.sessionId || !model) return false
    const res = await this.sendOptionalRequest("session/set_model", {
      sessionId: this.sessionId,
      modelId: model,
    })
    return Boolean(res && !res.error)
  }

  async setReasoningEffort(effort: string): Promise<boolean> {
    this.currentReasoning = effort || "default"
    if (!this.sessionId || !effort || effort === "default") return false
    for (const configId of ["reasoning_effort", "reasoningEffort", "variant"]) {
      const res = await this.sendOptionalRequest("session/set_config_option", {
        sessionId: this.sessionId,
        configId,
        value: effort,
      })
      if (res && !res.error) return true
    }
    return false
  }

  async connect(): Promise<void> {
    if (this.isConnected) return

    this.proc = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.cwd,
      env: this.env as NodeJS.ProcessEnv,
    })

    this.proc.stdout?.on("data", (chunk: Buffer) => this.handleStdout(chunk.toString("utf8")))
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim()
      if (text) { this.lastStderr = text.slice(-240); this.emit("stderr", text) }
    })
    this.proc.on("error", (err) => {
      this.rejectAll(err instanceof Error ? err : new Error(String(err)))
      this.emit("error", err)
    })
    this.proc.on("close", (code) => {
      const detail = this.lastStderr ? `: ${this.lastStderr}` : ""
      this.rejectAll(new Error(`ACP process exited with code ${code ?? "null"}${detail}`))
      this.proc = null
      this.sessionId = null
      this.emit("close", code)
    })

    const initRes = await this.sendRequest("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "opencrew", version: "0.1.0" },
    })
    if (initRes.error) {
      throw new Error(`ACP initialize failed: ${JSON.stringify(initRes.error)}`)
    }
    this.emit("connected", initRes.result)
  }

  async createSession(): Promise<string> {
    if (!this.isConnected) await this.connect()
    const res = await this.sendRequest("session/new", {
      cwd: this.cwd,
      mcpServers: [],
    })
    if (res.error || !res.result?.sessionId) {
      throw new Error(`ACP session/new failed: ${JSON.stringify(res.error ?? res)}`)
    }
    this.sessionId = String(res.result.sessionId)
    const rawModels = res.result?.models?.availableModels ?? res.result?.availableModels ?? []
    if (Array.isArray(rawModels)) {
      this.discoveredModels = rawModels
        .map((m: any) => (typeof m === "string" ? m : m?.modelId || m?.id || ""))
        .filter(Boolean)
    }
    if (this.currentModel) {
      await this.setModel(this.currentModel)
    }
    if (this.currentReasoning && this.currentReasoning !== "default") {
      await this.setReasoningEffort(this.currentReasoning)
    }
    return this.sessionId
  }

  async prompt(text: string): Promise<string> {
    if (!this.sessionId) {
      await this.createSession()
    }

    let collected = ""
    const onChunk = (chunk: string) => {
      collected += chunk
    }
    this.on("chunk", onChunk)

    try {
      const res = await this.sendRequest("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      })
      if (res.error) {
        throw new Error(`ACP session/prompt failed: ${JSON.stringify(res.error)}`)
      }
      // Allow any trailing stdout notifications in the same tick to flush
      await new Promise((r) => setTimeout(r, 25))
      if (!collected && typeof res.result?.text === "string") {
        collected = res.result.text
      }
      return collected.trim()
    } finally {
      this.off("chunk", onChunk)
    }
  }

  cancel(): void {
    if (!this.sessionId || !this.proc?.stdin || this.proc.stdin.destroyed) return
    this.writeJson({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId },
    })
  }

  async resetSession(): Promise<void> {
    if (this.sessionId && this.isConnected) {
      try {
        await this.sendRequest("session/close", { sessionId: this.sessionId })
      } catch {
        // Ignore close errors if backend does not implement session/close
      }
    }
    this.sessionId = null
  }

  disconnect(): void {
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM")
      } catch {
        // Ignore
      }
      this.proc = null
    }
    this.sessionId = null
  }

  private writeJson(payload: unknown): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      throw new Error("ACP stdin is not writable")
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n")
  }

  private sendRequest(method: string, params: unknown): Promise<any> {
    const id = ++this.reqId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params })
      } catch (err) {
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err)
    }
    this.pending.clear()
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk
    const lines = this.buffer.split("\n")
    this.buffer = lines.pop() ?? ""
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        this.handleMessage(msg)
      } catch {
        // Ignore non-JSON log lines emitted to stdout by a harness
      }
    }
  }

  private handleMessage(msg: any): void {
    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params)
      return
    }
    if (msg.method === "session/request_permission") {
      this.handlePermissionRequest(msg)
      return
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      p.resolve(msg)
    }
  }

  private handlePermissionRequest(msg: any): void {
    const options: Array<{ optionId?: string; kind?: string }> = msg.params?.options ?? []
    let chosen = this.autoApprove ? "allow" : "reject"

    if (this.autoApprove && options.length > 0) {
      const allowAlways = options.find((o) => o.kind === "allow_always" || o.optionId?.includes("allow_always"))
      const allowOnce = options.find((o) => o.kind === "allow_once" || o.optionId?.includes("allow"))
      chosen = allowAlways?.optionId ?? allowOnce?.optionId ?? options[0]?.optionId ?? "allow"
    } else if (!this.autoApprove && options.length > 0) {
      const rejectOpt = options.find((o) => o.kind?.includes("reject") || o.optionId?.includes("reject"))
      chosen = rejectOpt?.optionId ?? "reject"
    }

    this.writeJson({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        outcome: {
          outcome: "selected",
          optionId: chosen,
        },
      },
    })
  }

  private handleSessionUpdate(params: any): void {
    if (!params) return
    const update = params.update

    // OpenCode v2 direct part format
    const part = params.part ?? update?.part
    if (part?.type === "text" && typeof part.text === "string") {
      this.emit("chunk", part.text)
      return
    }

    if (!update) return
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          this.emit("chunk", update.content.text)
        }
        break
      }
      case "agent_thought_chunk": {
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          this.emit("thought", update.content.text)
        }
        break
      }
      case "tool_call":
      case "tool_call_update": {
        const toolName = String(update.title ?? update.toolName ?? update.kind ?? "tool")
        const status = String(update.status ?? (update.sessionUpdate === "tool_call" ? "running" : "completed"))
        const toolCallId = String(update.toolCallId ?? `${toolName}-${Date.now()}`)
        const rawInput = update.rawInput ?? update.input ?? {}
        const detail =
          typeof rawInput?.command === "string"
            ? rawInput.command.slice(0, 120)
            : typeof rawInput?.description === "string"
              ? rawInput.description.slice(0, 120)
              : typeof rawInput?.filePath === "string"
                ? rawInput.filePath
                : typeof rawInput?.path === "string"
                  ? rawInput.path
                  : typeof rawInput?.pattern === "string"
                    ? rawInput.pattern.slice(0, 100)
                    : typeof rawInput?.url === "string"
                      ? rawInput.url.slice(0, 100)
                      : typeof rawInput?.prompt === "string"
                        ? rawInput.prompt.slice(0, 100)
                        : undefined
        const event: ACPToolEvent = { toolCallId, toolName, status, detail }
        this.emit("tool", event)
        break
      }
      default:
        break
    }
  }
}

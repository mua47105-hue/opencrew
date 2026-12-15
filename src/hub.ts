import { randomBytes, randomUUID } from "crypto"
import { readFileSync } from "fs"
import { join } from "path"
import {
  decryptSecret,
  encryptSecret,
  parseCookie,
  safeEqual,
  signSessionToken,
  verifySessionToken,
} from "./crypto"
import { extractTarGzBundle, guessMimeType, normalizeAssetPath } from "./preview-utils"
import {
  extractMentions,
  slugifySession,
  type AgentInfo,
  type AgentRole,
  type AgentToHubFrame,
  type ChatMessage,
  type HubToAgentFrame,
  type HubToUiFrame,
  type ReasoningEffort,
  type SshAuthMode,
  type TaskStatus,
  type UiToHubFrame,
} from "./protocol"
import {
  probeSandboxViaSsh,
  setupGitOnSandboxViaSsh,
  stopSandboxViaSsh,
  wakeSandboxViaSsh,
} from "./ssh-wake"
import { PostgresStore, SqliteStore, type CrewStore } from "./store"

export interface CrewHubOptions {
  port: number
  host?: string
  token: string
  password?: string
  masterKey?: string
  dbPath?: string
  databaseUrl?: string
  publicUrl?: string
  maxHops?: number
}

interface WsMeta {
  kind: "unauth" | "agent" | "ui"
  agentName?: string
  cookieAuthed?: boolean
}

const SESSION_COOKIE = "opencrew_session"
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 // 10 MB
const STALE_PONG_MS = 55_000 // Purge half-open sockets after ~2 missed 20s pings
const ERROR_DEDUP_MS = 5 * 60 * 1000 // 5-min cooldown per agent+error code

function maskPreview(val: string): string {
  if (!val) return "(empty)"
  if (val.length <= 8) return "••••••••"
  return `${val.slice(0, 4)}••••${val.slice(-4)}`
}

function normalizeReasoning(val: unknown): ReasoningEffort {
  if (val === "low" || val === "medium" || val === "high" || val === "xhigh") return val
  return "default"
}

export class CrewHub {
  private opts: Required<Pick<CrewHubOptions, "port" | "host" | "token" | "password" | "masterKey" | "maxHops">> & {
    dbPath: string
    databaseUrl: string
    publicUrl: string
  }
  private store: CrewStore
  private server: ReturnType<typeof Bun.serve> | null = null
  private agentSockets = new Map<string, any>()
  private lastPongAt = new Map<string, number>()
  private lastErrorAnnounced = new Map<string, number>()
  private uiSockets = new Set<any>()
  private wakingInFlight = new Set<string>()
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private startedAt = Date.now()
  private stopped = false
  private webHtmlPath: string

  constructor(opts: CrewHubOptions) {
    this.opts = {
      port: opts.port,
      host: opts.host ?? "0.0.0.0",
      token: opts.token,
      password: opts.password || opts.token,
      masterKey: opts.masterKey || opts.token,
      dbPath: opts.dbPath ?? "./data/crew.db",
      databaseUrl: opts.databaseUrl ?? "",
      publicUrl: (opts.publicUrl ?? "").replace(/\/+$/, ""),
      maxHops: opts.maxHops ?? 6,
    }
    this.store = this.opts.databaseUrl
      ? new PostgresStore(this.opts.databaseUrl)
      : new SqliteStore(this.opts.dbPath)
    this.webHtmlPath = join(import.meta.dir, "..", "web", "index.html")
  }

  get dbKind(): "sqlite" | "postgres" {
    return this.store.kind
  }

  async start(): Promise<{ port: number; url: string; dbKind: "sqlite" | "postgres" }> {
    this.stopped = false
    await this.store.init()
    await this.store.markAllAgentsOffline()

    const self = this
    this.server = Bun.serve<WsMeta>({
      port: this.opts.port,
      hostname: this.opts.host,
      async fetch(req, server) {
        const url = new URL(req.url)

        // WebSocket upgrade
        if (url.pathname === "/ws") {
          const cookieVal = parseCookie(req.headers.get("cookie"), SESSION_COOKIE)
          const cookieAuthed = verifySessionToken(cookieVal, self.opts.password, self.opts.masterKey)
          const upgraded = server.upgrade(req, {
            data: { kind: "unauth", cookieAuthed },
          })
          if (upgraded) return undefined
          return new Response("WebSocket upgrade failed", { status: 400 })
        }

        // Public health check (Render health probe & agent keepalive)
        if (url.pathname === "/api/health") {
          const agents = await self.store.listAgents()
          const sandboxes = await self.store.listSandboxes()
          const sessions = await self.store.listSessions()
          return Response.json({
            ok: true,
            version: "3.0",
            db: self.store.kind,
            agents: agents.length,
            online: agents.filter((a) => a.status !== "offline").length,
            readyAuth: agents.filter((a) => a.authStatus === "ready").length,
            working: agents.filter((a) => a.status === "working").length,
            rateLimited: agents.filter((a) => a.rateLimited).length,
            sandboxes: sandboxes.length,
            sessions: sessions.filter((s) => !s.archived).length,
            uptimeSec: Math.floor((Date.now() - self.startedAt) / 1000),
          })
        }

        // Auth endpoints
        if (url.pathname === "/api/login" && req.method === "POST") {
          return self.handleLogin(req)
        }
        if (url.pathname === "/api/logout" && req.method === "POST") {
          return new Response(JSON.stringify({ ok: true }), {
            headers: {
              "content-type": "application/json",
              "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
            },
          })
        }
        if (url.pathname === "/api/me" && req.method === "GET") {
          const authed = self.isHttpAuthorized(req)
          return Response.json({
            authenticated: authed,
            version: "3.0",
            dbKind: self.store.kind,
            publicUrl: self.resolvePublicUrl(req),
            agentTokenPreview: authed ? maskPreview(self.opts.token) : "",
          })
        }

        // Protected Static Live Preview hosting (/preview/:slug/*)
        if (url.pathname.startsWith("/preview/")) {
          if (!self.isHttpAuthorized(req)) {
            return new Response("Unauthorized — sign in to OpenCrew Mission Control first.", { status: 401 })
          }
          return self.handlePreviewRequest(url)
        }

        // Protected API routes
        if (url.pathname.startsWith("/api/")) {
          if (!self.isHttpAuthorized(req)) {
            return Response.json({ error: "Unauthorized" }, { status: 401 })
          }
          return self.handleApi(req, url)
        }

        // Web UI
        if (url.pathname === "/" || url.pathname === "/index.html") {
          const html = readFileSync(self.webHtmlPath, "utf8")
          return new Response(html, {
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          })
        }

        return new Response("Not Found", { status: 404 })
      },
      websocket: {
        idleTimeout: 120,
        open(ws) {
          if (ws.data.cookieAuthed) {
            ws.data.kind = "ui"
            self.uiSockets.add(ws)
            void self.sendSnapshot(ws)
          }
        },
        message(ws, raw) {
          const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
          void self.handleWsMessage(ws, text)
        },
        close(ws) {
          void self.handleWsClose(ws)
        },
      },
    })

    // Periodic RTT ping + stale half-open socket reaper every 20s
    this.pingTimer = setInterval(() => {
      const now = Date.now()
      for (const [name, ws] of Array.from(this.agentSockets.entries())) {
        const lastPong = this.lastPongAt.get(name) ?? now
        if (now - lastPong > STALE_PONG_MS) {
          void this.purgeAgentSocket(name, ws)
          continue
        }
        const ok = this.sendFrame(ws, { type: "control", action: "ping", ts: now })
        if (!ok) {
          void this.purgeAgentSocket(name, ws)
        }
      }
    }, 20_000)

    const actualPort = this.server.port ?? this.opts.port
    const url = this.opts.publicUrl || `http://${this.opts.host === "0.0.0.0" ? "127.0.0.1" : this.opts.host}:${actualPort}`
    return { port: actualPort, url, dbKind: this.store.kind }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.server?.stop(true)
    this.server = null
    this.agentSockets.clear()
    this.lastPongAt.clear()
    this.uiSockets.clear()
    await this.store.close()
  }

  private async purgeAgentSocket(name: string, expectedWs?: any): Promise<void> {
    const current = this.agentSockets.get(name)
    if (expectedWs && current !== expectedWs) return
    if (current) {
      this.agentSockets.delete(name)
      try {
        current.close(4000, "Socket purged")
      } catch {
        // Ignore
      }
    }
    this.lastPongAt.delete(name)
    if (!this.stopped) {
      await this.store.setAgentStatus(name, "offline", null, { pingMs: null, activeChannels: [] })
      await this.broadcastAgents()
    }
  }

  private resolvePublicUrl(req?: Request): string {
    if (this.opts.publicUrl) return this.opts.publicUrl
    if (req) {
      const proto = req.headers.get("x-forwarded-proto") || new URL(req.url).protocol.replace(":", "")
      const host = req.headers.get("x-forwarded-host") || req.headers.get("host")
      if (host) return `${proto}://${host}`
    }
    const port = this.server?.port ?? this.opts.port
    return `http://127.0.0.1:${port}`
  }

  private isHttpAuthorized(req: Request): boolean {
    const auth = req.headers.get("authorization") || ""
    if (auth.startsWith("Bearer ")) {
      const tok = auth.slice(7).trim()
      if (safeEqual(tok, this.opts.token) || safeEqual(tok, this.opts.password)) return true
    }
    const url = new URL(req.url)
    const qTok = url.searchParams.get("token")
    if (qTok && (safeEqual(qTok, this.opts.token) || safeEqual(qTok, this.opts.password))) return true

    const cookieVal = parseCookie(req.headers.get("cookie"), SESSION_COOKIE)
    return verifySessionToken(cookieVal, this.opts.password, this.opts.masterKey)
  }

  private async handleLogin(req: Request): Promise<Response> {
    let body: any = {}
    try {
      body = await req.json()
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 })
    }
    const pwd = String(body.password || "")
    if (!pwd || (!safeEqual(pwd, this.opts.password) && !safeEqual(pwd, this.opts.token))) {
      return Response.json({ error: "Invalid password" }, { status: 401 })
    }
    const session = signSessionToken(this.opts.password, this.opts.masterKey)
    const isSecure = (req.headers.get("x-forwarded-proto") || "").includes("https") || req.url.startsWith("https://")
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(session)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${isSecure ? "; Secure" : ""}`
    return new Response(JSON.stringify({ ok: true, dbKind: this.store.kind }), {
      headers: { "content-type": "application/json", "set-cookie": cookie },
    })
  }

  // ==========================================================================
  // Built-In Static Live Preview Server (/preview/:slug/*)
  // ==========================================================================
  private async handlePreviewRequest(url: URL): Promise<Response> {
    const match = url.pathname.match(/^\/preview\/([a-zA-Z0-9_-]+)(\/.*)?$/)
    if (!match) return new Response("Not Found", { status: 404 })
    const slug = match[1].toLowerCase()
    const rest = match[2]

    // Ensure trailing slash on root so relative ./assets/ links resolve inside /preview/:slug/
    if (!rest) {
      return Response.redirect(`${url.pathname}/${url.search}`, 302)
    }

    let assetPath = rest.replace(/^\/+/, "")
    if (!assetPath || assetPath.endsWith("/")) {
      assetPath = `${assetPath}index.html`
    }

    const norm = normalizeAssetPath(assetPath)
    if (!norm) return new Response("Invalid path", { status: 400 })

    let asset = await this.store.getPreviewAsset(slug, norm)
    if (!asset && !norm.includes(".")) {
      // SPA fallback to index.html for client-side routes
      asset = await this.store.getPreviewAsset(slug, "index.html")
    }
    if (!asset) {
      return new Response(
        `<!doctype html><html><body style="background:#090a0c;color:#a0a8b8;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h3 style="color:#eceff4;margin-bottom:8px">No Live Preview Published Yet</h3><p style="font-size:13px">Ask @boss to publish dist/ to <code>/api/sessions/${slug}/preview</code>.</p></div></body></html>`,
        { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    const bytes = Buffer.from(asset.dataBase64, "base64")
    return new Response(bytes, {
      headers: {
        "content-type": asset.mimeType || guessMimeType(asset.path),
        "content-length": String(bytes.byteLength),
        "cache-control": "no-store",
        "x-frame-options": "SAMEORIGIN",
      },
    })
  }

  // ==========================================================================
  // Protected REST API
  // ==========================================================================
  private async handleApi(req: Request, url: URL): Promise<Response> {
    const path = url.pathname
    const method = req.method

    try {
      if (path === "/api/state" && method === "GET") {
        return Response.json(await this.buildSnapshotPayload())
      }

      if (path === "/api/agent-command" && method === "GET") {
        const pub = this.resolvePublicUrl(req)
        return Response.json({
          hubUrl: pub,
          tokenPreview: maskPreview(this.opts.token),
          bossCmd: `OPENCREW_TOKEN=<OPENCREW_TOKEN> OPENCREW_HUB=${pub} OPENCREW_NAME=boss OPENCREW_ROLE=boss OPENCREW_CWD=/data/home/workspace/project bun run agent`,
          workerCmd: `OPENCREW_TOKEN=<OPENCREW_TOKEN> OPENCREW_HUB=${pub} OPENCREW_NAME=worker-2 OPENCREW_ROLE=worker OPENCREW_CWD=/data/home/workspace/project bun run agent`,
        })
      }

      // ---- Sessions CRUD & Live Preview Upload ----
      if (path === "/api/sessions" && method === "GET") {
        return Response.json({ sessions: await this.store.listSessions() })
      }

      if (path === "/api/sessions" && method === "POST") {
        const body = (await req.json()) as any
        const title = String(body.title || "").trim()
        const rawSlug = String(body.slug || title || "").trim()
        if (!rawSlug) {
          return Response.json({ error: "title or slug is required" }, { status: 400 })
        }
        const slug = slugifySession(rawSlug)
        const existing = await this.store.getSession(slug)
        const saved = await this.store.upsertSession({
          slug,
          title: title || existing?.title || slug,
          brief: body.brief !== undefined ? String(body.brief).trim() : (existing?.brief ?? ""),
          repoUrl: body.repoUrl !== undefined ? String(body.repoUrl).trim() : (existing?.repoUrl ?? ""),
          previewUrl: body.previewUrl !== undefined ? String(body.previewUrl).trim() : (existing?.previewUrl ?? ""),
          archived: body.archived !== undefined ? Boolean(body.archived) : (existing?.archived ?? false),
        })
        await this.broadcastSessions()
        return Response.json({ ok: true, session: saved })
      }

      const sessPreviewMatch = path.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/preview$/)
      if (sessPreviewMatch && method === "GET") {
        const slug = sessPreviewMatch[1].toLowerCase()
        const assets = await this.store.listPreviewAssets(slug)
        const session = await this.store.getSession(slug)
        return Response.json({ slug, previewUrl: session?.previewUrl || "", assets })
      }

      if (sessPreviewMatch && method === "POST") {
        const slug = sessPreviewMatch[1].toLowerCase()
        const ct = req.headers.get("content-type") || ""
        const existing = await this.store.getSession(slug)
        let previewUrl = `/preview/${slug}/`
        let fileCount = 0

        if (ct.includes("application/json")) {
          const body = (await req.json()) as any
          if (Array.isArray(body.files) && body.files.length > 0) {
            const assets = body.files
              .map((f: any) => {
                const norm = normalizeAssetPath(String(f.path || ""))
                if (!norm) return null
                const b64 = String(f.contentBase64 || "")
                const rawBytes = Buffer.from(b64, "base64")
                return {
                  path: norm,
                  mimeType: String(f.mimeType || guessMimeType(norm)),
                  sizeBytes: rawBytes.byteLength,
                  dataBase64: b64,
                }
              })
              .filter(Boolean)
            if (assets.length === 0) {
              return Response.json({ error: "No valid preview files provided" }, { status: 400 })
            }
            fileCount = await this.store.savePreviewAssets(slug, assets)
          } else if (typeof body.previewUrl === "string" && body.previewUrl.trim()) {
            previewUrl = body.previewUrl.trim()
          } else {
            return Response.json({ error: "Provide 'files' array or 'previewUrl'" }, { status: 400 })
          }
        } else if (ct.includes("multipart/form-data")) {
          const form = await req.formData()
          const bundle = form.get("bundle")
          const singleFile = form.get("file")
          const mergeMode = String(form.get("mode") || "").toLowerCase() === "merge"

          try {
            if (bundle instanceof File) {
              const buf = Buffer.from(await bundle.arrayBuffer())
              const assets = extractTarGzBundle(buf)
              fileCount = await this.store.savePreviewAssets(slug, assets, mergeMode)
            } else if (singleFile instanceof File) {
              const buf = Buffer.from(await singleFile.arrayBuffer())
              if (buf.byteLength > MAX_UPLOAD_BYTES) {
                return Response.json({ error: "Preview file exceeds 10 MB limit" }, { status: 413 })
              }
              const rawName = singleFile.name || "index.html"
              const isTar = /\.t(ar\.)?gz$/i.test(rawName)
              if (isTar) {
                const assets = extractTarGzBundle(buf)
                fileCount = await this.store.savePreviewAssets(slug, assets, mergeMode)
              } else {
                const norm = normalizeAssetPath(!mergeMode && rawName.endsWith(".html") ? "index.html" : rawName) || "index.html"
                fileCount = await this.store.savePreviewAssets(
                  slug,
                  [
                    {
                      path: norm,
                      mimeType: singleFile.type || guessMimeType(norm),
                      sizeBytes: buf.byteLength,
                      dataBase64: buf.toString("base64"),
                    },
                  ],
                  mergeMode,
                )
              }
            } else {
              return Response.json({ error: "Upload a 'bundle' (.tar.gz) or 'file' (index.html)" }, { status: 400 })
            }
          } catch (extractErr) {
            const msg = extractErr instanceof Error ? extractErr.message : String(extractErr)
            const status = /exceeds \d+ MB limit/i.test(msg) ? 413 : 400
            return Response.json({ error: msg }, { status })
          }
        } else {
          return Response.json({ error: "Unsupported content-type for preview upload" }, { status: 400 })
        }

        const saved = await this.store.upsertSession({
          slug,
          title: existing?.title || slug,
          brief: existing?.brief || "",
          repoUrl: existing?.repoUrl || "",
          previewUrl,
          archived: existing?.archived ?? false,
        })
        await this.broadcastSessions()
        const fullUrl = previewUrl.startsWith("http") ? previewUrl : `${this.resolvePublicUrl(req)}${previewUrl}`
        await this.postSystemMessage(
          slug,
          `Live Preview updated${fileCount > 0 ? ` (${fileCount} file${fileCount === 1 ? "" : "s"})` : ""}: [Open Live Preview](${fullUrl})`,
        )
        return Response.json({ ok: true, session: saved, fileCount, previewUrl: fullUrl })
      }

      const sessResetMatch = path.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/reset$/)
      if (sessResetMatch && method === "POST") {
        const slug = sessResetMatch[1].toLowerCase()
        let resetCount = 0
        for (const ws of this.agentSockets.values()) {
          if (this.sendFrame(ws, { type: "control", action: "reset", channel: slug })) {
            resetCount++
          }
        }
        await this.postSystemMessage(
          slug,
          `OpenCode session context reset for #${slug} across ${resetCount} connected agent${resetCount === 1 ? "" : "s"}. Next turn starts a fresh session/new.`,
        )
        return Response.json({ ok: true, slug, resetCount })
      }

      const sessMatch = path.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)$/)
      if (sessMatch) {
        const slug = sessMatch[1].toLowerCase()
        if (method === "PATCH") {
          const existing = await this.store.getSession(slug)
          if (!existing) return Response.json({ error: "Session not found" }, { status: 404 })
          const body = (await req.json()) as any
          const saved = await this.store.upsertSession({
            slug,
            title: body.title !== undefined ? String(body.title).trim() || existing.title : existing.title,
            brief: body.brief !== undefined ? String(body.brief).trim() : existing.brief,
            repoUrl: body.repoUrl !== undefined ? String(body.repoUrl).trim() : existing.repoUrl,
            previewUrl: body.previewUrl !== undefined ? String(body.previewUrl).trim() : existing.previewUrl,
            archived: body.archived !== undefined ? Boolean(body.archived) : existing.archived,
          })
          await this.broadcastSessions()
          return Response.json({ ok: true, session: saved })
        }
        if (method === "DELETE") {
          if (slug === "main-board") {
            return Response.json({ error: "Cannot delete default main-board session" }, { status: 400 })
          }
          await this.store.deleteSession(slug)
          await this.broadcastSessions()
          return Response.json({ ok: true })
        }
      }

      // ---- Agent Model & Reasoning Config ----
      if (path === "/api/agents/config-all" && method === "POST") {
        const body = (await req.json()) as any
        const model = String(body.model ?? "").trim()
        const reasoningEffort = normalizeReasoning(body.reasoningEffort)
        const agents = await this.store.listAgents()
        for (const ag of agents) {
          await this.store.setAgentConfig(ag.name, model, reasoningEffort)
          const ws = this.agentSockets.get(ag.name)
          if (ws) {
            this.sendFrame(ws, { type: "control", action: "set_config", model, reasoningEffort })
          }
        }
        await this.broadcastAgents()
        return Response.json({ ok: true, updated: agents.length, model, reasoningEffort })
      }

      const agCfgMatch = path.match(/^\/api\/agents\/([a-zA-Z0-9_-]+)\/config$/)
      if (agCfgMatch && method === "POST") {
        const name = agCfgMatch[1].toLowerCase()
        const body = (await req.json()) as any
        const model = String(body.model ?? "").trim()
        const reasoningEffort = normalizeReasoning(body.reasoningEffort)
        await this.store.setAgentConfig(name, model, reasoningEffort)
        const ws = this.agentSockets.get(name)
        if (ws) {
          this.sendFrame(ws, { type: "control", action: "set_config", model, reasoningEffort })
        }
        await this.broadcastAgents()
        return Response.json({ ok: true, name, model, reasoningEffort })
      }

      // ---- Sandboxes CRUD & SSH Control ----
      if (path === "/api/sandboxes" && method === "GET") {
        return Response.json({ sandboxes: await this.store.listSandboxes() })
      }

      if (path === "/api/sandboxes" && method === "POST") {
        const body = (await req.json()) as any
        const name = String(body.name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "")
        const sshHost = String(body.sshHost || "").trim()
        const sshUser = String(body.sshUser || "root").trim()
        const sshPort = Number(body.sshPort || 22)
        const role: AgentRole = body.role === "boss" ? "boss" : "worker"
        const authMode: SshAuthMode =
          body.authMode === "key" || body.authMode === "password" ? body.authMode : "none"
        const workdir = String(body.workdir || "/data/home/workspace/project").trim()
        const autoWake = body.autoWake !== false

        if (!name || !sshHost) {
          return Response.json({ error: "name and sshHost are required" }, { status: 400 })
        }

        const rawSecret = typeof body.secret === "string" ? body.secret : ""
        const encryptedSecret = rawSecret ? encryptSecret(rawSecret, this.opts.masterKey) : ""

        const saved = await this.store.upsertSandbox({
          name,
          role,
          sshHost,
          sshPort,
          sshUser,
          authMode,
          encryptedSecret,
          workdir,
          autoWake,
        })

        const existingAgents = await this.store.listAgents()
        if (!existingAgents.some((a) => a.name === name)) {
          await this.store.upsertAgent({
            name,
            role,
            status: "offline",
            cwd: workdir,
            branch: "",
            host: sshHost,
            activeTool: null,
            activeChannels: [],
            pingMs: null,
            authStatus: "unknown",
            model: "",
            reasoningEffort: "default",
            availableModels: [],
            rateLimited: false,
            lastError: null,
            lastSeen: Date.now(),
          })
          await this.broadcastAgents()
        }

        await this.broadcastSandboxes()
        return Response.json({ ok: true, sandbox: saved })
      }

      if (path === "/api/sandboxes/wake-all" && method === "POST") {
        const list = await this.store.listSandboxes()
        const hubUrl = this.resolvePublicUrl(req)
        const results = await Promise.all(
          list.map(async (sb) => {
            const r = await this.wakeSandbox(sb.name, hubUrl, "main-board", false)
            return { name: sb.name, ...r }
          }),
        )
        return Response.json({ ok: true, results })
      }

      if (path === "/api/sandboxes/stop-all" && method === "POST") {
        await this.stopAllAgentsAndSandboxes()
        return Response.json({ ok: true })
      }

      const sbMatch = path.match(/^\/api\/sandboxes\/([a-zA-Z0-9_-]+)(?:\/(wake|stop|probe|git))?$/)
      if (sbMatch) {
        const name = sbMatch[1].toLowerCase()
        const action = sbMatch[2]

        if (!action && method === "DELETE") {
          await this.store.deleteSandbox(name)
          await this.broadcastSandboxes()
          return Response.json({ ok: true })
        }

        if (action === "wake" && method === "POST") {
          const r = await this.wakeSandbox(name, this.resolvePublicUrl(req), "main-board", true)
          return Response.json(r, { status: r.ok ? 200 : 500 })
        }

        if (action === "stop" && method === "POST") {
          const ws = this.agentSockets.get(name)
          if (ws) {
            this.sendFrame(ws, { type: "control", action: "cancel" })
            await this.purgeAgentSocket(name, ws)
          }
          const rec = await this.store.getSandbox(name)
          if (!rec) return Response.json({ error: "Sandbox not found" }, { status: 404 })
          const res = await stopSandboxViaSsh(rec, this.opts.masterKey)
          await this.store.setAgentStatus(name, "offline", null, { pingMs: null, activeChannels: [] })
          await this.broadcastAgents()
          return Response.json(res)
        }

        if (action === "probe" && method === "POST") {
          const rec = await this.store.getSandbox(name)
          if (!rec) return Response.json({ error: "Sandbox not found" }, { status: 404 })
          const res = await probeSandboxViaSsh(rec, this.opts.masterKey)
          if (res.ok) {
            const current = (await this.store.listAgents()).find((a) => a.name === name)
            await this.store.setAgentStatus(name, current?.status ?? "offline", current?.activeTool ?? null, {
              authStatus: res.authStatus,
              branch: res.branch || undefined,
            })
            await this.broadcastAgents()
          }
          return Response.json(res)
        }

        if (action === "git" && method === "POST") {
          const rec = await this.store.getSandbox(name)
          if (!rec) return Response.json({ error: "Sandbox not found" }, { status: 404 })
          const body = (await req.json()) as any
          const encPat = await this.store.getSecretEncrypted("GITHUB_PAT")
          const githubPat = encPat ? decryptSecret(encPat, this.opts.masterKey) : undefined
          const res = await setupGitOnSandboxViaSsh({
            sandbox: rec,
            masterKey: this.opts.masterKey,
            repoUrl: body.repoUrl ? String(body.repoUrl).trim() : undefined,
            branch: body.branch ? String(body.branch).trim() : undefined,
            githubPat,
          })
          if (res.ok && res.branch) {
            const current = (await this.store.listAgents()).find((a) => a.name === name)
            await this.store.setAgentStatus(name, current?.status ?? "offline", current?.activeTool ?? null, {
              branch: res.branch,
            })
            await this.broadcastAgents()
          }
          return Response.json(res, { status: res.ok ? 200 : 500 })
        }
      }

      // ---- Encrypted Secrets Vault (write-only) ----
      if (path === "/api/secrets" && method === "GET") {
        return Response.json({ secrets: await this.store.listSecrets() })
      }

      if (path === "/api/secrets" && method === "POST") {
        const body = (await req.json()) as any
        const key = String(body.key || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "")
        const value = String(body.value || "")
        if (!key || !value) {
          return Response.json({ error: "key and value are required" }, { status: 400 })
        }
        const encrypted = encryptSecret(value, this.opts.masterKey)
        await this.store.setSecret(key, encrypted, maskPreview(value))
        await this.broadcastSecrets()
        return Response.json({ ok: true, key, preview: maskPreview(value) })
      }

      const secMatch = path.match(/^\/api\/secrets\/([A-Za-z0-9_]+)$/)
      if (secMatch && method === "DELETE") {
        await this.store.deleteSecret(secMatch[1].toUpperCase())
        await this.broadcastSecrets()
        return Response.json({ ok: true })
      }

      // ---- Shared File Vault ----
      if (path === "/api/files" && method === "GET") {
        return Response.json({ files: await this.store.listFiles() })
      }

      if (path === "/api/files" && method === "POST") {
        const ct = req.headers.get("content-type") || ""
        let filename = "upload.bin"
        let mimeType = "application/octet-stream"
        let uploadedBy = req.headers.get("x-uploaded-by") || "captain"
        let sessionSlug = req.headers.get("x-session-slug") || ""
        let buf: Buffer

        if (ct.includes("multipart/form-data")) {
          const form = await req.formData()
          const file = form.get("file")
          const by = form.get("uploadedBy")
          const sess = form.get("sessionSlug")
          if (typeof by === "string" && by.trim()) uploadedBy = by.trim()
          if (typeof sess === "string" && sess.trim()) sessionSlug = sess.trim()
          if (!(file instanceof File)) {
            return Response.json({ error: "Missing 'file' field in form-data" }, { status: 400 })
          }
          filename = file.name || "upload.bin"
          mimeType = file.type || guessMimeType(filename)
          buf = Buffer.from(await file.arrayBuffer())
        } else if (ct.includes("application/json")) {
          const body = (await req.json()) as any
          filename = String(body.filename || "upload.bin")
          mimeType = String(body.mimeType || guessMimeType(filename))
          if (body.uploadedBy) uploadedBy = String(body.uploadedBy)
          if (body.sessionSlug) sessionSlug = String(body.sessionSlug)
          buf = Buffer.from(String(body.dataBase64 || ""), "base64")
        } else {
          filename = req.headers.get("x-filename") || "upload.bin"
          mimeType = ct || guessMimeType(filename)
          buf = Buffer.from(await req.arrayBuffer())
        }

        if (buf.byteLength === 0) {
          return Response.json({ error: "File is empty" }, { status: 400 })
        }
        if (buf.byteLength > MAX_UPLOAD_BYTES) {
          return Response.json({ error: `File exceeds ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit` }, { status: 413 })
        }

        const safeName = filename.replace(/[/\\]/g, "_").slice(0, 160)
        const id = randomUUID().slice(0, 12)
        const meta = await this.store.saveFile({
          id,
          filename: safeName,
          mimeType,
          sizeBytes: buf.byteLength,
          uploadedBy,
          sessionSlug,
          dataBase64: buf.toString("base64"),
        })
        await this.broadcastFiles()
        return Response.json({
          ok: true,
          file: meta,
          downloadUrl: `${this.resolvePublicUrl(req)}/api/files/${meta.id}/download`,
        })
      }

      const fileDlMatch = path.match(/^\/api\/files\/([a-zA-Z0-9_-]+)\/download$/)
      if (fileDlMatch && method === "GET") {
        const rec = await this.store.getFile(fileDlMatch[1])
        if (!rec) return Response.json({ error: "File not found" }, { status: 404 })
        const data = Buffer.from(rec.dataBase64, "base64")
        const inline = url.searchParams.get("inline") === "1"
        return new Response(data, {
          headers: {
            "content-type": rec.mimeType || "application/octet-stream",
            "content-disposition": `${inline ? "inline" : "attachment"}; filename="${rec.filename.replace(/"/g, "")}"`,
            "content-length": String(data.byteLength),
          },
        })
      }

      const fileDelMatch = path.match(/^\/api\/files\/([a-zA-Z0-9_-]+)$/)
      if (fileDelMatch && method === "DELETE") {
        await this.store.deleteFile(fileDelMatch[1])
        await this.broadcastFiles()
        return Response.json({ ok: true })
      }

      return Response.json({ error: "Not Found" }, { status: 404 })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return Response.json({ error: msg }, { status: 500 })
    }
  }

  // ==========================================================================
  // Auto-Wake Engine
  // ==========================================================================
  private async wakeSandbox(
    name: string,
    hubUrl: string,
    announceChannel?: string,
    announceAlways = false,
  ): Promise<{ ok: boolean; authStatus?: string; branch?: string; output?: string; error?: string }> {
    const rec = await this.store.getSandbox(name)
    if (!rec) {
      return { ok: false, error: `Sandbox '${name}' is not configured` }
    }
    if (this.wakingInFlight.has(name)) {
      return { ok: true, output: "Wake already in progress" }
    }

    this.wakingInFlight.add(name)
    await this.store.setAgentStatus(name, "waking", "ssh wake", {})
    await this.broadcastAgents()

    try {
      const res = await wakeSandboxViaSsh({
        sandbox: rec,
        masterKey: this.opts.masterKey,
        hubUrl,
        token: this.opts.token,
      })

      if (this.stopped) return res

      if (res.ok) {
        if (!this.agentSockets.has(name)) {
          await this.store.setAgentStatus(name, "waking", "connecting...", {
            authStatus: res.authStatus,
            branch: res.branch || undefined,
          })
          await this.broadcastAgents()
        }
        if (announceChannel && announceAlways) {
          await this.postSystemMessage(
            announceChannel,
            `SSH wake sent to ${name} (${rec.sshHost}). Auth: ${res.authStatus}. Waiting for WebSocket handshake...`,
          )
        }
        return res
      } else {
        await this.store.setAgentStatus(name, "offline", null, { lastError: (res.output || "SSH wake failed").slice(0, 200) })
        await this.broadcastAgents()
        if (announceChannel) {
          await this.postSystemMessage(
            announceChannel,
            `SSH wake failed for ${name}: ${res.output || "unknown SSH error"}`,
          )
        }
        return { ok: false, error: res.output || "SSH wake failed", output: res.output }
      }
    } finally {
      this.wakingInFlight.delete(name)
    }
  }

  private async stopAllAgentsAndSandboxes(): Promise<void> {
    for (const [name, ws] of Array.from(this.agentSockets.entries())) {
      this.sendFrame(ws, { type: "control", action: "cancel" })
      await this.purgeAgentSocket(name, ws)
    }
    const sandboxes = await this.store.listSandboxes()
    await Promise.allSettled(
      sandboxes.map(async (sb) => {
        const rec = await this.store.getSandbox(sb.name)
        if (rec) await stopSandboxViaSsh(rec, this.opts.masterKey)
      }),
    )
    await this.broadcastAgents()
    await this.postSystemMessage("main-board", "Emergency STOP ALL triggered by Captain. Active turns cancelled and tmux sessions halted.")
  }

  // ==========================================================================
  // WebSocket Handling
  // ==========================================================================
  private sendFrame(ws: any, frame: HubToAgentFrame | HubToUiFrame): boolean {
    try {
      if (ws.readyState !== undefined && ws.readyState !== 1) return false
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  private broadcastUi(frame: HubToUiFrame): void {
    const payload = JSON.stringify(frame)
    for (const ws of this.uiSockets) {
      try {
        ws.send(payload)
      } catch {
        this.uiSockets.delete(ws)
      }
    }
  }

  private async broadcastSessions(): Promise<void> {
    this.broadcastUi({ type: "sessions", sessions: await this.store.listSessions() })
  }

  private async broadcastAgents(): Promise<void> {
    this.broadcastUi({ type: "agents", agents: await this.store.listAgents() })
  }

  private async broadcastSandboxes(): Promise<void> {
    this.broadcastUi({ type: "sandboxes", sandboxes: await this.store.listSandboxes() })
  }

  private async broadcastTasks(): Promise<void> {
    this.broadcastUi({ type: "tasks", tasks: await this.store.listTasks() })
  }

  private async broadcastFiles(): Promise<void> {
    this.broadcastUi({ type: "files", files: await this.store.listFiles() })
  }

  private async broadcastSecrets(): Promise<void> {
    this.broadcastUi({ type: "secrets", secrets: await this.store.listSecrets() })
  }

  private async buildSnapshotPayload(): Promise<Extract<HubToUiFrame, { type: "snapshot" }>> {
    const channels = await this.store.listChannels()
    const messagesByChannel: Record<string, ChatMessage[]> = {}
    for (const ch of channels) {
      messagesByChannel[ch] = await this.store.getMessages(ch, 100)
    }
    return {
      type: "snapshot",
      channels,
      sessions: await this.store.listSessions(),
      agents: await this.store.listAgents(),
      sandboxes: await this.store.listSandboxes(),
      messagesByChannel,
      tasks: await this.store.listTasks(),
      files: await this.store.listFiles(),
      secrets: await this.store.listSecrets(),
      maxHops: this.opts.maxHops,
      dbKind: this.store.kind,
    }
  }

  private async sendSnapshot(ws: any): Promise<void> {
    this.sendFrame(ws, await this.buildSnapshotPayload())
  }

  private async postSystemMessage(channel: string, content: string): Promise<ChatMessage> {
    const msg = await this.store.insertMessage({
      channel,
      sender: "system",
      senderType: "system",
      content,
      hopCount: 0,
    })
    this.broadcastUi({ type: "message", message: msg })
    return msg
  }

  private async handleWsClose(ws: any): Promise<void> {
    if (this.stopped) return
    if (ws.data.kind === "ui") {
      this.uiSockets.delete(ws)
      return
    }
    if (ws.data.kind === "agent" && ws.data.agentName) {
      await this.purgeAgentSocket(ws.data.agentName, ws)
    }
  }

  private async handleWsMessage(ws: any, raw: string): Promise<void> {
    let frame: AgentToHubFrame | UiToHubFrame
    try {
      frame = JSON.parse(raw)
    } catch {
      this.sendFrame(ws, { type: "error", message: "Invalid JSON frame" })
      return
    }

    // 1. Authentication handshake
    if (ws.data.kind === "unauth") {
      if (frame.type === "ui_auth") {
        const okToken = frame.token && (safeEqual(frame.token, this.opts.token) || safeEqual(frame.token, this.opts.password))
        const okPwd = frame.password && (safeEqual(frame.password, this.opts.password) || safeEqual(frame.password, this.opts.token))
        if (!okToken && !okPwd) {
          this.sendFrame(ws, { type: "error", message: "Invalid credentials" })
          ws.close(4001, "Unauthorized")
          return
        }
        ws.data.kind = "ui"
        this.uiSockets.add(ws)
        await this.sendSnapshot(ws)
        return
      }

      if (frame.type === "agent_register") {
        if (!safeEqual(frame.token, this.opts.token)) {
          this.sendFrame(ws, { type: "error", message: "Invalid agent token" })
          ws.close(4001, "Unauthorized")
          return
        }
        const name = frame.name.trim().toLowerCase()
        if (!name || !/^[a-z0-9_-]+$/.test(name)) {
          this.sendFrame(ws, { type: "error", message: "Invalid agent name" })
          ws.close(4002, "Invalid agent name")
          return
        }

        const prev = this.agentSockets.get(name)
        if (prev && prev !== ws) {
          try {
            prev.close(4000, "Replaced by newer connection")
          } catch {
            // Ignore
          }
        }

        ws.data.kind = "agent"
        ws.data.agentName = name
        this.agentSockets.set(name, ws)
        this.lastPongAt.set(name, Date.now())

        const existing = (await this.store.listAgents()).find((a) => a.name === name)
        const effectiveModel = existing?.model || frame.model || ""
        const effectiveReasoning: ReasoningEffort = existing?.reasoningEffort || frame.reasoningEffort || "default"

        const info: AgentInfo = {
          name,
          role: frame.role,
          status: "idle",
          cwd: frame.cwd,
          branch: frame.branch,
          host: frame.host,
          activeTool: null,
          activeChannels: [],
          pingMs: 0,
          authStatus: frame.authStatus ?? "unknown",
          model: effectiveModel,
          reasoningEffort: effectiveReasoning,
          availableModels: frame.availableModels ?? existing?.availableModels ?? [],
          rateLimited: false,
          lastError: null,
          lastSeen: Date.now(),
        }
        await this.store.upsertAgent(info)
        this.sendFrame(ws, { type: "registered", agent: info, maxHops: this.opts.maxHops })

        if (effectiveModel || effectiveReasoning !== "default") {
          this.sendFrame(ws, {
            type: "control",
            action: "set_config",
            model: effectiveModel,
            reasoningEffort: effectiveReasoning,
          })
        }

        await this.broadcastAgents()

        const pending = await this.store.drainPending(name)
        const deliveredIds = new Set<number>()
        for (const item of pending) {
          if (deliveredIds.has(item.messageId)) continue
          deliveredIds.add(item.messageId)
          const msg = await this.store.getMessageById(item.messageId)
          if (msg) {
            await this.dispatchToConnectedAgent(name, item.channel, msg)
          }
        }
        return
      }

      this.sendFrame(ws, { type: "error", message: "Must authenticate first" })
      return
    }

    if (ws.data.kind === "ui") {
      await this.handleUiFrame(frame as UiToHubFrame)
      return
    }

    if (ws.data.kind === "agent" && ws.data.agentName) {
      await this.handleAgentFrame(ws.data.agentName, frame as AgentToHubFrame)
    }
  }

  private async handleUiFrame(frame: UiToHubFrame): Promise<void> {
    switch (frame.type) {
      case "human_message": {
        const channel = frame.channel.trim() || "main-board"
        const content = frame.content.trim()
        if (!content) return

        const saved = await this.store.insertMessage({
          channel,
          sender: "captain",
          senderType: "human",
          content,
          hopCount: 0,
        })
        this.broadcastUi({ type: "message", message: saved })
        await this.routeMessage(saved)
        break
      }

      case "agent_control": {
        const name = frame.agent.toLowerCase()
        if (frame.action === "set_config") {
          const model = String(frame.model ?? "").trim()
          const reasoningEffort = normalizeReasoning(frame.reasoningEffort)
          await this.store.setAgentConfig(name, model, reasoningEffort)
          const target = this.agentSockets.get(name)
          if (target) {
            this.sendFrame(target, { type: "control", action: "set_config", model, reasoningEffort })
          }
          await this.broadcastAgents()
          return
        }
        const target = this.agentSockets.get(name)
        if (target) {
          this.sendFrame(target, {
            type: "control",
            action: frame.action,
            channel: frame.channel,
            ts: Date.now(),
          })
        }
        break
      }

      case "stop_all": {
        for (const [name, ws] of this.agentSockets.entries()) {
          this.sendFrame(ws, { type: "control", action: "cancel" })
          await this.store.setAgentStatus(name, "idle", null, { activeChannels: [] })
        }
        await this.broadcastAgents()
        await this.postSystemMessage("main-board", "STOP ALL sent to all connected agents.")
        break
      }

      case "task_upsert": {
        await this.store.upsertTask(frame.task)
        await this.broadcastTasks()
        break
      }

      case "task_delete": {
        await this.store.deleteTask(frame.id)
        await this.broadcastTasks()
        break
      }
    }
  }

  private async handleAgentFrame(agentName: string, frame: AgentToHubFrame): Promise<void> {
    this.lastPongAt.set(agentName, Date.now())

    switch (frame.type) {
      case "agent_status": {
        await this.store.setAgentStatus(agentName, frame.status, frame.activeTool, {
          branch: frame.branch,
          authStatus: frame.authStatus,
          model: frame.model,
          reasoningEffort: frame.reasoningEffort,
          availableModels: frame.availableModels,
          activeChannels: frame.activeChannels,
          rateLimited: frame.rateLimited,
          lastError: frame.lastError,
        })
        await this.broadcastAgents()
        break
      }

      case "pong": {
        const pingMs = Math.max(0, Date.now() - Number(frame.ts || Date.now()))
        const current = (await this.store.listAgents()).find((a) => a.name === agentName)
        await this.store.setAgentStatus(agentName, current?.status ?? "idle", current?.activeTool ?? null, {
          pingMs,
        })
        await this.broadcastAgents()
        break
      }

      case "agent_stream": {
        this.broadcastUi({ type: "stream", event: frame.event })
        break
      }

      case "agent_error": {
        const dedupKey = `${agentName}:${frame.code}`
        const now = Date.now()
        const prev = this.lastErrorAnnounced.get(dedupKey) ?? 0
        const cooldown = frame.code === "rate_limit" ? ERROR_DEDUP_MS : 10_000
        if (now - prev >= cooldown) {
          this.lastErrorAnnounced.set(dedupKey, now)
          const label = frame.code === "rate_limit" ? "Rate/usage limit hit" : "ACP error"
          const tag = frame.code === "rate_limit" ? `[RATE_LIMIT agent=${agentName}] ` : ""
          const notice = await this.postSystemMessage(
            frame.channel,
            `${tag}${agentName} — ${label}: ${frame.message.slice(0, 260)}`,
          )
          // P2-1 Failover: if a worker hits rate_limit in a session channel, notify connected @boss so it can reassign
          if (frame.code === "rate_limit" && !frame.channel.startsWith("dm:")) {
            const agents = await this.store.listAgents()
            const boss = agents.find((a) => a.role === "boss")
            if (boss && boss.name !== agentName && !boss.rateLimited && this.agentSockets.has(boss.name)) {
              await this.dispatchToConnectedAgent(boss.name, frame.channel, notice)
            }
          }
        }
        break
      }

      case "task_upsert": {
        await this.store.upsertTask(frame.task)
        await this.broadcastTasks()
        break
      }

      case "agent_message": {
        const content = frame.content.trim()
        if (!content) return
        const agents = await this.store.listAgents()
        const info = agents.find((a) => a.name === agentName)
        const senderType = info?.role === "boss" ? "boss" : "worker"

        await this.parseAndApplyMarkers(content, frame.channel)

        const saved = await this.store.insertMessage({
          channel: frame.channel,
          sender: agentName,
          senderType,
          content,
          hopCount: frame.hopCount,
        })
        this.broadcastUi({ type: "message", message: saved })
        await this.routeMessage(saved)
        break
      }
    }
  }

  private async parseAndApplyMarkers(content: string, channel: string): Promise<void> {
    const defaultSession = channel.startsWith("dm:") ? "main-board" : channel

    // 1. [TASK ...] markers
    const taskRegex = /\[TASK\s+([^\]]+)\]/g
    let tasksUpdated = false
    for (const match of content.matchAll(taskRegex)) {
      const attrsRaw = match[1]
      const attrs: Record<string, string> = {}
      for (const kv of attrsRaw.matchAll(/(\w+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g)) {
        attrs[kv[1]] = kv[2] ?? kv[3] ?? kv[4] ?? ""
      }
      if (!attrs.id || !attrs.title) continue
      const validStatuses: TaskStatus[] = ["queued", "in_progress", "pr_ready", "done", "blocked"]
      const status = validStatuses.includes(attrs.status as TaskStatus)
        ? (attrs.status as TaskStatus)
        : "queued"
      await this.store.upsertTask({
        id: attrs.id,
        title: attrs.title,
        assignee: attrs.assignee ?? "",
        branch: attrs.branch ?? "",
        status,
        prUrl: attrs.pr ?? attrs.prUrl ?? "",
        notes: attrs.notes ?? "",
        sessionSlug: attrs.session || defaultSession,
      })
      tasksUpdated = true
    }
    if (tasksUpdated) await this.broadcastTasks()

    // 2. [PREVIEW url="..."] markers
    const previewRegex = /\[PREVIEW\s+([^\]]+)\]/g
    let sessionUpdated = false
    for (const match of content.matchAll(previewRegex)) {
      const attrsRaw = match[1]
      const attrs: Record<string, string> = {}
      for (const kv of attrsRaw.matchAll(/(\w+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g)) {
        attrs[kv[1]] = kv[2] ?? kv[3] ?? kv[4] ?? ""
      }
      const rawUrl = (attrs.url || "").trim()
      if (!rawUrl || !/^(https?:\/\/|\/preview\/)/i.test(rawUrl)) continue
      const targetSlug = (attrs.session || defaultSession).toLowerCase()
      const existing = await this.store.getSession(targetSlug)
      await this.store.upsertSession({
        slug: targetSlug,
        title: existing?.title || targetSlug,
        brief: existing?.brief || "",
        repoUrl: existing?.repoUrl || "",
        previewUrl: rawUrl,
        archived: existing?.archived ?? false,
      })
      sessionUpdated = true
    }
    if (sessionUpdated) await this.broadcastSessions()
  }

  private async dispatchToConnectedAgent(targetName: string, channel: string, msg: ChatMessage): Promise<boolean> {
    const targetWs = this.agentSockets.get(targetName)
    if (!targetWs) return false
    const recentContext = await this.store.getMessages(channel, 20)
    const agents = await this.store.listAgents()
    const allTasks = await this.store.listTasks()
    const allFiles = await this.store.listFiles()
    const isDm = channel.startsWith("dm:")
    const sessionSlug = isDm ? "main-board" : channel
    const session = (await this.store.getSession(sessionSlug)) ?? undefined

    const scopedTasks = isDm
      ? allTasks.slice(0, 20)
      : allTasks.filter((t) => (t.sessionSlug || "main-board") === sessionSlug)
    const scopedFiles = isDm
      ? allFiles.slice(0, 15)
      : allFiles.filter((f) => !f.sessionSlug || f.sessionSlug === sessionSlug).slice(0, 15)

    const sent = this.sendFrame(targetWs, {
      type: "dispatch_prompt",
      channel,
      session,
      message: msg,
      recentContext,
      agents,
      tasks: scopedTasks,
      files: scopedFiles,
    })
    if (!sent) {
      await this.purgeAgentSocket(targetName, targetWs)
      return false
    }
    return true
  }

  private async routeMessage(msg: ChatMessage): Promise<void> {
    const targets = new Set<string>()
    const allAgents = await this.store.listAgents()
    const allSandboxes = await this.store.listSandboxes()
    const knownNames = new Set<string>([
      ...allAgents.map((a) => a.name),
      ...allSandboxes.map((s) => s.name),
    ])

    if (msg.channel.startsWith("dm:")) {
      const dmTarget = msg.channel.slice(3).toLowerCase()
      if (msg.sender !== dmTarget && knownNames.has(dmTarget)) {
        targets.add(dmTarget)
      }
    } else {
      const mentions = extractMentions(msg.content)
      if (mentions.includes("all") && msg.senderType === "human") {
        for (const name of knownNames) targets.add(name)
      } else {
        for (const m of mentions) {
          if (m !== msg.sender && knownNames.has(m)) {
            targets.add(m)
          }
        }
      }

      if (targets.size === 0 && msg.senderType === "human") {
        const boss = allAgents.find((a) => a.role === "boss") ?? allSandboxes.find((s) => s.role === "boss")
        if (boss) targets.add(boss.name)
      }
    }

    if (targets.size === 0) return

    if (msg.senderType !== "human" && msg.hopCount >= this.opts.maxHops) {
      await this.postSystemMessage(
        msg.channel,
        `Auto-dispatch paused after ${this.opts.maxHops} agent hops to prevent chatter loops. Reply as human to continue.`,
      )
      return
    }

    for (const targetName of targets) {
      const sent = await this.dispatchToConnectedAgent(targetName, msg.channel, msg)
      if (sent) continue

      const sb = await this.store.getSandbox(targetName)
      if (sb && sb.autoWake) {
        await this.store.enqueuePending(targetName, msg.channel, msg.id)
        await this.postSystemMessage(
          msg.channel,
          `@${targetName} is asleep — waking sandbox (${sb.sshHost}) via SSH and queueing your message for automatic delivery...`,
        )
        const hubUrl = this.resolvePublicUrl()
        void this.wakeSandbox(targetName, hubUrl, msg.channel, false)
      } else {
        await this.postSystemMessage(
          msg.channel,
          `@${targetName} is offline and has no auto-wake sandbox configured. Start it or add its SSH config in Sandboxes.`,
        )
      }
    }
  }
}

export function generateDefaultToken(): string {
  return randomBytes(20).toString("hex")
}

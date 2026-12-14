import { Database } from "bun:sqlite"
import { mkdirSync } from "fs"
import { dirname } from "path"
import type {
  AgentInfo,
  AgentRole,
  AgentStatus,
  AuthStatus,
  ChatMessage,
  CrewSession,
  CrewTask,
  PreviewAsset,
  ReasoningEffort,
  SandboxConfig,
  SandboxRecord,
  SecretMeta,
  SharedFileMeta,
  SshAuthMode,
  TaskStatus,
} from "./protocol"

export interface PendingDispatch {
  id: number
  targetAgent: string
  channel: string
  messageId: number
  createdAt: number
}

export interface SharedFileRecord extends SharedFileMeta {
  dataBase64: string
}

export interface CrewStore {
  readonly kind: "sqlite" | "postgres"
  init(): Promise<void>
  close(): Promise<void>

  // Sessions
  upsertSession(input: Omit<CrewSession, "createdAt" | "updatedAt"> & { createdAt?: number }): Promise<CrewSession>
  getSession(slug: string): Promise<CrewSession | null>
  listSessions(): Promise<CrewSession[]>
  deleteSession(slug: string): Promise<void>

  // Live Preview static assets
  savePreviewAssets(sessionSlug: string, assets: Array<Omit<PreviewAsset, "sessionSlug" | "updatedAt">>, merge?: boolean): Promise<number>
  getPreviewAsset(sessionSlug: string, assetPath: string): Promise<PreviewAsset | null>
  listPreviewAssets(sessionSlug: string): Promise<Array<{ path: string; mimeType: string; sizeBytes: number }>>

  // Messages
  insertMessage(input: Omit<ChatMessage, "id" | "createdAt"> & { createdAt?: number }): Promise<ChatMessage>
  getMessageById(id: number): Promise<ChatMessage | null>
  getMessages(channel: string, limit?: number): Promise<ChatMessage[]>
  listChannels(): Promise<string[]>

  // Agents
  upsertAgent(agent: AgentInfo): Promise<void>
  setAgentStatus(
    name: string,
    status: AgentStatus,
    activeTool: string | null,
    extra?: {
      branch?: string
      pingMs?: number | null
      authStatus?: AuthStatus
      model?: string
      reasoningEffort?: ReasoningEffort
      availableModels?: string[]
      activeChannels?: string[]
      rateLimited?: boolean
      lastError?: string | null
    },
  ): Promise<void>
  setAgentConfig(name: string, model: string, reasoningEffort: ReasoningEffort): Promise<void>
  markAllAgentsOffline(): Promise<void>
  listAgents(): Promise<AgentInfo[]>

  // Tasks
  upsertTask(input: Omit<CrewTask, "updatedAt">): Promise<CrewTask>
  deleteTask(id: string): Promise<void>
  listTasks(): Promise<CrewTask[]>

  // Sandboxes (encrypted SSH configs)
  upsertSandbox(input: Omit<SandboxRecord, "hasSecret" | "updatedAt">): Promise<SandboxConfig>
  getSandbox(name: string): Promise<SandboxRecord | null>
  listSandboxes(): Promise<SandboxConfig[]>
  deleteSandbox(name: string): Promise<void>

  // Pending dispatches (durable auto-wake queue)
  enqueuePending(targetAgent: string, channel: string, messageId: number): Promise<void>
  drainPending(targetAgent: string): Promise<PendingDispatch[]>

  // Shared File Vault
  saveFile(input: Omit<SharedFileRecord, "createdAt">): Promise<SharedFileMeta>
  getFile(id: string): Promise<SharedFileRecord | null>
  listFiles(): Promise<SharedFileMeta[]>
  deleteFile(id: string): Promise<void>

  // Encrypted Secrets Vault
  setSecret(key: string, encryptedValue: string, preview: string): Promise<void>
  getSecretEncrypted(key: string): Promise<string | null>
  listSecrets(): Promise<SecretMeta[]>
  deleteSecret(key: string): Promise<void>
}

// ============================================================================
// SQLite Implementation (Zero-dependency local & test storage)
// ============================================================================
export class SqliteStore implements CrewStore {
  readonly kind = "sqlite" as const
  private db: Database

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new Database(dbPath)
    this.db.exec("PRAGMA journal_mode = WAL;")
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        slug TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        brief TEXT NOT NULL DEFAULT '',
        repo_url TEXT NOT NULL DEFAULT '',
        preview_url TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS preview_assets (
        session_slug TEXT NOT NULL,
        path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        data_base64 TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_slug, path)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        sender TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        content TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_channel_id ON messages(channel, id);

      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        host TEXT NOT NULL DEFAULT '',
        active_tool TEXT,
        active_channels TEXT NOT NULL DEFAULT '[]',
        ping_ms INTEGER,
        auth_status TEXT NOT NULL DEFAULT 'unknown',
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT 'default',
        available_models TEXT NOT NULL DEFAULT '[]',
        rate_limited INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_seen INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        assignee TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        pr_url TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        session_slug TEXT NOT NULL DEFAULT 'main-board',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sandboxes (
        name TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        ssh_host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL,
        auth_mode TEXT NOT NULL DEFAULT 'none',
        encrypted_secret TEXT NOT NULL DEFAULT '',
        workdir TEXT NOT NULL DEFAULT '/data/home/workspace/project',
        auto_wake INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_dispatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_agent TEXT NOT NULL,
        channel TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_target ON pending_dispatches(target_agent, id);

      CREATE TABLE IF NOT EXISTS shared_files (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        session_slug TEXT NOT NULL DEFAULT '',
        data_base64 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        encrypted_value TEXT NOT NULL,
        preview TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    const sqliteMigrations = [
      "ALTER TABLE agents ADD COLUMN model TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE agents ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE agents ADD COLUMN available_models TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE agents ADD COLUMN active_channels TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE agents ADD COLUMN rate_limited INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE agents ADD COLUMN last_error TEXT",
      "ALTER TABLE tasks ADD COLUMN session_slug TEXT NOT NULL DEFAULT 'main-board'",
      "ALTER TABLE shared_files ADD COLUMN session_slug TEXT NOT NULL DEFAULT ''",
    ]
    for (const stmt of sqliteMigrations) {
      try {
        this.db.exec(stmt)
      } catch {}
    }

    // Seed default main-board session if absent
    const now = Date.now()
    this.db
      .prepare(`
        INSERT OR IGNORE INTO sessions (slug, title, brief, repo_url, preview_url, archived, created_at, updated_at)
        VALUES ('main-board', 'Main Board', 'Primary multi-agent command workspace.', '', '', 0, ?, ?)
      `)
      .run(now, now)
  }

  async close(): Promise<void> {
    this.db.close()
  }

  async upsertSession(input: Omit<CrewSession, "createdAt" | "updatedAt"> & { createdAt?: number }): Promise<CrewSession> {
    const now = Date.now()
    const existing = await this.getSession(input.slug)
    const createdAt = existing?.createdAt ?? input.createdAt ?? now
    this.db
      .prepare(`
        INSERT INTO sessions (slug, title, brief, repo_url, preview_url, archived, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          title = excluded.title,
          brief = excluded.brief,
          repo_url = excluded.repo_url,
          preview_url = excluded.preview_url,
          archived = excluded.archived,
          updated_at = excluded.updated_at
      `)
      .run(
        input.slug,
        input.title,
        input.brief ?? "",
        input.repoUrl ?? "",
        input.previewUrl ?? "",
        input.archived ? 1 : 0,
        createdAt,
        now,
      )
    return {
      slug: input.slug,
      title: input.title,
      brief: input.brief ?? "",
      repoUrl: input.repoUrl ?? "",
      previewUrl: input.previewUrl ?? "",
      archived: Boolean(input.archived),
      createdAt,
      updatedAt: now,
    }
  }

  async getSession(slug: string): Promise<CrewSession | null> {
    const r = this.db
      .prepare(`SELECT slug, title, brief, repo_url, preview_url, archived, created_at, updated_at FROM sessions WHERE slug = ?`)
      .get(slug) as any
    if (!r) return null
    return {
      slug: r.slug,
      title: r.title,
      brief: r.brief || "",
      repoUrl: r.repo_url || "",
      previewUrl: r.preview_url || "",
      archived: Boolean(r.archived),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  async listSessions(): Promise<CrewSession[]> {
    const rows = this.db
      .prepare(`
        SELECT slug, title, brief, repo_url, preview_url, archived, created_at, updated_at
        FROM sessions
        ORDER BY CASE WHEN slug = 'main-board' THEN 0 ELSE 1 END, archived ASC, updated_at DESC
      `)
      .all() as any[]
    return rows.map((r) => ({
      slug: r.slug,
      title: r.title,
      brief: r.brief || "",
      repoUrl: r.repo_url || "",
      previewUrl: r.preview_url || "",
      archived: Boolean(r.archived),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  async deleteSession(slug: string): Promise<void> {
    if (slug === "main-board") return
    this.db.prepare(`DELETE FROM preview_assets WHERE session_slug = ?`).run(slug)
    this.db.prepare(`DELETE FROM sessions WHERE slug = ?`).run(slug)
  }

  async savePreviewAssets(
    sessionSlug: string,
    assets: Array<Omit<PreviewAsset, "sessionSlug" | "updatedAt">>,
    merge = false,
  ): Promise<number> {
    const now = Date.now()
    if (!merge) {
      this.db.prepare(`DELETE FROM preview_assets WHERE session_slug = ?`).run(sessionSlug)
    }
    const stmt = this.db.prepare(`
      INSERT INTO preview_assets (session_slug, path, mime_type, size_bytes, data_base64, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_slug, path) DO UPDATE SET
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        data_base64 = excluded.data_base64,
        updated_at = excluded.updated_at
    `)
    for (const a of assets) {
      stmt.run(sessionSlug, a.path, a.mimeType, a.sizeBytes, a.dataBase64, now)
    }
    return assets.length
  }

  async getPreviewAsset(sessionSlug: string, assetPath: string): Promise<PreviewAsset | null> {
    const r = this.db
      .prepare(
        `SELECT session_slug, path, mime_type, size_bytes, data_base64, updated_at FROM preview_assets WHERE session_slug = ? AND path = ?`,
      )
      .get(sessionSlug, assetPath) as any
    if (!r) return null
    return {
      sessionSlug: r.session_slug,
      path: r.path,
      mimeType: r.mime_type,
      sizeBytes: r.size_bytes,
      dataBase64: r.data_base64,
      updatedAt: r.updated_at,
    }
  }

  async listPreviewAssets(sessionSlug: string): Promise<Array<{ path: string; mimeType: string; sizeBytes: number }>> {
    const rows = this.db
      .prepare(`SELECT path, mime_type, size_bytes FROM preview_assets WHERE session_slug = ? ORDER BY path ASC`)
      .all(sessionSlug) as any[]
    return rows.map((r) => ({ path: r.path, mimeType: r.mime_type, sizeBytes: r.size_bytes }))
  }

  async insertMessage(input: Omit<ChatMessage, "id" | "createdAt"> & { createdAt?: number }): Promise<ChatMessage> {
    const createdAt = input.createdAt ?? Date.now()
    const res = this.db
      .prepare(
        `INSERT INTO messages (channel, sender, sender_type, content, hop_count, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.channel, input.sender, input.senderType, input.content, input.hopCount, createdAt)
    return {
      id: Number(res.lastInsertRowid),
      channel: input.channel,
      sender: input.sender,
      senderType: input.senderType,
      content: input.content,
      hopCount: input.hopCount,
      createdAt,
    }
  }

  async getMessageById(id: number): Promise<ChatMessage | null> {
    const r = this.db
      .prepare(`SELECT id, channel, sender, sender_type, content, hop_count, created_at FROM messages WHERE id = ?`)
      .get(id) as any
    if (!r) return null
    return {
      id: r.id,
      channel: r.channel,
      sender: r.sender,
      senderType: r.sender_type,
      content: r.content,
      hopCount: r.hop_count,
      createdAt: r.created_at,
    }
  }

  async getMessages(channel: string, limit = 100): Promise<ChatMessage[]> {
    const rows = this.db
      .prepare(
        `SELECT id, channel, sender, sender_type, content, hop_count, created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(channel, limit) as any[]
    return rows.reverse().map((r) => ({
      id: r.id,
      channel: r.channel,
      sender: r.sender,
      senderType: r.sender_type,
      content: r.content,
      hopCount: r.hop_count,
      createdAt: r.created_at,
    }))
  }

  async listChannels(): Promise<string[]> {
    const rows = this.db.prepare(`SELECT DISTINCT channel FROM messages ORDER BY channel ASC`).all() as Array<{
      channel: string
    }>
    const set = new Set<string>(["main-board"])
    for (const sess of await this.listSessions()) {
      if (!sess.archived) set.add(sess.slug)
    }
    for (const r of rows) set.add(r.channel)
    for (const a of await this.listAgents()) set.add(`dm:${a.name}`)
    for (const s of await this.listSandboxes()) set.add(`dm:${s.name}`)
    return Array.from(set)
  }

  async upsertAgent(agent: AgentInfo): Promise<void> {
    const modelsJson = JSON.stringify(agent.availableModels ?? [])
    const channelsJson = JSON.stringify(agent.activeChannels ?? [])
    this.db
      .prepare(`
        INSERT INTO agents (name, role, status, cwd, branch, host, active_tool, active_channels, ping_ms, auth_status, model, reasoning_effort, available_models, rate_limited, last_error, last_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          role = excluded.role,
          status = excluded.status,
          cwd = excluded.cwd,
          branch = excluded.branch,
          host = excluded.host,
          active_tool = excluded.active_tool,
          active_channels = excluded.active_channels,
          ping_ms = excluded.ping_ms,
          auth_status = CASE WHEN excluded.auth_status = 'unknown' THEN agents.auth_status ELSE excluded.auth_status END,
          model = CASE WHEN excluded.model = '' THEN agents.model ELSE excluded.model END,
          reasoning_effort = CASE WHEN excluded.reasoning_effort = 'default' THEN agents.reasoning_effort ELSE excluded.reasoning_effort END,
          available_models = CASE WHEN excluded.available_models = '[]' THEN agents.available_models ELSE excluded.available_models END,
          rate_limited = excluded.rate_limited,
          last_error = excluded.last_error,
          last_seen = excluded.last_seen
      `)
      .run(
        agent.name,
        agent.role,
        agent.status,
        agent.cwd,
        agent.branch,
        agent.host,
        agent.activeTool,
        channelsJson,
        agent.pingMs,
        agent.authStatus,
        agent.model ?? "",
        agent.reasoningEffort ?? "default",
        modelsJson,
        agent.rateLimited ? 1 : 0,
        agent.lastError ?? null,
        agent.lastSeen,
      )
  }

  async setAgentConfig(name: string, model: string, reasoningEffort: ReasoningEffort): Promise<void> {
    this.db.prepare(`UPDATE agents SET model = ?, reasoning_effort = ? WHERE name = ?`).run(model, reasoningEffort, name)
  }

  async setAgentStatus(
    name: string,
    status: AgentStatus,
    activeTool: string | null,
    extra?: {
      branch?: string
      pingMs?: number | null
      authStatus?: AuthStatus
      model?: string
      reasoningEffort?: ReasoningEffort
      availableModels?: string[]
      activeChannels?: string[]
      rateLimited?: boolean
      lastError?: string | null
    },
  ): Promise<void> {
    const parts = ["status = ?", "active_tool = ?", "last_seen = ?"]
    const vals: any[] = [status, activeTool, Date.now()]
    if (extra?.branch !== undefined) {
      parts.push("branch = ?")
      vals.push(extra.branch)
    }
    if (extra?.pingMs !== undefined) {
      parts.push("ping_ms = ?")
      vals.push(extra.pingMs)
    }
    if (extra?.authStatus !== undefined) {
      parts.push("auth_status = ?")
      vals.push(extra.authStatus)
    }
    if (extra?.model !== undefined) {
      parts.push("model = ?")
      vals.push(extra.model)
    }
    if (extra?.reasoningEffort !== undefined) {
      parts.push("reasoning_effort = ?")
      vals.push(extra.reasoningEffort)
    }
    if (extra?.availableModels !== undefined && extra.availableModels.length > 0) {
      parts.push("available_models = ?")
      vals.push(JSON.stringify(extra.availableModels))
    }
    if (extra?.activeChannels !== undefined) {
      parts.push("active_channels = ?")
      vals.push(JSON.stringify(extra.activeChannels))
    }
    if (extra?.rateLimited !== undefined) {
      parts.push("rate_limited = ?")
      vals.push(extra.rateLimited ? 1 : 0)
    }
    if (extra?.lastError !== undefined) {
      parts.push("last_error = ?")
      vals.push(extra.lastError)
    }
    vals.push(name)
    this.db.prepare(`UPDATE agents SET ${parts.join(", ")} WHERE name = ?`).run(...vals)
  }

  async markAllAgentsOffline(): Promise<void> {
    this.db.prepare(`UPDATE agents SET status = 'offline', active_tool = NULL, active_channels = '[]', ping_ms = NULL`).run()
  }

  async listAgents(): Promise<AgentInfo[]> {
    const rows = this.db
      .prepare(`
        SELECT name, role, status, cwd, branch, host, active_tool, active_channels, ping_ms, auth_status, model, reasoning_effort, available_models, rate_limited, last_error, last_seen
        FROM agents
        ORDER BY CASE role WHEN 'boss' THEN 0 ELSE 1 END, name ASC
      `)
      .all() as any[]
    return rows.map((r) => {
      let models: string[] = []
      let activeChannels: string[] = []
      try {
        models = JSON.parse(r.available_models || "[]")
      } catch {}
      try {
        activeChannels = JSON.parse(r.active_channels || "[]")
      } catch {}
      return {
        name: r.name,
        role: r.role as AgentRole,
        status: r.status as AgentStatus,
        cwd: r.cwd,
        branch: r.branch,
        host: r.host,
        activeTool: r.active_tool,
        activeChannels: Array.isArray(activeChannels) ? activeChannels : [],
        pingMs: r.ping_ms,
        authStatus: (r.auth_status || "unknown") as AuthStatus,
        model: r.model || "",
        reasoningEffort: (r.reasoning_effort || "default") as ReasoningEffort,
        availableModels: Array.isArray(models) ? models : [],
        rateLimited: Boolean(r.rate_limited),
        lastError: r.last_error ?? null,
        lastSeen: r.last_seen,
      }
    })
  }

  async upsertTask(input: Omit<CrewTask, "updatedAt">): Promise<CrewTask> {
    const updatedAt = Date.now()
    const sessionSlug = input.sessionSlug || "main-board"
    this.db
      .prepare(`
        INSERT INTO tasks (id, title, assignee, branch, status, pr_url, notes, session_slug, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          assignee = excluded.assignee,
          branch = excluded.branch,
          status = excluded.status,
          pr_url = excluded.pr_url,
          notes = excluded.notes,
          session_slug = excluded.session_slug,
          updated_at = excluded.updated_at
      `)
      .run(input.id, input.title, input.assignee, input.branch, input.status, input.prUrl, input.notes, sessionSlug, updatedAt)
    return { ...input, sessionSlug, updatedAt }
  }

  async deleteTask(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id)
  }

  async listTasks(): Promise<CrewTask[]> {
    const rows = this.db
      .prepare(`SELECT id, title, assignee, branch, status, pr_url, notes, session_slug, updated_at FROM tasks ORDER BY updated_at DESC`)
      .all() as any[]
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      assignee: r.assignee,
      branch: r.branch,
      status: r.status as TaskStatus,
      prUrl: r.pr_url,
      notes: r.notes,
      sessionSlug: r.session_slug || "main-board",
      updatedAt: r.updated_at,
    }))
  }

  async upsertSandbox(input: Omit<SandboxRecord, "hasSecret" | "updatedAt">): Promise<SandboxConfig> {
    const updatedAt = Date.now()
    const existing = await this.getSandbox(input.name)
    const encSecret = input.encryptedSecret || existing?.encryptedSecret || ""
    this.db
      .prepare(`
        INSERT INTO sandboxes (name, role, ssh_host, ssh_port, ssh_user, auth_mode, encrypted_secret, workdir, auto_wake, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          role = excluded.role,
          ssh_host = excluded.ssh_host,
          ssh_port = excluded.ssh_port,
          ssh_user = excluded.ssh_user,
          auth_mode = excluded.auth_mode,
          encrypted_secret = excluded.encrypted_secret,
          workdir = excluded.workdir,
          auto_wake = excluded.auto_wake,
          updated_at = excluded.updated_at
      `)
      .run(
        input.name,
        input.role,
        input.sshHost,
        input.sshPort,
        input.sshUser,
        input.authMode,
        encSecret,
        input.workdir,
        input.autoWake ? 1 : 0,
        updatedAt,
      )
    return {
      name: input.name,
      role: input.role,
      sshHost: input.sshHost,
      sshPort: input.sshPort,
      sshUser: input.sshUser,
      authMode: input.authMode,
      hasSecret: encSecret.length > 0,
      workdir: input.workdir,
      autoWake: input.autoWake,
      updatedAt,
    }
  }

  async getSandbox(name: string): Promise<SandboxRecord | null> {
    const r = this.db
      .prepare(
        `SELECT name, role, ssh_host, ssh_port, ssh_user, auth_mode, encrypted_secret, workdir, auto_wake, updated_at FROM sandboxes WHERE name = ?`,
      )
      .get(name) as any
    if (!r) return null
    return {
      name: r.name,
      role: r.role as AgentRole,
      sshHost: r.ssh_host,
      sshPort: r.ssh_port,
      sshUser: r.ssh_user,
      authMode: r.auth_mode as SshAuthMode,
      encryptedSecret: r.encrypted_secret,
      hasSecret: Boolean(r.encrypted_secret),
      workdir: r.workdir,
      autoWake: Boolean(r.auto_wake),
      updatedAt: r.updated_at,
    }
  }

  async listSandboxes(): Promise<SandboxConfig[]> {
    const rows = this.db
      .prepare(`
        SELECT name, role, ssh_host, ssh_port, ssh_user, auth_mode, encrypted_secret, workdir, auto_wake, updated_at
        FROM sandboxes
        ORDER BY CASE role WHEN 'boss' THEN 0 ELSE 1 END, name ASC
      `)
      .all() as any[]
    return rows.map((r) => ({
      name: r.name,
      role: r.role as AgentRole,
      sshHost: r.ssh_host,
      sshPort: r.ssh_port,
      sshUser: r.ssh_user,
      authMode: r.auth_mode as SshAuthMode,
      hasSecret: Boolean(r.encrypted_secret),
      workdir: r.workdir,
      autoWake: Boolean(r.auto_wake),
      updatedAt: r.updated_at,
    }))
  }

  async deleteSandbox(name: string): Promise<void> {
    this.db.prepare(`DELETE FROM sandboxes WHERE name = ?`).run(name)
  }

  async enqueuePending(targetAgent: string, channel: string, messageId: number): Promise<void> {
    this.db
      .prepare(`INSERT INTO pending_dispatches (target_agent, channel, message_id, created_at) VALUES (?, ?, ?, ?)`)
      .run(targetAgent, channel, messageId, Date.now())
  }

  async drainPending(targetAgent: string): Promise<PendingDispatch[]> {
    const rows = this.db
      .prepare(`SELECT id, target_agent, channel, message_id, created_at FROM pending_dispatches WHERE target_agent = ? ORDER BY id ASC`)
      .all(targetAgent) as any[]
    if (rows.length > 0) {
      this.db.prepare(`DELETE FROM pending_dispatches WHERE target_agent = ?`).run(targetAgent)
    }
    return rows.map((r) => ({
      id: r.id,
      targetAgent: r.target_agent,
      channel: r.channel,
      messageId: r.message_id,
      createdAt: r.created_at,
    }))
  }

  async saveFile(input: Omit<SharedFileRecord, "createdAt">): Promise<SharedFileMeta> {
    const createdAt = Date.now()
    const sessionSlug = input.sessionSlug || ""
    this.db
      .prepare(
        `INSERT INTO shared_files (id, filename, mime_type, size_bytes, uploaded_by, session_slug, data_base64, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.filename, input.mimeType, input.sizeBytes, input.uploadedBy, sessionSlug, input.dataBase64, createdAt)
    return {
      id: input.id,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      uploadedBy: input.uploadedBy,
      sessionSlug,
      createdAt,
    }
  }

  async getFile(id: string): Promise<SharedFileRecord | null> {
    const r = this.db
      .prepare(`SELECT id, filename, mime_type, size_bytes, uploaded_by, session_slug, data_base64, created_at FROM shared_files WHERE id = ?`)
      .get(id) as any
    if (!r) return null
    return {
      id: r.id,
      filename: r.filename,
      mimeType: r.mime_type,
      sizeBytes: r.size_bytes,
      uploadedBy: r.uploaded_by,
      sessionSlug: r.session_slug || "",
      dataBase64: r.data_base64,
      createdAt: r.created_at,
    }
  }

  async listFiles(): Promise<SharedFileMeta[]> {
    const rows = this.db
      .prepare(`SELECT id, filename, mime_type, size_bytes, uploaded_by, session_slug, created_at FROM shared_files ORDER BY created_at DESC LIMIT 150`)
      .all() as any[]
    return rows.map((r) => ({
      id: r.id,
      filename: r.filename,
      mimeType: r.mime_type,
      sizeBytes: r.size_bytes,
      uploadedBy: r.uploaded_by,
      sessionSlug: r.session_slug || "",
      createdAt: r.created_at,
    }))
  }

  async deleteFile(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM shared_files WHERE id = ?`).run(id)
  }

  async setSecret(key: string, encryptedValue: string, preview: string): Promise<void> {
    this.db
      .prepare(`
        INSERT INTO secrets (key, encrypted_value, preview, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          encrypted_value = excluded.encrypted_value,
          preview = excluded.preview,
          updated_at = excluded.updated_at
      `)
      .run(key, encryptedValue, preview, Date.now())
  }

  async getSecretEncrypted(key: string): Promise<string | null> {
    const r = this.db.prepare(`SELECT encrypted_value FROM secrets WHERE key = ?`).get(key) as any
    return r ? String(r.encrypted_value) : null
  }

  async listSecrets(): Promise<SecretMeta[]> {
    const rows = this.db
      .prepare(`SELECT key, preview, updated_at FROM secrets ORDER BY key ASC`)
      .all() as any[]
    return rows.map((r) => ({ key: r.key, preview: r.preview, updatedAt: r.updated_at }))
  }

  async deleteSecret(key: string): Promise<void> {
    this.db.prepare(`DELETE FROM secrets WHERE key = ?`).run(key)
  }
}

// ============================================================================
// Postgres Implementation (Built-in Bun.SQL — zero npm deps for Render/Neon!)
// ============================================================================
export class PostgresStore implements CrewStore {
  readonly kind = "postgres" as const
  private sql: InstanceType<typeof Bun.SQL>

  constructor(databaseUrl: string) {
    this.sql = new Bun.SQL(databaseUrl)
  }

  async init(): Promise<void> {
    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS sessions (
        slug TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        brief TEXT NOT NULL DEFAULT '',
        repo_url TEXT NOT NULL DEFAULT '',
        preview_url TEXT NOT NULL DEFAULT '',
        archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS preview_assets (
        session_slug TEXT NOT NULL,
        path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        data_base64 TEXT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (session_slug, path)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id BIGSERIAL PRIMARY KEY,
        channel TEXT NOT NULL,
        sender TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        content TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_channel_id ON messages(channel, id);

      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        host TEXT NOT NULL DEFAULT '',
        active_tool TEXT,
        active_channels TEXT NOT NULL DEFAULT '[]',
        ping_ms INTEGER,
        auth_status TEXT NOT NULL DEFAULT 'unknown',
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT 'default',
        available_models TEXT NOT NULL DEFAULT '[]',
        rate_limited BOOLEAN NOT NULL DEFAULT FALSE,
        last_error TEXT,
        last_seen BIGINT NOT NULL
      );
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT '';
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS reasoning_effort TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS available_models TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS active_channels TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS rate_limited BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS last_error TEXT;

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        assignee TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        pr_url TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        session_slug TEXT NOT NULL DEFAULT 'main-board',
        updated_at BIGINT NOT NULL
      );
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS session_slug TEXT NOT NULL DEFAULT 'main-board';

      CREATE TABLE IF NOT EXISTS sandboxes (
        name TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        ssh_host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL,
        auth_mode TEXT NOT NULL DEFAULT 'none',
        encrypted_secret TEXT NOT NULL DEFAULT '',
        workdir TEXT NOT NULL DEFAULT '/data/home/workspace/project',
        auto_wake BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_dispatches (
        id BIGSERIAL PRIMARY KEY,
        target_agent TEXT NOT NULL,
        channel TEXT NOT NULL,
        message_id BIGINT NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_target ON pending_dispatches(target_agent, id);

      CREATE TABLE IF NOT EXISTS shared_files (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        session_slug TEXT NOT NULL DEFAULT '',
        data_base64 TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
      ALTER TABLE shared_files ADD COLUMN IF NOT EXISTS session_slug TEXT NOT NULL DEFAULT '';

      CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        encrypted_value TEXT NOT NULL,
        preview TEXT NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `)

    const now = Date.now()
    await this.sql`
      INSERT INTO sessions (slug, title, brief, repo_url, preview_url, archived, created_at, updated_at)
      VALUES ('main-board', 'Main Board', 'Primary multi-agent command workspace.', '', '', FALSE, ${now}, ${now})
      ON CONFLICT(slug) DO NOTHING
    `
  }

  async close(): Promise<void> {
    await this.sql.close()
  }

  async upsertSession(input: Omit<CrewSession, "createdAt" | "updatedAt"> & { createdAt?: number }): Promise<CrewSession> {
    const now = Date.now()
    const existing = await this.getSession(input.slug)
    const createdAt = existing?.createdAt ?? input.createdAt ?? now
    await this.sql`
      INSERT INTO sessions (slug, title, brief, repo_url, preview_url, archived, created_at, updated_at)
      VALUES (${input.slug}, ${input.title}, ${input.brief ?? ""}, ${input.repoUrl ?? ""}, ${input.previewUrl ?? ""}, ${Boolean(input.archived)}, ${createdAt}, ${now})
      ON CONFLICT(slug) DO UPDATE SET
        title = EXCLUDED.title,
        brief = EXCLUDED.brief,
        repo_url = EXCLUDED.repo_url,
        preview_url = EXCLUDED.preview_url,
        archived = EXCLUDED.archived,
        updated_at = EXCLUDED.updated_at
    `
    return {
      slug: input.slug,
      title: input.title,
      brief: input.brief ?? "",
      repoUrl: input.repoUrl ?? "",
      previewUrl: input.previewUrl ?? "",
      archived: Boolean(input.archived),
      createdAt,
      updatedAt: now,
    }
  }

  async getSession(slug: string): Promise<CrewSession | null> {
    const rows = await this.sql`
      SELECT slug, title, brief, repo_url, preview_url, archived, created_at, updated_at
      FROM sessions WHERE slug = ${slug}
    `
    if (rows.length === 0) return null
    const r = rows[0] as any
    return {
      slug: r.slug,
      title: r.title,
      brief: r.brief || "",
      repoUrl: r.repo_url || "",
      previewUrl: r.preview_url || "",
      archived: Boolean(r.archived),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }
  }

  async listSessions(): Promise<CrewSession[]> {
    const rows = await this.sql`
      SELECT slug, title, brief, repo_url, preview_url, archived, created_at, updated_at
      FROM sessions
      ORDER BY CASE WHEN slug = 'main-board' THEN 0 ELSE 1 END, archived ASC, updated_at DESC
    `
    return (rows as any[]).map((r) => ({
      slug: r.slug,
      title: r.title,
      brief: r.brief || "",
      repoUrl: r.repo_url || "",
      previewUrl: r.preview_url || "",
      archived: Boolean(r.archived),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }))
  }

  async deleteSession(slug: string): Promise<void> {
    if (slug === "main-board") return
    await this.sql`DELETE FROM preview_assets WHERE session_slug = ${slug}`
    await this.sql`DELETE FROM sessions WHERE slug = ${slug}`
  }

  async savePreviewAssets(
    sessionSlug: string,
    assets: Array<Omit<PreviewAsset, "sessionSlug" | "updatedAt">>,
    merge = false,
  ): Promise<number> {
    const now = Date.now()
    if (!merge) {
      await this.sql`DELETE FROM preview_assets WHERE session_slug = ${sessionSlug}`
    }
    for (const a of assets) {
      await this.sql`
        INSERT INTO preview_assets (session_slug, path, mime_type, size_bytes, data_base64, updated_at)
        VALUES (${sessionSlug}, ${a.path}, ${a.mimeType}, ${a.sizeBytes}, ${a.dataBase64}, ${now})
        ON CONFLICT(session_slug, path) DO UPDATE SET
          mime_type = EXCLUDED.mime_type,
          size_bytes = EXCLUDED.size_bytes,
          data_base64 = EXCLUDED.data_base64,
          updated_at = EXCLUDED.updated_at
      `
    }
    return assets.length
  }

  async getPreviewAsset(sessionSlug: string, assetPath: string): Promise<PreviewAsset | null> {
    const rows = await this.sql`
      SELECT session_slug, path, mime_type, size_bytes, data_base64, updated_at
      FROM preview_assets WHERE session_slug = ${sessionSlug} AND path = ${assetPath}
    `
    if (rows.length === 0) return null
    const r = rows[0] as any
    return {
      sessionSlug: r.session_slug,
      path: r.path,
      mimeType: r.mime_type,
      sizeBytes: Number(r.size_bytes),
      dataBase64: r.data_base64,
      updatedAt: Number(r.updated_at),
    }
  }

  async listPreviewAssets(sessionSlug: string): Promise<Array<{ path: string; mimeType: string; sizeBytes: number }>> {
    const rows = await this.sql`
      SELECT path, mime_type, size_bytes FROM preview_assets WHERE session_slug = ${sessionSlug} ORDER BY path ASC
    `
    return (rows as any[]).map((r) => ({
      path: r.path,
      mimeType: r.mime_type,
      sizeBytes: Number(r.size_bytes),
    }))
  }

  async insertMessage(input: Omit<ChatMessage, "id" | "createdAt"> & { createdAt?: number }): Promise<ChatMessage> {
    const createdAt = input.createdAt ?? Date.now()
    const rows = await this.sql`
      INSERT INTO messages (channel, sender, sender_type, content, hop_count, created_at)
      VALUES (${input.channel}, ${input.sender}, ${input.senderType}, ${input.content}, ${input.hopCount}, ${createdAt})
      RETURNING id
    `
    return {
      id: Number(rows[0].id),
      channel: input.channel,
      sender: input.sender,
      senderType: input.senderType,
      content: input.content,
      hopCount: input.hopCount,
      createdAt,
    }
  }

  async getMessageById(id: number): Promise<ChatMessage | null> {
    const rows = await this.sql`
      SELECT id, channel, sender, sender_type, content, hop_count, created_at FROM messages WHERE id = ${id}
    `
    if (rows.length === 0) return null
    const r = rows[0]
    return {
      id: Number(r.id),
      channel: r.channel,
      sender: r.sender,
      senderType: r.sender_type,
      content: r.content,
      hopCount: Number(r.hop_count),
      createdAt: Number(r.created_at),
    }
  }

  async getMessages(channel: string, limit = 100): Promise<ChatMessage[]> {
    const rows = await this.sql`
      SELECT id, channel, sender, sender_type, content, hop_count, created_at
      FROM messages WHERE channel = ${channel}
      ORDER BY id DESC LIMIT ${limit}
    `
    return [...rows].reverse().map((r: any) => ({
      id: Number(r.id),
      channel: r.channel,
      sender: r.sender,
      senderType: r.sender_type,
      content: r.content,
      hopCount: Number(r.hop_count),
      createdAt: Number(r.created_at),
    }))
  }

  async listChannels(): Promise<string[]> {
    const rows = await this.sql`SELECT DISTINCT channel FROM messages ORDER BY channel ASC`
    const set = new Set<string>(["main-board"])
    for (const sess of await this.listSessions()) {
      if (!sess.archived) set.add(sess.slug)
    }
    for (const r of rows as any[]) set.add(r.channel)
    for (const a of await this.listAgents()) set.add(`dm:${a.name}`)
    for (const s of await this.listSandboxes()) set.add(`dm:${s.name}`)
    return Array.from(set)
  }

  async upsertAgent(agent: AgentInfo): Promise<void> {
    const modelsJson = JSON.stringify(agent.availableModels ?? [])
    const channelsJson = JSON.stringify(agent.activeChannels ?? [])
    await this.sql`
      INSERT INTO agents (name, role, status, cwd, branch, host, active_tool, active_channels, ping_ms, auth_status, model, reasoning_effort, available_models, rate_limited, last_error, last_seen)
      VALUES (${agent.name}, ${agent.role}, ${agent.status}, ${agent.cwd}, ${agent.branch}, ${agent.host}, ${agent.activeTool}, ${channelsJson}, ${agent.pingMs}, ${agent.authStatus}, ${agent.model ?? ""}, ${agent.reasoningEffort ?? "default"}, ${modelsJson}, ${Boolean(agent.rateLimited)}, ${agent.lastError ?? null}, ${agent.lastSeen})
      ON CONFLICT(name) DO UPDATE SET
        role = EXCLUDED.role,
        status = EXCLUDED.status,
        cwd = EXCLUDED.cwd,
        branch = EXCLUDED.branch,
        host = EXCLUDED.host,
        active_tool = EXCLUDED.active_tool,
        active_channels = EXCLUDED.active_channels,
        ping_ms = EXCLUDED.ping_ms,
        auth_status = CASE WHEN EXCLUDED.auth_status = 'unknown' THEN agents.auth_status ELSE EXCLUDED.auth_status END,
        model = CASE WHEN EXCLUDED.model = '' THEN agents.model ELSE EXCLUDED.model END,
        reasoning_effort = CASE WHEN EXCLUDED.reasoning_effort = 'default' THEN agents.reasoning_effort ELSE EXCLUDED.reasoning_effort END,
        available_models = CASE WHEN EXCLUDED.available_models = '[]' THEN agents.available_models ELSE EXCLUDED.available_models END,
        rate_limited = EXCLUDED.rate_limited,
        last_error = EXCLUDED.last_error,
        last_seen = EXCLUDED.last_seen
    `
  }

  async setAgentConfig(name: string, model: string, reasoningEffort: ReasoningEffort): Promise<void> {
    await this.sql`UPDATE agents SET model = ${model}, reasoning_effort = ${reasoningEffort} WHERE name = ${name}`
  }

  async setAgentStatus(
    name: string,
    status: AgentStatus,
    activeTool: string | null,
    extra?: {
      branch?: string
      pingMs?: number | null
      authStatus?: AuthStatus
      model?: string
      reasoningEffort?: ReasoningEffort
      availableModels?: string[]
      activeChannels?: string[]
      rateLimited?: boolean
      lastError?: string | null
    },
  ): Promise<void> {
    const now = Date.now()
    const hasModels = extra?.availableModels !== undefined && extra.availableModels.length > 0
    const hasChannels = extra?.activeChannels !== undefined
    await this.sql`
      UPDATE agents SET
        status = ${status},
        active_tool = ${activeTool},
        last_seen = ${now},
        branch = COALESCE(${extra?.branch ?? null}, branch),
        ping_ms = CASE WHEN ${extra?.pingMs !== undefined} THEN ${extra?.pingMs ?? null} ELSE ping_ms END,
        auth_status = COALESCE(${extra?.authStatus ?? null}, auth_status),
        model = COALESCE(${extra?.model ?? null}, model),
        reasoning_effort = COALESCE(${extra?.reasoningEffort ?? null}, reasoning_effort),
        available_models = CASE WHEN ${hasModels} THEN ${hasModels ? JSON.stringify(extra!.availableModels) : "[]"} ELSE available_models END,
        active_channels = CASE WHEN ${hasChannels} THEN ${hasChannels ? JSON.stringify(extra!.activeChannels) : "[]"} ELSE active_channels END,
        rate_limited = CASE WHEN ${extra?.rateLimited !== undefined} THEN ${Boolean(extra?.rateLimited)} ELSE rate_limited END,
        last_error = CASE WHEN ${extra?.lastError !== undefined} THEN ${extra?.lastError ?? null} ELSE last_error END
      WHERE name = ${name}
    `
  }

  async markAllAgentsOffline(): Promise<void> {
    await this.sql`UPDATE agents SET status = 'offline', active_tool = NULL, active_channels = '[]', ping_ms = NULL`
  }

  async listAgents(): Promise<AgentInfo[]> {
    const rows = await this.sql`
      SELECT name, role, status, cwd, branch, host, active_tool, active_channels, ping_ms, auth_status, model, reasoning_effort, available_models, rate_limited, last_error, last_seen
      FROM agents
      ORDER BY CASE role WHEN 'boss' THEN 0 ELSE 1 END, name ASC
    `
    return (rows as any[]).map((r) => {
      let models: string[] = []
      let activeChannels: string[] = []
      try {
        models = JSON.parse(r.available_models || "[]")
      } catch {}
      try {
        activeChannels = JSON.parse(r.active_channels || "[]")
      } catch {}
      return {
        name: r.name,
        role: r.role as AgentRole,
        status: r.status as AgentStatus,
        cwd: r.cwd,
        branch: r.branch,
        host: r.host,
        activeTool: r.active_tool,
        activeChannels: Array.isArray(activeChannels) ? activeChannels : [],
        pingMs: r.ping_ms === null ? null : Number(r.ping_ms),
        authStatus: (r.auth_status || "unknown") as AuthStatus,
        model: r.model || "",
        reasoningEffort: (r.reasoning_effort || "default") as ReasoningEffort,
        availableModels: Array.isArray(models) ? models : [],
        rateLimited: Boolean(r.rate_limited),
        lastError: r.last_error ?? null,
        lastSeen: Number(r.last_seen),
      }
    })
  }

  async upsertTask(input: Omit<CrewTask, "updatedAt">): Promise<CrewTask> {
    const updatedAt = Date.now()
    const sessionSlug = input.sessionSlug || "main-board"
    await this.sql`
      INSERT INTO tasks (id, title, assignee, branch, status, pr_url, notes, session_slug, updated_at)
      VALUES (${input.id}, ${input.title}, ${input.assignee}, ${input.branch}, ${input.status}, ${input.prUrl}, ${input.notes}, ${sessionSlug}, ${updatedAt})
      ON CONFLICT(id) DO UPDATE SET
        title = EXCLUDED.title,
        assignee = EXCLUDED.assignee,
        branch = EXCLUDED.branch,
        status = EXCLUDED.status,
        pr_url = EXCLUDED.pr_url,
        notes = EXCLUDED.notes,
        session_slug = EXCLUDED.session_slug,
        updated_at = EXCLUDED.updated_at
    `
    return { ...input, sessionSlug, updatedAt }
  }

  async deleteTask(id: string): Promise<void> {
    await this.sql`DELETE FROM tasks WHERE id = ${id}`
  }

  async listTasks(): Promise<CrewTask[]> {
    const rows = await this.sql`
      SELECT id, title, assignee, branch, status, pr_url, notes, session_slug, updated_at FROM tasks ORDER BY updated_at DESC
    `
    return (rows as any[]).map((r) => ({
      id: r.id,
      title: r.title,
      assignee: r.assignee,
      branch: r.branch,
      status: r.status as TaskStatus,
      prUrl: r.pr_url,
      notes: r.notes,
      sessionSlug: r.session_slug || "main-board",
      updatedAt: Number(r.updated_at),
    }))
  }

  async upsertSandbox(input: Omit<SandboxRecord, "hasSecret" | "updatedAt">): Promise<SandboxConfig> {
    const updatedAt = Date.now()
    const existing = await this.getSandbox(input.name)
    const encSecret = input.encryptedSecret || existing?.encryptedSecret || ""
    await this.sql`
      INSERT INTO sandboxes (name, role, ssh_host, ssh_port, ssh_user, auth_mode, encrypted_secret, workdir, auto_wake, updated_at)
      VALUES (${input.name}, ${input.role}, ${input.sshHost}, ${input.sshPort}, ${input.sshUser}, ${input.authMode}, ${encSecret}, ${input.workdir}, ${input.autoWake}, ${updatedAt})
      ON CONFLICT(name) DO UPDATE SET
        role = EXCLUDED.role,
        ssh_host = EXCLUDED.ssh_host,
        ssh_port = EXCLUDED.ssh_port,
        ssh_user = EXCLUDED.ssh_user,
        auth_mode = EXCLUDED.auth_mode,
        encrypted_secret = EXCLUDED.encrypted_secret,
        workdir = EXCLUDED.workdir,
        auto_wake = EXCLUDED.auto_wake,
        updated_at = EXCLUDED.updated_at
    `
    return {
      name: input.name,
      role: input.role,
      sshHost: input.sshHost,
      sshPort: input.sshPort,
      sshUser: input.sshUser,
      authMode: input.authMode,
      hasSecret: encSecret.length > 0,
      workdir: input.workdir,
      autoWake: input.autoWake,
      updatedAt,
    }
  }

  async getSandbox(name: string): Promise<SandboxRecord | null> {
    const rows = await this.sql`
      SELECT name, role, ssh_host, ssh_port, ssh_user, auth_mode, encrypted_secret, workdir, auto_wake, updated_at
      FROM sandboxes WHERE name = ${name}
    `
    if (rows.length === 0) return null
    const r = rows[0] as any
    return {
      name: r.name,
      role: r.role as AgentRole,
      sshHost: r.ssh_host,
      sshPort: Number(r.ssh_port),
      sshUser: r.ssh_user,
      authMode: r.auth_mode as SshAuthMode,
      encryptedSecret: r.encrypted_secret,
      hasSecret: Boolean(r.encrypted_secret),
      workdir: r.workdir,
      autoWake: Boolean(r.auto_wake),
      updatedAt: Number(r.updated_at),
    }
  }

  async listSandboxes(): Promise<SandboxConfig[]> {
    const rows = await this.sql`
      SELECT name, role, ssh_host, ssh_port, ssh_user, auth_mode, encrypted_secret, workdir, auto_wake, updated_at
      FROM sandboxes
      ORDER BY CASE role WHEN 'boss' THEN 0 ELSE 1 END, name ASC
    `
    return (rows as any[]).map((r) => ({
      name: r.name,
      role: r.role as AgentRole,
      sshHost: r.ssh_host,
      sshPort: Number(r.ssh_port),
      sshUser: r.ssh_user,
      authMode: r.auth_mode as SshAuthMode,
      hasSecret: Boolean(r.encrypted_secret),
      workdir: r.workdir,
      autoWake: Boolean(r.auto_wake),
      updatedAt: Number(r.updated_at),
    }))
  }

  async deleteSandbox(name: string): Promise<void> {
    await this.sql`DELETE FROM sandboxes WHERE name = ${name}`
  }

  async enqueuePending(targetAgent: string, channel: string, messageId: number): Promise<void> {
    await this.sql`
      INSERT INTO pending_dispatches (target_agent, channel, message_id, created_at)
      VALUES (${targetAgent}, ${channel}, ${messageId}, ${Date.now()})
    `
  }

  async drainPending(targetAgent: string): Promise<PendingDispatch[]> {
    const rows = await this.sql`
      DELETE FROM pending_dispatches
      WHERE target_agent = ${targetAgent}
      RETURNING id, target_agent, channel, message_id, created_at
    `
    return (rows as any[])
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((r) => ({
        id: Number(r.id),
        targetAgent: r.target_agent,
        channel: r.channel,
        messageId: Number(r.message_id),
        createdAt: Number(r.created_at),
      }))
  }

  async saveFile(input: Omit<SharedFileRecord, "createdAt">): Promise<SharedFileMeta> {
    const createdAt = Date.now()
    const sessionSlug = input.sessionSlug || ""
    await this.sql`
      INSERT INTO shared_files (id, filename, mime_type, size_bytes, uploaded_by, session_slug, data_base64, created_at)
      VALUES (${input.id}, ${input.filename}, ${input.mimeType}, ${input.sizeBytes}, ${input.uploadedBy}, ${sessionSlug}, ${input.dataBase64}, ${createdAt})
    `
    return {
      id: input.id,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      uploadedBy: input.uploadedBy,
      sessionSlug,
      createdAt,
    }
  }

  async getFile(id: string): Promise<SharedFileRecord | null> {
    const rows = await this.sql`
      SELECT id, filename, mime_type, size_bytes, uploaded_by, session_slug, data_base64, created_at
      FROM shared_files WHERE id = ${id}
    `
    if (rows.length === 0) return null
    const r = rows[0] as any
    return {
      id: r.id,
      filename: r.filename,
      mimeType: r.mime_type,
      sizeBytes: Number(r.size_bytes),
      uploadedBy: r.uploaded_by,
      sessionSlug: r.session_slug || "",
      dataBase64: r.data_base64,
      createdAt: Number(r.created_at),
    }
  }

  async listFiles(): Promise<SharedFileMeta[]> {
    const rows = await this.sql`
      SELECT id, filename, mime_type, size_bytes, uploaded_by, session_slug, created_at
      FROM shared_files ORDER BY created_at DESC LIMIT 150
    `
    return (rows as any[]).map((r) => ({
      id: r.id,
      filename: r.filename,
      mimeType: r.mime_type,
      sizeBytes: Number(r.size_bytes),
      uploadedBy: r.uploaded_by,
      sessionSlug: r.session_slug || "",
      createdAt: Number(r.created_at),
    }))
  }

  async deleteFile(id: string): Promise<void> {
    await this.sql`DELETE FROM shared_files WHERE id = ${id}`
  }

  async setSecret(key: string, encryptedValue: string, preview: string): Promise<void> {
    await this.sql`
      INSERT INTO secrets (key, encrypted_value, preview, updated_at)
      VALUES (${key}, ${encryptedValue}, ${preview}, ${Date.now()})
      ON CONFLICT(key) DO UPDATE SET
        encrypted_value = EXCLUDED.encrypted_value,
        preview = EXCLUDED.preview,
        updated_at = EXCLUDED.updated_at
    `
  }

  async getSecretEncrypted(key: string): Promise<string | null> {
    const rows = await this.sql`SELECT encrypted_value FROM secrets WHERE key = ${key}`
    return rows.length > 0 ? String((rows[0] as any).encrypted_value) : null
  }

  async listSecrets(): Promise<SecretMeta[]> {
    const rows = await this.sql`SELECT key, preview, updated_at FROM secrets ORDER BY key ASC`
    return (rows as any[]).map((r) => ({
      key: r.key,
      preview: r.preview,
      updatedAt: Number(r.updated_at),
    }))
  }

  async deleteSecret(key: string): Promise<void> {
    await this.sql`DELETE FROM secrets WHERE key = ${key}`
  }
}

export function createStore(opts: { databaseUrl?: string; dbPath: string }): CrewStore {
  if (opts.databaseUrl && /^postgres(ql)?:\/\//i.test(opts.databaseUrl)) {
    return new PostgresStore(opts.databaseUrl)
  }
  return new SqliteStore(opts.dbPath)
}

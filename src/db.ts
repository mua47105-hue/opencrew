import { Database } from "bun:sqlite"
import { mkdirSync } from "fs"
import { dirname } from "path"
import type { AgentInfo, AgentRole, AgentStatus, ChatMessage, CrewTask, TaskStatus } from "./protocol"

export class CrewDB {
  private db: Database

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new Database(dbPath)
    this.db.exec("PRAGMA journal_mode = WAL;")
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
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
        updated_at INTEGER NOT NULL
      );
    `)
  }

  insertMessage(input: Omit<ChatMessage, "id" | "createdAt"> & { createdAt?: number }): ChatMessage {
    const createdAt = input.createdAt ?? Date.now()
    const stmt = this.db.prepare(`
      INSERT INTO messages (channel, sender, sender_type, content, hop_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    const res = stmt.run(
      input.channel,
      input.sender,
      input.senderType,
      input.content,
      input.hopCount,
      createdAt,
    )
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

  getMessages(channel: string, limit = 100): ChatMessage[] {
    const rows = this.db.prepare(`
      SELECT id, channel, sender, sender_type, content, hop_count, created_at
      FROM messages
      WHERE channel = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(channel, limit) as Array<{
      id: number
      channel: string
      sender: string
      sender_type: ChatMessage["senderType"]
      content: string
      hop_count: number
      created_at: number
    }>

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

  listChannels(): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT channel FROM messages ORDER BY channel ASC`).all() as Array<{
      channel: string
    }>
    const set = new Set<string>(["main-board"])
    for (const r of rows) set.add(r.channel)
    for (const a of this.listAgents()) set.add(`dm:${a.name}`)
    return Array.from(set)
  }

  upsertAgent(agent: AgentInfo): void {
    this.db.prepare(`
      INSERT INTO agents (name, role, status, cwd, branch, host, active_tool, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        role = excluded.role,
        status = excluded.status,
        cwd = excluded.cwd,
        branch = excluded.branch,
        host = excluded.host,
        active_tool = excluded.active_tool,
        last_seen = excluded.last_seen
    `).run(
      agent.name,
      agent.role,
      agent.status,
      agent.cwd,
      agent.branch,
      agent.host,
      agent.activeTool,
      agent.lastSeen,
    )
  }

  setAgentStatus(name: string, status: AgentStatus, activeTool: string | null, branch?: string): void {
    if (branch !== undefined) {
      this.db.prepare(`
        UPDATE agents SET status = ?, active_tool = ?, branch = ?, last_seen = ? WHERE name = ?
      `).run(status, activeTool, branch, Date.now(), name)
    } else {
      this.db.prepare(`
        UPDATE agents SET status = ?, active_tool = ?, last_seen = ? WHERE name = ?
      `).run(status, activeTool, Date.now(), name)
    }
  }

  markAllAgentsOffline(): void {
    this.db.prepare(`UPDATE agents SET status = 'offline', active_tool = NULL`).run()
  }

  listAgents(): AgentInfo[] {
    const rows = this.db.prepare(`
      SELECT name, role, status, cwd, branch, host, active_tool, last_seen
      FROM agents
      ORDER BY CASE role WHEN 'boss' THEN 0 ELSE 1 END, name ASC
    `).all() as Array<{
      name: string
      role: AgentRole
      status: AgentStatus
      cwd: string
      branch: string
      host: string
      active_tool: string | null
      last_seen: number
    }>

    return rows.map((r) => ({
      name: r.name,
      role: r.role,
      status: r.status,
      cwd: r.cwd,
      branch: r.branch,
      host: r.host,
      activeTool: r.active_tool,
      lastSeen: r.last_seen,
    }))
  }

  upsertTask(input: Omit<CrewTask, "updatedAt">): CrewTask {
    const updatedAt = Date.now()
    this.db.prepare(`
      INSERT INTO tasks (id, title, assignee, branch, status, pr_url, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        assignee = excluded.assignee,
        branch = excluded.branch,
        status = excluded.status,
        pr_url = excluded.pr_url,
        notes = excluded.notes,
        updated_at = excluded.updated_at
    `).run(
      input.id,
      input.title,
      input.assignee,
      input.branch,
      input.status,
      input.prUrl,
      input.notes,
      updatedAt,
    )
    return { ...input, updatedAt }
  }

  deleteTask(id: string): void {
    this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id)
  }

  listTasks(): CrewTask[] {
    const rows = this.db.prepare(`
      SELECT id, title, assignee, branch, status, pr_url, notes, updated_at
      FROM tasks
      ORDER BY updated_at DESC
    `).all() as Array<{
      id: string
      title: string
      assignee: string
      branch: string
      status: TaskStatus
      pr_url: string
      notes: string
      updated_at: number
    }>

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      assignee: r.assignee,
      branch: r.branch,
      status: r.status,
      prUrl: r.pr_url,
      notes: r.notes,
      updatedAt: r.updated_at,
    }))
  }

  close(): void {
    this.db.close()
  }
}

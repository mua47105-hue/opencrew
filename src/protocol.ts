export type AgentRole = "boss" | "worker"
export type AgentStatus = "offline" | "waking" | "idle" | "working" | "error"
export type AuthStatus = "unknown" | "ready" | "needs_login"
export type TaskStatus = "queued" | "in_progress" | "pr_ready" | "done" | "blocked"
export type SshAuthMode = "none" | "key" | "password"
export type ReasoningEffort = "default" | "low" | "medium" | "high" | "xhigh"

export interface CrewSession {
  slug: string
  title: string
  brief: string
  repoUrl: string
  previewUrl: string
  archived: boolean
  createdAt: number
  updatedAt: number
}

export interface PreviewAsset {
  sessionSlug: string
  path: string
  mimeType: string
  sizeBytes: number
  dataBase64: string
  updatedAt: number
}

export interface AgentInfo {
  name: string
  role: AgentRole
  status: AgentStatus
  cwd: string
  branch: string
  host: string
  activeTool: string | null
  activeChannels?: string[]
  pingMs: number | null
  authStatus: AuthStatus
  model: string
  reasoningEffort: ReasoningEffort
  availableModels: string[]
  rateLimited: boolean
  lastError: string | null
  lastSeen: number
}

export interface SandboxConfig {
  name: string
  role: AgentRole
  sshHost: string
  sshPort: number
  sshUser: string
  authMode: SshAuthMode
  hasSecret: boolean
  workdir: string
  autoWake: boolean
  updatedAt: number
}

export interface SandboxRecord extends SandboxConfig {
  encryptedSecret: string
}

export interface SharedFileMeta {
  id: string
  filename: string
  mimeType: string
  sizeBytes: number
  uploadedBy: string
  sessionSlug?: string
  createdAt: number
}

export interface SecretMeta {
  key: string
  preview: string
  updatedAt: number
}

export interface ChatMessage {
  id: number
  channel: string
  sender: string
  senderType: "human" | "boss" | "worker" | "system"
  content: string
  hopCount: number
  createdAt: number
}

export interface CrewTask {
  id: string
  title: string
  assignee: string
  branch: string
  status: TaskStatus
  prUrl: string
  notes: string
  sessionSlug?: string
  updatedAt: number
}

export interface StreamEvent {
  channel: string
  agent: string
  streamId: string
  kind: "start" | "chunk" | "thought" | "tool" | "end" | "error"
  text?: string
  toolCallId?: string
  toolName?: string
  toolStatus?: string
  toolDetail?: string
}

// Frames sent from Agent -> Hub
export type AgentToHubFrame =
  | {
      type: "agent_register"
      token: string
      name: string
      role: AgentRole
      cwd: string
      branch: string
      host: string
      authStatus?: AuthStatus
      model?: string
      reasoningEffort?: ReasoningEffort
      availableModels?: string[]
    }
  | {
      type: "agent_status"
      status: AgentStatus
      activeTool: string | null
      activeChannels?: string[]
      branch?: string
      authStatus?: AuthStatus
      model?: string
      reasoningEffort?: ReasoningEffort
      availableModels?: string[]
      rateLimited?: boolean
      lastError?: string | null
    }
  | {
      type: "agent_stream"
      event: StreamEvent
    }
  | {
      type: "agent_message"
      channel: string
      content: string
      hopCount: number
    }
  | {
      type: "agent_error"
      channel: string
      code: "rate_limit" | "acp_error"
      message: string
    }
  | {
      type: "task_upsert"
      task: Omit<CrewTask, "updatedAt">
    }
  | {
      type: "pong"
      ts: number
    }

// Frames sent from Hub -> Agent
export type HubToAgentFrame =
  | {
      type: "registered"
      agent: AgentInfo
      maxHops: number
    }
  | {
      type: "dispatch_prompt"
      channel: string
      session?: CrewSession
      message: ChatMessage
      recentContext: ChatMessage[]
      agents: AgentInfo[]
      tasks: CrewTask[]
      files: SharedFileMeta[]
    }
  | {
      type: "control"
      action: "cancel" | "reset" | "ping" | "set_config"
      channel?: string
      ts?: number
      model?: string
      reasoningEffort?: ReasoningEffort
    }
  | {
      type: "error"
      message: string
    }

// Frames sent from Hub -> Web UI Client
export type HubToUiFrame =
  | {
      type: "snapshot"
      channels: string[]
      sessions: CrewSession[]
      agents: AgentInfo[]
      sandboxes: SandboxConfig[]
      messagesByChannel: Record<string, ChatMessage[]>
      tasks: CrewTask[]
      files: SharedFileMeta[]
      secrets: SecretMeta[]
      maxHops: number
      dbKind: "sqlite" | "postgres"
    }
  | {
      type: "sessions"
      sessions: CrewSession[]
    }
  | {
      type: "message"
      message: ChatMessage
    }
  | {
      type: "agents"
      agents: AgentInfo[]
    }
  | {
      type: "sandboxes"
      sandboxes: SandboxConfig[]
    }
  | {
      type: "tasks"
      tasks: CrewTask[]
    }
  | {
      type: "files"
      files: SharedFileMeta[]
    }
  | {
      type: "secrets"
      secrets: SecretMeta[]
    }
  | {
      type: "stream"
      event: StreamEvent
    }
  | {
      type: "error"
      message: string
    }

// Frames sent from Web UI Client -> Hub
export type UiToHubFrame =
  | {
      type: "ui_auth"
      token?: string
      password?: string
    }
  | {
      type: "human_message"
      channel: string
      content: string
    }
  | {
      type: "agent_control"
      agent: string
      action: "cancel" | "reset" | "ping" | "set_config"
      channel?: string
      model?: string
      reasoningEffort?: ReasoningEffort
    }
  | {
      type: "stop_all"
    }
  | {
      type: "task_upsert"
      task: Omit<CrewTask, "updatedAt">
    }
  | {
      type: "task_delete"
      id: string
    }

/**
 * Smart mention parser:
 * Ignores @mentions inside fenced code blocks, inline backticks, Markdown table rows,
 * and email addresses so passive status tables or code snippets never accidentally wake workers.
 */
export function extractMentions(content: string): string[] {
  const sanitized = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/^\s*\|.*$/gm, " ")

  const matches = sanitized.matchAll(/(?:^|[^a-zA-Z0-9_./])@([a-zA-Z0-9_-]+)/g)
  const seen = new Set<string>()
  for (const m of matches) {
    seen.add(m[1].toLowerCase())
  }
  return Array.from(seen)
}

export function slugifySession(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  return slug || `session-${Date.now().toString(36)}`
}

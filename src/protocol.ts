export type AgentRole = "boss" | "worker"
export type AgentStatus = "offline" | "idle" | "working" | "error"
export type TaskStatus = "queued" | "in_progress" | "pr_ready" | "done" | "blocked"

export interface AgentInfo {
  name: string
  role: AgentRole
  status: AgentStatus
  cwd: string
  branch: string
  host: string
  activeTool: string | null
  lastSeen: number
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
  updatedAt: number
}

export interface StreamEvent {
  channel: string
  agent: string
  streamId: string
  kind: "start" | "chunk" | "tool" | "end" | "error"
  text?: string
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
    }
  | {
      type: "agent_status"
      status: AgentStatus
      activeTool: string | null
      branch?: string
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
      type: "task_upsert"
      task: Omit<CrewTask, "updatedAt">
    }
  | {
      type: "pong"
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
      message: ChatMessage
      recentContext: ChatMessage[]
      agents: AgentInfo[]
      tasks: CrewTask[]
    }
  | {
      type: "control"
      action: "cancel" | "reset" | "ping"
      channel?: string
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
      agents: AgentInfo[]
      messagesByChannel: Record<string, ChatMessage[]>
      tasks: CrewTask[]
      maxHops: number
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
      type: "tasks"
      tasks: CrewTask[]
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
      token: string
    }
  | {
      type: "human_message"
      channel: string
      content: string
    }
  | {
      type: "agent_control"
      agent: string
      action: "cancel" | "reset"
      channel?: string
    }
  | {
      type: "task_upsert"
      task: Omit<CrewTask, "updatedAt">
    }
  | {
      type: "task_delete"
      id: string
    }

export function extractMentions(content: string): string[] {
  const matches = content.matchAll(/@([a-zA-Z0-9_-]+)/g)
  const seen = new Set<string>()
  for (const m of matches) {
    seen.add(m[1].toLowerCase())
  }
  return Array.from(seen)
}

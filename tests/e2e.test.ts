import { describe, expect, test } from "bun:test"
import { join } from "path"
import { CrewAgentDaemon } from "../src/agent"
import { CrewHub, parseTaskMarkers } from "../src/hub"
import { extractMentions, type HubToUiFrame } from "../src/protocol"

const MOCK_AGENT = join(import.meta.dir, "mock-acp-agent.ts")

function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error("Timed out waiting for condition"))
      setTimeout(tick, 25)
    }
    tick()
  })
}

describe("OpenCrew E2E", () => {
  test("extractMentions and parseTaskMarkers parse correctly", () => {
    expect(extractMentions("Hey @boss and @worker-2 please check @BOSS")).toEqual(["boss", "worker-2"])
    const tasks = parseTaskMarkers(
      'Done! [TASK id=t1 title="Build UI" assignee=@worker-3 branch=crew/ui status=pr_ready pr="https://github.com/a/b/pull/2"]',
    )
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toEqual({
      id: "t1",
      title: "Build UI",
      assignee: "worker-3",
      branch: "crew/ui",
      status: "pr_ready",
      prUrl: "https://github.com/a/b/pull/2",
      notes: "",
    })
  })

  test("full flow: human -> @boss -> @worker-2 -> @boss with live tool stream and Task Board", async () => {
    const token = "test-secret-token"
    const hub = new CrewHub({
      port: 0,
      host: "127.0.0.1",
      token,
      dbPath: ":memory:",
      maxHops: 4,
    })
    const { url } = hub.start()

    // Connect Web UI client
    const uiFrames: HubToUiFrame[] = []
    const uiWs = new WebSocket(`${url.replace("http://", "ws://")}/ws`)
    await new Promise<void>((resolve, reject) => {
      uiWs.onopen = () => {
        uiWs.send(JSON.stringify({ type: "ui_auth", token }))
        resolve()
      }
      uiWs.onerror = () => reject(new Error("UI WS failed"))
    })
    uiWs.onmessage = (ev) => {
      uiFrames.push(JSON.parse(String(ev.data)))
    }

    // Boot @boss and @worker-2 using mock ACP agent
    const boss = new CrewAgentDaemon({
      name: "boss",
      role: "boss",
      hubUrl: url,
      token,
      cwd: process.cwd(),
      acpCommand: "env",
      acpArgs: ["MOCK_ROLE=boss", "MOCK_NAME=boss", "bun", MOCK_AGENT],
    })
    const worker2 = new CrewAgentDaemon({
      name: "worker-2",
      role: "worker",
      hubUrl: url,
      token,
      cwd: process.cwd(),
      acpCommand: "env",
      acpArgs: ["MOCK_ROLE=worker", "MOCK_NAME=worker-2", "bun", MOCK_AGENT],
    })

    boss.start()
    worker2.start()

    try {
      // Wait for both agents to register as idle
      await waitFor(() => {
        const agents = hub.db.listAgents()
        return (
          agents.length === 2 &&
          agents.every((a) => a.status === "idle")
        )
      })

      // Human posts in #main-board
      uiWs.send(
        JSON.stringify({
          type: "human_message",
          channel: "main-board",
          content: "@boss Start project auth service",
        }),
      )

      // Wait for full chain: human -> boss -> worker-2 -> boss
      await waitFor(() => {
        const msgs = hub.db.getMessages("main-board")
        return (
          msgs.some((m) => m.sender === "boss" && m.content.includes("Delegating to @worker-2")) &&
          msgs.some((m) => m.sender === "worker-2" && m.content.includes("Completed login endpoint")) &&
          msgs.some((m) => m.sender === "boss" && m.content.includes("Boss received update"))
        )
      }, 6000)

      // Verify Task Board was automatically updated to pr_ready with PR URL
      const tasks = hub.db.listTasks()
      expect(tasks).toHaveLength(1)
      expect(tasks[0].id).toBe("auth")
      expect(tasks[0].status).toBe("pr_ready")
      expect(tasks[0].prUrl).toBe("https://github.com/example/app/pull/1")

      // Verify live tool-call stream events reached the UI
      const toolStreams = uiFrames.filter(
        (f) => f.type === "stream" && f.event.kind === "tool" && f.event.toolName === "bash",
      )
      expect(toolStreams.length).toBeGreaterThanOrEqual(1)

      // Test direct DM steering to @worker-2
      uiWs.send(
        JSON.stringify({
          type: "human_message",
          channel: "dm:worker-2",
          content: "What is your status right now?",
        }),
      )

      await waitFor(() => {
        const dmMsgs = hub.db.getMessages("dm:worker-2")
        return dmMsgs.some((m) => m.sender === "worker-2" && m.content.includes("Worker worker-2 ack"))
      })
    } finally {
      uiWs.close()
      boss.stop()
      worker2.stop()
      hub.stop()
    }
  })
})

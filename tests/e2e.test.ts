import { describe, expect, test } from "bun:test"
import { join } from "path"
import { CrewAgentDaemon } from "../src/agent"
import { decryptSecret, encryptSecret, signSessionToken, verifySessionToken } from "../src/crypto"
import { CrewHub } from "../src/hub"
import type { ChatMessage, CrewTask, HubToUiFrame } from "../src/protocol"

const MOCK_AGENT = join(import.meta.dir, "mock-acp-agent.ts")

function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const iv = setInterval(() => {
      if (predicate()) {
        clearInterval(iv)
        resolve()
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(iv)
        reject(new Error(`Timed out after ${timeoutMs}ms`))
      }
    }, 40)
  })
}

describe("OpenCrew v2 E2E", () => {
  test("AES-256-GCM encryption & session tokens", () => {
    const master = "a".repeat(64)
    const enc = encryptSecret("ghp_super_secret_token_1234", master)
    expect(enc).not.toContain("ghp_super_secret")
    expect(decryptSecret(enc, master)).toBe("ghp_super_secret_token_1234")

    const tok = signSessionToken("my-pass", master)
    expect(verifySessionToken(tok, "my-pass", master)).toBe(true)
    expect(verifySessionToken(tok, "wrong-pass", master)).toBe(false)
  })

  test("Cookie login, Sandboxes CRUD, Write-Only Secrets, and Shared File Vault", async () => {
    const hub = new CrewHub({
      port: 0,
      host: "127.0.0.1",
      token: "agent-secret-token",
      password: "captain-password",
      masterKey: "b".repeat(64),
      dbPath: ":memory:",
    })
    const info = await hub.start()
    const base = `http://127.0.0.1:${info.port}`

    try {
      // Unauthenticated request rejected
      const unauth = await fetch(`${base}/api/sandboxes`)
      expect(unauth.status).toBe(401)

      // Public health works
      const health = await (await fetch(`${base}/api/health`)).json() as any
      expect(health.ok).toBe(true)
      expect(health.db).toBe("sqlite")

      // Login sets HttpOnly cookie
      const loginRes = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "captain-password" }),
      })
      expect(loginRes.status).toBe(200)
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]
      expect(cookie).toContain("opencrew_session=")

      // Save Sandbox with encrypted key
      const sbRes = await fetch(`${base}/api/sandboxes`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name: "worker-9",
          role: "worker",
          sshHost: "127.0.0.1",
          sshPort: 2222,
          sshUser: "root",
          authMode: "key",
          secret: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
          autoWake: true,
        }),
      })
      expect(sbRes.status).toBe(200)
      const sbList = await (await fetch(`${base}/api/sandboxes`, { headers: { cookie } })).json() as any
      expect(sbList.sandboxes.length).toBe(1)
      expect(sbList.sandboxes[0].hasSecret).toBe(true)
      expect(sbList.sandboxes[0].encryptedSecret).toBeUndefined()

      // Save Write-Only Secret
      const secRes = await fetch(`${base}/api/secrets`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ key: "GITHUB_PAT", value: "ghp_1234567890abcdef" }),
      })
      expect(secRes.status).toBe(200)
      const secList = await (await fetch(`${base}/api/secrets`, { headers: { cookie } })).json() as any
      expect(secList.secrets[0].key).toBe("GITHUB_PAT")
      expect(secList.secrets[0].preview).toBe("ghp_••••cdef")
      expect(JSON.stringify(secList)).not.toContain("ghp_1234567890abcdef")

      // Shared File Vault upload & download via Bearer token (agent flow)
      const form = new FormData()
      form.append("file", new File(["hello opencrew vault"], "spec.txt", { type: "text/plain" }))
      form.append("uploadedBy", "captain")
      const upRes = await fetch(`${base}/api/files`, {
        method: "POST",
        headers: { cookie },
        body: form,
      })
      expect(upRes.status).toBe(200)
      const upJson = (await upRes.json()) as any
      expect(upJson.file.filename).toBe("spec.txt")

      const dlRes = await fetch(`${base}/api/files/${upJson.file.id}/download`, {
        headers: { authorization: "Bearer agent-secret-token" },
      })
      expect(dlRes.status).toBe(200)
      expect(await dlRes.text()).toBe("hello opencrew vault")
    } finally {
      await hub.stop()
    }
  })

  test("Boss delegates to Worker, Task Board updates, and offline pending dispatch drains on connect", async () => {
    const token = "e2e-v2-token"
    const hub = new CrewHub({
      port: 0,
      host: "127.0.0.1",
      token,
      password: "e2e-password",
      masterKey: "c".repeat(64),
      dbPath: ":memory:",
      maxHops: 4,
    })
    const info = await hub.start()
    const base = `http://127.0.0.1:${info.port}`
    const wsUrl = `ws://127.0.0.1:${info.port}/ws`

    const boss = new CrewAgentDaemon({
      name: "boss",
      role: "boss",
      hubUrl: base,
      token,
      cwd: process.cwd(),
      acpCommand: process.execPath,
      acpArgs: [MOCK_AGENT, "boss"],
    })

    const worker = new CrewAgentDaemon({
      name: "worker-2",
      role: "worker",
      hubUrl: base,
      token,
      cwd: process.cwd(),
      acpCommand: process.execPath,
      acpArgs: [MOCK_AGENT, "worker-2"],
    })

    const messages: ChatMessage[] = []
    let tasks: CrewTask[] = []
    let onlineCount = 0

    const uiWs = new WebSocket(wsUrl)
    uiWs.addEventListener("open", () => {
      uiWs.send(JSON.stringify({ type: "ui_auth", password: "e2e-password" }))
    })
    uiWs.addEventListener("message", (ev) => {
      const frame = JSON.parse(String(ev.data)) as HubToUiFrame
      if (frame.type === "snapshot") {
        onlineCount = frame.agents.filter((a) => a.status !== "offline").length
        tasks = frame.tasks
      } else if (frame.type === "agents") {
        onlineCount = frame.agents.filter((a) => a.status !== "offline").length
      } else if (frame.type === "message") {
        messages.push(frame.message)
      } else if (frame.type === "tasks") {
        tasks = frame.tasks
      }
    })

    try {
      // Register worker-2 as a sandbox BEFORE worker-2 connects (simulating asleep sandbox)
      await fetch(`${base}/api/sandboxes`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: "worker-2",
          role: "worker",
          sshHost: "127.0.0.1",
          sshPort: 1, // Unreachable port; wake will fail gracefully while message stays queued
          sshUser: "root",
          authMode: "none",
          autoWake: true,
        }),
      })

      boss.start()
      await waitFor(() => onlineCount >= 1)

      // Human posts to #main-board -> routes to @boss -> @boss delegates to offline @worker-2 -> queued!
      uiWs.send(
        JSON.stringify({
          type: "human_message",
          channel: "main-board",
          content: "Start project: build authentication module",
        }),
      )

      await waitFor(() => messages.some((m) => m.sender === "system" && m.content.includes("@worker-2 is asleep")))

      // Now worker-2 wakes up and connects -> queued dispatch must drain automatically!
      worker.start()

      await waitFor(() => messages.some((m) => m.sender === "worker-2" && m.content.includes("Completed login endpoint")), 10000)
      await waitFor(() => tasks.some((t) => t.id === "auth" && t.status === "pr_ready"))

      expect(tasks.find((t) => t.id === "auth")?.status).toBe("pr_ready")
    } finally {
      uiWs.close()
      boss.stop()
      worker.stop()
      await hub.stop()
    }
  })
})

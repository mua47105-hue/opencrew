import { describe, expect, test } from "bun:test"
import { execFileSync } from "child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { CrewAgentDaemon } from "../src/agent"
import { CrewHub } from "../src/hub"
import { extractMentions, type ChatMessage, type HubToUiFrame } from "../src/protocol"

const MOCK_AGENT = join(import.meta.dir, "mock-acp-agent.ts")

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      if (predicate()) {
        clearInterval(iv)
        resolve()
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(iv)
        reject(new Error(`Timed out after ${timeoutMs}ms`))
      }
    }, 30)
  })
}

describe("OpenCrew v3 E2E", () => {
  test("Smart mention extraction ignores tables, backticks, code blocks, and emails", () => {
    const msg = [
      "Fleet status summary:",
      "| Agent | State |",
      "|---|---|",
      "| @worker-2 | idle |",
      "| @worker-3 | working |",
      "",
      "Inline ref `@worker-2` and email ops@worker-3.dev should be ignored.",
      "```bash",
      "# @worker-2 should also be ignored inside code blocks",
      "```",
      "Please deploy now @worker-4!",
    ].join("\n")

    expect(extractMentions(msg)).toEqual(["worker-4"])
  })

  test("Sessions CRUD, built-in Live Preview tar.gz upload & serving, and auth protection", async () => {
    const token = "v3-preview-token"
    const hub = new CrewHub({
      port: 0,
      host: "127.0.0.1",
      token,
      password: "v3-password",
      masterKey: "e".repeat(64),
      dbPath: ":memory:",
    })
    const info = await hub.start()
    const base = `http://127.0.0.1:${info.port}`
    const authHdr = { authorization: `Bearer ${token}` }

    const tmp = mkdtempSync(join(tmpdir(), "oc-v3-test-"))
    try {
      // Create new session
      const createRes = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHdr },
        body: JSON.stringify({
          title: "Portfolio Site",
          brief: "Build a crisp dark industrial portfolio with Bun + Vite",
          repoUrl: "https://github.com/example/portfolio",
        }),
      })
      expect(createRes.status).toBe(200)
      const created = (await createRes.json()) as any
      expect(created.session.slug).toBe("portfolio-site")

      // Cannot delete default main-board
      const delMain = await fetch(`${base}/api/sessions/main-board`, { method: "DELETE", headers: authHdr })
      expect(delMain.status).toBe(400)

      // Build a real tar.gz static site bundle
      const distDir = join(tmp, "dist")
      execFileSync("mkdir", ["-p", distDir])
      writeFileSync(join(distDir, "index.html"), "<!doctype html><h1>Hello OpenCrew v3</h1><link rel='stylesheet' href='./styles.css'>")
      writeFileSync(join(distDir, "styles.css"), "body { background: #08090b; }")
      const tarFile = join(tmp, "preview.tar.gz")
      execFileSync("tar", ["-czf", tarFile, "-C", distDir, "."])

      // Upload bundle to /api/sessions/portfolio-site/preview
      const fd = new FormData()
      fd.append("bundle", new File([readFileSync(tarFile)], "preview.tar.gz", { type: "application/gzip" }))
      const upRes = await fetch(`${base}/api/sessions/portfolio-site/preview`, {
        method: "POST",
        headers: authHdr,
        body: fd,
      })
      expect(upRes.status).toBe(200)
      const upJson = (await upRes.json()) as any
      expect(upJson.fileCount).toBe(2)
      expect(upJson.session.previewUrl).toBe("/preview/portfolio-site/")

      // Unauthenticated preview access must return 401
      const unauthPrev = await fetch(`${base}/preview/portfolio-site/`)
      expect(unauthPrev.status).toBe(401)

      // Authenticated preview serves HTML, CSS, and SPA fallback
      const htmlRes = await fetch(`${base}/preview/portfolio-site/`, { headers: authHdr })
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get("content-type")).toContain("text/html")
      expect(await htmlRes.text()).toContain("Hello OpenCrew v3")

      const cssRes = await fetch(`${base}/preview/portfolio-site/styles.css`, { headers: authHdr })
      expect(cssRes.status).toBe(200)
      expect(cssRes.headers.get("content-type")).toContain("text/css")

      const spaRes = await fetch(`${base}/preview/portfolio-site/about`, { headers: authHdr })
      expect(spaRes.status).toBe(200)
      expect(await spaRes.text()).toContain("Hello OpenCrew v3")

      // P2-3: mode=merge single-file upload preserves existing styles.css while adding extra.js
      const mergeFd = new FormData()
      mergeFd.append("mode", "merge")
      mergeFd.append("file", new File(["console.log('merged')"], "extra.js", { type: "application/javascript" }))
      const mergeRes = await fetch(`${base}/api/sessions/portfolio-site/preview`, {
        method: "POST",
        headers: authHdr,
        body: mergeFd,
      })
      expect(mergeRes.status).toBe(200)
      const stillCss = await fetch(`${base}/preview/portfolio-site/styles.css`, { headers: authHdr })
      expect(stillCss.status).toBe(200)
      const mergedJs = await fetch(`${base}/preview/portfolio-site/extra.js`, { headers: authHdr })
      expect(mergedJs.status).toBe(200)

      // P1-1: malformed tar.gz returns 400 (not 500)
      const badFd = new FormData()
      badFd.append("bundle", new File([new Uint8Array([1, 2, 3, 4])], "corrupt.tar.gz", { type: "application/gzip" }))
      const badRes = await fetch(`${base}/api/sessions/portfolio-site/preview`, {
        method: "POST",
        headers: authHdr,
        body: badFd,
      })
      expect(badRes.status).toBe(400)

      // P1-1: oversized (>15MB) bundle returns 413 (not 500)
      const bigFd = new FormData()
      bigFd.append("bundle", new File([new Uint8Array(16 * 1024 * 1024)], "big.tar.gz", { type: "application/gzip" }))
      const bigRes = await fetch(`${base}/api/sessions/portfolio-site/preview`, {
        method: "POST",
        headers: authHdr,
        body: bigFd,
      })
      expect(bigRes.status).toBe(413)

      // Delete custom session
      const delRes = await fetch(`${base}/api/sessions/portfolio-site`, { method: "DELETE", headers: authHdr })
      expect(delRes.status).toBe(200)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
      await hub.stop()
    }
  })

  test("Parallel multi-session execution runs two sessions concurrently on one agent", async () => {
    const token = "v3-parallel-token"
    const hub = new CrewHub({
      port: 0,
      host: "127.0.0.1",
      token,
      password: "v3-password",
      masterKey: "f".repeat(64),
      dbPath: ":memory:",
    })
    const info = await hub.start()
    const base = `http://127.0.0.1:${info.port}`
    const wsUrl = `ws://127.0.0.1:${info.port}/ws`
    const authHdr = { authorization: `Bearer ${token}` }

    const boss = new CrewAgentDaemon({
      name: "boss",
      role: "boss",
      hubUrl: base,
      token,
      cwd: process.cwd(),
      acpCommand: process.execPath,
      acpArgs: [MOCK_AGENT, "boss"],
      maxConcurrentSessions: 2,
    })

    const messages: ChatMessage[] = []
    let online = false
    const uiWs = new WebSocket(wsUrl)
    uiWs.addEventListener("open", () => uiWs.send(JSON.stringify({ type: "ui_auth", password: "v3-password" })))
    uiWs.addEventListener("message", (ev) => {
      const frame = JSON.parse(String(ev.data)) as HubToUiFrame
      if (frame.type === "snapshot" || frame.type === "agents") {
        online = frame.agents.some((a) => a.name === "boss" && a.status !== "offline")
      }
      if (frame.type === "message") messages.push(frame.message)
    })

    try {
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHdr },
        body: JSON.stringify({ title: "Session Alpha", slug: "alpha-app", brief: "Build alpha" }),
      })
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHdr },
        body: JSON.stringify({ title: "Session Beta", slug: "beta-app", brief: "Build beta" }),
      })

      boss.start()
      await waitFor(() => online)

      // Fire messages into BOTH sessions simultaneously!
      uiWs.send(JSON.stringify({ type: "human_message", channel: "alpha-app", content: "Ping alpha" }))
      uiWs.send(JSON.stringify({ type: "human_message", channel: "beta-app", content: "Ping beta" }))

      await waitFor(
        () =>
          messages.some((m) => m.channel === "alpha-app" && m.sender === "boss") &&
          messages.some((m) => m.channel === "beta-app" && m.sender === "boss"),
        8000,
      )

      expect(messages.some((m) => m.channel === "alpha-app" && m.sender === "boss")).toBe(true)
      expect(messages.some((m) => m.channel === "beta-app" && m.sender === "boss")).toBe(true)

      // v4: Verify POST /api/sessions/:slug/reset triggers fresh session/new across connected agents
      const resetRes = await fetch(`${base}/api/sessions/alpha-app/reset`, {
        method: "POST",
        headers: authHdr,
      })
      expect(resetRes.status).toBe(200)
      const resetJson = (await resetRes.json()) as { ok: boolean; slug: string; resetCount: number }
      expect(resetJson.ok).toBe(true)
      expect(resetJson.slug).toBe("alpha-app")
      expect(resetJson.resetCount).toBe(1)
    } finally {
      uiWs.close()
      boss.stop()
      await hub.stop()
    }
  })
})

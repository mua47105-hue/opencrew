#!/usr/bin/env bun
/**
 * Deterministic mock ACP JSON-RPC 2.0 stdio agent for E2E testing.
 * Simulates initialize, session/new, tool calls, streaming chunks,
 * and boss -> worker handoff.
 */
import * as readline from "readline"

const argRole = process.argv[2]
const role = argRole === "boss" ? "boss" : process.env.MOCK_ROLE || "worker"
const name = argRole || process.env.MOCK_NAME || "worker-2"
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

function send(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n")
}

let sessionCounter = 0

rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg: any
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: `mock-${name}`, version: "1.0.0" } },
    })
    return
  }

  if (msg.method === "session/new") {
    const sid = `sess-${++sessionCounter}`
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } })
    return
  }

  if (msg.method === "session/close" || msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })
    return
  }

  if (msg.method === "session/prompt") {
    const promptText = String(msg.params?.prompt?.[0]?.text || "")
    const incomingIdx = promptText.lastIndexOf("Incoming message")
    const incoming = incomingIdx >= 0 ? promptText.slice(incomingIdx) : promptText
    const sid = msg.params?.sessionId

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "bash",
          status: "running",
          rawInput: { command: "git status" },
        },
      },
    })

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          title: "bash",
          status: "completed",
        },
      },
    })

    let reply = ""
    if (role === "boss") {
      if (incoming.includes("Start project")) {
        reply =
          `Delegating to @worker-2: implement login endpoint on branch crew/auth.\n` +
          `[TASK id=auth title="Implement login endpoint" assignee=worker-2 branch=crew/auth status=in_progress]`
      } else {
        reply = `Boss received update: ${incoming.slice(-60)}`
      }
    } else {
      if (incoming.includes("implement login endpoint")) {
        reply =
          `Completed login endpoint and pushed branch crew/auth. Ready for review @boss!\n` +
          `[TASK id=auth title="Implement login endpoint" assignee=worker-2 branch=crew/auth status=pr_ready pr="https://github.com/example/app/pull/1"]`
      } else {
        reply = `Worker ${name} ack: ${incoming.slice(-60)}`
      }
    }

    const mid = Math.floor(reply.length / 2)
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(0, mid) } },
      },
    })
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(mid) } },
      },
    })

    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
  }
})

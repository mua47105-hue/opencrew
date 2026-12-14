import { spawn } from "child_process"
import { randomBytes } from "crypto"
import { unlinkSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { decryptSecret } from "./crypto"
import type { AuthStatus, SandboxRecord } from "./protocol"

export interface SshExecResult {
  code: number
  stdout: string
  stderr: string
}

function shQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`
}

export async function execSshCommand(
  sandbox: SandboxRecord,
  masterKey: string,
  remoteCmd: string,
  timeoutMs = 45000,
): Promise<SshExecResult> {
  const secret = sandbox.encryptedSecret ? decryptSecret(sandbox.encryptedSecret, masterKey) : ""
  let tempKeyPath: string | null = null

  const sshArgs: string[] = [
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=12",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=2",
    "-p", String(sandbox.sshPort || 22),
  ]

  let cmd = "ssh"
  let args: string[] = []
  const env: Record<string, string | undefined> = { ...process.env }

  if (sandbox.authMode === "key") {
    if (!secret) {
      return { code: 1, stdout: "", stderr: "SSH authMode=key but no private key is stored" }
    }
    tempKeyPath = join(tmpdir(), `opencrew-key-${randomBytes(8).toString("hex")}`)
    writeFileSync(tempKeyPath, secret.endsWith("\n") ? secret : secret + "\n", { mode: 0o600 })
    sshArgs.push("-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", tempKeyPath)
    args = [...sshArgs, `${sandbox.sshUser}@${sandbox.sshHost}`, remoteCmd]
  } else if (sandbox.authMode === "password") {
    cmd = "sshpass"
    env.SSHPASS = secret
    sshArgs.push("-o", "PreferredAuthentications=password,keyboard-interactive")
    args = ["-e", "ssh", ...sshArgs, `${sandbox.sshUser}@${sandbox.sshHost}`, remoteCmd]
  } else {
    sshArgs.push("-o", "BatchMode=yes", "-o", "PreferredAuthentications=none,publickey")
    args = [...sshArgs, `${sandbox.sshUser}@${sandbox.sshHost}`, remoteCmd]
  }

  return await new Promise<SshExecResult>((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: env as NodeJS.ProcessEnv })
    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (tempKeyPath) {
        try {
          unlinkSync(tempKeyPath)
        } catch {
          // Ignore cleanup errors
        }
      }
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        // Ignore
      }
      stderr += "\nSSH command timed out"
      finish(124)
    }, timeoutMs)

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8")
    })
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8")
    })
    child.on("error", (err) => {
      stderr += err.message
      finish(1)
    })
    child.on("close", (code) => finish(code ?? 1))
  })
}

export async function wakeSandboxViaSsh(opts: {
  sandbox: SandboxRecord
  masterKey: string
  hubUrl: string
  token: string
  repoUrl?: string
}): Promise<{ ok: boolean; authStatus: AuthStatus; branch: string; output: string }> {
  const { sandbox, masterKey, hubUrl, token } = opts
  const opencrewRepo = opts.repoUrl || "https://github.com/mua47105-hue/opencrew.git"
  const sessionName = `opencrew-${sandbox.name}`
  const workdir = sandbox.workdir || "/data/home/workspace/project"

  // Security hardening (F4): token is written ONLY to chmod-600 .env and sourced inside tmux,
  // never passed as a --token CLI flag visible in ps aux.
  const script = `
set -e
export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/npm/bin:/usr/local/bun/bin:/usr/local/bin:$PATH"
if ! command -v tmux >/dev/null 2>&1; then
  (sudo apt-get update -qq && sudo apt-get install -y -qq tmux) >/dev/null 2>&1 || true
fi
if [ ! -d "$HOME/opencrew/.git" ]; then
  git clone --quiet ${shQuote(opencrewRepo)} "$HOME/opencrew"
else
  git -C "$HOME/opencrew" pull --ff-only --quiet || true
fi
mkdir -p ${shQuote(workdir)}
if [ ! -d ${shQuote(workdir)}/.git ]; then
  git -C ${shQuote(workdir)} init -q -b main || true
fi
umask 077
printf 'OPENCREW_TOKEN=%s\nOPENCREW_HUB=%s\nOPENCREW_NAME=%s\nOPENCREW_ROLE=%s\nOPENCREW_CWD=%s\n' \
  ${shQuote(token)} ${shQuote(hubUrl)} ${shQuote(sandbox.name)} ${shQuote(sandbox.role)} ${shQuote(workdir)} > "$HOME/opencrew/.env"
chmod 600 "$HOME/opencrew/.env"
if tmux has-session -t ${shQuote(sessionName)} 2>/dev/null; then
  for p in $(tmux list-panes -t ${shQuote(sessionName)} -F '#{pane_pid}' 2>/dev/null); do
    pkill -TERM -P "$p" 2>/dev/null || true
    kill -TERM "$p" 2>/dev/null || true
  done
  sleep 0.3
  tmux kill-session -t ${shQuote(sessionName)} 2>/dev/null || true
fi
tmux new-session -d -s ${shQuote(sessionName)} 'export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/npm/bin:/usr/local/bun/bin:/usr/local/bin:$PATH"; cd "$HOME/opencrew" && set -a && . ./.env && set +a && exec bun run agent'
AUTH_STATE="unknown"
if command -v opencode >/dev/null 2>&1; then
  AUTH_OUT=$(opencode auth list 2>&1 || true)
  if echo "$AUTH_OUT" | grep -qiE "0 credentials|no credentials|not logged in|no authenticated integrations"; then
    AUTH_STATE="needs_login"
  elif echo "$AUTH_OUT" | grep -qiE "stored|oauth|api|token|key"; then
    AUTH_STATE="ready"
  elif [ -n "$AUTH_OUT" ]; then
    AUTH_STATE="needs_login"
  fi
fi
BRANCH=$(git -C ${shQuote(workdir)} rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
echo "OPENCREW_WAKE_OK auth=$AUTH_STATE branch=$BRANCH"
`

  const res = await execSshCommand(sandbox, masterKey, `bash -lc ${shQuote(script)}`, 60000)
  const combined = `${res.stdout}\n${res.stderr}`.trim()
  const authMatch = combined.match(/auth=(ready|needs_login|unknown)/)
  const branchMatch = combined.match(/branch=([^\s]*)/)
  return {
    ok: res.code === 0 && combined.includes("OPENCREW_WAKE_OK"),
    authStatus: (authMatch?.[1] as AuthStatus) || "unknown",
    branch: branchMatch?.[1] || "",
    output: combined.slice(-600),
  }
}

export async function stopSandboxViaSsh(
  sandbox: SandboxRecord,
  masterKey: string,
): Promise<{ ok: boolean; output: string }> {
  const sessionName = `opencrew-${sandbox.name}`
  const res = await execSshCommand(
    sandbox,
    masterKey,
    `if tmux has-session -t ${shQuote(sessionName)} 2>/dev/null; then
  for p in $(tmux list-panes -t ${shQuote(sessionName)} -F '#{pane_pid}' 2>/dev/null); do
    pkill -TERM -P "$p" 2>/dev/null || true
    kill -TERM "$p" 2>/dev/null || true
  done
  sleep 0.3
  tmux kill-session -t ${shQuote(sessionName)} 2>/dev/null || true
fi; tmux kill-session -t opencrew-worker 2>/dev/null || true; tmux kill-session -t opencrew-hub 2>/dev/null || true; tmux kill-session -t opencrew-tunnel 2>/dev/null || true; echo STOPPED`,
    20000,
  )
  return { ok: res.code === 0, output: `${res.stdout} ${res.stderr}`.trim() }
}

export async function probeSandboxViaSsh(
  sandbox: SandboxRecord,
  masterKey: string,
): Promise<{ ok: boolean; authStatus: AuthStatus; branch: string; dirtyCount: number; output: string }> {
  const workdir = sandbox.workdir || "/data/home/workspace/project"
  const script = `
export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/npm/bin:/usr/local/bun/bin:/usr/local/bin:$PATH"
AUTH_STATE="unknown"
if command -v opencode >/dev/null 2>&1; then
  AUTH_OUT=$(opencode auth list 2>&1 || true)
  if echo "$AUTH_OUT" | grep -qiE "0 credentials|no credentials|not logged in|no authenticated integrations"; then
    AUTH_STATE="needs_login"
  elif echo "$AUTH_OUT" | grep -qiE "stored|oauth|api|token|key"; then
    AUTH_STATE="ready"
  elif [ -n "$AUTH_OUT" ]; then
    AUTH_STATE="needs_login"
  fi
fi
BRANCH=$(git -C ${shQuote(workdir)} rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
DIRTY=$(git -C ${shQuote(workdir)} status --porcelain 2>/dev/null | wc -l | tr -d ' ' || echo 0)
echo "PROBE_OK auth=$AUTH_STATE branch=$BRANCH dirty=$DIRTY"
`
  const res = await execSshCommand(sandbox, masterKey, `bash -lc ${shQuote(script)}`, 25000)
  const out = `${res.stdout}\n${res.stderr}`.trim()
  const authMatch = out.match(/auth=(ready|needs_login|unknown)/)
  const branchMatch = out.match(/branch=([^\s]*)/)
  const dirtyMatch = out.match(/dirty=(\d+)/)
  return {
    ok: res.code === 0 && out.includes("PROBE_OK"),
    authStatus: (authMatch?.[1] as AuthStatus) || "unknown",
    branch: branchMatch?.[1] || "",
    dirtyCount: dirtyMatch ? Number(dirtyMatch[1]) : 0,
    output: out.slice(-400),
  }
}

export async function setupGitOnSandboxViaSsh(opts: {
  sandbox: SandboxRecord
  masterKey: string
  repoUrl?: string
  branch?: string
  githubPat?: string
}): Promise<{ ok: boolean; branch: string; output: string }> {
  const { sandbox, masterKey, repoUrl, branch, githubPat } = opts
  const workdir = sandbox.workdir || "/data/home/workspace/project"

  const authHeader = githubPat
    ? Buffer.from(`x-access-token:${githubPat}`, "utf8").toString("base64")
    : ""
  const gitAuthPrefix = authHeader
    ? `git -c http.https://github.com/.extraheader="AUTHORIZATION: basic ${authHeader}"`
    : "git"

  const lines: string[] = ["set -e"]
  if (repoUrl) {
    lines.push(`
if [ ! -d ${shQuote(workdir)}/.git ]; then
  rm -rf ${shQuote(workdir)}
  ${gitAuthPrefix} clone --quiet ${shQuote(repoUrl)} ${shQuote(workdir)}
else
  git -C ${shQuote(workdir)} remote set-url origin ${shQuote(repoUrl)} 2>/dev/null || git -C ${shQuote(workdir)} remote add origin ${shQuote(repoUrl)}
  ${gitAuthPrefix} -C ${shQuote(workdir)} fetch origin --quiet
fi`)
  }
  if (branch) {
    lines.push(`git -C ${shQuote(workdir)} checkout -B ${shQuote(branch)}`)
  }
  lines.push(`CUR=$(git -C ${shQuote(workdir)} rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")`)
  lines.push(`echo "GIT_SETUP_OK branch=$CUR"`)

  const res = await execSshCommand(sandbox, masterKey, `bash -lc ${shQuote(lines.join("\n"))}`, 60000)
  const sanitized = `${res.stdout}\n${res.stderr}`.replaceAll(githubPat || "___NO_PAT___", "***").trim()
  const branchMatch = sanitized.match(/branch=([^\s]*)/)
  return {
    ok: res.code === 0 && sanitized.includes("GIT_SETUP_OK"),
    branch: branchMatch?.[1] || branch || "",
    output: sanitized.slice(-500),
  }
}

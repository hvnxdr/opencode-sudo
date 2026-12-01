// opencode-sudo: lets agents run commands as root without ever seeing the password.
//
// Flow: agent calls `sudo_run` -> OpenCode permission prompt (forced to "ask", shows the
// exact command) -> `pkexec` (desktop) or `sudo` (headless, in a tmux pane) -> the system
// asks for the password -> command runs as root -> stdout/stderr/exit code go back to the agent.
//
// Options (opencode.json plugin entry, all optional):
//   timeoutSeconds      default 600   hard limit for the root command (enforced as root)
//   maxOutputChars      default 50000
//   guardShell          default true  block sudo/su/pkexec/doas/run0 in the normal shell tool
//   headless            default false run sudo in a tmux window so it has a terminal
//   authTimeoutSeconds  default 300   how long to wait for the password (headless only)
//   notifyCommand       optional      shell command run when the password prompt is waiting

import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

const ACTION = "sudo"
const PKEXEC = "/usr/bin/pkexec"
const SUDO = "/usr/bin/sudo"
const SH = "/usr/bin/sh"
const TIMEOUT = "/usr/bin/timeout"
const TMUX_CANDIDATES = ["/usr/bin/tmux", "/usr/local/bin/tmux", "/bin/tmux"]

type RunResult = { code: number | null; stdout: string; stderr: string }
type HeadlessRun = { instruction: string; result: Promise<RunResult> }

// Privilege-escalation commands at a command position: start of line, or after ; & | ( ` $(
// optionally preceded by VAR=value assignments or `env`/`exec`/`command`/`nohup`.
const ESCALATION =
  /(^|[;&|(`\n]|\$\()\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:env|exec|command|nohup|time)\s+)*(?:\S*\/)?(sudo|su|pkexec|doas|run0)(?=\s|$|[;&|)])/

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n\n[... ${text.length - max} characters truncated ...]\n\n${text.slice(-half)}`
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

function findTmux(): string | undefined {
  return TMUX_CANDIDATES.find((candidate) => existsSync(candidate))
}

// The most recently active attached tmux client's session, if any. The prompt is shown in a
// window there; with no client we fall back to a detached session the user can attach to.
function attachedTmuxSession(tmux: string): string | undefined {
  const listing = spawnSync(tmux, ["list-clients", "-F", "#{client_session}\t#{client_activity}"], { encoding: "utf8" })
  if (listing.status !== 0) return undefined
  let best: { session: string; activity: number } | undefined
  for (const row of listing.stdout.split("\n")) {
    const tab = row.indexOf("\t")
    if (tab < 0) continue
    const session = row.slice(0, tab)
    const activity = Number(row.slice(tab + 1)) || 0
    if (session && (!best || activity > best.activity)) best = { session, activity }
  }
  return best?.session
}

function runDirect(
  command: string,
  cwd: string,
  timeoutSeconds: number,
  signal: AbortSignal | undefined,
): Promise<RunResult> {
  return new Promise((done, fail) => {
    // pkexec runs in a minimal environment and does not keep cwd, so cd inside the root shell.
    // `timeout` runs as root, so it can still kill the command after pkexec has dropped our control.
    const child = spawn(
      PKEXEC,
      [TIMEOUT, "-s", "KILL", String(timeoutSeconds), SH, "-c", 'cd "$1" || exit 125; exec /usr/bin/sh -c "$2"', "sh", cwd, command],
      { stdio: ["ignore", "pipe", "pipe"], env: process.env },
    )
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", fail)
    child.on("close", (code) => done({ code, stdout, stderr }))
    // Only effective while pkexec is still ours (e.g. during the password dialog).
    signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true })
  })
}

// Run the user's notification command detached, with the prompt message in the environment.
// A failing notifier must never block or delay the password prompt.
function runNotifier(command: string, instruction: string, sessionName: string): void {
  try {
    const child = spawn(TIMEOUT, ["10", SH, "-c", command], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        OPENCODE_SUDO_MESSAGE: instruction,
        OPENCODE_SUDO_SESSION: sessionName,
      },
    })
    child.unref()
  } catch {
    // ignore: notification is best effort
  }
}

// Headless mode: pkexec's built-in polkit agent needs a controlling terminal, and the OpenCode
// server has none. Run it inside a tmux pane, where /dev/tty exists. The pane shows only the
// polkit prompt; command output goes to files so the agent gets it without the password.
function runHeadless(
  tmux: string,
  command: string,
  cwd: string,
  timeoutSeconds: number,
  authTimeoutSeconds: number,
  notifyCommand: string | undefined,
  signal: AbortSignal | undefined,
): HeadlessRun {
  const dir = mkdtempSync(join(tmpdir(), "opencode-sudo-"))
  const outFile = join(dir, "stdout")
  const errFile = join(dir, "stderr")
  const codeFile = join(dir, "exit")
  const markerFile = join(dir, "authenticated")
  const scriptFile = join(dir, "run.sh")

  // The marker is created as root once pkexec has authenticated, so the plugin can tell the
  // password wait apart from the command run (each has its own timeout).
  const rootShell = `cd "$1" || exit 125; : > "$3" || exit 125; exec ${SH} -c "$2"`
  const script = [
    "#!/bin/sh",
    // Ring the pane bell so tmux can flag the window while the password is pending.
    "printf '\\a' > /dev/tty 2>/dev/null || true",
    // Clear any cached sudo timestamp so every root command asks again.
    `${SUDO} -k >/dev/null 2>&1 || true`,
    `${SUDO} ${TIMEOUT} -s KILL ${timeoutSeconds} ${SH} -c ${shellQuote(rootShell)} sh ${shellQuote(cwd)} ${shellQuote(command)} ${shellQuote(markerFile)} > ${shellQuote(outFile)} 2> ${shellQuote(errFile)}`,
    `printf '%s' $? > ${shellQuote(codeFile)}`,
    "",
  ].join("\n")
  writeFileSync(scriptFile, script, { mode: 0o700 })

  let target = ""
  let killTarget = () => {}
  let instruction = ""
  let sessionName = ""

  const attached = attachedTmuxSession(tmux)
  if (attached) {
    const created = spawnSync(
      tmux,
      ["new-window", "-P", "-F", "#{window_id}", "-t", `${attached}:`, "-n", "opencode-sudo", shellQuote(scriptFile)],
      { encoding: "utf8" },
    )
    const windowID = (created.stdout ?? "").trim()
    if (created.status === 0 && windowID) {
      target = windowID
      killTarget = () => {
        spawnSync(tmux, ["kill-window", "-t", target], { stdio: "ignore" })
      }
      sessionName = attached
      instruction = `Password prompt opened in the "opencode-sudo" window of tmux session "${attached}". If you cannot see it, run "tmux attach -t ${attached}".`
    }
  }

  if (!target) {
    let name = "opencode-sudo"
    for (let n = 2; ; n++) {
      const check = spawnSync(tmux, ["has-session", "-t", `=${name}`], { stdio: "ignore" })
      if (check.status !== 0) break
      name = `opencode-sudo-${n}`
    }
    const created = spawnSync(
      tmux,
      ["new-session", "-d", "-P", "-F", "#{session_id}", "-s", name, shellQuote(scriptFile)],
      { encoding: "utf8" },
    )
    const sessionID = (created.stdout ?? "").trim()
    if (created.status !== 0 || !sessionID) {
      rmSync(dir, { recursive: true, force: true })
      const detail = (created.stderr ?? "").trim() || created.error?.message || "unknown error"
      throw new Error(`opencode-sudo: could not start tmux: ${detail}`)
    }
    target = sessionID
    killTarget = () => {
      spawnSync(tmux, ["kill-session", "-t", target], { stdio: "ignore" })
    }
    sessionName = name
    instruction = `Root password needed: run "tmux attach -t ${name}" in another terminal to enter it.`
  }

  if (notifyCommand) runNotifier(notifyCommand, instruction, sessionName)

  const result = (async (): Promise<RunResult> => {
    const authDeadline = Date.now() + authTimeoutSeconds * 1000
    let runDeadline = 0
    try {
      while (!existsSync(codeFile)) {
        const now = Date.now()
        if (signal?.aborted) {
          killTarget()
          return { code: null, stdout: readText(outFile), stderr: readText(errFile) }
        }
        if (runDeadline === 0 && existsSync(markerFile)) {
          runDeadline = now + timeoutSeconds * 1000 + 60_000
        }
        if (runDeadline === 0 && now > authDeadline) {
          throw new Error(`opencode-sudo: no one entered the root password within ${authTimeoutSeconds}s`)
        }
        if (runDeadline !== 0 && now > runDeadline) {
          throw new Error(`opencode-sudo: the root command did not finish within ${timeoutSeconds}s`)
        }
        await sleep(200)
      }
      // The shell creates the file before writing the exit code, so give the write a moment.
      await sleep(50)
      const raw = readText(codeFile).trim()
      const code = raw === "" ? null : Number(raw)
      return { code: Number.isFinite(code) ? code : null, stdout: readText(outFile), stderr: readText(errFile) }
    } finally {
      killTarget()
      rmSync(dir, { recursive: true, force: true })
    }
  })()

  return { instruction, result }
}

export default {
  id: "opencode-sudo",
  async setup(ctx: any) {
    const options = ctx.options ?? {}
    const timeoutSeconds = Number(options.timeoutSeconds ?? 600)
    const maxOutputChars = Number(options.maxOutputChars ?? 50_000)
    const guardShell = options.guardShell !== false
    const headless = options.headless === true
    const authTimeoutSeconds = Number(options.authTimeoutSeconds ?? 300)
    const notifyCommand =
      typeof options.notifyCommand === "string" && options.notifyCommand.trim() ? options.notifyCommand : undefined
    const tmux = headless ? findTmux() : undefined

    // Desktop auth uses pkexec; headless auth uses sudo because polkit needs a logind session,
    // which a background server usually does not have.
    const authBin = headless ? SUDO : PKEXEC
    for (const bin of [authBin, SH, TIMEOUT]) {
      if (!existsSync(bin)) throw new Error(`opencode-sudo: ${bin} not found`)
    }
    if (headless && !tmux) throw new Error("opencode-sudo: tmux not found (headless mode needs tmux)")
    if (headless && !(authTimeoutSeconds > 0)) throw new Error("opencode-sudo: authTimeoutSeconds must be positive")

    // Root access always asks, whatever the configured rules or saved "always" approvals say.
    // (A configured `deny` for action "sudo" still wins: hooks do not run for denies.)
    await ctx.permission.hook("evaluate", (event: any) => {
      if (event.action !== ACTION) return
      event.effect = "ask"
      event.message = "Run this command as root? You will then be asked for your password by the system."
    })

    if (guardShell) {
      await ctx.shell.hook("create.before", (event: any) => {
        if (!ESCALATION.test(event.command)) return
        const note =
          "opencode-sudo: privilege escalation is blocked in the shell tool (it has no TTY for a password). " +
          "Use the sudo_run tool with the command (without the sudo prefix) and a short reason instead."
        event.command = `printf '%s\\n' ${shellQuote(note)} >&2; exit 126`
      })
    }

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "sudo_run",
        description: [
          "Run one shell command as root (uid 0).",
          "The user first approves the exact command in OpenCode, then types their password into the system's own",
          "authentication dialog; you never see or handle the password. Do not prefix the command with sudo.",
          "Use only when root is genuinely required (installing system packages, editing /etc, managing system services).",
          "Prefer one well-scoped command per call. The command is non-interactive: stdin is closed, so pass flags such",
          "as --noconfirm or -y. If the user denies or dismisses the dialog, do not retry; ask them what to do.",
          ...(headless
            ? ["This server has no desktop session: the password prompt opens in a tmux window instead."]
            : []),
        ].join(" "),
        input: {
          type: "object",
          properties: {
            command: { type: "string", description: "Command to run as root, executed with /usr/bin/sh -c." },
            reason: { type: "string", description: "One sentence shown to the user explaining why root is needed." },
            cwd: { type: "string", description: "Absolute working directory. Defaults to the project directory." },
          },
          required: ["command", "reason"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw: unknown, context: any) => {
          const input = raw as { command: string; reason: string; cwd?: string }
          const command = input.command.trim().replace(/^sudo\s+(-\S+\s+)*/, "")
          if (!command) throw new Error("command is empty")

          const base = ctx.location?.directory ?? process.cwd()
          const cwd = input.cwd ? (isAbsolute(input.cwd) ? input.cwd : resolve(base, input.cwd)) : base
          if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`)

          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: ACTION,
            resources: [command],
            metadata: { reason: input.reason, cwd, runAs: "root" },
          })

          let result: RunResult
          if (headless) {
            const pending = runHeadless(tmux!, command, cwd, timeoutSeconds, authTimeoutSeconds, notifyCommand, context.signal)
            await context.progress?.({ status: pending.instruction })
            result = await pending.result
          } else {
            await context.progress?.({ status: "waiting for system password dialog" })
            result = await runDirect(command, cwd, timeoutSeconds, context.signal)
          }

          // pkexec: 126 = dialog dismissed or not authorized, 127 = authentication failed or no agent.
          // Both exit codes can also come from the command itself; pkexec prints nothing on success paths.
          const pkexecFailure =
            !headless &&
            (result.code === 126 || result.code === 127) &&
            /pkexec|polkit|authenticat|Not authorized/i.test(result.stderr)
          // sudo reports auth failures on stderr; its prompt is on the TTY.
          const sudoFailure =
            headless &&
            result.code !== 0 &&
            /sudo:.*(incorrect password|no password|a password is required|not in the sudoers|not allowed)/i.test(result.stderr)
          if (pkexecFailure || sudoFailure) {
            throw new Error(
              `Root authentication was denied or failed (exit ${result.code}). Do not retry; ask the user. ` +
                result.stderr.trim(),
            )
          }

          const timedOut = result.code === 137
          const text = [
            `exit code: ${result.code}${timedOut ? ` (killed after the ${timeoutSeconds}s timeout)` : ""}`,
            `cwd: ${cwd}`,
            result.stdout ? `--- stdout ---\n${truncate(result.stdout, maxOutputChars)}` : "--- stdout: (empty) ---",
            result.stderr ? `--- stderr ---\n${truncate(result.stderr, maxOutputChars)}` : "--- stderr: (empty) ---",
          ].join("\n")
          return { content: text }
        },
      })
    })
  },
}

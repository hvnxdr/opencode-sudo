// opencode-sudo: lets agents run commands as root without ever seeing the password.
//
// Flow: agent calls `sudo_run` -> OpenCode permission prompt (forced to "ask", shows the
// exact command) -> `pkexec` -> the desktop's polkit agent (GNOME Shell) asks for the
// password -> command runs as root -> stdout/stderr/exit code go back to the agent.
//
// Options (opencode.json plugin entry, all optional):
//   timeoutSeconds  default 600  hard limit for the root command (enforced as root)
//   maxOutputChars  default 50000
//   guardShell      default true  block sudo/su/pkexec/doas/run0 in the normal shell tool

import { spawn } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"

const ACTION = "sudo"
const PKEXEC = "/usr/bin/pkexec"
const SH = "/usr/bin/sh"
const TIMEOUT = "/usr/bin/timeout"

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

function run(
  command: string,
  cwd: string,
  timeoutSeconds: number,
  signal: AbortSignal | undefined,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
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

export default {
  id: "opencode-sudo",
  async setup(ctx: any) {
    const options = ctx.options ?? {}
    const timeoutSeconds = Number(options.timeoutSeconds ?? 600)
    const maxOutputChars = Number(options.maxOutputChars ?? 50_000)
    const guardShell = options.guardShell !== false

    for (const bin of [PKEXEC, SH, TIMEOUT]) {
      if (!existsSync(bin)) throw new Error(`opencode-sudo: ${bin} not found`)
    }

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

          await context.progress?.({ status: "waiting for system password dialog" })
          const result = await run(command, cwd, timeoutSeconds, context.signal)

          // pkexec: 126 = dialog dismissed or not authorized, 127 = authentication failed or no agent.
          // Both exit codes can also come from the command itself; pkexec prints nothing on success paths.
          const pkexecFailure =
            (result.code === 126 || result.code === 127) &&
            /pkexec|polkit|authenticat|Not authorized/i.test(result.stderr)
          if (pkexecFailure) {
            throw new Error(
              `Root authentication was denied or failed (pkexec exit ${result.code}). Do not retry; ask the user. ` +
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

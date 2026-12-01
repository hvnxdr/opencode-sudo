# opencode-sudo

An OpenCode plugin that lets agents run commands as root without ever seeing your password.

The agent calls the `sudo_run` tool. You approve the exact command in OpenCode, then type your password into your
desktop's own polkit dialog (for example GNOME Shell's). The command runs through `pkexec` (or `sudo` on a headless
server), and the agent gets back the exit code, stdout and stderr. On a headless server the prompt opens in a tmux pane
instead.

## How it works

1. The agent calls `sudo_run({ command, reason, cwd? })`.
2. OpenCode shows a permission prompt with the exact command. The plugin forces this to `ask`, even with an allow-all
   rule or a saved "Allow always" approval. A configured `deny` for the `sudo` action still blocks it.
3. `pkexec` asks your polkit agent for the password. On a headless server, `sudo` prompts in a tmux pane instead
   (polkit needs a logind session, which a background server usually lacks). Only the system sees the password.
4. The command runs as root with `/usr/bin/sh -c`, under a root-side `timeout`.
5. If you cancel the dialog, the tool tells the agent not to retry and to ask you instead.

The plugin also blocks `sudo`, `su`, `pkexec`, `doas` and `run0` in the normal shell tool, where they would hang
without a TTY, and points the agent to `sudo_run`.

## Requirements

- Linux with `pkexec` (desktop) or `sudo` (headless), plus `/usr/bin/sh` and `/usr/bin/timeout`.
- A running polkit authentication agent in your desktop session. GNOME and KDE start one automatically.
  On a headless server, enable the `headless` option: `pkexec` then prompts in a tmux pane, so tmux must be installed.
- OpenCode V2. Only the server part of the plugin API is used, so it works with any client (TUI, desktop app).

## Install

Put this directory in `~/.config/opencode/plugins/` (loaded automatically), or list it in `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-sudo",
      "options": {
        "timeoutSeconds": 600,
        "maxOutputChars": 50000,
        "guardShell": true,
        "headless": false,
        "authTimeoutSeconds": 300,
      },
    },
  ],
}
```

## Options

| Option               | Default | Meaning                                                              |
| -------------------- | ------- | -------------------------------------------------------------------- |
| `timeoutSeconds`     | `600`   | Root-side limit; the command is killed with `SIGKILL` after this.     |
| `maxOutputChars`     | `50000` | Longer stdout or stderr is truncated in the middle.                   |
| `guardShell`         | `true`  | Block privilege-escalation commands in the normal shell tool.         |
| `headless`           | `false` | Run `sudo` in a tmux pane so the password prompt has a terminal.      |
| `authTimeoutSeconds` | `300`   | How long to wait for the password before giving up (headless only).   |
| `notifyCommand`      | none    | Shell command run when the password prompt is waiting (headless only). |

## Headless servers

Polkit authentication needs both a controlling terminal and a logind session. A background server usually has
neither. With `headless: true` the plugin runs `sudo` in a tmux pane instead (and clears the cached timestamp first,
so every root command asks again):

- If a tmux client is attached, the prompt opens in a new `opencode-sudo` window and switches to it.
- If no client is attached, the plugin starts a detached `opencode-sudo` session and the tool tells you to run
  `tmux attach -t opencode-sudo`.

The command's stdout, stderr and exit code are captured through files; only the password prompt appears in the pane.
The pane closes when the command finishes. `authTimeoutSeconds` limits how long the plugin waits for the password.
`sudo` reads the password from the pane's TTY, so the plugin and the agent never see it.

If no tmux client is attached, the detached session waits invisibly. The tool reports the `tmux attach` command and
waits `authTimeoutSeconds`; after that the session is removed and the tool returns an error. Nothing runs as root
unless someone attaches and authenticates.

### Notifications

The pane rings the terminal bell when the prompt is ready, which tmux can show with its usual `monitor-bell` window
flag. To get a push instead, set `notifyCommand` to any shell command. It runs detached as your user with
`OPENCODE_SUDO_MESSAGE` and `OPENCODE_SUDO_SESSION` in the environment:

```jsonc
"options": {
  "headless": true,
  "notifyCommand": "curl -fsS -d \"$OPENCODE_SUDO_MESSAGE\" https://ntfy.sh/your-topic"
}
```

`notify-send`, a Telegram bot call, or a webhook all work the same way.

## Limitations

- **The shell guard matches text, not shell syntax.** A heredoc or string with a line starting with `sudo` is blocked
  too. Set `guardShell: false` if that gets in the way.
- **Stopping the session cannot kill a running root command.** After authentication the process belongs to root; only
  the root-side timeout stops it.
- **Auto-accepting clients skip the command prompt.** A CLI setting such as `session.permissions: autoaccept`
  accepts the forced `ask`, so the exact command is no longer shown. Use `prompt` when root access is available.
- **Commands are non-interactive.** Stdin is closed, so pass flags such as `--noconfirm` or `-y`.
- **You must be at the desktop, or attached to tmux in headless mode.** The password prompt appears in your
  graphical session, or in the tmux pane the plugin opens.

## Security

Root access for an agent is risky. Text the agent reads, such as a README or a web page, can steer it into asking for
root. The approval prompt showing the exact command is your main defence: read it every time.

## License

MIT

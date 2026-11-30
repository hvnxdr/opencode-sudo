# opencode-sudo

An OpenCode plugin that lets agents run commands as root without ever seeing your password.

The agent calls the `sudo_run` tool. You approve the exact command in OpenCode, then type your password into your
desktop's own polkit dialog (for example GNOME Shell's). The command runs through `pkexec`, and the agent gets back the
exit code, stdout and stderr.

## How it works

1. The agent calls `sudo_run({ command, reason, cwd? })`.
2. OpenCode shows a permission prompt with the exact command. The plugin forces this to `ask`, even with an allow-all
   rule or a saved "Allow always" approval. A configured `deny` for the `sudo` action still blocks it.
3. `pkexec` asks your polkit agent for the password. Only polkit sees it.
4. The command runs as root with `/usr/bin/sh -c`, under a root-side `timeout`.
5. If you cancel the dialog, the tool tells the agent not to retry and to ask you instead.

The plugin also blocks `sudo`, `su`, `pkexec`, `doas` and `run0` in the normal shell tool, where they would hang
without a TTY, and points the agent to `sudo_run`.

## Requirements

- Linux with `pkexec` (polkit), `/usr/bin/sh` and `/usr/bin/timeout`.
- A running polkit authentication agent in your desktop session. GNOME and KDE start one automatically.
- OpenCode V2. Only the server part of the plugin API is used, so it works with any client (TUI, desktop app).

## Install

Put this directory in `~/.config/opencode/plugins/` (loaded automatically), or list it in `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-sudo",
      "options": { "timeoutSeconds": 600, "maxOutputChars": 50000, "guardShell": true },
    },
  ],
}
```

## Options

| Option           | Default | Meaning                                                            |
| ---------------- | ------- | ------------------------------------------------------------------ |
| `timeoutSeconds` | `600`   | Root-side limit; the command is killed with `SIGKILL` after this.  |
| `maxOutputChars` | `50000` | Longer stdout or stderr is truncated in the middle.                |
| `guardShell`     | `true`  | Block privilege-escalation commands in the normal shell tool.      |

## Limitations

- **The shell guard matches text, not shell syntax.** A heredoc or string with a line starting with `sudo` is blocked
  too. Set `guardShell: false` if that gets in the way.
- **Stopping the session cannot kill a running root command.** After authentication the process belongs to root; only
  the root-side timeout stops it.
- **Commands are non-interactive.** Stdin is closed, so pass flags such as `--noconfirm` or `-y`.
- **You must be at the desktop.** The password dialog appears in your graphical session.

## Security

Root access for an agent is risky. Text the agent reads, such as a README or a web page, can steer it into asking for
root. The approval prompt showing the exact command is your main defence: read it every time.

## License

MIT

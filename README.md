<p align="center">
  <a href="https://github.com/feelmypain/zerocode">
    <img src="./assets/prod/zerocode-black-web-icon-192x192.png" width="80" height="80" alt="ZeroCode logo" />
  </a>
</p>

<h1 align="center">ZeroCode</h1>

<p align="center">Open-source desktop, web, mobile, and terminal client for the coding agents already on your machine.</p>

<p align="center">
  <a href="https://github.com/feelmypain/zerocode/releases">Releases</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/feelmypain/zerocode">GitHub</a>
</p>

<p align="center">
  <img src="./.github/readme/app-wallpaper.png" width="100%" alt="ZeroCode desktop and web interface with a custom twilight aurora chat wallpaper, syntax-highlighted TypeScript code, and git diff summary" />
</p>

ZeroCode wraps the coding agents installed on your machine behind a single Node WebSocket server and keeps threads in sync across the desktop app, web UI, mobile app, and interactive terminal UI (`zerocode cli`). Start a task at your desk, check progress over SSH, or approve the next step from your phone.

You keep your existing subscriptions. ZeroCode never resells tokens and drives Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent you already have signed in. You can switch providers or models mid-thread without starting over.

## Super Projects

A Super Project attaches up to 16 additional project folders to a thread alongside its primary repository, so an agent can coordinate changes across frontend, backend, and worker codebases in one conversation.

Drag a project onto another in the sidebar to group them, or attach folders from the CLI (`zerocode thread start --manage-project`) and the terminal UI (`/super`). Active child threads for managed repositories nest under the Super Project in the Inbox with status rollups. In the right-hand Thread details panel, a Rust `git-workspace` worker tracks branch and diff status per repo, and every repository row has its own editor button so you can open any subproject folder directly in VS Code, Cursor, another editor, or your file manager (locally or over SSH). Super Projects work across desktop, web, mobile, and `zerocode cli`.

<p align="center">
  <img src="./.github/readme/app-super-project.png" width="100%" alt="ZeroCode Super Project coordinating web-app, api-server, and billing-worker with nested child threads in the sidebar and per-repo git status and editor actions on the right" />
</p>

## AI-assisted project management

Inside any live thread, you can ask an agent to create a new subproject, remove a project from ZeroCode, or organize existing projects into a new or updated Super Project.

Every create, delete, or reorganize action pauses mid-turn and opens a confirmation drawer above the composer (or a sheet on mobile) so nothing changes silently. When creating a subproject, you can edit the name, choose between a ZeroCode-managed git repository (`~/.zerocode/userdata/projects/<name>`) or a custom folder path, and decide whether to attach it to the current Super Project. When deleting a project, ZeroCode unregisters and detaches it while leaving files on disk untouched unless you explicitly check the guarded disk-deletion option. Press `Esc` to cancel.

<p align="center">
  <img src="./.github/readme/app-project-action-create.png" width="100%" alt="Inline confirmation drawer above the composer letting the user review and approve creating a notifications-service subproject under Core Platform" />
</p>

<p align="center">
  <img src="./.github/readme/app-super-project-organize.png" width="100%" alt="Inline confirmation drawer for creating a new Core Platform Super Project with selectable repositories and primary project controls" />
</p>

## Everyday workflows

- **Quick chats and ephemeral mode.** Open a conversation directly from the sidebar without attaching a repository first, or turn on ephemeral mode for one-off questions that stay out of search and project lists and delete when you leave. You can move a thread into a real project whenever you want.
- **Git worktrees and review.** Run threads in isolated git worktrees, inspect diffs inline, commit, push, and follow pull requests from the sidebar.
- **Antigravity support.** Connects over ACP with a Rust transcript scanner for detached subagent runs and live quota window tracking under Usage Limits.
- **Remote access.** Connect from another computer or phone over LAN, Tailscale, SSH, or [ZeroCode Connect](./docs/user/remote-access.md).

## Interactive terminal UI (`zerocode cli`)

Run `zerocode cli` from a shell, tmux pane, Neovim `:terminal`, or SSH session. It discovers your local ZeroCode server automatically (or starts a quiet one if none is running) and connects to remote hosts with `--url` and `--token`.

<p align="center">
  <img src="./.github/readme/cli-tui.png" width="100%" alt="zerocode cli interactive terminal UI in Tokyo Night theme displaying a live synced thread with Markdown code blocks and tool execution" />
</p>

Press `Ctrl+K` (or run `/theme`) for the live-preview Theme Picker covering ZeroCode's native palettes plus `tokyo-night`, `catppuccin-mocha`, `catppuccin-latte`, `gruvbox-dark`, `nord`, `rose-pine`, `kanagawa`, `dracula`, `solarized-dark`, `monokai`, and `ansi`. You can override any of the 26 color roles with `/color <role> <#hex|oklch(...)>` or `/colors`, switch frame borders with `/border`, and save custom themes in `<stateDir>/themes/`.

<p align="center">
  <img src="./.github/readme/cli-themes.png" width="100%" alt="zerocode cli Ctrl+K live Theme Picker with 23 built-in themes and truecolor palette swatches" />
</p>

```bash
# Connect to the local ZeroCode server (or start one quietly)
zerocode cli

# Start with a theme or attach to an existing thread
zerocode cli --theme tokyo-night
zerocode cli --thread <thread-id>

# Connect to a remote ZeroCode server
zerocode cli --url https://your-host.example --token "$ZEROCODE_TOKEN"
```

| Shortcut / Command                          | Action                                                       |
| ------------------------------------------- | ------------------------------------------------------------ |
| `Ctrl+K` / `/theme [name]`                  | Open the live-preview theme picker (23 built-in plus custom) |
| `/color <role> <value>` / `/colors`         | Customize any of the 26 color roles (saved automatically)    |
| `/border <rounded\|sharp\|minimal\|none>`   | Change frame border style                                    |
| `/super [list\|add <p>\|remove <p>\|clear]` | Inspect or edit Super Project folders on the active thread   |
| `Ctrl+M` / `/model`                         | Switch provider and model mid-thread                         |
| `Ctrl+G` / `/threads`                       | Browse and switch threads                                    |
| `Ctrl+P` / `/projects`                      | Switch active project                                        |
| `Ctrl+O`                                    | Expand or collapse tool output                               |
| `/diff`                                     | Inspect the thread git diff                                  |
| `/help` / `Ctrl+C`                          | Show help or exit                                            |

## Wallpapers and live ASCII art

In `Settings → Appearance`, you can place any local image behind your threads and optionally enable the live ASCII art overlay. It renders in real time across seven character sets (`Unicode blocks`, `Unicode braille`, `Katakana`, `Classic ASCII`, `Detailed ASCII`, `Geometric dots`, `Binary`) with original or monochrome tinting, adjustable glyph size, and opacity controls.

<p align="center">
  <img src="./.github/readme/app-ascii-wallpaper.png" width="100%" alt="ZeroCode active thread rendered over a live colorized Unicode blocks ASCII art wallpaper" />
</p>

<details>
  <summary>Appearance settings preview</summary>
  <p align="center">
    <img src="./.github/readme/app-ascii-settings.png" width="100%" alt="ZeroCode Appearance settings showing built-in themes and Chat wallpaper ASCII art controls" />
  </p>
</details>

## Install

Prebuilt binaries for desktop, CLI, and Android are published on [GitHub Releases](https://github.com/feelmypain/zerocode/releases).

### Desktop app

- **macOS:** `ZeroCode-Desktop-<version>-arm64.dmg` (Apple Silicon) or `ZeroCode-Desktop-<version>-x64.dmg` (Intel)
- **Windows:** `ZeroCode-Desktop-<version>-x64.exe` or `ZeroCode-Desktop-<version>-arm64.exe`
- **Linux (AppImage):** `ZeroCode-Desktop-x86_64.AppImage` or `ZeroCode-Desktop-arm64.AppImage`
- **Debian / Ubuntu:** `ZeroCode-Desktop-<version>-amd64.deb` or `ZeroCode-Desktop-<version>-arm64.deb`
- **Fedora / RHEL / openSUSE:** `ZeroCode-Desktop-<version>-x86_64.rpm` or `ZeroCode-Desktop-<version>-aarch64.rpm`

### Standalone CLI

Single-executable archives require no Node.js installation:

- **macOS (Apple Silicon):** `zerocode-cli-<version>-darwin-arm64.tar.gz`
- **Linux:** `zerocode-cli-<version>-linux-x64.tar.gz` or `zerocode-cli-<version>-linux-arm64.tar.gz`
- **Windows:** `zerocode-cli-<version>-win32-x64.zip` or `zerocode-cli-<version>-win32-arm64.zip`

If you already have Node.js installed, you can run directly via npm:

```bash
npx zerocode@latest       # Start the server and open the web UI
npx zerocode@latest cli   # Launch the interactive terminal UI
```

### Mobile app

- **Android:** Install `ZeroCode-Android-<version>.apk` from [GitHub Releases](https://github.com/feelmypain/zerocode/releases).
- **iOS / from source:** Build the React Native client from `apps/mobile`, then follow [remote access](./docs/user/remote-access.md) to pair with your machine.

### Sign in to an agent

Install and sign in to at least one supported agent, such as [Claude Code](https://claude.com/product/claude-code) (`claude auth login`) or [Codex CLI](https://developers.openai.com/codex/cli) (`codex login`). See [Provider setup](./docs/user/install.md#providers), [Antigravity setup](./docs/user/providers-antigravity.md), and [Install ZeroCode](./docs/user/install.md) for AppImage, WSL, and NixOS notes.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Multi-repo projects](./docs/user/multi-repo-projects.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

The full index lives in [docs/README.md](./docs/README.md).

## Contributing and license

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening an issue or pull request, and use the [development runbook](./docs/operations/00_development.md#first-checkout) and [architecture overview](./docs/internals/01_architecture.md) to build from source.

ZeroCode is open source under the [MIT License](./LICENSE). See [TRADEMARK.md](./TRADEMARK.md) for branding guidelines.

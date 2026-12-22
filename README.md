<p align="center">
  <img src="./assets/prod/zerocode-black-web-icon-192x192.png" width="72" height="72" alt="" />
</p>

<h1 align="center">ZeroCode</h1>

<p align="center">Run coding agents on your own machines. Pick up the same conversation on desktop, web, mobile or in a terminal.</p>

<p align="center">
  <a href="https://github.com/feelmypain/zerocode/releases/latest"><strong>Download ZeroCode</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#ssh-hosts">SSH hosts</a> ·
  <a href="#terminal-ui">Terminal UI</a> ·
  <a href="./docs/README.md">Documentation</a>
</p>

![A guest checkout thread in ZeroCode with three repositories in the sidebar, a TypeScript change in chat and Git status for each repository](./.github/readme/app-super-project.png)

ZeroCode is an open-source workspace for the coding agents you already use. Keep your existing subscriptions, switch providers mid-thread and review changes before you commit. The server runs where your code lives, so you can start a task at your desk and approve the next step from your phone.

## Quick start

1. **[Download the latest release](https://github.com/feelmypain/zerocode/releases/latest)** for the machine where your agents will work. The desktop app includes the server.
2. Open **Settings → Providers** and [connect an agent](./docs/user/install.md#providers). You can use Codex, Claude Code, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx or an [ACP agent](./docs/user/providers-acp.md).
3. Open a project folder and start a thread. For a quick question, choose **New Conversation** without selecting a folder.
4. To continue on another device, [pair it with your machine](./docs/user/remote-access.md) over your network, Tailscale or ZeroCode Connect.

<details>
<summary>Which file should I download?</summary>

| Platform | Desktop app                                         | Standalone CLI             |
| -------- | --------------------------------------------------- | -------------------------- |
| macOS    | `.dmg` for Apple Silicon (`arm64`) or Intel (`x64`) | Apple Silicon `.tar.gz`    |
| Windows  | `.exe` for x64 or ARM64                             | `.zip` for x64 or ARM64    |
| Linux    | AppImage, `.deb` or `.rpm` for x64 or ARM64         | `.tar.gz` for x64 or ARM64 |

For Android, download the **ZeroCode-Android** APK. For iOS, see the [mobile build guide](./apps/mobile/README.md). To run the web app yourself, [install the CLI](./docs/user/install.md#command-line) and run `zerocode`.

</details>

## SSH hosts

**New in v0.3.** Open **SSH hosts** from the sidebar, command palette or mobile home screen. Paste an address like `deploy@api.staging.example.com` and choose **Connect once** or **Save and connect**. The destination only needs an SSH server.

- **Choose where to connect from.** Connect directly from desktop, iOS or a supported 64-bit Android device, or use a paired ZeroCode machine and its keys. Browsers use the selected machine.
- **Bring your hosts over.** [Import hosts](./docs/user/ssh.md#import-saved-hosts) from PuTTY, MobaXterm, or the open Termius app on Windows. Review the list and choose which connections to save.
- **Organize hosts.** Group servers by project or environment, favorite frequent destinations and mark production systems.
- **Set up a key.** Choose **Keys → Generate key pair**, set a passphrase and copy the public key to your server. Verify the server fingerprint before signing in.

<details>
<summary>See a saved key and host groups in the connection form</summary>

![ZeroCode SSH host setup with Development, Staging and Production groups and an Ed25519 key selected for a new cache server](./.github/readme/ssh-hosts.png)

</details>

### Bring a terminal into chat

Try asking “Save deploy@api.staging.example.com as Checkout API in the Staging group.” Review the proposed profile and choose how to sign in. **Keep passwords, passphrases and private keys out of chat.**

To get help in a running shell, open **Terminal actions → Attach to current chat**. In the demo workspace below, the developer is checking the same checkout change on staging.

![A connected staging terminal showing service status and the Attach to current chat action](./.github/readme/ssh-terminal.png)

Every command and every request to read terminal output needs separate approval. Check the destination and exact command, then confirm the shell is ready. Typing in the terminal or choosing **Stop AI control** ends sharing and leaves your shell open.

<details>
<summary>See what the agent is asking to run</summary>

![SSH approval showing a Docker Compose status command, the target host, the server fingerprint and the option to decline](./.github/readme/ssh-approval.png)

</details>

The [SSH guide](./docs/user/ssh.md) covers key installation, host verification and requiring hybrid post-quantum exchange on supported machines. These approvals apply to ZeroCode’s SSH controls. [Full-access agents](./docs/user/permission-modes.md) can also use system tools on their own machine.

## Super Projects

A checkout change might touch the storefront, payments API and receipt worker. Drag one project onto another in the sidebar to coordinate them in a single thread. You can attach up to 16 additional folders, follow child threads and inspect each repository’s branch and changes separately.

You can also ask an agent to organize a Super Project. Review the proposed folders and primary project before confirming. Unrelated **No project** conversations stay in the Inbox.

[Review changes across repositories](./docs/user/multi-repo-projects.md) · [Use worktrees and pull requests](./docs/user/source-control.md) · [Preview project selection](./.github/readme/app-super-project-organize.png)

## Move to another computer

Open **Settings → Maintenance** and export your threads, projects and settings to one file. Import it on the new computer, check where each project goes and restart. The data it replaces is kept, so you can switch back.

The file is not encrypted and does not include project folders, sign-ins or API keys. [See what moves and how to do it from the command line](./docs/user/move-to-another-computer.md).

## Terminal UI

Run `zerocode cli` from a shell, tmux pane or Neovim terminal. It finds your local server or starts one if needed.

```bash
zerocode cli
zerocode cli --theme tokyo-night
zerocode cli --thread "$THREAD_ID"
```

Use `Ctrl+G` to switch threads, `Ctrl+M` to change models and `/diff` to inspect changes. Run `/super` to manage project folders or `/help` for all commands. To connect to a remote server, pass `--url` and set `ZEROCODE_TOKEN` in your shell.

<details>
<summary>Preview the terminal and theme picker</summary>

![ZeroCode in a terminal with a streamed answer and tool output](./.github/readme/cli-tui.png)

Press `Ctrl+K` or type `/theme` to preview a theme. Use `/colors` to adjust individual colors.

![The interactive terminal theme picker with color swatches](./.github/readme/cli-themes.png)

</details>

## Learn more

[Documentation](./docs/README.md) · [Appearance and wallpapers](./docs/user/appearance.md) · [Keyboard shortcuts](./docs/user/keybindings.md) · [Outside agents and MCP](./docs/user/outside-agents.md) · [FAQ](./docs/user/faq.md)

To contribute, start with the [development setup](./docs/operations/00_development.md#first-checkout) and [contribution guide](./CONTRIBUTING.md). See the [architecture overview](./docs/internals/01_architecture.md) for how the clients and server fit together.

ZeroCode is open source under the [MIT License](./LICENSE). See [TRADEMARK.md](./TRADEMARK.md) for branding guidelines.

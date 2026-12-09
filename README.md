<h1 align="center"><img src="./assets/prod/black-macos-1024.png" alt="" width="180" /><br />Onicode</h1>

<p align="center">Control coding agents on your own machines from desktop or phone.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero-light.webp" />
    <img src="./assets/readme/hero-dark.webp" alt="Onicode on desktop and iPhone. The desktop sidebar lists threads from three projects and several providers, some working and some waiting for approval or an answer. The open Claude thread waits on a Codex subagent and a Claude subagent while an iPhone simulator floats over the chat. Thread details show the branch, changes, a local server, the running subagents, usage limits and the context window. Beside the window, a Live Activity on an iPhone Lock Screen lists the same threads." />
  </picture>
</p>

Onicode drives the coding agents already installed on your computer or server, including Claude Code, Codex, Antigravity, OpenCode, and [others](./docs/user/install.md#providers). A thread can switch providers mid-conversation or delegate work in parallel, such as sending a review to Codex while another model updates tests. You bring your own subscriptions or API keys, and your code stays on your machines.

<p align="center">
  <img src="./assets/readme/mobile.webp" alt="Onicode on iPhone and Android. On iPhone, the Dynamic Island expands over Safari to list the threads that need you, and a thread shows a review from a Codex subagent. On Android, a Live Update in the status bar opens a card with two requests waiting and buttons to approve or dismiss, and a thread reports a Codex re-review and a Claude Haiku test update." />
</p>

Onicode is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). We keep porting upstream commits one at a time, without the hosted services and with a different set of agent tools.

## What's different from T3 Code

- **[Code mode](./docs/user/code-mode.md) on Bun.** Every provider gets a `run_code` tool that runs TypeScript with Bun in the project folder instead of calling tools one turn at a time. One script can combine Onicode APIs, your MCP servers, local files and shell commands, and Playwright-style locators for browsers, mobile devices, and desktop apps. You approve a script as a whole, like a shell command, and long scripts can keep running in the background for up to six hours.
- **One config for every agent.** Configure [instructions](./docs/user/instructions.md), [memory](./docs/user/memory.md), [skills](./docs/user/skills.md), [plugins](./docs/user/plugins.md), and [MCP servers](./docs/user/tools.md) once per environment so every provider shares them. Onicode imports existing configs from Claude Code, Codex, Cursor, and Antigravity without editing their files, then turns off the provider-native copies inside Onicode sessions so nothing loads twice. Shared memory keeps version history and per-save undo, and MCP servers sign in with OAuth once in Onicode.
- **Browser and computer use.** Agents [browse web pages](./docs/user/browser-use.md) with [obu](https://github.com/aislopware/oni-browser-use) in the Browser panel (where you can watch and take over the tab), a separate Chrome profile, or your own browser. On macOS, Linux, and Windows, agents can also [drive desktop apps](./docs/user/computer-use.md) through [cua-driver](https://github.com/trycua/cua).
- **No account and no cloud relay.** Desktop and mobile clients connect straight to your machines over LAN or Tailscale, with T3 Connect removed. On a tailnet, pick a machine and sign in by [Tailscale identity](./docs/user/remote-access.md#connect-from-your-tailnet) without a pairing code, or restrict a host to tailnet traffic only. Webhooks and outside MCP clients use optional [Tailscale Funnel](./docs/user/remote-access.md#public-access).
- **Mobile push and Live Activities.** [Push alerts, iOS Live Activities, and Android Live Updates](./docs/user/mobile-notifications.md) work without T3 Connect, and linked machines can share one Live Activity on the Lock Screen. Pushes go through a stateless gateway that stores nothing, and you can [run your own](./docs/operations/push-gateway.md).
- **[Remote desktop](./docs/user/remote-access.md#remote-desktop).** View and control a host machine's screen from another computer or your phone when an agent's work needs a GUI, such as a system dialog or a native app.
- **Usage-aware delegation.** When an agent delegates [subagents](./docs/user/subagents.md) without a fixed model, Onicode shares live plan limits so work goes to providers with quota left and skips models that hit their cap.

## From source

Install [Vite+](https://viteplus.dev/guide/) for the `vp` command, then:

```bash
git clone https://github.com/aislopware/onicode.git
cd onicode
vp i
vp run dev
```

See [Development](./docs/operations/00_development.md) for the rest.

---

[Docs](./docs) · [Contributing](./CONTRIBUTING.md) · [Security](./.github/SECURITY.md) · [MIT license](./LICENSE)

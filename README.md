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

Onicode is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). We keep porting upstream commits one at a time.

## From source

Install [Vite+](https://viteplus.dev/guide/) for the `vp` command, then:

```bash
git clone https://github.com/aislopware/onicode.git
cd onicode
vp i
vp run dev:desktop
```

See [Development](./docs/operations/00_development.md) for the rest.

---

[Docs](./docs) · [Contributing](./CONTRIBUTING.md) · [Security](./.github/SECURITY.md) · [MIT license](./LICENSE)

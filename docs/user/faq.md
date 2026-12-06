# FAQ

## Is Onicode a harness?

No. A harness is what turns an LLM into an agent: it gives the model tools, a way to call them, runs them, and hands the results back. Claude Code is kind of a harness. It is an interface (the TUI, the Code tab in the desktop app) plus a harness underneath (the Anthropic Agent SDK). Codex is the same split: the app plus the Codex App Server. Onicode uses those harnesses. It is not a harness, and it does not work without one.

Chef = LLM. Kitchen = harness. Onicode = the restaurant that lets you bring whatever kitchen you want. Our MCP is a cookbook we hand the kitchen, but the chef won't open it unless you tell them to :)

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, or fx. [Provider setup](./install.md#providers)

## Why use Onicode instead of Claude Code or the Codex app?

We were inspired by the Codex desktop app, Conductor, Claude Desktop, and Cursor Glass, but none met our bar. What you get:

- Bring your own sub. Claude, Codex, and whatever else you already have installed.
- Best in class remote. Run `onicode up` on any box and drive it over your network or Tailscale.
- Best in class mobile app.
- Truly 100% open source. If we go the wrong direction, fork it.

Every harness feels nearly identical in here, so you can stop worrying about harnesses and focus on building :) [Install](./install.md)

## Can I use Onicode with my Claude Code subscription?

Yes.

## How much does Onicode cost?

Nothing. There's no way to pay us to use Onicode. You bring your own sub. It is free and open source (MIT). You still pay your provider like you already do. [Install](./install.md)

## Why is my Claude 5-hour limit draining so fast?

Onicode drives Claude through Anthropic's Agent SDK. Agent SDK usage can drain your 5-hour limit faster than using Claude Code directly. That is on Anthropic's side, and it does not affect weekly limits.

## How do I use Onicode remotely?

Your agents run wherever Onicode runs: your desktop, a server, a VPS. You connect to it from your other devices. Run `onicode up` on that machine to set up remote access. Pair the desktop or mobile app over your LAN or Tailscale. [Remote access](./remote-access.md)

## How do I use Onicode on my phone?

Install the iOS or Android app, then connect it to your computer with a pairing link over your network or Tailscale. The phone is a remote. Your computer does the work and needs to stay on. [Mobile setup](./install.md#mobile-app) · [Remote access](./remote-access.md)

## Will I get banned for using my subscription?

Onicode runs each provider's own CLI or SDK, signed in with your own account, the same way you would use it directly. Providers without their own integration use official ACP bindings. Each provider's terms still apply to your plan.

## Can I add a bunch of accounts for one provider?

Onicode is not the place to manage a pile of accounts. An auto-switcher would risk terms-of-service bans for its users.

A separate work account is fine. Setup for two: [Codex](./providers-codex.md#use-multiple-accounts) · [Claude](./providers-claude.md#separate-accounts-or-configurations). For a bigger pool, manage them outside Onicode with a self-hosted proxy like [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), at your own risk. After you set up a hub, Onicode can show its pooled limits under Usage. [Connect a hub](./usage.md#connect-a-cliproxyapi-hub)

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in Settings and give it its own keys and endpoint. Claude has a full OpenRouter recipe. Your subscription setup stays untouched. [OpenRouter](./providers-claude.md#openrouter) · [Provider instances](./install.md#providers)

## Does Onicode support local models?

No. Onicode is a serious developer tool. Locally runnable models are not capable of meaningful engineering work.

## Does my code go to Onicode servers?

No. There are no Onicode servers. Your code and prompts go from your machine to your provider (Anthropic, OpenAI, etc.), and your devices reach your machine over your own network or Tailscale. Apart from the error reports and anonymous usage counts below, Onicode sends no usage data anywhere.

Some release builds send error reports to their publisher: crashes, errors, a sample of performance traces, a replay of the screen around an error with all text, media and links masked, and a count of app sessions so crash rates can be measured. Reports leave out log details, URL queries and your home folder path, but an error message or a desktop crash dump can still hold a fragment of what the app was working on. With error reports on, a server also sends anonymous counts of how its agent features are used, such as how agents' scripts end and how long they take, how often approvals are answered, and how much text Onicode adds to a turn, so its publisher can see what works. These counts carry only fixed categories, such as the provider kind or an outcome, and never names, paths, text or ids. Turn them off for the desktop app and for each environment's server in **Settings → Diagnostics → Error reports**, or on mobile in **Settings → About → Diagnostics**, then restart. Builds from source send nothing.

## How do I report a bug?

In builds that send error reports, describe the problem and send it straight to the build's publisher. It goes with a short masked screen replay from before you opened the report, and recent errors. On desktop, choose **Help → Report a Bug…**, run **Report a bug** from the command palette, or use the button in **Settings → Diagnostics**. On mobile, shake the device, or tap **Report a bug** in **Settings → About → Diagnostics**, where you can also turn off shaking. Error screens have a **Report this bug** button that links the report to that error. On mobile the report carries a screenshot with text and images masked, which you can leave out. On desktop a screenshot goes only if you tick it, and it is not masked, so check it first. Bug reports need error reports on; with them off, use a GitHub issue instead.

## Worktrees are eating my disk. How do I clean them up?

Open **Settings → Worktrees → Cleanup** and turn on automatic worktree cleanup. You can also run it now from there. Worktrees add up fast. One user cleared 500 GB. [Storage cleanup](./project-settings.md#storage-cleanup)

## Is there voice input?

Yes. On iPhone and Android, dictation uses on-device speech by default, with the option to use a paired environment. On macOS 26 or later, desktop users can choose Apple Speech directly under **On this Mac** or choose an environment. On other desktops, choose an environment. The transcript goes into your draft for review. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three. Desktop app, CLI, the works. One catch: there is no `onicode` binary for Intel Macs, so use the desktop app there. Windows folks can also run agents inside WSL. [Install](./install.md)

## Why is my provider not showing up?

Almost always, the CLI is not installed or not on the `PATH` of the machine that runs the server. (Not your phone. The computer.) Log in on that machine first, like `codex login` or `claude auth login`. Still missing? Point **Binary path** at it in provider settings. Version managers love to cause this one. [Provider setup](./install.md#providers)

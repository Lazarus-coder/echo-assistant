<div align="center">

# Echo

**A personal agent that runs on your Mac.**

[Run from source](#run-from-source) · [1.0.0 release notes](docs/release-notes-1.0.0.md) · [Permissions](docs/permissions.md) · [简体中文](README.zh-CN.md)

</div>

Echo remembers what you're working on, watches for changes you care about, and can prepare a draft or checklist before you ask. You choose the model, what Echo can read, and when it can interrupt.

Suppose Echo remembers you need to check Friday's lunch options. As you return to the workshop plans, Echo can draft the question for the organizers. A small dot appears in the Mac menu bar. Choose **Prepared for you** or open **Catch up** to review, copy, or dismiss it. Nothing is sent.

<p align="center">
  <img src="docs/assets/catch-up.png" width="480" alt="Catch up showing a draft asking the workshop team about vegetarian lunches, with Copy and Dismiss controls" />
  <br />
  <sub>Current source build · Fictional project · Draft generated on a Mac</sub>
</p>

## Choose a version

| Version | What you get |
|---|---|
| **[1.0.0 source](#run-from-source)** | Prepare ahead, Catch up, app-specific reminders, topic watches, and local Ollama setup. The features below describe this version. |
| **[Older Mac installer · alpha.10](https://github.com/Lazarus-coder/echo-assistant/releases/download/v0.1.0-alpha.10/Echo-0.1.0-alpha.10-macos.dmg)** | An earlier prerelease with chat, memory, goals, and workspace tools. Look for **Proactive assistance** instead of **Goals**. Prepare ahead requires the source build. Open the DMG and run **Install Echo.command**. [Installation guide](docs/getting-started.md) · [Release notes](docs/release-notes-0.1.0-alpha.10.md) |

Both versions support macOS 13 or newer on Apple silicon and Intel. Install **Node.js 22.13 or newer** first. [Back up your profile](docs/getting-started.md#upgrade-or-remove) before upgrading.

Run 1.0.0 from source or [build a local DMG and ZIP](docs/development.md#packaging). The local builds have ad-hoc signatures. Public Mac distribution is pending Developer ID signing and Apple notarization.

## Run from source

```bash
git clone https://github.com/Lazarus-coder/echo-assistant.git
cd echo-assistant
npm ci --omit=dev --ignore-scripts
ECHO_BIND=local npm start
```

Open [Echo on this Mac](http://127.0.0.1:8787). For chat, enter a compatible provider's endpoint, API key, and model, or start Ollama with a downloaded model and choose **Ollama (local) → Check connection**. You can switch between English and Simplified Chinese in **Settings → Language**.

For GPT-6.3 Astra, select OpenAI and enter `gpt-6.3-astra`. Echo uses the Responses API with `store: false`. Thinking switches reasoning effort from low to high. Output limits include reasoning tokens. Choose a separate background model if you want to keep memory and preparation costs down.

For the **Mac menu bar**, install Xcode Command Line Tools and run the following in a second terminal from the same checkout. Leave the server running.

```bash
npm run menubar:build
./build/EchoBar
```

For startup at login, see [source installation](docs/development.md#requirements-and-source-setup). The source installer shares service names with the packaged app and can replace an existing installation.

## Let Echo prepare for you

On the host Mac, open **Settings → Reminders** and turn on [**Prepare ahead**](docs/permissions.md#prepare-ahead). Keep proactive reminders, long-term memory, and **Include memory in model prompts** enabled.

- **No note required.** Echo looks for an unfinished project in memory, then checks for supporting activity. Mentioning the project on two different days can be enough. If you enable screen awareness, two distinct recent activity summaries can also qualify without a chat.
- **One result at a time.** Echo checks quiet hours, focus, and recent activity. It can skip uncertain tasks. It makes at most three preparation attempts in 24 hours and keeps a result for up to a day.
- **You review the result.** The model gets one project memory and available style preferences. Matching happens locally. This request excludes the supporting chats and screen history. With no provider configured, preparation can use Apple Intelligence on a supported Apple silicon Mac running macOS 26 or newer with the helper built above.

## Other ways to use Echo

| What you need | Where to start |
|---|---|
| Follow through on a deadline | In **Goals**, add a goal, choose a due date, and specify what to prepare. Review the draft and answer any open questions there. |
| Watch for a change | In **Goals → Watch a topic**, try “Design Week registration” with “Only tell me about weekend spots under $40.” With web search and [background research](docs/permissions.md#8-background-research) enabled, Echo checks public sources and can bring back a finding with links. |
| Remember something when you return to an app | Press **⌥⌘E** for [Quick Note](docs/permissions.md#quick-note-in-source-builds), choose **Remind me in…**, and pick a running app. Optionally select **Prepare for me** for a one-time draft or checklist. Echo shows it when you return. It never writes into the other app. |
| Pick up where you left off | Open **Catch up** for approaching deadlines, drafts, and questions. Use **Goals → Reminder preview** to see what might surface next or mute a topic. Rate usefulness and timing separately. |
| Work on local files | Choose a folder in **Workspace**. Start with **Read-only plan** to inspect code. Switch to **Work** and grant editing or Shell access as needed. Review proposed commands before they run. |

## What stays on your Mac

Your conversations, memory, notes, and goals are stored locally. Review or remove remembered facts in **Memory**. Background checks run while Echo is running and your Mac is awake.

Echo listens on this Mac by default. To use it on a trusted LAN, [set a password, require login and enable LAN access](docs/permissions.md#5-network-exposure) on the host Mac, then restart Echo.

A remote model provider receives the context used for each request and may charge for it. Search terms go to your search provider. Screen awareness starts off, and choosing the Deep memory profile enables it. Screen analysis can send extracted text or screenshots to your model. Echo has no automatic inbox, calendar, or browser-history import.

Workspace access and background research are separate permissions. Research can read approved sources but cannot edit files or run commands. Shell and MCP calls require approval. Shell commands run with your account's privileges. [Review permissions](docs/permissions.md)

[Setup and removal](docs/getting-started.md) · [Development and tests](docs/development.md) · [Memory benchmark](benchmarks/README.md) · [Design research](docs/landscape.md) · [Product site](site/) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Lazarus-coder/echo-assistant/issues)

There is currently no license file in this repository. Contact the maintainers about reuse.

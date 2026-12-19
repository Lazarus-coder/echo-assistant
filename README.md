<div align="center">

# Echo

### Keep the thread. Move things forward.

A personal agent that runs on your Mac.<br />
Give Echo a goal and it can prepare a draft, follow up on changes, or help you edit a project.

**macOS · Bring your own model · Alpha**

[Download alpha.10 for macOS](https://github.com/Lazarus-coder/echo-assistant/releases/download/v0.1.0-alpha.10/Echo-0.1.0-alpha.10-macos.dmg) · [Explore Echo](site/en.html) · [中文](README.zh-CN.md)

</div>

![Echo product page with an illustrative goal research workflow](site/assets/preview-en.png)

---

Echo runs on your Mac and keeps your conversations, personal context and ongoing goals there. Choose a compatible provider or use the source build with a downloaded [Ollama model](docs/getting-started.md#using-the-source-build) without an API key.

**Choose your language.** In alpha.10, choose English or Simplified Chinese during sign-in or setup, or change it later under **Settings → Language**. Echo uses that language for the interface, system instructions and new reminders. Your original chat history stays readable as written. [Alpha.10 notes](docs/release-notes-0.1.0-alpha.10.md)

The alpha.10 installer supports creating goals in chat, previewing reminders, planning in a workspace and reviewing commands. [Run from source](docs/development.md#requirements-and-source-setup)

## Made for work that continues

| When you want to… | Echo helps you… |
|---|---|
| **Have a draft waiting without leaving a note** | In a source build, enable [**Prepare ahead**](docs/permissions.md#prepare-ahead). If Echo remembers you need to confirm workshop catering and sees you working on it again, a message can be waiting in **Catch up**. Review, copy or dismiss it. |
| **Hear when something changes** | In a source build, open **Goals → Watch a topic**. Search for “Design Week workshop registration” and add “Only flag weekend spots under $40. Tell me how to book.” Echo checks public sources while your Mac is awake and prepares a [sourced update](docs/permissions.md#8-background-research) when it finds a match. |
| **Save a thought in any app** | In a source build, press **⌥⌘E** with Echo’s menu bar app running. Type a note and press **⌘Return**. Open **+ → Notes on this Mac** to add one to a chat draft. Saving works without a model. |
| **Have a draft waiting in Mail** | Write “Ask Maya if Friday’s review can move to Monday morning.” In Quick Note choose **Mail** and turn on **Prepare for me**. Echo uses [one model request](docs/permissions.md#prepare-for-me) to prepare a draft. Review and copy it when you return. Nothing is sent to Maya. |
| **Remember at the right moment** | In Quick Note, write “Check the renewal price before paying.” Choose **Remind me in… → Safari** and save. Next time you switch to Safari and stay there, Echo offers to [show the note](docs/permissions.md#quick-note-in-source-builds). **Done** ends the reminder and keeps the note. |
| **Work through a question** | Discuss ideas, refine a prompt, search for sources, and revisit a conversation. Image input and generation are available when supported by your selected models. |
| **Prepare for a goal** | Ask Echo to track a goal with a due date. It prepares a draft in the background. Ask “show me the draft” to read the current result and its sources in chat, even with proactive messages off. Or define it in **Proactive assistance** and choose each goal's sources. With research enabled, it uses public sources, attached documents, and selected folders, and follows relevant dates or source changes. |
| **Work on a project** | Connect a local workspace to read files and, with the relevant permissions enabled, edit them or run commands. Follow the current step and outcome, then return to saved steps and outputs. |

### Work on a repository

On your Mac, open **Workspace**, choose the project folder and enable workspace access. In the chat composer choose **Read-only plan** and ask “Find where the CSV is exported and show me what needs to change to add a date column.” Echo can search source text and read the matching lines. For an implementation, switch the same conversation to **Work**, enable editing and Shell as needed, and ask it to make the change and run the relevant tests. Review each proposed command. Under the reply, **View steps and results** shows changed files, snapshots and command exit codes in execution order. [Workspace permissions](docs/permissions.md#7-workspace-tools-and-mcp)

## Context that stays useful

**In the source build.** Start with a message or choose an editable suggestion. The **+** beside the message opens image and writing tools. The sliders in the top right open **Chat options** for model, search and thinking. Expand **Reply details** for tool history and usage. The **Goals** tab contains the follow-ups and reminders called **Proactive assistance** in alpha.10.

**Catch up from any chat (source build).** Open **Catch up** in the chat header to see approaching and overdue dates, drafts, unanswered questions and failed preparations. Select an item to open the goal or answer its question. Recent messages from Echo and newly saved facts cover the last 24 hours. This view works with reminders off. Opening it reads local records without calling a model or changing delivery status.

**Memory you can manage.** On a reply that recalled personal facts, open its memory details to see which facts Echo retrieved for that turn. You can inspect, protect, revive, or remove facts in the memory panel.

**When a draft needs your input.** Open the draft in **Proactive assistance**, answer its question, and submit. Echo saves your answer with the question and queues another draft for the same goal. You can come back later with proactive messages off.

**Follow-up on your terms.** Background research starts off. Turn it on in **Proactive assistance**, then choose each goal's sources. Research and notifications have separate controls, with quiet hours and delivery limits. A message Echo sends on its own can carry a **Start follow-up** button, so a lead it noticed becomes a goal with one click — nothing is created until you click. Return to chat after six hours away to see a brief of recorded activity and open any current draft directly. You can review a result, correct it, pause a goal, or mark it complete.

**Teach Echo what to bring up, and when.** Quiet, Balanced and Engaged set starting values for spacing, waiting for a usual chat window, and the minimum content score. Each personal profile adapts from actual chats and explicit feedback. **Useful / Not useful** rates the content. **Good timing / Bad timing** rates its timing. Before any wording request, a local engine picks one eligible topic and its evidence. You can inspect the reasons on the message and the starting and effective parameters in **Proactive assistance → Interruption timing and feedback**.

**Preview what Echo would send.** Open **Proactive assistance → Preview candidates** to see up to three candidates, their ranking, and anything delaying them. Mute a topic there or on a delivered suggestion. Other topics can still surface, and a draft you explicitly requested retains its priority. Companion mini-chat offers the same control for a particular kind of screen cue. Previewing uses no model calls.

**Optional screen context.** Screen awareness and companion mode start off. If you enable them and grant macOS Screen Recording permission, Echo can use recent screen context and offer brief suggestions. Selecting the deep memory profile also enables screen awareness. Capture can be paused from the menu bar.

## Know what you are sharing

| Control | What it means |
|---|---|
| **Your model connection** | Conversations and any memory, document extracts, images, or tool results used for a response are sent to the endpoint you configure. Model capabilities, data handling, and charges depend on that provider. |
| **Your records** | Conversations, memory, goals, and execution records are stored on your Mac. Export and deletion controls are available. Local storage does not make model requests offline or retract data already sent to a provider. |
| **Your research scope** | Background research uses read-only tools and the sources you allow. Search queries go to the configured search provider. It cannot run Shell commands, call MCP tools, edit files, or contact other people. |
| **Your workspace permissions** | Workspace tools start off; reading, editing, and Shell have separate controls. Shell and MCP calls require approval. Shell runs with your account's privileges; it is not an operating-system sandbox. |

Screen capture uses on-device OCR by default; extracted text can be sent to your model. Image mode can send screenshots. Local workspace execution and approvals are available only on the host Mac.

New alpha.10 profiles listen on this Mac by default. Upgrades retain your configured network settings. If you installed alpha.6, check your listener and password settings, since that release enabled LAN access by default. [Network controls](docs/permissions.md#5-network-exposure)

## Start with Echo

1. **Download for macOS.** The installer works on Apple Silicon and Intel Macs running macOS 13 or newer. Install Node.js 22.13 or newer first. The release page includes the DMG, ZIP and SHA-256 checksums. [Get v0.1.0-alpha.10](https://github.com/Lazarus-coder/echo-assistant/releases/tag/v0.1.0-alpha.10)
2. **Connect your model.** Run **Install Echo.command**, then use the setup wizard to enter a compatible endpoint, API key, and model. The installer adds a menu-bar app and a service that starts at login.
3. **Choose what to enable.** Start a conversation, select a memory level, and enable background research, screen context, or workspace access when useful.

Model and search usage may incur charges from your chosen providers. Read the [getting-started guide](docs/getting-started.md) for installation, access controls, and removal; see the [developer guide](docs/development.md) for source setup.

## An early product, with clear limits

Echo is in **alpha**. Interfaces and data formats may change; back up your data before upgrading. Research results need your review, and checks run only while your Mac is awake and Echo is running. There is no automatic browser, email, or calendar ingestion. Scanned PDFs without extractable text are reported as unreadable.

This repository describes the current source. Published packages may lag behind it; check the notes for the version you download.

## Learn more

- [Product site files](site/) · [English page](site/en.html) · [Preview locally](docs/development.md#preview-the-product-site)
- [Getting started](docs/getting-started.md) · [Permissions and data](docs/permissions.md)
- [Development, tests, and source installation](docs/development.md)
- [Open-source personal agents, interruption timing and what Echo adopted](docs/landscape.md)
- [Current release notes](docs/release-notes-0.1.0-alpha.10.md) · [Report an issue](https://github.com/Lazarus-coder/echo-assistant/issues)

No license file is currently included in this repository. Contact the maintainers about reuse.

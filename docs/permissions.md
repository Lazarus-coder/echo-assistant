# Permissions & residency (macOS)

This guide covers the [1.0.0 source and local Mac candidate](release-notes-1.0.0.md). The published alpha.10 installer has different controls. [Getting started](getting-started.md) · [Simplified Chinese edition](zh-CN/permissions.md)

## 1. Model API (BYOK) — no special permission

Echo supports the [local Ollama preset](getting-started.md#using-the-source-build) without a key. The steps below cover providers that require credentials.

Choose your own OpenAI-compatible endpoint. Echo does not bundle a provider or key.

1. **First-run wizard.** On the host Mac, choose an endpoint, enter its key and select your models. Review memory, search and permissions. Echo saves keys in `data/echo.env` (mode `600`). Keep this file out of version control.
2. **Source installer.** `./install.sh` asks for a base URL (with common presets) and reads `OPENAI_BASE_URL` / `OPENAI_API_KEY` from your login shell if present.
3. **Manual setup.** Put `OPENAI_API_KEY=…` and `OPENAI_BASE_URL=…` into `data/echo.env`, or export them in the environment that launches the service.

A profile that names a custom key variable uses that variable exclusively. The wizard accepts a manual model ID when the endpoint cannot list models. Background work uses the configured utility model or the selected default.

| Capability | Needs |
|---|---|
| text / reasoning / streaming / tool calls | the basic `/chat/completions` API |
| vision (image input) | a vision-capable model id |
| image generation (`image_gen`) | a model id that generates images; leave it empty to disable the tool |
| hosted search (`gateway` provider) | an endpoint that implements the Responses API with `web_search` (for example, Alibaba Cloud Model Studio) |

### Prepare ahead

Open **Settings → Reminders → Prepare ahead** on the host Mac. The switch starts off. Keep proactive reminders enabled. Under **Settings → Memory**, turn on **Enable long-term memory** and **Include memory in model prompts**. Echo checks for unfinished work in the background. You can leave Quick Note and Goals untouched.

For example, Echo remembers you need to confirm vegetarian lunches for Friday’s workshop. Two different summaries of your work on the workshop, two to thirty minutes apart, can be enough for Echo to draft the question for the organizers. This path uses existing screen awareness only if you enabled it. A matching recent user message and fresh activity can also qualify. With the screen off, Echo can use matching user messages on two different days. Other conversations beyond the main one require the existing chat discovery permission.

Echo matches these signals locally. The preparation request includes one project memory and, when available, your tone and support preferences. It excludes the matching conversation and screen history. Separate features such as screen analysis still follow their own model settings. Echo uses the configured utility or default model, which may be remote. With neither an endpoint nor a model set, Echo can use Apple’s on-device model under the [same requirements as Quick Note](#prepare-for-me). Changing the model or endpoint requires enabling the feature for that destination. Already submitted requests cannot be recalled.

Check the status under **Prepare ahead**. Waiting means Echo is looking for enough evidence. Apple Intelligence availability is checked when a preparation actually runs. Missing provider settings or an unavailable device model leave the daily allowance intact. An unsuccessful model request counts as an attempt. Ordinary reminders remain eligible.

When a draft or checklist is ready, choose **Prepared for you** in the Mac menu or **Catch up** in Echo. Expand the item to review it. **Copy** puts the text on your clipboard. **Dismiss** removes it. Echo never sends the message, books anything or runs a tool for this feature.

Echo checks quiet hours, focus and recent activity before preparing anything. It makes at most three attempts per rolling day and holds one result on the host for up to 24 hours. A result can disappear sooner if the supporting evidence expires or the project changes. A successful match has a seven-day cooldown. Turning the feature off clears the draft. A memory wipe also clears its permission and attempt history. Inferred results stay out of chat, saved notes and exported backups.

### Quick Note in source builds

Press **⌥⌘E** or choose **Quick Note** in the menu bar. If another app owns the shortcut, use the menu. **⌘Return** saves to the running Echo service on this Mac. **Escape** hides the window and keeps unsaved text until EchoBar quits. Echo registers only this shortcut. It does not monitor other keystrokes or read the clipboard in the background.

Choose **Notes on this Mac** from the menu bar or the **+** menu in Echo to save, review or delete notes. A profile holds 100 notes of up to 4,000 UTF-16 units each. The notes API and backups containing notes require a local connection on the host Mac. Notes are plain text in the owner-only profile state file. Ordinary notes and reminders make no model calls. Memory and background research do not read this list. **Add to draft** copies the text into the browser’s normal chat draft. Sending or refining that draft shares it with your selected model. Deleting a note leaves independent copies in drafts, chats and backups. A full reset on the host clears notes. A memory-only reset keeps them.

**Remind me in…** (⌘R) lets you pick a running Mac app before saving. Regular notes have no reminder. With EchoBar and the local service running, switch to the chosen app and stay for about a second and a half. If you are already there, leave and return. Echo shows a small banner without taking keyboard focus. The note stays hidden until you choose **Show note**. Switching apps or waiting two minutes hides the text.

Choose **Next time** to leave the reminder for another visit. If several notes are waiting, **Skip for now** moves past the open note and keeps its reminder. **Done** or **Stop reminder** in **Notes on this Mac** ends the reminder and keeps the note. Reminders survive a restart. Quiet hours, paused suggestions, an active reply, and recent meeting or deep-focus signals from enabled screen awareness defer the banner until another visit.

App matching stores the chosen app’s name and bundle ID with the note. EchoBar matches macOS app switches locally without keeping a history or reading window titles. These reminders work with proactive messages and Screen Recording off. EchoBar skips screen and companion captures while the native note editor or reminder is visible and discards overlapping captures. The browser view is an ordinary web page. If screen capture is enabled, pause it before viewing sensitive notes.

#### Prepare for me

After choosing an app, select **Prepare for me** (⇧⌘P) and **Save & prepare**. Echo saves immediately and asks a model once for a short draft, a checklist, or a question about a missing detail. On your next visit, choose **Show note**. Read the result alongside the original. Check details and decisions before copying. Echo cannot see the target app’s contents, send a message or perform an action through this feature.

The request includes the note and app name. If you enabled memory injection and personalization, it can include the tone and support options you chose. It excludes other notes, chat history, saved facts, names from your profile, and screen contents. The configured utility model (or default model) may run remotely. With neither a model nor an endpoint set, Echo tries Apple’s on-device model on a supported Apple silicon Mac with macOS 26 or later and Apple Intelligence available. Echo must include the helper built with the Foundation Models framework. Intel Macs can use a configured provider. The Apple helper supports preparation only. Chat still requires a model endpoint. A failed request never switches providers.

Completed results stay with the note, including in local backups. **Done** and **Stop reminder** cancel unfinished work and preserve completed results. Stopping cannot recall input already sent to a provider. Deleting a note deletes its result. If the model is unavailable, times out, or Echo restarts during preparation, your original reminder still works. Open **Notes on this Mac** to review the result later. **Add to draft** uses only the original note.

## 2. Screen Recording — only if you enable screen awareness

Screen awareness is **off by default**; the `light`/`standard` memory profiles keep it off, and only the `deep` profile turns it on.

What actually happens when it is on:

- the menu-bar app (`EchoBar`) captures the screen on an interval;
- **OCR runs on-device** using Apple Vision. In the default OCR mode the endpoint receives text. If you explicitly select image mode, screen awareness can send the screenshot to a vision model;
- the menu-bar app uses a unique temporary image inside the selected profile's private spool. It removes the image after processing. Maintenance can remove stale capture files left by an interruption.
- capture is skipped while the screen is locked or the keyboard/mouse has been idle;
- every capture path still has the same block-list you configure in *Settings → Screen and companion → Screen awareness* (default: empty — your machine, your rules).

How to grant it:

1. In the Echo menu, choose **Grant Screen Recording permission for screen awareness**. Look under **Activity and service** when both screen awareness and companion mode are off.
2. In **System Settings → Privacy & Security → Screen Recording**, enable `EchoBar`.
3. If macOS asks you to restart, run `./bin/echo down && ./bin/echo up` to relaunch the service and menu-bar app.
4. Open **Settings → Connections and permissions → Test Screen Recording permission** to verify access.

Without the grant, Echo skips captures. Chat and app reminders still work.

## 2b. Companion mode — same grant, higher frequency

Companion mode (off by default, enabled from the menu bar or *Settings → Screen and companion → Companion mode*) reuses the same Screen Recording grant but captures far more often (default every 20 s instead of every 5 minutes). Everything above still applies: on-device OCR, text only, screenshots deleted after analysis, block-list respected, and nothing is sent to the model when the screen hasn't changed. It can be paused instantly from the menu bar, and it silences itself after three dismissals in a row.

**If you still use alpha.6.** Companion OCR in that package can send text from an excluded window to your model. Keep companion mode off in alpha.6 if you rely on exclusions. Alpha.10 applies the same app, title and text filters to companion OCR and ordinary screen awareness.

## 2c. Why macOS sometimes asks again (and how to stop it)

macOS ties Screen Recording permission to the app’s identity. A local package normally uses an ad-hoc signature. This cannot identify a publisher or establish notarization. Verify the origin of any package you install.

The package installs `Echo.app` at `~/Library/Application Support/Echo/Echo.app` with bundle ID `com.echoassistant.menubar`. The source installer reuses an existing app in its own installation directory. Moving, updating or rebuilding the app may require granting permission again.

Echo skips captures until you grant access. The main menu offers a permission action when needed. Running **Test Screen Recording permission** also attempts a temporary capture.

## 3. Notifications — optional

Proactive messages announce themselves through `osascript`. If a banner is missing, check the notification settings for the sending app in **System Settings → Notifications**, or just rely on the unread dot in the menu bar.

### How timing is personalized

For optional reminders, rating the same three-hour window as good on two different days makes it a preferred time for that kind of reminder. Echo can wait for it within the preset's normal wait. The scheduler skips windows you rated poorly on two different days and keeps quiet hours in force. A welcome evening reminder doesn't lower the threshold at an unrated hour.

The timing policy belongs to the Mac's Echo data profile. Anyone chatting through a shared installation contributes to that same profile. While proactive messages or companion bubbles are enabled, Echo records which three-hour local time bands contained a user chat, at most once per band and date. The timing sample contains no chat text. The policy considers the last 14 local dates in the current time zone. **Clear all memory** clears the learned timing history.

The presets are starting parameters. Quiet starts with a 120-minute interval for optional suggestions, a six-hour wait for an established chat window, and a 0.70 content threshold. Balanced starts at 0 minutes, three hours and 0.62. Engaged starts at 0 minutes, 0 hours and 0.52. A zero here leaves the configured minimum gaps in force. The local policy adjusts these values using recent timing votes and regularity across distinct chat dates. Open **Goals → Interruption timing and feedback** to compare the preset with today's effective values. User-requested drafts take priority. Quiet hours, active chats, fresh meeting or deep-focus signals, pauses and delivery limits still apply.

Rate a reminder's content with **Useful** or **Not useful**, and its timing with **Good timing** or **Bad timing**. Marking the timing wrong starts a 30-minute pause. Timing votes apply to the kind of interruption and its original delivery time. Usefulness votes affect the ranking of topics and types of help. You can correct a vote on its original message.

When a suggestion is eligible, the local engine selects its topic and evidence. The wording request contains that selection and the communication preferences enabled for background use. Companion bubbles use one selected OCR excerpt. Proactive chat can use a recent activity summary from screen awareness when that feature is enabled. A saved preparation can be delivered directly. The decision uses no model calls when all candidates are held. The score expresses priority on a 0–1 scale.

In **Goals → Reminder preview → Preview candidates**, Echo shows up to three candidates using the same local ranking and timing checks as delivery. Viewing the preview makes no model request, consumes no notification budget and records no vote. A chat topic mute matches the normalized title, including across new source IDs. A companion mute matches a cue family, such as failed tests. You can undo either in the preview or on the original message. User-requested preparations retain their usual timing rules. Personal topic names come from currently available sources. An unavailable topic can still be unmuted by its saved entry and date.

## 4. Residency — `./install.sh`

Echo is designed to stay running. `./install.sh` registers two launchd agents:

| Label | What | Notes |
|---|---|---|
| `com.echo.chat` | the Node service (`server.mjs`) | starts at login, restarted on crash, logs to `data/logs/echo.out.log` |
| `com.echo.menubar` | the menu-bar icon (`build/EchoBar`) | Runs in an `Aqua` session and builds from the Swift sources in `menubar/` when `swiftc` is available |

Useful commands:

```bash
./bin/echo status           # process / health / LAN URL / memory & proactivity summary
./bin/echo logs             # follow logs
./bin/echo down             # stop both services
./bin/echo up               # start both services
xcode-select --install      # only if you want the menu-bar app and lack swiftc
```

Open **Settings → Connections and permissions** on the host Mac to check model configuration, startup at login, `swiftc`, password protection and the data folder. Use `./bin/echo status` to check the listener.

## 5. Network exposure

Echo listens on `127.0.0.1:8787` by default. To use a phone on a trusted LAN, work on the Mac running Echo.

1. Set a password and turn on **Settings → Privacy and data → Require a password**. From the installation directory, the equivalent commands are `./bin/echo passwd` and `./bin/echo auth on`.
2. Set `"bind": "all"` in `config.json`. An explicit `ECHO_BIND` overrides the saved bind mode. Restart with `./bin/echo restart` and verify the listener with `./bin/echo status`.
3. At startup, 1.0.0 requires both a saved password and `"requirePassword": true` to listen on all interfaces. Otherwise it stays on loopback, even when an older profile requests LAN access. To disable password protection, return to local binding and restart first.

LAN clients share this profile. Use a trusted network because the built-in HTTP connection is unencrypted. Onboarding, password and service settings, screen controls, companion capture and data wipes require a browser on the host Mac. LAN users can change the interface language and theme. Notes, Prepare ahead and workspace tools also stay on the host.

### How topics are ranked

Echo compares each optional topic with up to 12 recent user messages from the last 80 turns of Main chat, using the first 500 characters of each message from the past 14 days. With chat discovery enabled, it can also compare the most recently used chat within the past seven days, from activation onward. Each match must come from a single message. A second day of interest adds weight. Repetition in one sitting counts once.

Active project memories can surface when memory and recall are enabled. Reference memories also need a matching user message. A fresh, permitted screen summary can reinforce a match. Recent usefulness votes count more than older ones. Silence and **Mark reviewed** have no effect on usefulness. The local comparison keeps no extra transcript or activity log. Only the selected evidence and enabled communication preferences go into the wording request. Background research has its own [permissions](#8-background-research).

**Changing a memory.** Goals use the memory permission you give each goal, independently of ordinary chat recall. New drafts record a local identifier and content fingerprint for each memory used in preparation, including uncited inputs. If a memory changes, fades or is forgotten, Echo withholds dependent drafts from delivery, Catch up and subsequent model reads. For older drafts, Echo can check only the memory citations they saved. Previously saved chat and goal history remain accessible.

## 6. Files on disk

The default profile stores credentials in `data/echo.env` (mode `600`), plus conversations, memories, uploads, metrics, logs and run records under `data/`. Settings live in `config.json`. Keep both together in a private [upgrade backup](getting-started.md#upgrade-or-remove). A JSON export omits some local files.

On the host Mac, open **Settings → Privacy and data → Privacy controls**. **Clear all memory** also removes preferences, goals, preparations, research documents and run records. It keeps chats and Quick Notes. **Also clear chats and local notes** removes those too. Neither choice recalls provider requests or deletes your separate backups.

**Memory → Interaction preferences** stores response preferences and manually entered person notes in `data/state.json`. The same login and write-request protections apply. With personalization and memory injection enabled, response preferences and up to three people matched to the current conversation are sent to the chosen model endpoint. A short follow-up may use the immediately preceding user message to resolve the person. Proactive and companion calls receive only the response preferences from this section. Saving them creates no additional notifications or model calls.

Disable personalization, turn off memory injection, or delete a person to stop including the affected saved context in subsequent requests. This does not retract prior provider requests or erase conversation history. JSON backups include these records, and **Clear all memory** removes them. No separate mood scores or emotional profiles are stored. Emotional restraint and source attribution are model instructions, not a guarantee about every generated response.

## 7. Workspace tools and MCP

Workspace tools start disabled. On the host Mac, open **Workspace**, select an existing directory, and enable reading, editing, and Shell separately. File tools stay inside this directory, reject symlinks and Echo private data, and check the current file hash before replacement. Enabling editing authorizes direct edits; before/after snapshots are saved for review.

**Conversation mode.** On the host Mac, choose **Read-only plan** to review a project before making changes. The server limits the assistant to read tools in that conversation, even if the project permits editing. It can search source text, read files and review existing results. Choosing **Work** restores the tools enabled for this workspace. Existing conversations start in that mode. The mode controls tools for the interactive turn. Echo still saves the chat and applies the profile’s memory and background settings.

**Tool discovery.** In a local Work chat, Echo searches large MCP catalogs on your Mac. With more than 16 tools or 16,000 serialized characters, the model first gets server names and a search tool. A search uses a tool round and replaces the selection with up to five matching definitions. Smaller catalogs and one-round configurations send the definitions directly. The model sees the selected schemas and descriptions. Discovery uses the cached catalog and grants no permission to run an external tool.

Every Shell and MCP tool call requires approval of its exact inputs. Shell runs with your operating-system account privileges: **this is not an OS sandbox**, and a working directory is not a file or network access boundary. MCP servers also run with their own configured privileges; connecting a stdio server launches its configured program. Only configure trusted servers. The official MCP SDK handles protocol negotiation, transport, and cancellation. Required subprocess credentials must be explicitly supplied in the server's `env`; Echo's provider keys are not automatically inherited.

Stop terminates the local Shell process group and requests cancellation from MCP. It cannot undo completed actions or guarantee that a remote MCP server stops its work. Approval expires after five minutes, denial ends the turn, and interrupted runs are never replayed on restart. Disabling capabilities cancels active runs.

Configuration, local execution, approvals, and output downloads are restricted to loopback connections; phone and LAN clients cannot use workspace or MCP tools. Run records, command logs, and edit snapshots are stored under `data/runs/` and may contain project data. **Clear all memory** removes them. Back up this directory separately from conversation JSON exports. File contents and tool results used by the model are sent to your chosen model endpoint. Goal preparation remains read-only and receives no unattended command authority.

## 8. Background research

**Watching a topic.** In **Goals → Watch a topic**, enter public search terms and optionally explain what would make a change worth reporting. Echo sends the terms to your configured search services, which can include fallback providers. The model receives the terms, your instructions, page excerpts and any previous finding for comparison. Starting research here resumes other research goals and leaves chat discovery off. Starting a watch while research is already on keeps your existing settings.

While Echo is running on an awake Mac, each watch runs at most one search per 24 hours for the current terms. It considers five results, tries up to three new pages and can revisit known pages hourly. A new link alone need not trigger a reminder. The model judges relevance and can make mistakes. Echo limits preparation to two runs per goal and five total per 24 hours. Quiet hours still apply to reminders. **Mark reviewed** clears one pending reminder without rating it. You can still answer an open question. **Pause** stops checks for that topic.

Background research starts disabled. On the host Mac, expand **Background research off** in **Goals** to enable it. The separate “discover from new chats” setting allows bounded analysis of messages written after activation; it does not turn off or on ordinary memory. It may send those messages and the current case to the configured model endpoint, and public search queries to the configured search provider. It creates no mood or relationship profiles.

Each goal has its own research scope: public URLs, up to five explicitly uploaded PDF/text documents, and up to three selected folders relative to the enabled workspace. Folder reads retain workspace path/symlink/private-data protections. Background tools cannot execute Shell, call MCP, edit files, submit forms, or send messages to other people. Uploaded document extraction is local; selected extracts are sent to the model when used. Documents persist in `data/research/documents/`, are included in JSON backups, and are removed by “forget everything.” Research run outputs live in `data/runs/`.

User-confirmed official domains establish which sources may support a verified deadline claim; a search result does not certify itself as official. Unknown or conflicting dates remain visible as candidates. Research and notification permissions are independent: quiet hours and delivery budgets still apply. Disable research to cancel its active work. A memory-only reset also advances the discovery start time, so retained old chats are not immediately re-imported. The Mac must be awake with Echo running for checks to execute.

# Getting started

[Simplified Chinese](zh-CN/getting-started.md) · [Product overview](../README.md) · [1.0.0 release notes](release-notes-1.0.0.md)

## Before you install

This guide covers the **1.0.0 source and locally built Mac candidate**. The public installer is still [alpha.10 (DMG, ZIP and checksums)](https://github.com/Lazarus-coder/echo-assistant/releases/tag/v0.1.0-alpha.10). Its menus and features differ. If you already use Echo, [make a backup first](#upgrade-or-remove).

Use macOS 13 or later on Apple silicon or Intel. Install **Node.js 22.13 or later** separately. The Mac package includes the app’s runtime dependencies. For chat, choose an OpenAI-compatible provider or a downloaded Ollama model. Apple’s built-in model supports optional preparation only.

## Install and connect

1. For a local Mac package, open the DMG or extract the ZIP and run **Install Echo.command** with the other files beside it. You can skip entering credentials until setup. The installer places Echo under `~/Library/Application Support/Echo` and registers the service and menu bar app to start at login. For a checkout, follow [Using the source build](#using-the-source-build).
2. Open chat on the Mac running Echo. Choose your language and model provider. Enter a key if required. **Check connection** requests the model list. You can also enter a known model ID without making that request. Under **Background and image models**, choose a utility model for memory and research or leave it blank to use the default. Images require a suitable model.
3. Choose a memory profile and review search and permissions. **Deep** enables screen awareness and needs macOS Screen Recording permission. Workspace tools, background research and companion mode have separate controls. Change the interface language later in **Settings → Language**.

A default local build uses an ad-hoc signature. It does not identify the publisher or establish Apple notarization. Verify the package’s origin before opening it. If macOS blocks an unverified copy, obtain a trusted build.

### Using the source build

From the checkout, run `./install.sh` for login services. Building the menu bar app requires Apple’s command line tools. For a foreground instance and dependency setup, see the [developer guide](development.md). The source build normally keeps its profile in the checkout.

**Use a model on this Mac.** Start [Ollama](https://docs.ollama.com/api/openai-compatibility) with a downloaded model. Choose **Ollama (local)** in setup, select **Check connection**, then choose that model. At exactly `http://127.0.0.1:11434/v1`, Echo sends no API key and follows no model redirects. An existing provider key stays saved. Switching to another authenticated endpoint requires its key. Ollama also supports cloud models. For local chat, choose a downloaded model and turn off web search, background web research and external tools.

## Choose your access and data settings

- **Phone access.** Echo normally listens only on this Mac. For LAN access, set a password, enable **Require a password**, set `"bind": "all"` in `config.json` and restart. Without both a saved password and `"requirePassword": true`, 1.0.0 stays on loopback. Use a trusted network. [Network controls](permissions.md#5-network-exposure)
- **Model and search.** The selected model receives the context used for your request. Search terms go to configured search providers. Check their data policies and charges. By default, screen awareness uses local OCR and can send recognized text to your model. Image mode can send screenshots.
- **Goals.** Set a deadline and choose sources, or select **Watch a topic** for recurring public web research. Review drafts under **Goals** or open **Catch up** in chat. **Mark reviewed** clears a reminder without rating it. An open question still accepts **Answer and continue preparation**. Checks pause while Echo is stopped or the Mac sleeps.
- **Private preparation.** Use [Quick Note](permissions.md#quick-note-in-source-builds) to save a note or ask for a draft when you return to an app. For unfinished projects with repeated evidence, opt in separately under **Settings → Reminders → Prepare ahead**. Review [what goes to the model](permissions.md#prepare-ahead) before enabling it.
- **Memory and tools.** Expand **Memory retrieved for this reply** to check active facts used for a turn. **Manage memory** opens the memory controls. File access starts off. Every Shell or MCP tool call needs approval, and stopping a run cannot undo completed actions.

Older goals keep their original schedule. In the goal editor, check **Prepare future updates**. Choose **Near the deadline** for a date alone or **On source changes or approaching deadlines** to track both.

## Confirm setup or find help

Send a short message to verify generation with your chosen model. If chat won’t open or replies fail, run `./bin/echo status` or `./bin/echo logs` from the installation directory. Press Ctrl+C to stop following logs. When [reporting a problem](https://github.com/Lazarus-coder/echo-assistant/issues), include the Echo and macOS versions, steps to reproduce and an error with credentials and personal content removed.

## Upgrade or remove

1. **Before upgrading**, run `./bin/echo down` from the installation directory or stop the foreground process. Copy the entire installation to a private backup outside it. Include `config.json` if present and all of `data/`, including credentials and `data/runs/`. Back up any custom `ECHO_CONFIG` and `ECHO_DATA_DIR` paths too. Chat exports omit command output and file snapshots.
2. Run the new installer at the same location. It checks the existing profile and stages replacements. If activation fails, it tries to restore the earlier files and services. Keep any recovery directories named in the error. After installation, check `./bin/echo status`, open an existing chat and test a reply.
3. **To roll back after a successful upgrade**, stop Echo and save the newer profile separately. Restore the previous program and its matching configuration and data together at the original path, then run `./bin/echo up`. Changes made since the backup stay in the newer copy. The installer removes its temporary recovery copies after success.

**Older Application Support installs.** If Echo reports a legacy profile, back up both `~/Library/Application Support/Echo` and `~/Library/Application%20Support/Echo` while stopped. Check both copies of `data/echo.env`. Restore the intended `config.json` and `data/` together under the path with a real space. Keep the other copy under a separate name before restarting.

To remove a packaged installation, back up what you want to keep and run **Uninstall Echo.command**. Confirming deletes the app and its local data, including memories and conversations. Deleting local records cannot retract requests already sent to a provider.

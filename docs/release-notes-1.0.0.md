# Echo 1.0.0

20 December 2026 · [简体中文](zh-CN/release-notes-1.0.0.md) · [Run from source](../README.md#run-from-source)

**Available as source and a local Mac build.** The 1.0.0 installer has no public download yet. The default build is ad-hoc signed. Public distribution requires Developer ID signing, Apple notarization and a successful Gatekeeper assessment. The [older public installer](https://github.com/Lazarus-coder/echo-assistant/releases/tag/v0.1.0-alpha.10) is alpha.10.

## What you can try

- Enable [Prepare ahead](permissions.md#prepare-ahead) to let Echo match a project memory with repeated activity and prepare a draft or checklist. No note is required. Review it in **Catch up** or the Mac menu. Echo never sends the draft for you.
- Use **⌥⌘E** for a Quick Note or a reminder when you return to an app. Plain notes stay local. Ask for a draft separately. If generation is paused or unavailable, Echo shows its status.
- Follow a topic, inspect sources and give feedback about timing. Workspaces, screen awareness, research and model access have [separate permissions](permissions.md). A remote provider receives the context used for its request.
- Try the local Ollama preset. Apple’s on-device model can prepare supported drafts on eligible Macs when no provider is configured. It does not replace the chat provider.

## Upgrade and recovery

Use macOS 13+ and Node.js 22.13+. Stop Echo, then [back up the installation and profile](getting-started.md#upgrade-or-remove), including any custom storage paths. Protect the copy like a password. An upgrade keeps credentials and preferences. If activation fails the installer attempts to restore the old files and services. Keep any recovery paths it prints.

After upgrading, check an existing conversation, the menu and `./bin/echo status`. LAN access now requires a password, login protection and an explicit LAN setting. To roll back, stop Echo, save the newer data separately, and restore the old program and its matching profile together.

## Evidence and limits

The [offline checks](development.md#packaging) cover profile failures, permissions, cancellation, upgrades, local installation and the Mac interface. The Mac package includes arm64 and x86_64 executables and PDF renderers. The local runtime checks used Apple silicon. Native Intel execution, real login-service replacement and live cloud providers remain unverified.

On [LongMemEval_S](../benchmarks/README.md), an annotated evidence turn appeared among the first six results for 321 of 382 held-out questions, up from 310. Preference questions and timelines still need work. This test measures English retrieval and gives no score for generated answers or reminder timing.

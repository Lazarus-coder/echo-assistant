# Development

[Simplified Chinese](zh-CN/development.md) · [Product overview](../README.md)

## Requirements and source setup

- macOS for the menu-bar app, screen capture, notifications, and launchd integration.
- Node.js 22.13 or newer and npm.
- Xcode Command Line Tools (`swiftc`) to build the menu-bar app from source.

```bash
git clone https://github.com/Lazarus-coder/echo-assistant.git
cd echo-assistant
npm ci --omit=dev --ignore-scripts
```

For a foreground development instance:

```bash
ECHO_BIND=local npm start
```

This uses the checkout's `config.json` and `data/`, binds to loopback, and runs until stopped. Use the environment overrides below for a separate development profile. Startup maintenance runs inside the selected data directory.

To install a persistent source instance, run `./install.sh`. It installs locked dependencies, offers credential setup, registers `com.echo.chat` and `com.echo.menubar` with launchd, and builds the menu-bar app when available. These labels are shared with the packaged installation: running the installer or service controls can affect an existing instance. Rebuilding the app can require a new Screen Recording grant.

### Runtime configuration

| Setting | Purpose |
|---|---|
| `ECHO_DATA_DIR` | Override the runtime data directory; defaults to `data/` in this checkout. |
| `ECHO_CONFIG` | Override the config file; defaults to `config.json` in this checkout. |
| `ECHO_BIND` | New profiles listen on loopback. `all` requests LAN on restart only with login enabled and a password set. `local` forces loopback. |
| `ECHO_LANGUAGE` | Choose `en` or `zh-CN` for this terminal invocation or as the initial language of a new profile. The app saves subsequent changes through Settings. |
| `ECHO_PORT` | Override the configured port. |
| `ECHO_LOG_LEVEL` | Set `debug`, `info`, `warn`, or `error`. |

The setup wizard writes credentials to the data directory's `echo.env`, with mode `600`. Existing process environment values take precedence. Configure the default and utility models against your own compatible endpoint; image capabilities require suitable models. Search providers are selected independently. See [permissions](permissions.md) for model requests, screen modes, network exposure, and access controls.

Workspace tools and background research have separate permissions. Enabling interactive Shell or MCP tools does not grant those capabilities to background goals.

## Command-line controls

Run `./bin/echo` from the installation you intend to control. These commands target its running service; they are not an isolated test interface.

| Command | Action |
|---|---|
| `./bin/echo status` | Show process, health, and activity information. |
| `./bin/echo open` | Open the chat window. |
| `./bin/echo logs` | Follow service logs. |
| `./bin/echo up`, `down`, `restart` | Start, stop, or restart the installed service. |
| `./bin/echo diag` | Inspect latency, failures, tool results, goal outcomes, and storage. |
| `./bin/echo dream` | Run memory consolidation; may call the configured model. |
| `./bin/echo say` | Run a proactive decision; may call the model and deliver a notification. |
| `./bin/echo forget` | Inspect the forgetting log. |
| `./bin/echo auth on`, `./bin/echo passwd` | Enable password protection and set its password. |

New profiles listen on the Mac's loopback interface. To share Echo on your network, configure password protection and explicitly select `bind: "all"` in the config file or set `ECHO_BIND=all` before restart. If either safeguard is missing, Echo starts on loopback. After setting the password, restart to apply the requested LAN binding. Settings and `./bin/echo status` show the running listener. Workspace execution, approvals, and artifacts remain restricted to host connections.

## Tests

The [offline workflow](../.github/workflows/ci.yml) runs the regression chain, isolated installer checks and offline evaluator on macOS with Node.js 22, 24 and 26. It covers pull requests and pushes to main. Use a [supported Node.js LTS release](https://nodejs.org/en/about/previous-releases) locally. [Dependabot](../.github/dependabot.yml) checks npm and GitHub Actions weekly. Review the lockfile changes and test results before merging updates. No automatic merge or publication is configured.

Run checks appropriate to the change after reading the isolation notes below. Regression suites use temporary fixtures and mock model/search responses rather than live paid services.

| Command | Coverage |
|---|---|
| `npm run test:regressions` | Full regression chain, including the suites below. |
| `npm run test:harness` | Workspace files, Shell, MCP, approvals, cancellation, persistence, APIs, and UI. |
| `npm run test:relationships` | Response preferences, person notes, API boundaries, and UI. |
| `npm run test:proactive` | Discovery, commitments, research, APIs, and proactive UI. |
| `node tests/server-regressions.mjs` | Malformed Host/request-target responses and continued service availability. |
| `node tests/storage-regressions.mjs` | Failed deletions, age/budget cleanup, retries, and referenced-upload protection. |

Alpha.10 includes the HTTP parsing and cleanup-accounting fixes covered by these regressions.

### Test isolation

Set `ECHO_DATA_DIR` and `ECHO_CONFIG` on each test server. The menu-bar app uses the same data directory for its local token, logs shortcut and capture spool. Both screen capture and the permission probe write temporary JPEGs under `spool/` with directory permissions of `0700`. Successful captures remove their JPEG after local processing. Startup, scheduled and manual maintenance clear recognized capture files older than one hour in this profile.

The offline evaluator, `npm run selftest`, uses a temporary profile and writes its report to the untracked `tests/last-report.json`. `npm run selftest:live` reads the checkout's configuration and credentials and calls the configured model and search services.

Use the current command output for pass/fail counts. Historical release notes and development logs describe their own revisions, not today's test coverage.

## Data and execution records

```text
data/
  echo.env              Provider credentials
  conversations/        Messages, tool traces, usage, and conversation summaries
  memory/               Core memory, facts, working context, graph, and forgetting log
  state.json            Goals, follow-up state, and response preferences
  research/documents/   Explicitly attached research documents
  runs/                 Execution records, command output, and edit snapshots
  screenshots/          Existing screen images covered by storage cleanup
  spool/                Temporary native captures and permission probes
  uploads/              Uploaded and generated images
  logs/                 Service logs
  metrics.jsonl         Runtime and outcome metrics
```

Back up the data directory before upgrades. Conversation JSON exports do not include the separate run artifacts; copy `runs/` when preserving them. File snapshots support inspection and manual restoration, not automatic rollback. Stopping a run cannot undo completed operations.

Memory combines recent working context, retrievable facts, a consolidated core, and archived records. Memory levels control how much of this is active. Storage maintenance applies configurable age and size budgets while protecting uploads referenced by recently updated conversations. Cleanup reports count only successful deletions and retain failed files in the remaining occupancy.

## Preview the product site

The product site is separate from the chat application in `public/`. Its entry pages are [Simplified Chinese](../site/index.html) and [English](../site/en.html). GitHub displays these as source files; a repository link does not imply that a hosted site has been published.

From the repository root, serve only the site directory:

```bash
python3 -m http.server 4173 --bind 127.0.0.1 --directory site
```

Open [the Chinese page](http://127.0.0.1:4173/) or [the English page](http://127.0.0.1:4173/en.html), then stop the preview with Ctrl+C. This static preview does not start Echo, load its data, or register a service. Python is used only for this optional preview.

## Repository map

| Path | Responsibility |
|---|---|
| `server.mjs` | HTTP routes, streaming, authentication, and schedulers. |
| `lib/` | Model connections, memory, research, tools, permissions, and storage. |
| `public/` | The chat application's frontend. |
| `site/` | The public-facing product site. |
| `menubar/` | The Swift menu-bar app and companion overlay. |
| `tests/` | Regression suites and the offline/live evaluator. |
| `bin/echo` | CLI for an installed instance. |
| `install.sh`, `scripts/macos/` | Source and macOS installation flows. |
| `scripts/package.sh` | Source archive creation and optional verification. |
| `docs/` | Permission details, release notes, and development history. |

## Packaging

Start from a clean checkout on macOS with Node, npm and the Xcode command line tools. Keep the version, lockfile, release notes and [product record](product-journey.md) together. The release scripts read tracked files from the current commit.

```sh
npm ci --omit=dev --ignore-scripts
npm run test:regressions
node tests/installer-regressions.mjs
npm run selftest
npm run test:mac
npm run package
npm run package:mac
npm run verify:release -- --local
```

The native tests need a logged-in Mac session. The [memory benchmark](../benchmarks/README.md) is optional and uses a separate public dataset. The source build checks for private files and tests an extracted archive. The Mac build compiles both architectures, bundles locked dependencies, mounts the DMG and tests an installation in a temporary profile without registering services. Verify the source archive, DMG, ZIP and both checksum files together in `dist/` or point `ECHO_DIST` to a directory containing them.

### Public distribution

Local signatures are ad hoc. For a distribution build, set `ECHO_SIGN_IDENTITY` to the full Developer ID Application identity when running `npm run package:mac`. A signing failure stops the build. Packaging never submits files to Apple or publishes a release.

Follow [Apple’s notarization process](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution). Staple the accepted ticket to the app before recreating the ZIP and signed DMG from the same folder. Notarize and staple the final disk image. Regenerate `SHA256SUMS-macos` over the final DMG then ZIP with `shasum -a 256`. Run **`npm run verify:release`** without the local flag to require Developer ID, hardened runtime, timestamps, stapled tickets and Gatekeeper checks. Test a downloaded copy on a separate Mac before publishing. For rollback, retain the previous artifacts and follow the [profile recovery steps](getting-started.md#upgrade-or-remove).

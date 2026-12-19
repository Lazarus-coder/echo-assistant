Echo for Mac
============

Before installing
-----------------
Use macOS 13 or later on Apple silicon or Intel. Install Node.js 22.13 or
later from https://nodejs.org or with brew install node. Both Mac versions
of Echo’s runtime dependencies are included. The installer needs no npm
downloads. Back up your Echo folder before an upgrade.

Install or upgrade
------------------
1. Double-click “Install Echo.command” in the disk image or extracted folder.
   Keep the other files beside it.
2. Enter your model endpoint and API key, or press Return to set them up
   later in the browser. An upgrade keeps your saved key and password.
3. The installer registers the server and menu bar app for login and opens
   the browser at http://127.0.0.1:8787 by default.

A new profile accepts connections only from this Mac. To require a password,
set one in browser setup. For unattended installation, ECHO_PASSWORD sets
the initial password and enables login protection. Use at least six characters.
Change an existing password in Echo or with “bin/echo passwd”.

The installer checks the new files and existing profile before replacing
the program. If service registration fails, it attempts to restore the previous
files and services. Keep any recovery folders listed in an error message.
Repair unreadable profile files or restore your backup before retrying.

Trust and permissions
---------------------
Use a trusted source and check the release’s signing and notarization status.
The installer verifies the app’s signature and preserves it. A local test
build uses an ad-hoc signature, which cannot identify the publisher. A
Developer ID signature identifies the developer. Apple notarization is a
separate check. If macOS blocks the package and you cannot verify its origin,
stop and obtain a verified copy. A local rebuild may require renewed permissions.

Screen awareness is off by default. If you enable it, grant Screen Recording
permission from the menu bar app. Apple’s on-device model requires a compatible
Apple silicon Mac, macOS 26 or later and an available Apple Intelligence model.

Files and controls
------------------
The default folder is ~/Library/Application Support/Echo. It contains Echo.app,
the program, config.json and data/. Conversations, memories, images and logs
are ordinary files. Only your account can read or write data/echo.env (mode 600).
The launch agents are com.echo.chat.plist and com.echo.menubar.plist under
~/Library/LaunchAgents. To check the current listener and service status, run
  "$HOME/Library/Application Support/Echo/bin/echo" status

Fresh installs follow the system language. Choose English or Simplified Chinese
in Settings. Older profiles without a saved choice keep Simplified Chinese.
Use ECHO_LANGUAGE=en or ECHO_LANGUAGE=zh-CN to override the terminal language.
For a temporary installation without services or a browser, run
  ./Install\ Echo.command --target "/path/to/empty folder" --no-launchd --no-open

Uninstall
---------
Double-click “Uninstall Echo.command” for the default installation. Confirmation
stops both services and deletes the app and its data, including conversations
and memories. Back up anything you want to keep first. For a custom installation,
set ECHO_HOME to the installed folder when running the uninstaller in Terminal.

简体中文说明见 README.zh-CN.txt
https://github.com/Lazarus-coder/echo-assistant

#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
target="$(uname -m)-apple-macos13.0"
for suite in return-notes companion-ui; do
  swiftc -warnings-as-errors -target "$target" menubar/{EchoBar,CompanionOverlay,ReturnNotes}.swift "tests/$suite.swift" -o "$work/$suite"
  ECHO_DATA_DIR="$work/profile" "$work/$suite"
done
swiftc -parse-as-library -warnings-as-errors -target "$target" menubar/NoteModel.swift -o "$work/EchoNoteModel"

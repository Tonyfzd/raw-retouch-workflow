#!/usr/bin/env bash
# Check a local build or a DMG just produced by the release job.
set -euo pipefail
shopt -s nullglob
[[ "$(uname -s)" == Darwin && $# -gt 0 ]] || { echo 'Expected macOS and .app or .dmg paths' >&2; exit 1; }
host=$(uname -m)
check_bundle() {
  local app="$1" arch="$2" root bin plist
  root="$app/Contents/Resources/app"
  bin="$app/Contents/MacOS/ShibaRAW"
  plist="$app/Contents/Info.plist"
  [[ -d "$app" && ! -L "$app" && -x "$bin" && -s "$root/studio/ui/shibaraw.svg" ]]
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")" == com.shibaraw.desktop ]]
  lipo "$bin" -verify_arch "$arch"
  node -e "const v=require('./desktop/package.json').version; if(require(process.argv[1]).version!==v) throw Error('Unexpected version')" "$root/package.json"
  if [[ "$host" == "$arch" ]]; then
    ELECTRON_RUN_AS_NODE=1 "$bin" "$PWD/scripts/check-desktop-package.js"
  else
    echo "Static check only for $arch on $host. Runtime acceptance pending."
  fi
}
check_disk() (
  local dmg="$1" arch="$2" mount mounted=0
  mount=$(mktemp -d "${TMPDIR:-/tmp}/shibaraw.XXXXXX")
  mount=$(cd "$mount" && pwd -P)
  cleanup() {
    if [[ $mounted == 1 ]]; then hdiutil detach "$mount" -quiet; fi
    rmdir "$mount"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  hdiutil attach "$dmg" -readonly -nobrowse -noautoopen -mountpoint "$mount" </dev/null
  mounted=1
  set -- "$mount"/*.app
  [[ $# == 1 && "$1" == "$mount/ShibaRAW.app" ]]
  check_bundle "$1" "$arch"
  echo "Read-only disk image checked: $dmg"
)
for target in "$@"; do
  case "$target" in
    /*/ShibaRAW.app) check_bundle "$target" "$host" ;;
    */ShibaRAW.app) check_bundle "$PWD/$target" "$host" ;;
    *-arm64.dmg) check_disk "$target" arm64 ;;
    *-x64.dmg) check_disk "$target" x86_64 ;;
    *) echo "Unexpected package: $target" >&2; exit 1 ;;
  esac
done

#!/bin/sh
# Agent Deck installer for macOS. Run ./setup.sh (see ./setup.sh --help), or ./setup.sh uninstall.
# Uses the Node.js runtime that ships inside Stream Deck when no other Node is installed.
DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$DIR/scripts/setup.mjs"
if [ "$1" = "uninstall" ]; then SCRIPT="$DIR/scripts/uninstall.mjs"; shift; fi
NODE=""
APP="/Applications/Elgato Stream Deck.app"
if [ -d "$APP" ]; then
  NODE="$(find "$APP/Contents" -maxdepth 4 -type f -name 'node*' -perm -u+x 2>/dev/null | head -n 1)"
fi
[ -z "$NODE" ] && NODE="$(command -v node 2>/dev/null)"
if [ -z "$NODE" ]; then
  echo "Could not find Stream Deck or Node.js."
  echo "Install Stream Deck from https://www.elgato.com/downloads and run this again."
  exit 1
fi
exec "$NODE" "$SCRIPT" "$@"

#!/bin/sh
# Serves a workspace behind a proxy such as an Amp portal, which gives the
# port to listen on in $PORT:
#
#   PORT=8123 scripts/serve_portal.sh <name> [vantage serve options, e.g. --root DIR]
#
# Each <name> keeps one token in ~/.vantage/tokens/<name>, so the portal's
# link with ?token= keeps working across restarts. The token reaches the
# server through VANTAGE_TOKEN, not the command line, so `ps` does not show it.
set -eu

name=${1:?usage: serve_portal.sh <name> [vantage serve options]}
shift
port=${PORT:?set PORT to the port the portal forwards to}

tokens="$HOME/.vantage/tokens"
mkdir -p "$tokens"
chmod 700 "$tokens"
file="$tokens/$name"
if [ ! -s "$file" ]; then
  (umask 077 && od -An -tx1 -N16 /dev/urandom | tr -d ' \n' > "$file")
fi

VANTAGE_TOKEN=$(cat "$file") exec vantage serve --no-open --port "$port" "$@"

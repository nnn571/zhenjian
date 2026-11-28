#!/bin/zsh
cd "$(dirname "$0")"
if /usr/bin/curl -fsS http://127.0.0.1:8765/ >/dev/null 2>&1; then
  open http://127.0.0.1:8765/
  exit 0
fi
(sleep 2; open http://127.0.0.1:8765/) &
exec /usr/bin/python3 server.py

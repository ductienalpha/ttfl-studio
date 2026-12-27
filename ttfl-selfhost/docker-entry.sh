#!/bin/sh
set -e
# Virtual display so Chromium can run non-headless (Turnstile requires real browser).
if [ "${TTFL_HEADLESS:-0}" != "1" ]; then
  Xvfb :99 -screen 0 1366x900x24 -nolisten tcp &
  sleep 1
  export DISPLAY=:99
fi
exec node server.mjs

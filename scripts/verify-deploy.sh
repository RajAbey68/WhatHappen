#!/usr/bin/env bash
# Post-deploy gate: the served page must be the build on disk, and it must load.
set -euo pipefail
cd /root/WhatHappen
DISK=$(cat .next/BUILD_ID)
# The build id is embedded (JSON-escaped) in the served HTML; a plain substring
# check is robust to the escaping.
if ! curl -fsS --max-time 10 http://127.0.0.1:3000/ | grep -qF "$DISK"; then
  echo "FAIL: served page does not reference disk BUILD_ID='$DISK'" >&2
  exit 1
fi
curl -fsS -o /dev/null --max-time 10 http://127.0.0.1:3000/ || { echo "FAIL: page not 200" >&2; exit 1; }
CC=$(curl -fsSI --max-time 10 http://127.0.0.1:3000/ | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')
case "$CC" in
  *no-store*) ;;
  *) echo "FAIL: HTML Cache-Control='$CC' (expected no-store)" >&2; exit 1;;
esac
# Real-browser smoke: loads the bundled client, unlocks, uploads, asserts 200.
# This is the gate that catches "X is not defined" / chunk errors that unit
# tests and `next build` cannot see.
npm run test:smoke

echo "OK: build ${DISK} served, page 200, HTML no-store, browser smoke passed"

#!/bin/bash
# Re-authenticate the Antigravity CLI (agy) with a Google account.
# One login is shared by all build slots and the clarifying-questions step.
export HOME=/root
export PATH="$HOME/.local/bin:$PATH"
source /root/dbus_env.sh
D=/root/.gemini/antigravity-cli
B=/root/agy_login.backup.$(date +%s)
mkdir -m 700 "$B"
# newer agy versions keep the token under the "-unified" name
mv "$D"/antigravity-oauth-token* "$B"/ 2>/dev/null && echo "Old login backed up to $B"
echo
echo "1) Open the link below in your browser"
echo "2) Sign in with the Google account that has Antigravity"
echo "3) Copy the code shown, paste it here and press Enter"
echo
agy login --no-browser
if ! agy login --status >/dev/null 2>&1; then
  echo; echo "Login did not complete - restoring the old login."
  cp -a "$B"/. "$D"/ 2>/dev/null
  exit 1
fi
# The chat answers and build slots 2 and 3 run agy from their own folders.
for h in /root/agy_oneshot/home /root/slots/home2 /root/slots/home3; do
  [ -d "$h/.gemini" ] && ln -sfn /root/.gemini/antigravity-unified-session "$h/.gemini/antigravity-unified-session"
done
echo; echo "=== Logged in. Models available to this account: ==="
agy models

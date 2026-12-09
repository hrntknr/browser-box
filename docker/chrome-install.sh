#!/command/with-contenv sh
if ! command -v google-chrome-stable >/dev/null 2>&1; then
  apt-get update -qq
  npx --yes playwright install chrome
fi

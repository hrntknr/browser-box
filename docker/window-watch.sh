#!/bin/sh
export DISPLAY="${DISPLAY:-:99}"
while :; do
  sleep 2
  geo_root=$(xdotool getdisplaygeometry 2>/dev/null || true)
  set -- $geo_root
  dw=${1:-}; dh=${2:-}
  [ -n "$dw" ] && [ -n "$dh" ] || continue
  for id in $(xprop -root _NET_CLIENT_LIST 2>/dev/null | grep -o '0x[0-9a-fA-F]\+'); do
    state=$(xprop -id "$id" _NET_WM_STATE 2>/dev/null || true)
    if echo "$state" | grep -q _NET_WM_STATE_HIDDEN; then
      wmctrl -i -r "$id" -b remove,hidden 2>/dev/null || true
      continue
    fi
    if xprop -id "$id" WM_CLASS 2>/dev/null | grep -qi google-chrome; then
      geo=$(xdotool getwindowgeometry --shell "$id" 2>/dev/null || true)
      WIDTH=0; HEIGHT=0
      if [ -n "$geo" ]; then eval "$geo"; fi
      if echo "$state" | grep -q _NET_WM_STATE_MAXIMIZED_HORZ \
         && echo "$state" | grep -q _NET_WM_STATE_MAXIMIZED_VERT \
         && [ "${WIDTH:-0}" -ge $((dw - 2)) ] && [ "${HEIGHT:-0}" -ge $((dh - 2)) ]; then
        continue
      fi
      wmctrl -i -r "$id" -b remove,maximized_vert,maximized_horz 2>/dev/null || true
      wmctrl -i -r "$id" -b add,maximized_vert,maximized_horz 2>/dev/null || true
    fi
  done
done

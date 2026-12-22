#!/bin/sh
# On an upgrade, rpm runs the old package's remove script after the new package's install script,
# which deletes the /usr/bin/zerocode link that was just created. This runs after both.
for app in /opt/ZeroCode*/zerocode; do
  if [ -x "$app" ] && [ ! -e /usr/bin/zerocode ]; then
    if type update-alternatives >/dev/null 2>&1; then
      update-alternatives --install /usr/bin/zerocode zerocode "$app" 100
    else
      ln -sf "$app" /usr/bin/zerocode
    fi
  fi
done

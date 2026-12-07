#!/bin/bash
# Builds "NEON MIX MAKER.app" so NEON starts from Launchpad, Spotlight or the Dock.
#
#   macos/make-app.sh                 # uses ../.venv, puts the app in ~/Applications
#   macos/make-app.sh /path/to/venv /Applications
#
# The app runs neonmix-gui from your venv: it starts NEON's local server in the
# background and opens the DJ screen in Chrome (or Chromium, Brave, Edge).
# Opening it again while NEON is running just opens another window onto it.
#
# Apps started from Finder don't see your shell's exports, so put your Claude
# key in ~/.config/neonmixmaker/env as ANTHROPIC_API_KEY=... (one per line).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
spike="$(dirname "$here")"
venv="$(cd "${1:-$spike/.venv}" && pwd)"
dest="${2:-$HOME/Applications}"
app="$dest/NEON MIX MAKER.app"

[ -x "$venv/bin/neonmix-gui" ] || { echo "No neonmix-gui in $venv. Install NEON first: python3 -m venv .venv && .venv/bin/pip install -e ." >&2; exit 1; }

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

version="$("$venv/bin/python" -c 'from importlib.metadata import version; print(version("neonmix"))' 2>/dev/null || echo 0)"

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>NEON MIX MAKER</string>
  <key>CFBundleDisplayName</key><string>NEON MIX MAKER</string>
  <key>CFBundleIdentifier</key><string>io.github.neonmixmaker</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>neonmix</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

cat > "$app/Contents/MacOS/neonmix" <<LAUNCH
#!/bin/bash
# Started by Finder: no shell profile, so load NEON's own env file (API key etc.)
env_file="\$HOME/.config/neonmixmaker/env"
if [ -f "\$env_file" ]; then set -a; . "\$env_file"; set +a; fi
mkdir -p "\$HOME/Library/Logs"
exec "$venv/bin/neonmix-gui" "\$@" >>"\$HOME/Library/Logs/NEON MIX MAKER.log" 2>&1
LAUNCH
chmod +x "$app/Contents/MacOS/neonmix"

# Icon: the 512px PNG scaled into an .icns (sips and iconutil ship with macOS).
png="$spike/neonmix/gui/static/icon.png"
if command -v iconutil >/dev/null && command -v sips >/dev/null; then
  set_dir="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$set_dir"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$png" --out "$set_dir/icon_${s}x${s}.png" >/dev/null
    d=$((s * 2)); [ $d -le 512 ] && sips -z $d $d "$png" --out "$set_dir/icon_${s}x${s}@2x.png" >/dev/null
  done
  sips -z 1024 1024 "$png" --out "$set_dir/icon_512x512@2x.png" >/dev/null  # upscaled from the 512px PNG
  iconutil -c icns "$set_dir" -o "$app/Contents/Resources/AppIcon.icns"
fi

echo "Built $app"

#!/usr/bin/env bash
# Build and publish a new HomeChat release on GitHub.
#   npm run release -- x.y.z "What changed, as a Markdown list"
# Bumps the version (package.json + README), builds the Mac and Windows installers, commits and
# pushes, then creates the GitHub release with the files the in-app updater needs (latest.yml and
# the .blockmap). Older installers in dist/ are deleted; older GitHub releases are kept.
set -euo pipefail
cd "$(dirname "$0")/.."

new="${1:?usage: npm run release -- <version> \"<notes>\"}"
notes="${2:?usage: npm run release -- <version> \"<notes>\"}"
old="$(node -p "require('./package.json').version")"
[ "$new" != "$old" ] || { echo "Already at $new"; exit 1; }
git diff --quiet HEAD -- package.json README.md || { echo "package.json/README.md have uncommitted changes"; exit 1; }

npm version "$new" --no-git-tag-version >/dev/null   # package.json + package-lock.json
oldre="${old//./\\.}"
sed -i '' "s/$oldre/$new/g" README.md

npm run dist:mac
npm run dist:win

# Keep only this version's installers locally.
find dist -maxdepth 1 -type f \( -name '*.dmg' -o -name '*.exe' -o -name '*.blockmap' \) ! -name "*$new*" -delete

git add -A
git commit -m "Release $new" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
# Push with the GitHub CLI's login (gh auth login), so it works even without a git login saved in the keychain.
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin HEAD

gh release create "v$new" --title "HomeChat $new" --notes "$notes

Install: **Mac** \`HomeChat-$new-universal.dmg\`, **Windows** \`HomeChat-Setup-$new.exe\` (or the portable \`HomeChat-$new-portable.exe\`). HomeChat updates itself from Settings (Windows 1.3.8 and later, Mac 1.3.12 and later)." \
  "dist/HomeChat-$new-universal.dmg" \
  "dist/HomeChat-Setup-$new.exe" \
  "dist/HomeChat-Setup-$new.exe.blockmap" \
  "dist/HomeChat-$new-portable.exe" \
  "dist/latest.yml"

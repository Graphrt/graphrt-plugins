#!/usr/bin/env bash
# Installs the npm packages of every plugin that declares any, dependencies or devDependencies (from its
# lockfile), so `npm test` can run the plugins' own tests and the checks that need a plugin's dev packages
# (the ready-made agent workflows are read with the plugin's own `yaml`). Used by CI; safe to run locally.
# Release tarballs are unaffected: packing installs production dependencies only, in a staging copy.
set -euo pipefail
cd "$(dirname "$0")/.."
for manifest in */package.json; do
  plugin_directory="$(dirname "$manifest")"
  dependency_count="$(node -p "const manifest = require('./${plugin_directory}/package.json'); Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).length")"
  [ "$dependency_count" = "0" ] && continue
  if [ ! -f "$plugin_directory/package-lock.json" ]; then
    echo "::error::$plugin_directory declares npm packages but has no package-lock.json" >&2
    exit 1
  fi
  echo "== $plugin_directory: npm ci" >&2
  # Browser downloads are skipped: the tests use fakes; integration tests skip without a browser.
  (cd "$plugin_directory" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=1 npm ci --no-audit --no-fund --loglevel=error)
done

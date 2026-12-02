#!/bin/sh
# Puts one version into every URL the web app loads its own files by, so a new deploy is fetched at once even
# when a cache in front (Cloudflare's "Browser Cache TTL", a proxy) keeps /y/ files for hours.
#   stamp-web.sh <web dir> [version]      (Dockerfile.web runs it; the version defaults to the build time)
# Every module is then loaded at /y/<name>.js?v=<version> by every importer, so each stays one module.
set -e
dir="$1"
v="${2:-$(date +%s)}"
cd "$dir"
# the page: __V__ (stylesheets, main.js), and /y/i18n.js, which it imports without a version
sed -i -E "s/__V__/$v/g; s#\"/y/i18n\.js\"#\"/y/i18n.js?v=$v\"#g" index.html
# pages served from /y/ that import /y/i18n.js themselves
for f in y/*.html; do sed -i -E "s#\"/y/i18n\.js\"#\"/y/i18n.js?v=$v\"#g" "$f"; done
# modules: from "./x.js", import("./x.js"), and the language files' import(`./lang/${LANG}.js`)
for f in y/*.js; do
  sed -i -E \
    -e "s#((from|import\()[ ]*\")(\./[A-Za-z0-9./_-]+\.js)\"#\1\3?v=$v\"#g" \
    -e "s#(import\(\`\./lang/\\\$\{LANG\}\.js)\`#\1?v=$v\`#g" \
    "$f"
done
echo "web files stamped with v=$v"

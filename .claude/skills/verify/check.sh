#!/usr/bin/env bash
# Checks for hamachberet-sheli. Usage: check.sh [--fast]  (--fast skips the browser). Exit 0 = all passed.
cd "$(git rev-parse --show-toplevel)" || exit 1
fail=0
log=$(mktemp)
trap 'rm -f "$log"' EXIT
run() { # name, command...
  local name=$1; shift
  if "$@" >"$log" 2>&1; then echo "ok    $name"; else echo "FAIL  $name"; tail -n 20 "$log"; fail=1; fi
}
js_syntax() {
  local r=0 f
  while IFS= read -r -d '' f; do node --check "$f" || r=1; done \
    < <(find js sw.js -name '*.js' -not -path '*/vendor/*' -print0)
  return $r
}
# every local file that index.html loads exists
files() {
  local r=0 f
  while read -r f; do [ -f "$f" ] || { echo "index.html loads a missing file: $f"; r=1; }; done \
    < <(grep -oE '(src|href)="[^"#]+\.(js|css|json|png)(\?[^"]*)?"' index.html | sed -E 's/^(src|href)="//; s/["?].*$//' | grep -vE '^(https?:)?//')
  return $r
}
# a changed js/css file must get a new ?v=, or returning visitors never receive it (service worker is cache-first)
versions() {
  local base r=0 f old new
  base=$(git merge-base HEAD origin/main 2>/dev/null) || { echo "no origin/main to compare with"; return 1; }
  git show "$base:index.html" > "$log.base"
  while read -r f; do
    new=$(grep -oF -- "$f?v=" index.html >/dev/null && grep -F -- "$f?v=" index.html | sed -E 's/.*\?v=([0-9]+).*/\1/' | head -1)
    old=$(grep -F -- "$f?v=" "$log.base" | sed -E 's/.*\?v=([0-9]+).*/\1/' | head -1)
    if [ -n "$new" ] && [ "$new" = "$old" ]; then echo "$f changed but index.html still loads ?v=$old"; r=1; fi
  done < <(git diff --name-only --diff-filter=M --ignore-cr-at-eol "$base" -- 'js/*.js' 'css/*.css')
  rm -f "$log.base"
  return $r
}
# a store key change must come together with the key lists in firebase-sync.js
store_keys() {
  local base changed
  base=$(git merge-base HEAD origin/main 2>/dev/null) || return 0
  changed=$(git diff --name-only --ignore-cr-at-eol "$base" -- js/store-schema.js js/firebase-sync.js)
  if [ "$changed" = "js/store-schema.js" ]; then
    echo "store-schema.js changed without firebase-sync.js: a new key must be added to both"; return 1
  fi
}
run "JS syntax" js_syntax
run "files that index.html loads" files
run "?v= of changed files" versions
run "store keys changed together" store_keys
if [ "$1" != "--fast" ]; then run "every screen in a browser" python3 .claude/skills/verify/smoke.py; tail -n 1 "$log"; fi
if [ $fail -eq 0 ]; then echo "OK — all checks passed"; else echo "FAILED — see above"; fi
exit $fail

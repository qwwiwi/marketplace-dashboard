#!/usr/bin/env bash
# scripts/upstream-port.ts on an invented upstream ("Acme") in a temporary directory.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

up="$tmp/up"
ours="$tmp/ours"
mkdir -p "$up/src" "$up/db/migrations" "$ours/src" "$ours/db/migrations"
git -C "$up" init -q
git -C "$up" config user.name test
git -C "$up" config user.email test@example.com
git -C "$up" config commit.gpgsign false

# The old release, from which the copy was made.
printf 'ACME_HOST\nkeep 1\nkeep 2\nkeep 3\nfor Acme only\n' >"$up/src/a.txt"
printf 'one\n' >"$up/src/both.txt"
printf 'gone\n' >"$up/src/dropped-upstream.txt"
printf 'text\n' >"$up/src/removed-here.txt"
printf 'create index old;\n' >"$up/db/migrations/0002_idx.sql"
git -C "$up" add -A && git -C "$up" commit -qm old && git -C "$up" tag old

# The new release: changes, a new file, migrations with numbers that are taken here.
printf 'ACME_HOST\nACME_PORT\nkeep 1\nkeep 2\nkeep 3\nfor Acme only\n' >"$up/src/a.txt"
printf 'upstream\n' >"$up/src/both.txt"
printf 'changed\n' >"$up/src/removed-here.txt"
printf 'acme_new, see 0002 and 0003_idx.sql; was 0002_idx.sql; 10002 stays\n' >"$up/src/acme-new.txt"
git -C "$up" rm -q src/dropped-upstream.txt db/migrations/0002_idx.sql
mkdir -p "$up/db/migrations"
printf 'alter acme_owner;\n' >"$up/db/migrations/0002_price.sql"
printf 'create index new;\n' >"$up/db/migrations/0003_idx.sql"
git -C "$up" add -A && git -C "$up" commit -qm new && git -C "$up" tag new

# The copy: renamed, one line reworded by hand, migrations published under their numbers.
printf 'MPDASH_HOST\nkeep 1\nkeep 2\nkeep 3\nfor the seller\n' >"$ours/src/a.txt"
printf 'one\n' >"$ours/src/both.txt"
printf 'gone\n' >"$ours/src/dropped-upstream.txt"
printf 'create index old;\n' >"$ours/db/migrations/0002_idx.sql"
printf 'own;\n' >"$ours/db/migrations/0003_own.sql"
cat >"$tmp/map.json" <<'JSON'
{
  "rules": [["ACME_", "g", "MPDASH_"], ["acme", "g", "mpdash"]],
  "forbidden": ["acme"]
}
JSON
cat >"$tmp/numbers.json" <<'JSON'
{ "0002_price.sql": "0004_price.sql", "0003_idx.sql": "0005_idx.sql" }
JSON
commit_ours() { git -C "$ours" add -A && git -C "$ours" commit -qm "${1:-state}" --allow-empty; }
# Every file of the copy with its mode and content: nothing may change when a merge is refused.
state() { (cd "$ours" && find . -path ./.git -prune -o -type f -printf '%m %p ' -exec sha256sum {} \; | sort); }
git -C "$ours" init -q
git -C "$ours" config user.name test
git -C "$ours" config user.email test@example.com
git -C "$ours" config commit.gpgsign false
commit_ours old
port() {
  node "$repo/scripts/upstream-port.ts" "$@" --repo "$up" --from old --to new --map "$tmp/map.json" \
    --migrations "$tmp/numbers.json" --root "$ours" src db
}

out="$(port compare)" || fail "compare: $out"
grep -qx 'differs src/a.txt' <<<"$out" || fail "compare does not list the file reworded by hand: $out"
if grep -q 'both.txt' <<<"$out"; then fail "compare lists a file that is only renamed"; fi

out="$(port merge)" || fail "clean merge: $out"
[ "$(cat "$ours/src/a.txt")" = "$(printf 'MPDASH_HOST\nMPDASH_PORT\nkeep 1\nkeep 2\nkeep 3\nfor the seller')" ] || fail "a.txt: $(cat "$ours/src/a.txt")"
[ "$(cat "$ours/src/mpdash-new.txt")" = 'mpdash_new, see 0004 and 0005_idx.sql; was 0002_idx.sql; 10002 stays' ] || fail "numbers: $(cat "$ours/src/mpdash-new.txt")"
[ "$(cat "$ours/src/both.txt")" = upstream ] || fail "both.txt"
[ ! -e "$ours/src/dropped-upstream.txt" ] || fail "a file deleted upstream and untouched here stays"
[ ! -e "$ours/src/removed-here.txt" ] || fail "a file removed here came back"
grep -qx 'removed-here src/removed-here.txt' <<<"$out" || fail "removed-here not reported: $out"
[ "$(cat "$ours/db/migrations/0002_idx.sql")" = 'create index old;' ] || fail "a published migration changed"
[ "$(cat "$ours/db/migrations/0003_own.sql")" = 'own;' ] || fail "an own migration changed"
[ "$(cat "$ours/db/migrations/0004_price.sql")" = 'alter mpdash_owner;' ] || fail "0004"
[ "$(cat "$ours/db/migrations/0005_idx.sql")" = 'create index new;' ] || fail "0005"

commit_ours merged

# The next release is a rerun: numbers given before apply to its old side too.
printf 'acme_new, see 0002 and 0003_idx.sql; was 0002_idx.sql; 10002 stays\nkeep\nkeep\nkeep\nmore\n' >"$up/src/acme-new.txt"
git -C "$up" add -A && git -C "$up" commit -qm newer && git -C "$up" tag newer
out="$(node "$repo/scripts/upstream-port.ts" merge --repo "$up" --from new --to newer --map "$tmp/map.json" \
  --migrations "$tmp/numbers.json" --root "$ours" src db)" || fail "next release: $out"
[ "$(head -1 "$ours/src/mpdash-new.txt")" = 'mpdash_new, see 0004 and 0005_idx.sql; was 0002_idx.sql; 10002 stays' ] || fail "next release, numbers"
[ "$(tail -1 "$ours/src/mpdash-new.txt")" = more ] || fail "next release, change not merged"
[ "$out" = 'merged src/mpdash-new.txt' ] || fail "next release touches other files: $out"

commit_ours next

# A conflict ends with code 1.
printf 'mine\n' >"$ours/src/both.txt"
commit_ours
if out="$(port merge)"; then fail "a conflict exits 0"; fi
grep -qx 'CONFLICT src/both.txt' <<<"$out" || fail "conflict not reported: $out"
git -C "$ours" checkout -q -- .
git -C "$ours" clean -fdq

# Uncommitted changes in scope: refused unless asked for; outside the scope they do not matter.
both() {
  node "$repo/scripts/upstream-port.ts" merge --repo "$up" --from old --to new --map "$tmp/map.json" \
    --migrations "$tmp/numbers.json" --root "$ours" "$@" src/both.txt 2>&1
}
printf 'one\n' >"$ours/src/both.txt"
before="$(state)"
if out="$(both)"; then fail "uncommitted changes: exits 0"; fi
grep -q 'uncommitted' <<<"$out" || fail "uncommitted changes: $out"
[ "$(state)" = "$before" ] || fail "uncommitted changes: files written"
out="$(both --allow-dirty)" || fail "--allow-dirty: $out"
[ "$(cat "$ours/src/both.txt")" = upstream ] || fail "--allow-dirty does not merge"
commit_ours both
printf 'draft\n' >"$ours/outside-scope.txt"
out="$(both)" || fail "a change outside the scope stops the merge: $out"
rm "$ours/outside-scope.txt"
# A file git ignores is not protected by a commit either.
printf 'ignored.txt\n' >"$ours/.gitignore"
commit_ours ignore
printf 'local\n' >"$ours/src/ignored.txt"
printf 'upstream\n' >"$up/src/ignored.txt"
git -C "$up" add -A && git -C "$up" commit -qm ignored && git -C "$up" tag ignored
merge_to() { # FROM TO [MAP]
  node "$repo/scripts/upstream-port.ts" merge --repo "$up" --from "$1" --to "$2" --map "${3:-$tmp/map.json}" \
    --migrations "$tmp/numbers.json" --root "$ours" src db 2>&1
}
if out="$(merge_to newer ignored)"; then fail "an ignored file is overwritten: $out"; fi
[ "$(cat "$ours/src/ignored.txt")" = local ] || fail "ignored file: $(cat "$ours/src/ignored.txt")"
rm "$ours/src/ignored.txt"

# The executable bit is merged like the content: a change made here stays, a change made upstream comes.
printf '1\n' >"$up/src/here-x.sh"; printf '1\n' >"$up/src/here-nox.sh"; printf '1\n' >"$up/src/up-x.sh"; printf '1\n' >"$up/src/up-nox.sh"
chmod +x "$up/src/here-nox.sh" "$up/src/up-nox.sh"
git -C "$up" add -A && git -C "$up" commit -qm modes && git -C "$up" tag modes-old
for f in here-x here-nox up-x up-nox; do cp -p "$up/src/$f.sh" "$ours/src/$f.sh"; done
chmod +x "$ours/src/here-x.sh"; chmod -x "$ours/src/here-nox.sh"
commit_ours modes
printf '2\n' >"$up/src/here-x.sh"; printf '2\n' >"$up/src/here-nox.sh"; printf '2\n' >"$up/src/up-x.sh"
chmod +x "$up/src/up-x.sh"; chmod -x "$up/src/up-nox.sh"
git -C "$up" add -A && git -C "$up" commit -qm modes2 && git -C "$up" tag modes-new
out="$(merge_to modes-old modes-new)" || fail "modes: $out"
[ "$(cat "$ours/src/here-x.sh" "$ours/src/here-nox.sh" "$ours/src/up-x.sh" "$ours/src/up-nox.sh")" = "$(printf '2\n2\n2\n1')" ] || fail "modes: contents"
[ -x "$ours/src/here-x.sh" ] || fail "the executable bit set here is lost"
[ ! -x "$ours/src/here-nox.sh" ] || fail "the executable bit removed here came back"
[ -x "$ours/src/up-x.sh" ] || fail "the executable bit set upstream did not come"
[ ! -x "$ours/src/up-nox.sh" ] || fail "the executable bit removed upstream stays"
commit_ours modes2

# A forbidden name – in a file name, a text, a binary file – stops the merge before anything is
# written, and the output never repeats it.
refused() { # WHAT FROM TO MAP: exit code not 0, no file changed, no forbidden text printed
  local before
  before="$(state)"
  if out="$(merge_to "$2" "$3" "$4")"; then fail "$1: exits 0: $out"; fi
  [ "$(state)" = "$before" ] || fail "$1: files written"
  if grep -qi 'acme' <<<"$out"; then fail "$1: the output has the forbidden name: $out"; fi
}
printf '{ "rules": [["ACME_", "g", "MPDASH_"]], "forbidden": ["acme"] }\n' >"$tmp/leaky.json"
printf 'fine\n' >"$up/src/aaa-first.txt"
printf 'fine\nby Acme\n' >"$up/src/text.txt"
git -C "$up" add -A && git -C "$up" commit -qm text && git -C "$up" tag leak-text
refused "forbidden text" modes-new leak-text "$tmp/leaky.json"
grep -qx 'FORBIDDEN src/text.txt:2' <<<"$out" || fail "forbidden text not reported: $out"
if grep -q 'aaa-first' <<<"$out"; then fail "a refused merge reports files as done: $out"; fi
git -C "$up" rm -q src/text.txt
printf 'fine\n' >"$up/src/acme-name.txt"
git -C "$up" add -A && git -C "$up" commit -qm name && git -C "$up" tag leak-name
refused "forbidden file name" modes-new leak-name "$tmp/leaky.json"
grep -q "^FORBIDDEN file name, upstream blob $(git -C "$up" rev-parse --short=12 leak-name:src/acme-name.txt)" <<<"$out" || fail "forbidden file name not reported: $out"
git -C "$up" rm -q src/acme-name.txt
printf 'a\0made by Acme' >"$up/src/logo.bin"
git -C "$up" add -A && git -C "$up" commit -qm binary && git -C "$up" tag leak-binary
refused "forbidden text in a binary file" modes-new leak-binary "$tmp/leaky.json"
git -C "$up" rm -q src/logo.bin
# Messages about the mapping itself do not quote it.
printf '{ "rules": [], "forbidden": ["acme("] }\n' >"$tmp/bad-regex.json"
refused "broken expression" modes-new leak-text "$tmp/bad-regex.json"
printf '{ "rules": [], "forbidden": [acme] }\n' >"$tmp/bad-json.json"
refused "broken JSON" modes-new leak-text "$tmp/bad-json.json"
out="$(node "$repo/scripts/upstream-port.ts" compare --repo "$up" --from leak-name --to leak-name --map "$tmp/leaky.json" \
  --migrations "$tmp/numbers.json" --root "$ours" src 2>&1)" || fail "compare: $out"
if grep -qi 'acme' <<<"$out"; then fail "compare prints a forbidden name: $out"; fi

# A destination outside the repository, inside .git or behind a symlink: nothing is written anywhere.
printf 'a\0b' >"$up/src/payload.bin"
git -C "$up" add -A && git -C "$up" commit -qm payload && git -C "$up" tag payload
printf 'precious' >"$tmp/outside.bin"
for target in ../outside.bin "$tmp/outside.bin" src/../../outside.bin .git/hooks/post-commit src/.GIT/config; do
  printf '{ "rules": [["^src/payload\\\\.bin$", "", "%s"]], "forbidden": [] }\n' "$target" >"$tmp/escape.json"
  before="$(state)"
  if out="$(node "$repo/scripts/upstream-port.ts" merge --repo "$up" --from modes-new --to payload --map "$tmp/escape.json" \
    --migrations "$tmp/numbers.json" --root "$ours" 2>&1)"; then fail "destination $target: exits 0: $out"; fi
  [ "$(state)" = "$before" ] || fail "destination $target: files written"
  [ "$(cat "$tmp/outside.bin")" = precious ] || fail "destination $target: a file outside was overwritten"
  [ ! -e "$ours/.git/hooks/post-commit" ] || fail "destination $target: written into .git"
done
ln -s "$tmp/outside.bin" "$ours/src/payload.bin"
commit_ours link
refused "symlink at the destination" modes-new payload "$tmp/map.json"
[ "$(cat "$tmp/outside.bin")" = precious ] || fail "written through a symlink"
rm "$ours/src/payload.bin" "$tmp/outside.bin"
ln -s "$tmp/outside.bin" "$ours/src/payload.bin"
commit_ours dangling
refused "dangling symlink at the destination" modes-new payload "$tmp/map.json"
[ ! -e "$tmp/outside.bin" ] || fail "created through a dangling symlink"
rm "$ours/src/payload.bin"
mkdir "$up/src/sub" "$tmp/outside-dir"
printf 'x\n' >"$up/src/sub/x.txt"
git -C "$up" add -A && git -C "$up" commit -qm sub && git -C "$up" tag sub
ln -s "$tmp/outside-dir" "$ours/src/sub"
commit_ours linkdir
refused "symlink among the directories" modes-new sub "$tmp/map.json"
[ -z "$(ls "$tmp/outside-dir")" ] || fail "written into a linked directory"
rm "$ours/src/sub"
commit_ours clean

# A migration without a number here stops before anything is written.
printf '{}\n' >"$tmp/numbers.json"
if out="$(port merge 2>&1)"; then fail "an unnumbered migration exits 0"; fi
grep -q '0002_price.sql has no number' <<<"$out" || fail "unnumbered migration: $out"
echo "PASS: upstream-port"

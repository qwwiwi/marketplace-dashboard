# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154
# The demo install `demo` on the fake host and the directory of a collector, for the tests of
# leave-demo.sh and return-to-demo.sh. Sourced after fake-host.sh.

D="$srv/mpdash-demo"
E="$D/secrets/stack.env"
box="$srv/collector/outbox"
workers() { running mpdash-demo | grep -c worker || true; }
# batch N [JSON] – what the receiving program writes for one answer.
batch() { printf '%s' "${2:-{\"idempotency_key\":\"k$1\"\}}" >"$box/$1.json"; echo x >"$box/$1.gz"; chmod 640 "$box/$1.json" "$box/$1.gz"; }
put_box() { rm -rf "$box"; mkdir -p "$box"; chmod 2750 "$box"; batch 1; echo '{"client":"shop","stub":false,"after":1}' >"$box/cursor"; chmod 640 "$box/cursor"; }
no_keys() { rm -f "$D/secrets/wildberries-api.key" "$D/secrets/ozon-seller-api.env" "$D/secrets/ozon-performance-api.env"; }
set_line() { sed -i.bak "/^$1=/d" "$E"; rm "$E.bak"; echo "$1=$2" >>"$E"; }
# live_demo – a demo, Ozon only, with its data, a dump and open access.
live_demo() {
  start_host; put_code demo; no_keys; put_box
  with MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18310 MPDASH_DEMO=1 MPDASH_MARKETPLACES=ozon -- must first_up demo
  set_line MPDASH_BOT_ALLOWED_TG_IDS 100000001; set_line MPDASH_MCP_ALLOWED_USERS demo-user
  must run demo up.sh
  echo demo >"$D/data/db/demo-row"; echo demo >"$D/data/db-config/demo-key"; echo dump >"$D/backups/pre-migrate-demo.dump"
}
real_rows() { echo real >"$D/data/db/real-row"; echo real >"$D/data/db-config/real-key"; echo dump >"$D/backups/pre-migrate-real.dump"; }
# where NAME – the directories below the root that hold the file, a time in their name cut off.
where() { (cd "$D" && find . -name "$1" | sed -E 's|^\./||; s|-[0-9]{8}T[0-9]{6}Z||; s|/[^/]*$||' | tr '\n' ' '); }
leave() { run demo leave-demo.sh --outbox "$box"; }
# One prepared host, copied back for every case.
keep_host() { rm -rf "$tmp/kept"; mkdir "$tmp/kept"; cp -a "$fx" "$srv" "$etc" "$tmp/kept/"; }
back_host() { rm -rf "${fx:?}" "${srv:?}" "${etc:?}"; cp -a "$tmp/kept/." "$tmp/"; }

#!/usr/bin/env bash
# Recreate only the bot (new Telegram ids in stack.env or a new token file); the rest of the
# stack keeps running: no backup, no migrations, no stop of another service. The new container
# id is recorded, so the next up.sh / rollback.sh knows it as ours. Image: MPDASH_APP_TAG of
# stack.env (docs/deploy-shared.md, «Бот»). Refuses while stack.env has another list of marketplaces
# than the running services: that change is for all of them at once (up.sh).
#
# Usage: sudo deploy/shared/bot-up.sh
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ $# -eq 0 ] || { echo "usage: $0" >&2; exit 2; }
[ "$(id -u)" = "0" ] || die "run as root"
[ -z "$MPDASH_MARKETPLACES_ERROR" ] || die "$MPDASH_MARKETPLACES_ERROR. Nothing changed"
take_lock
adopt_pending

[ -s "$MPDASH_OWNED_FILE" ] || die "no containers recorded in $MPDASH_OWNED_FILE – run up.sh first. Nothing changed"
foreign="$(foreign_resources)"
[ -z "$foreign" ] || die "labelled '$MPDASH_PROJECT' but not recorded by up.sh: $(tr '\n' ' ' <<<"$foreign")– not ours, nothing changed"
pending="$(marketplaces_pending)"
[ -z "$pending" ] || die "$pending. Nothing changed"
token="$MPDASH_SECRETS_DIR/telegram-bot.token"
if ! { [ -s "$token" ] && [ ! -L "$token" ]; }; then die "$token is missing, empty or a symlink – nothing changed"; fi
host_lock
conflict="$(bot_token_conflict)"
[ -z "$conflict" ] || die "$conflict – nothing changed"
host_unlock
uid="$(mpdash_secret_uid telegram-bot.token)"
chown "$uid:$uid" "$token"
chmod 600 "$token"
# The web app checks Telegram logins with its own copy of the token (up.sh, copied_secret).
web_copy="$MPDASH_SECRETS_DIR/web-telegram-bot.token"
if [ -f "$web_copy" ] && ! cmp -s "$token" "$web_copy"; then
  log "WARNING: the bot token changed – run up.sh so that web gets the new copy (login by Telegram fails until then)"
fi

# On any exit: a container that was created but is not healthy is ours too.
begin_docker
compose up -d --wait --wait-timeout "$MPDASH_BOT_WAIT_SECONDS" --no-deps --force-recreate bot \
  || die "bot did not become healthy – docker compose -p $MPDASH_PROJECT logs bot (docs/deploy-shared.md, «Бот»)"
log "bot recreated and healthy; the other services were not touched"

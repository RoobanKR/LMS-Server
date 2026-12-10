#!/usr/bin/env bash
#
# Copy the LIVE LMS database into the STAGING database, so staging can be
# checked against real data.
#
# Run on the VPS (as the user that runs pm2):
#   bash scripts/copyLiveDbToStaging.sh                     copy live → staging
#   bash scripts/copyLiveDbToStaging.sh --undo <backupDir>  put staging back
#
# The two server folders are the working folders of the pm2 apps
# "LMS-Server" (live) and "staging-server". Override with
#   LIVE_DIR=/path/to/live STAGE_DIR=/path/to/staging bash scripts/...
# Each folder's .env supplies its MONGOURI — the same file that server loads.
#
# One direction only. LIVE is only ever READ (mongodump). STAGING is backed up
# first, then overwritten collection by collection (mongorestore --drop);
# collections that exist only on staging are left alone. Neither URI is ever
# printed — only host and database name.
#
# Refuses to run unless staging's .env has STAGING=true: that is what stops
# the staging server running scheduled backups and attendance alerts against
# the real people in the copied data (see server.js).

set -euo pipefail

LIVE_APP="${LIVE_APP:-LMS-Server}"
STAGE_APP="${STAGE_APP:-staging-server}"
BACKUP_ROOT="${BACKUP_ROOT:-/root/db-backups}"

die()  { echo; echo "STOPPED: $*" >&2; exit 1; }
warn() { echo "  ! $*"; }

command -v mongodump    >/dev/null || die "mongodump is not installed. Install MongoDB Database Tools:
  https://www.mongodb.com/docs/database-tools/installation/installation-linux/"
command -v mongorestore >/dev/null || die "mongorestore is not installed (it comes with mongodump)."

# Working folder of a pm2 app — where its .env is loaded from.
pm2_cwd() {
  command -v pm2 >/dev/null && command -v node >/dev/null || return 0
  pm2 jlist 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const app = JSON.parse(s.slice(s.indexOf("["))).find((p) => p.name === process.argv[1]);
        if (app) process.stdout.write(app.pm2_env.pm_cwd || "");
      } catch {}
    });' "$1"
}

# KEY's value from a .env file, quotes / CR / surrounding spaces stripped.
env_get() {
  local line
  line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?$2[[:space:]]*=" "$1" | tail -n 1 || true)
  line="${line#*=}"
  line="${line%$'\r'}"
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  line="${line#\"}"; line="${line%\"}"
  line="${line#\'}"; line="${line%\'}"
  printf '%s' "$line"
}

uri_host() { sed -E 's#^mongodb(\+srv)?://([^@/]*@)?([^/?]*).*#\3#' <<<"$1"; }
uri_db()   { sed -E 's#^mongodb(\+srv)?://[^/]*/?([^?]*).*#\2#' <<<"$1"; }

# The URI without its database path, so mongorestore never infers a target
# database from it — the target is always named explicitly (--nsTo). A user
# defined inside that database keeps authenticating there (authSource), as
# it did with the path in place. (mongodb+srv takes authSource from DNS.)
uri_without_db() {
  local uri="$1" db="$2" base query
  base=$(sed -E 's#^(mongodb(\+srv)?://[^/?]*).*#\1#' <<<"$uri")
  query=$(sed -nE 's#^[^?]*\?(.*)$#\1#p' <<<"$uri")
  if [[ "$uri" == *@* && "$uri" != mongodb+srv://* && "$query" != *authSource=* ]]; then
    query="${query:+$query&}authSource=$db"
  fi
  printf '%s/%s' "$base" "${query:+?$query}"
}

abs_store() { # STORAGE_DIR as the server resolves it (default: <app>/uploads/storage)
  local dir="$1" val="$2"
  [ -n "$val" ] || val="uploads/storage"
  [[ "$val" == /* ]] || val="$dir/$val"
  realpath -m "$val"
}

# ── Staging side (needed for both copy and undo) ─────────────────────────────
STAGE_DIR="${STAGE_DIR:-$(pm2_cwd "$STAGE_APP")}"
[ -n "$STAGE_DIR" ] || die "Could not find the staging server folder (pm2 app \"$STAGE_APP\").
  Run again with STAGE_DIR=/path/to/staging-server"
STAGE_ENV="$STAGE_DIR/.env"
[ -f "$STAGE_ENV" ] || die "No .env in $STAGE_DIR"
STAGE_URI=$(env_get "$STAGE_ENV" MONGOURI)
[ -n "$STAGE_URI" ] || die "MONGOURI is empty in $STAGE_ENV"
STAGE_HOST=$(uri_host "$STAGE_URI")
STAGE_DB=$(uri_db "$STAGE_URI")
[ -n "$STAGE_DB" ] || die "Staging's MONGOURI names no database (…/<dbname>?…). Add it, so nothing can land anywhere else."

[ "$(env_get "$STAGE_ENV" STAGING)" = "true" ] || die "Staging's .env does not have STAGING=true.
  Add this line to $STAGE_ENV, then run: pm2 restart $STAGE_APP
      STAGING=true
  Without it the staging server runs scheduled backups and attendance alerts
  on the copied live data, messaging real people a second time."

# ── Undo: put staging back from the backup a copy took ───────────────────────
if [ "${1:-}" = "--undo" ]; then
  RUN_DIR="${2:-}"
  [ -n "$RUN_DIR" ] && [ -d "$RUN_DIR/staging-before/$STAGE_DB" ] \
    || die "Give the backup folder a copy printed, e.g. --undo $BACKUP_ROOT/20261210-113000"
  echo "  WRITE (overwritten): staging  $STAGE_DB @ $STAGE_HOST"
  echo "  from backup:         $RUN_DIR/staging-before"
  read -r -p "Type the staging database name ($STAGE_DB) to continue: " answer
  [ "$answer" = "$STAGE_DB" ] || die "Cancelled — nothing was changed."
  mongorestore --uri="$(uri_without_db "$STAGE_URI" "$STAGE_DB")" --gzip --drop \
    --nsInclude="$STAGE_DB.*" --dir="$RUN_DIR/staging-before"
  command -v pm2 >/dev/null && pm2 restart "$STAGE_APP" >/dev/null && echo "Restarted $STAGE_APP."
  echo "Staging is back to the backup. (Collections the copy added that staging"
  echo "did not have before are still there.)"
  exit 0
fi

# ── Live side ────────────────────────────────────────────────────────────────
LIVE_DIR="${LIVE_DIR:-$(pm2_cwd "$LIVE_APP")}"
[ -n "$LIVE_DIR" ] || die "Could not find the live server folder (pm2 app \"$LIVE_APP\").
  Run again with LIVE_DIR=/path/to/live-server"
LIVE_ENV="$LIVE_DIR/.env"
[ -f "$LIVE_ENV" ] || die "No .env in $LIVE_DIR"
[ "$(realpath "$LIVE_ENV")" != "$(realpath "$STAGE_ENV")" ] || die "Live and staging use the same .env ($LIVE_ENV)."
LIVE_URI=$(env_get "$LIVE_ENV" MONGOURI)
[ -n "$LIVE_URI" ] || die "MONGOURI is empty in $LIVE_ENV"
LIVE_HOST=$(uri_host "$LIVE_URI")
LIVE_DB=$(uri_db "$LIVE_URI")
[ -n "$LIVE_DB" ] || die "Live's MONGOURI names no database (…/<dbname>?…). Add it, so the copy reads exactly that one."

[ "$LIVE_URI" != "$STAGE_URI" ] || die "Live and staging use the SAME MONGOURI — there is no separate staging database."
if [ "$LIVE_HOST" = "$STAGE_HOST" ] && [ "$LIVE_DB" = "$STAGE_DB" ]; then
  die "Live and staging are the same database ($LIVE_DB on $LIVE_HOST)."
fi

# ── What staging will do with real people's data ─────────────────────────────
echo "Checks on staging ($STAGE_ENV):"
issues=0
if [ -n "$(env_get "$STAGE_ENV" RESENDMAIL_API_KEY)" ]; then
  warn "RESENDMAIL_API_KEY is set — what you test on staging (Add User, notifications…)"
  warn "will EMAIL the real people in the copied data. Blank it in staging's .env to stop that."
  issues=1
fi
if [ -n "$(env_get "$STAGE_ENV" WHATSAPP_TOKEN)" ]; then
  warn "WHATSAPP_TOKEN is set — staging can send WhatsApp messages to real people."
  warn "Blank it in staging's .env to stop that."
  issues=1
fi
LIVE_STORE=$(abs_store "$LIVE_DIR" "$(env_get "$LIVE_ENV" STORAGE_DIR)")
STAGE_STORE=$(abs_store "$STAGE_DIR" "$(env_get "$STAGE_ENV" STORAGE_DIR)")
if [ "$LIVE_STORE" = "$STAGE_STORE" ]; then
  warn "Live and staging share STORAGE_DIR ($LIVE_STORE) — deleting a course, file or"
  warn "photo on staging deletes the LIVE file. Give staging its own STORAGE_DIR."
  issues=1
fi
[ "$issues" = 1 ] || echo "  ok — STAGING=true, no email/WhatsApp keys, separate file storage."

# ── Confirm ──────────────────────────────────────────────────────────────────
STAMP=$(date +%Y%m%d-%H%M%S)
RUN_DIR="$BACKUP_ROOT/$STAMP"
mkdir -p "$RUN_DIR"
echo
echo "  READ  (not changed): live     $LIVE_DB @ $LIVE_HOST"
echo "  WRITE (overwritten): staging  $STAGE_DB @ $STAGE_HOST"
echo "  Backups go to:       $RUN_DIR   (free space: $(df -h "$BACKUP_ROOT" | awk 'NR==2{print $4}'))"
echo
read -r -p "Type the staging database name ($STAGE_DB) to continue: " answer
[ "$answer" = "$STAGE_DB" ] || { rmdir "$RUN_DIR" 2>/dev/null || true; die "Cancelled — nothing was changed."; }

# ── Copy ─────────────────────────────────────────────────────────────────────
echo; echo "1/3  Backing up staging…"
mongodump --uri="$STAGE_URI" --gzip --out="$RUN_DIR/staging-before"

echo; echo "2/3  Reading live…"
mongodump --uri="$LIVE_URI" --gzip --out="$RUN_DIR/live"
[ -d "$RUN_DIR/live/$LIVE_DB" ] || die "The live dump has no $LIVE_DB folder — staging was NOT changed."

echo; echo "3/3  Writing into staging…"
mongorestore --uri="$(uri_without_db "$STAGE_URI" "$STAGE_DB")" --gzip --drop \
  --nsInclude="$LIVE_DB.*" --nsFrom="$LIVE_DB.*" --nsTo="$STAGE_DB.*" \
  --dir="$RUN_DIR/live"

command -v pm2 >/dev/null && pm2 restart "$STAGE_APP" >/dev/null && echo "Restarted $STAGE_APP."

echo
echo "Done: $(ls "$RUN_DIR/live/$LIVE_DB" | grep -c '\.bson\.gz$') collections copied, live → staging."
echo "To put staging back as it was:"
echo "  bash $0 --undo $RUN_DIR"

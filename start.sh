#!/bin/bash
#
# The image runs two processes: PostgreSQL, through the official postgres
# image's entrypoint, and the replicator. This script starts both, upgrades the
# database schema, and stops both cleanly when the container is stopped.
#
# Schema upgrade. The postgres entrypoint runs /docker-entrypoint-initdb.d only
# when the data folder is empty, so a data folder written by an earlier
# replicator never receives a later schema on its own. Once PostgreSQL is up,
# this script applies jinaga-server's setup.sql and then its grant.sql, which
# gives the application user what that version of the server uses. Both are
# idempotent: a database already up to date is left as it is. They run in one
# transaction, so an upgrade that fails changes nothing.
# The replicator starts at the same time, so /health and /ready answer
# throughout, but it waits for the marker file before it opens the fact store.
# Set JINAGA_SKIP_DATABASE_SETUP=true to skip the upgrade.
#
# Signals. Docker sends SIGTERM to PID 1, which is this script. Without the
# trap below bash ignores it, and both processes are killed when the stop
# timeout expires. Instead the replicator is stopped first, so that it stops
# taking requests, and then PostgreSQL with a fast shutdown.

set -u

setup_sql=/replicator/node_modules/jinaga-server/setup.sql
grant_sql=/replicator/node_modules/jinaga-server/grant.sql
export JINAGA_DATABASE_SETUP_MARKER=/tmp/jinaga-database-setup

# A restarted container keeps its filesystem, so clear the previous run's
# outcome before the replicator can read it.
rm -f "$JINAGA_DATABASE_SETUP_MARKER"

# Database access. The embedded PostgreSQL accepts connections on its unix socket
# only, and the replicator connects through that socket, where the image trusts
# local users. So no password authenticates anything, and none is baked into the
# image. The entrypoint still wants a superuser password, and the keystore
# image's init script wants one for the application user, so each is generated
# at random on first start, or read from the environment or a file.
#
# JINAGA_POSTGRES_LISTEN_ADDRESSES, for example '*', also opens PostgreSQL to
# TCP. That is refused unless both passwords are given, through
# POSTGRES_PASSWORD and APP_PASSWORD or their _FILE forms, so a published port
# is never protected by a password that anyone can read.
secret_from() {
  # secret_from NAME: echoes the value of NAME or of the file NAME_FILE names.
  local name=$1 file_name=${1}_FILE
  local value=${!name:-} file=${!file_name:-}
  if [ -n "$value" ] && [ -n "$file" ]; then
    echo "Both $name and $file_name are set. Set one." >&2
    return 1
  fi
  if [ -n "$file" ]; then
    [ -r "$file" ] || { echo "$file_name names $file, which cannot be read." >&2; return 1; }
    value=$(<"$file")
  fi
  printf '%s' "$value"
}

listen_addresses=${JINAGA_POSTGRES_LISTEN_ADDRESSES:-}
superuser_password=$(secret_from POSTGRES_PASSWORD) || exit 1
application_password=$(secret_from APP_PASSWORD) || exit 1

if [ -n "$listen_addresses" ] && { [ -z "$superuser_password" ] || [ -z "$application_password" ]; }; then
  echo "JINAGA_POSTGRES_LISTEN_ADDRESSES opens PostgreSQL to TCP, so POSTGRES_PASSWORD and APP_PASSWORD (or POSTGRES_PASSWORD_FILE and APP_PASSWORD_FILE) must both be set." >&2
  exit 1
fi

random_secret() {
  tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32
}
[ -n "$superuser_password" ] || superuser_password=$(random_secret)
[ -n "$application_password" ] || application_password=$(random_secret)

# The entrypoint reads POSTGRES_PASSWORD, and fails if its _FILE form is set
# too, so hand it the value alone.
unset POSTGRES_PASSWORD_FILE APP_PASSWORD_FILE
export POSTGRES_PASSWORD="$superuser_password" APP_PASSWORD="$application_password"

/usr/local/bin/docker-entrypoint.sh postgres -c "listen_addresses=$listen_addresses" &
postgres_pid=$!

cd /replicator
node dist &
replicator_pid=$!

setup_database() {
  local outcome=complete
  if [ "${JINAGA_SKIP_DATABASE_SETUP:-}" = "true" ]; then
    echo "Database setup: skipped, because JINAGA_SKIP_DATABASE_SETUP is true."
    outcome=skipped
  else
    # The entrypoint first runs a temporary server to initialize an empty data
    # folder, and that server listens on the same socket as the one that stays
    # up. The entrypoint then replaces itself with the server it was started to
    # run, so the process this script started is named postgres only once the
    # temporary server has gone. Wait for that, then for the socket to answer.
    until [ "$(cat "/proc/$postgres_pid/comm" 2>/dev/null)" = postgres ] &&
        pg_isready -q -p "${PGPORT:-5432}" -U "${POSTGRES_USER:-postgres}"; do
      if ! kill -0 "$postgres_pid" 2>/dev/null; then
        return
      fi
      sleep 1
    done
    echo "Database setup: applying $setup_sql and grant.sql to $APP_DATABASE."
    # Notices report each guarded step that had nothing to do, such as an
    # extension that already exists, which on every start is noise.
    #
    # The grants come from the package, not from a list kept here, so a release
    # that adds a table or a function brings its own.
    if PGOPTIONS="-c client_min_messages=warning" psql -v ON_ERROR_STOP=1 -q -X -1 \
        -v app_user="$APP_USERNAME" \
        -U "${POSTGRES_USER:-postgres}" -d "$APP_DATABASE" -f "$setup_sql" -f "$grant_sql"; then
      echo "Database setup: complete."
    else
      echo "Database setup: FAILED, and the schema is unchanged. Fix the cause above and restart the container." >&2
      outcome=failed
    fi
  fi
  # Write the marker in one step, so the replicator never reads half of it.
  echo "$outcome" > "$JINAGA_DATABASE_SETUP_MARKER.tmp"
  mv "$JINAGA_DATABASE_SETUP_MARKER.tmp" "$JINAGA_DATABASE_SETUP_MARKER"
}

setup_database &

stop_all() {
  trap - TERM INT
  kill -TERM "$replicator_pid" 2>/dev/null
  wait "$replicator_pid" 2>/dev/null
  # SIGINT is PostgreSQL's fast shutdown: it disconnects any clients and
  # checkpoints, without waiting for sessions to end on their own.
  #
  # While the entrypoint initializes an empty data folder it ignores SIGINT, so
  # one signal sent then is lost, and the server it goes on to start would keep
  # the container up with no replicator. Repeat it until the process is gone.
  # Initialization is left to finish, because a half-initialized folder would
  # not be initialized again on the next start.
  while kill -INT "$postgres_pid" 2>/dev/null; do
    sleep 0.2
  done
  wait "$postgres_pid" 2>/dev/null
}

trap 'stop_all; exit 0' TERM INT

# If either process exits on its own, stop the other and exit with its status,
# so the container's restart policy can act instead of leaving half a
# replicator running.
wait -n "$postgres_pid" "$replicator_pid"
status=$?
echo "A replicator process exited with status $status; stopping the container." >&2
stop_all
exit "$status"

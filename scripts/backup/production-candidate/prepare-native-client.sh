#!/bin/sh
set -eu
: "${RUNNER_TEMP:?RUNNER_TEMP required}"
digest='sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7'
image=''
# Both sources must resolve the same immutable manifest; never fall back to a tag.
for candidate in "mirror.gcr.io/library/postgres@$digest" "postgres@$digest"; do
  if docker pull "$candidate"; then
    image="$candidate"
    break
  fi
done
[ -n "$image" ] || { echo 'Pinned native client unavailable from both public sources' >&2; exit 1; }
{
  printf '%s\n' '#!/bin/sh' 'set -eu'
  printf "image='%s'\n" "$image"
  cat <<'CLIENT'
if [ "${1:-}" = '--version' ]; then
  exec docker run --rm --pull=never --network none --entrypoint pg_dump "$image" --version
fi
exec docker run --rm --pull=never --network host --label xfinder.production-backup-client=true \
  -v "$PGSSLROOTCERT:/run/backup-ca.crt:ro" \
  -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE \
  -e PGSSLMODE -e PGSSLROOTCERT=/run/backup-ca.crt \
  -e PGOPTIONS -e PGCONNECT_TIMEOUT -e PGGSSENCMODE \
  --entrypoint pg_dump "$image" "$@"
CLIENT
} > "$RUNNER_TEMP/pg_dump"
chmod 700 "$RUNNER_TEMP/pg_dump"
"$RUNNER_TEMP/pg_dump" --version

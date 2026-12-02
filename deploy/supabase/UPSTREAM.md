# Vendored files from the official Supabase self-hosting stack

Source: https://github.com/supabase/supabase/tree/fb118a978cc711f1877c214f116db3c4d782a2f3/docker
(master on 2026-11-27, commit `fb118a978cc711f1877c214f116db3c4d782a2f3`), and `pg_hba.conf` from
https://github.com/supabase/postgres/blob/17.6.1.136/ansible/files/postgresql_config/pg_hba.conf.j2
(the tag of the `db` image; its Dockerfile-17 copies this file to `/etc/postgresql/pg_hba.conf`).

`scripts/check.sh` verifies the column «sha256 here». Files marked «mpdash change» differ from upstream
only in the lines under a `mpdash change` comment inside the file.

| File here | Upstream path | upstream sha256 | sha256 here | Change |
|---|---|---|---|---|
| `volumes/db/roles.sql` | `docker/volumes/db/roles.sql` | `3ad717b225daa38aa982da26750f35641eb404e1eb5e69a763c22236ab96c1b2` | `262e474137120d07a4a2ddcc31b6c91c35a98e9b4c2d7e50119c3e67c1955f05` | mpdash change: own passwords for `authenticator` / `supabase_auth_admin`, `PASSWORD NULL` for roles of removed services, statement logging off for the session (the image sets `log_statement=ddl`) |
| `volumes/db/jwt.sql` | `docker/volumes/db/jwt.sql` | `c1d3f5c01e44646c2e533c5a1c111821cc49cb5a4c2534e08cddad61d8fb0339` | `c1d3f5c01e44646c2e533c5a1c111821cc49cb5a4c2534e08cddad61d8fb0339` | – |
| `volumes/db/pg_hba.conf` | `ansible/files/postgresql_config/pg_hba.conf.j2` (supabase/postgres) | `a925911753f4975548eb4079177441c886aa22b6dd69f2b0cff98f779fb0b66a` | `1f8df0f5403de911b2be232d1249ba685c3112431432e6885f9bc56ce13528d4` | mpdash change: `reject` for the superuser and internal roles over the network |
| `volumes/api/envoy/envoy.yaml` | `docker/volumes/api/envoy/envoy.yaml` | `3697f23b0be9ec5b829f937c600eb9b878f1f778ab510b42ad5e4f14742447e9` | `f2d95f43fa6e255741fa68dd23490d8461ac11f07562b8805dd48ebb2aa71cbb` | mpdash change: `static_resources` appended – listener on the unix socket `/run/mpdash-gw/gw.sock` (mode 0660), TCP proxy to the public HTTP listener `mpdash_public` on `127.0.0.1:8001` inside the container (made by the entrypoint); no host port |
| `volumes/api/envoy/cds.yaml` | `docker/volumes/api/envoy/cds.yaml` | `b775ca60b6fe0693b81b7371b2b9da6770fc8dcb375355f3944df17c1357a97b` | `b775ca60b6fe0693b81b7371b2b9da6770fc8dcb375355f3944df17c1357a97b` | – |
| `volumes/api/envoy/lds.template.yaml` | `docker/volumes/api/envoy/lds.template.yaml` | `a99cebcc882f5da41baa94a8a632d7ac9e7ad7e0074685267095f1af6e6535fc` | `840a39c2a7e8bce98cd137a2ba9ee9a74b2e28da7c83a9f33c9072865749a395` | mpdash change: access log without query string and Referer |
| `volumes/api/envoy/docker-entrypoint.sh` | `docker/volumes/api/envoy/docker-entrypoint.sh` | `8a0c9503764de32ba39e0d81e73629457b13ec42ef19897e30e4918c996d0508` | `12adfdf8d2bba6eef5c3638270ab48f4a10616718af088b968bf0ea23ff31140` | mpdash change: template rendered by awk from `ENVIRON`, no secrets in argv; output mode 600; a copy of the listener `mpdash_public` (127.0.0.1:8001, `xff_num_trusted_hops: 1`, `skip_xff_append: true`) appended for the public unix socket, start fails if the copy cannot be made |

Image tags in `deploy/compose.yml` are taken from `docker/docker-compose.yml` of the same commit:
`supabase/postgres:17.6.1.136`, `supabase/gotrue:v2.199.0`, `postgrest/postgrest:v14.18`,
`envoyproxy/envoy:v1.39.6`, `supabase/postgres-meta:v0.100.1`, `supabase/studio:2026.11.23-sha-4a73166`.
Each is pinned by digest in `deploy/compose.yml`: the multi-arch index digest returned by Docker Hub
(`registry-1.docker.io`, `Docker-Content-Digest` of the tag) on 2026-11-27. `scripts/check.sh` fails on an image without a digest.

Not taken (removed per `docs/architecture.md` 7.3): `realtime`, `storage`, `imgproxy`, `functions`,
`supavisor` and their init SQL (`realtime.sql`, `logs.sql`, `pooler.sql`, `_supabase.sql`, `webhooks.sql`).

The Envoy config still lists clusters for the removed services; they never resolve, so those routes answer 503
inside the stack, and Caddy (`deploy/caddy/mpdash.caddy`) does not forward those paths at all.

Upgrade: bump the commit, re-copy the files, re-apply the mpdash changes, update the hashes and image tags in one PR.

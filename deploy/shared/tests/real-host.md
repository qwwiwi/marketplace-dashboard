# A run on a real throwaway server

The tests in this directory run on fakes: no kernel, no systemd, no Docker. This list proves what they
cannot. Only on a fresh Ubuntu 24.04 server (x86-64, 8 CPU, 16 GB RAM, 100 GB disk) that is deleted afterwards:
it is rebooted and broken on purpose. Never on a server with real data.

Docker and Caddy are installed as in INSTRUCTION.md, with four test domains pointing to `<SERVER_IP>`.
Everything runs as root (`sudo -i`). Keys may be dummy strings, the two bot tokens must be of two test bots.
Write down the output of every step; a step that differs from «Expect» is a finding.

## 1. Two installs: `mpdash` and the demo `demo`

Install `mpdash` by docs/deploy-shared.md (steps 1-6, 10), then `demo` by «Вторая установка» with
`MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 MPDASH_MARKETPLACES=ozon` («Демо»: no key file at all). Then:

```bash
A=/srv/mpdash/src/deploy/shared; B=/srv/mpdash-demo/src/deploy/shared
CB="docker compose -p mpdash-demo -f $B/compose.yml --env-file /srv/mpdash-demo/secrets/stack.env"
$A/smoke.sh --caddy; $B/smoke.sh --caddy
for t in iptables ip6tables; do $t -S INPUT; $t -t mangle -S PREROUTING; $t -t mangle -S FORWARD; done | grep MPDASH-FW
$A/mpdash-fw.sh status; $B/mpdash-fw.sh status
```

Expect: `smoke: PASS` twice; every rule names one bridge in full (no `+`), 18 rules per install; `active` twice.
This is also the proof that the rules read back from the real iptables (nft) exactly as they are recorded.

## 2. No worker in the demo

```bash
$CB config | grep -A3 'deploy:'
$CB up -d; $CB up -d worker; $CB ps -a --format '{{.Service}}'
```

Expect: `replicas: 0` at the worker; no `worker` in the last list.

Load the demo data with the command of docs/demo-data.md, once for `demo` (expect silence) and once with the
paths of `mpdash` (expect `STOP: not a demo install`).

## 3. Isolation both ways

A service on the host, a foreign container and a foreign bridge with a similar name:

```bash
python3 -m http.server 9101 --bind 0.0.0.0 >/dev/null 2>&1 &
docker network create -o com.docker.network.bridge.name=br-mpd-old foreign
docker run -d --name foreign-web --network foreign -p 9102:80 nginx:alpine
IP="$(hostname -I | awk '{print $1}')"
probe() { docker exec "$1" node -e 'const s=require("net").connect({host:process.argv[1],port:+process.argv[2],timeout:3000});s.on("connect",()=>{console.log("OPEN");process.exit()});for(const e of ["timeout","error"])s.on(e,()=>{console.log("closed");process.exit()})' "$2" "$3"; }
addr() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$1" | awk '{print $1}'; }
for c in mpdash-api-1 mpdash-bot-1 mpdash-demo-api-1 mpdash-demo-bot-1; do for p in 22 443 9101 9102; do echo "$c $p $(probe "$c" "$IP" "$p")"; done; done
probe mpdash-api-1 "$(addr mpdash-demo-db-1)" 5432; probe mpdash-demo-api-1 "$(addr mpdash-db-1)" 5432
docker exec foreign-web wget -qO- -T 3 "http://$IP:9101/" | head -n 1
```

Expect: `closed` in every line of the loop and for both databases; the last command answers (the foreign
bridge `br-mpd-old` is not caught by our rules).

## 4. Reboot

```bash
reboot
```

Then set the variables and functions of steps 1 and 3 again and run:

```bash
systemctl is-active docker mpdash-fw mpdash-fw-demo
systemctl show -p ActiveEnterTimestampMonotonic mpdash-fw mpdash-fw-demo docker
$A/smoke.sh --caddy; $B/smoke.sh --caddy
```

Expect: `active` three times, both firewall units earlier than Docker, `smoke: PASS` twice.

## 5. Broken firewall unit of the named install

First without its scripts (not the whole `src`: db and api-gw mount files from it), then with a unit that fails. `docker.service` and `mpdash` must not notice either.

```bash
mkdir /root/away; mv $B/lib.sh $B/mpdash-fw.sh $B/watchdog.sh /root/away/; reboot
iptables -S INPUT | grep MPDASH-FW-DEMO                 # expect: 3 rules, the containers run behind them
mv /root/away/* $B/

mkdir -p /etc/systemd/system/mpdash-fw-demo.service.d
printf '[Service]\nExecStart=\nExecStart=/bin/false\n' >/etc/systemd/system/mpdash-fw-demo.service.d/break.conf
reboot
sleep 60; systemctl is-active docker mpdash-fw mpdash-fw-demo   # expect: active active failed
docker ps --format '{{.Names}}'                                 # expect: mpdash-…, no mpdash-demo-…
journalctl -b -u docker -u mpdash-fw-demo -u mpdash-fw-demo-failed -o short-precise | tail -n 60
```

From the journal write down how many seconds the containers of the demo ran before they were stopped: this is the
known window. Expect about 5 seconds for everything but the database, which stops last and has 30. Run `reboot` once
more: expect that they do not start at all. Repair (the watchdog has left its flag if this took more than 5 minutes;
with the flag `up.sh` says `the watchdog stopped this install`):

```bash
rm -r /etc/systemd/system/mpdash-fw-demo.service.d; systemctl daemon-reload
rm -f /srv/mpdash-demo/state/watchdog.stopped
$B/up.sh; $B/smoke.sh --caddy                                   # expect: smoke: PASS
```

## 6. Docker restart

```bash
systemctl restart docker; sleep 60
$A/mpdash-fw.sh status; $B/mpdash-fw.sh status; $A/smoke.sh; $B/smoke.sh
```

Expect: `active` and `PASS` for both.

## 7. An install cut off half-way

On a third install, `cut` (`MPDASH_INSTANCE=cut MPDASH_PORT_BASE=18330`), run `up.sh` and take the power away (hard
reset in the provider's panel) after `mpdash-fw: written:`, again during `docker load`, again after the first
container started. After each reset run the same command. Expect: it goes on and ends with `smoke: PASS`; no
`not recorded by up.sh`.

Busy xtables lock: on `cut`, `sed -i '1i iptables filter jump -A INPUT -i br-cut+ -j MPDASH-FW-CUT' /srv/mpdash-cut/state/fw-installed; iptables -I INPUT -i br-cut+ -j MPDASH-FW-CUT`,
then run its `up.sh` with the lock held from the moment it looks for the old rule. Held earlier, the lock would stop
`up.sh` at its first check and the removal would never run. A wrapper in front of `iptables` takes it in time (only the
legacy backend has this lock, `iptables -V` says which one runs):

```bash
mkdir -p /root/lockbin
cat >/root/lockbin/iptables <<'EOF'
#!/bin/bash
# The first look at the old rule takes the lock for 60 seconds; the locks of up.sh (7-9) are not handed on.
if [[ "$*" == *"-C INPUT -i br-cut+ "* && ! -e /root/lockbin/held ]]; then
  touch /root/lockbin/held
  flock /run/xtables.lock sleep 60 >/dev/null 2>&1 7>&- 8>&- 9>&- &
  sleep 1
fi
exec /usr/sbin/iptables "$@"
EOF
chmod +x /root/lockbin/iptables
PATH="/root/lockbin:$PATH" /srv/mpdash-cut/src/deploy/shared/up.sh   # expect: STOP ... the old rules could not be removed
grep -c 'br-cut+' /srv/mpdash-cut/state/fw-installed                 # expect: 1
sleep 60; /srv/mpdash-cut/src/deploy/shared/up.sh                    # expect: smoke: PASS
grep -c 'br-cut+' /srv/mpdash-cut/state/fw-installed                 # expect: 0
rm -r /root/lockbin
```

Only now `rollback.sh` of `cut` (the exercise above needs its chain and its record): the other two stay at
`smoke: PASS`, and the image that `cut` shared with them is still there (`docker image ls mpdash-app`).

## 8. The import line of another stack

Two of our installs: on a host without the line kill `$A/caddy-add.sh --add-import` right after `reloading (systemctl reload caddy)`, run `$B/caddy-add.sh`, then
`$A/caddy-add.sh` again while `curl` asks the site of `B` every second. Expect: `B` answers all the time, then `smoke: PASS` with `--caddy` twice.

Another stack:

```bash
cp -a /etc/caddy/Caddyfile /root/Caddyfile.bak
sed -i '\#^import /etc/caddy/sites/#d' /etc/caddy/Caddyfile; systemctl reload caddy
$B/smoke.sh                                             # expect: FAIL, the line is gone
cp -a /root/Caddyfile.bak /etc/caddy/Caddyfile; systemctl reload caddy
$B/smoke.sh --caddy                                     # expect: PASS
```

## 9. Leaving the demo

Put the two Ozon key files (dummy, no Wildberries file) into `/srv/mpdash-demo/secrets`, then kill the script between its moves:

```bash
unset MPDASH_DEMO
$B/leave-demo.sh & while [ ! -e /srv/mpdash-demo/demo-*/db ]; do :; done; kill -9 $!
grep MPDASH_DEMO /srv/mpdash-demo/state/instance        # expect: MPDASH_DEMO=1 (or 0 if it was faster than the kill)
$B/leave-demo.sh; $B/up.sh; $B/smoke.sh
ls /srv/mpdash-demo/demo-*                              # expect: one directory with db, db-config, backups
$CB ps --format '{{.Service}}' | grep worker            # expect: worker (its Wildberries secret is /dev/null)
$CB exec -T worker sh -c 'wc -c </run/secrets/wildberries-api.key; env | grep MARKETPLACES'   # expect: 0, ozon
```

`leave-demo.sh` was faster than the kill: it says `is not a demo`, which is right. The load command of
docs/demo-data.md must now answer `STOP: not a demo install`.

Over to the data of a collector and back (docs/demo-to-ingest.md), without key files. First back to
the demo from the state above. The outbox is a made-up one from `node apps/worker/test/golden-outbox.ts DIR`, copied to `/srv/outbox-test`; its `cursor` says client `demo`, so the first try is refused:

```bash
$B/return-to-demo.sh && $B/up.sh                         # expect: smoke: PASS, the demo shop is back
rm /srv/mpdash-demo/secrets/ozon-seller-api.env /srv/mpdash-demo/secrets/ozon-performance-api.env
groupadd --system outbox-test; chgrp -R outbox-test /srv/outbox-test; chmod 2750 /srv/outbox-test; chmod 640 /srv/outbox-test/*
$B/leave-demo.sh --outbox /srv/outbox-test              # expect: STOP ... trial data ... Nothing changed
sed -i 's/"client":"demo"/"client":"test"/' /srv/outbox-test/cursor
$B/leave-demo.sh --outbox /srv/outbox-test && $B/up.sh  # expect: smoke: PASS, worker: no way out, worker reads the outbox
$CB exec -T worker sh -c 'id; touch /outbox/x'          # expect: the group of the directory; Read-only file system
$CB exec -T db psql -h localhost -U supabase_admin -d postgres -Atc 'select status, count(*) from ops.ingest_unit group by 1'   # expect: applied, without any command
$B/return-to-demo.sh & while [ ! -e /srv/mpdash-demo/state/switching ]; do :; done; kill -9 $!
$B/up.sh                                                # expect: STOP: return-to-demo.sh was cut off
$B/return-to-demo.sh && $B/up.sh && $B/smoke.sh --caddy # expect: smoke: PASS, the demo shop and its accounts are back
ls -d /srv/mpdash-demo/real-*/db /srv/mpdash-demo/demo-*  # expect: two real ones; no demo-*
```

## 10. Rollback

```bash
$B/rollback.sh; $A/smoke.sh --caddy                     # expect: PASS
$A/rollback.sh
iptables-save | grep MPDASH-FW; ls /etc/systemd/system | grep mpdash; ls /etc/caddy/sites   # expect: nothing of ours
systemctl list-units --all 'mpdash-fw*'                 # expect: 0 loaded units
systemctl is-active docker                              # expect: active
```

Delete the server.

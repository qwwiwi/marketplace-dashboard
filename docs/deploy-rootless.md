# Выкладка базы в rootless Docker (дополнительный вариант)

Дополнительный вариант: свой rootless Docker отдельного пользователя вместо системного. Он сложнее основного (`docs/deploy-shared.md`) и нужен, только если на сервере нельзя пользоваться системным Docker, а рядом работают чувствительные к задержкам сервисы – ниже «соседние сервисы» (`neighbour`, `NB_` в скриптах). Здесь выкладываются база, вход и шлюз; `web`, `api`, `worker`, `mcp` и `bot` описаны только в `deploy/shared/`.

Команды на сервере – `ssh root@<SERVER_IP>`. Каждый шаг системного уровня (фазы 1 и 3) – только с согласия владельца сервера.

Домены. `mpdash.example.com` и `mpdash-mcp.example.com` здесь – примеры, и этот вариант сам их не подставляет. До сборки замените их своими в файлах `deploy/.env.example`, `deploy/caddy/mpdash.caddy`, `deploy/root/phase3-caddy.sh`, `deploy/root/caddy-config-diff.py` и в их тестах, затем сохраните правку коммитом. В основном варианте (`docs/deploy-shared.md`) домены задаются одной командой.

Три правила всей выкладки:

- root не читает и не запускает ничего из `/home/mpdash` – этот каталог доступен на запись `mpdash`. Системные файлы (drop-in systemd, vhost Caddy) root ставит только из своей копии `/root/mpdash-m1/stage/`, сверенной по sha256 с проверенным коммитом (раздел «Подготовка»), и только скриптами `deploy/root/` оттуда;
- любой «стоп» ниже – остановиться и написать владельцу, ничего не обходить;
- откат убирает только то, что добавила эта выкладка (раздел «Откат»), поэтому фаза 0 записывает исходное состояние.

Что в репозитории:

| Путь | Что это |
|---|---|
| `deploy/compose.yml` | урезанный официальный Supabase (коммит `fb118a9`): `db`, `auth`, `rest`, `api-gw`; `meta` + `studio` – профиль `admin`; ни один сервис не публикует порт на хосте, `api-gw` – только через unix-сокет `/srv/mpdash-gw/gw.sock` |
| `deploy/.env.example` | шаблон без значений; реальный файл создаёт `gen-secrets.sh` на сервере |
| `deploy/supabase/` | файлы upstream (Envoy, init SQL, `pg_hba.conf`), хеши и правки mpdash – `UPSTREAM.md` |
| `db/migrations/` | миграции `0001`–`0013`: схемы `raw/core/mart/ops/app`, роли, RLS |
| `deploy/caddy/mpdash.caddy` | vhost `mpdash.example.com` и `mpdash-mcp.example.com` |
| `deploy/systemd/` | делегация cgroup для uid 1002, таймер бэкапа |
| `deploy/scripts/` | `preflight.sh`, `bootstrap.sh`, `migrate.sh`, `set-role-passwords.sh`, `healthcheck.sh`, `backup.sh`, `restore-test.sh` |
| `scripts/check.sh` | локальные проверки (вывод – в PR) |

Лимиты (MiB): `db` 1536, `auth` 256, `api-gw` 256, `rest` 128 – итого 2176 при `MemoryMax=4G`; `meta` 256 + `studio` 768 запускаются только на время работы.

## Подготовка. Root-копия скриптов и решения владельца

Root запускает только скрипты из своей копии `/root/mpdash-m1/stage`, сверенной по sha256 с проверенным коммитом: каждая фаза – скрипт `deploy/root/*.sh` с `set -euo pipefail`, каждая проверка при провале делает `exit 1` (`stop` в `deploy/root/common.sh`; «echo СТОП» с продолжением больше нет нигде). Скрипты ничего не перезаписывают: путь должен отсутствовать (даже висячей ссылки), файлы создаются через `link(2)`. Каждый созданный объект (файл с sha256, каталог, ACL, drop-in, юнит, образ, ссылка сокета, временный `policy-rc.d`) сразу пишется в журнал `/root/mpdash-m1/journal.tsv` – откат убирает только его. Шаги можно прервать и продолжить: каждый запуск – один шаг, повтор уже сделанного шага остановится на «уже существует».

На рабочем компьютере, в checkout после ревью (`C` – тот же коммит):

```bash
C=<проверенный коммит>
files="deploy/systemd/user@1002.service.d/delegate.conf deploy/systemd/user@1002.service.d/mpdash-data.conf
  deploy/systemd/mpdash-m1-egress.service deploy/nft/mpdash-egress.nft.in deploy/caddy/mpdash.caddy
  deploy/apparmor/rootlesskit.apparmor deploy/root/common.sh deploy/root/phase0-snapshot.sh
  deploy/root/phase1-system.sh deploy/root/publish-gw-socket.sh deploy/root/phase3-caddy.sh
  deploy/root/caddy-config-diff.py deploy/root/rollback.sh deploy/root/io-cap-check.sh deploy/root/config.env.example"
for f in $files; do
  git show "$C:$f" | shasum -a 256 | sed "s|-\$|$(basename "$f")|"
done > root-files.sha256                                   # хеши – и в комментарий PR
ssh root@<SERVER_IP> 'install -d -m 700 -o root -g root /root/mpdash-m1 /root/mpdash-m1/stage'
for f in $files; do git show "$C:$f" | ssh root@<SERVER_IP> "cat > /root/mpdash-m1/stage/$(basename "$f")"; done
ssh root@<SERVER_IP> 'cd /root/mpdash-m1/stage && sha256sum -c -' < root-files.sha256   # все OK, иначе стоп
ssh root@<SERVER_IP> 'cd /root/mpdash-m1 && chown root:root stage/* && chmod 600 stage/* && chmod 700 stage/*.sh stage/*.py'
```

`/root/mpdash-m1/config.env` (root, 600) – из `stage/config.env.example`, все решения владельца вписаны (размеры, резервы, потолки I/O, адреса и порты соседних сервисов, окно Caddy); скрипты отказываются работать с файлом, где остался хоть один плейсхолдер.

## Фаза 0. Снимок «до» (root, только чтение)

```bash
ssh root@<SERVER_IP>
MPDASH_NB_UNITS="<<PLACEHOLDER: юниты соседних сервисов на сервере через пробел>>" /root/mpdash-m1/stage/phase0-snapshot.sh
# последняя строка "phase 0 OK"; иначе – список «СТОП: …» (и before/stops.txt), exit 1: вопрос владельцу
```

Скрипт пишет `before/*` (700): ресурсы (`nproc`, `free`, `MemTotal`, `lsblk` с `MAJ:MIN`, ФС `/var/lib` и `/srv`), службы, `ss -H -lntup` (снимок для сравнения в фазе 4), юнит и PID Caddy, копию Caddyfile и sha256 всего `/etc/caddy`, `id` пользователя, ACL docker-сокета, subuid, версию docker-ce, процессы UID 1002, linger, свойства `user-1002.slice`, AppArmor, наличие `setfacl/getfacl/nft`, пути и cgroup юнитов соседних сервисов. Не записанная часть (ошибка `ss`, `systemctl`) – тоже стоп. Стоп, если: меньше 4 ядер; `mpdash` в привилегированной группе или в ACL docker-сокета; у UID 1002 есть процессы; Caddy слушает TCP кроме 80/443 (admin на TCP) или `ExecReload` – не `caddy reload`; Caddy не от `caddy` или `/srv` ему недоступен; `mpdash` уже есть в `/etc/caddy`; уже существует любой путь, который создаст выкладка (`user@1002.service.d`, drop-in slice, юнит тома, `mpdash-m1-egress.service`, `/etc/mpdash-m1`, `/var/lib/mpdash-m1`, `/srv/mpdash-data`, `/srv/mpdash-gw`, `/srv/mpdash-gw-private`, `/usr/sbin/policy-rc.d`); нет пакета `acl`, `/srv` с `noacl` или не `root:root 755`.

## Фаза 1. Системный уровень (root, только с OK владельца)

Порядок шагов `stage/phase1-system.sh STEP` (каждый – отдельный запуск, `cd /root/mpdash-m1`):

```bash
cd /root/mpdash-m1
# 0. Резерв соседних сервисов – ДО любой установки и до выделения места; ничего не меняет:
#    RAM − MemoryMax 4G ≥ MPDASH_NB_RESERVE_MEM_MB; половина ядер вне квоты ≥ MPDASH_NB_RESERVE_CPUS;
#    свободно на ФС /var/lib/mpdash-m1 − полный образ ≥ MPDASH_NB_RESERVE_DISK_MB
stage/phase1-system.sh reserve
# 1. Пакеты rootless Docker (+ acl, nftables, если их нет): симуляция apt, затем установка под policy-rc.d
stage/phase1-system.sh packages
# 2. subuid/subgid: MPDASH_SUBID_RANGE без пересечения с уже выданными
stage/phase1-system.sh subids
```

`packages`: стоп, если в симуляции есть `Remv`, обновление стоящего пакета (`Inst … [версия]`) или пакет вне списка и не подтверждённый в `MPDASH_APT_DEPS_OK` после чтения `apt-sim.txt`. Скрипты пакетов могут запускать и перезапускать службы, поэтому на время установки стоит `policy-rc.d` с кодом 101 – **только если его не было** (иначе стоп: чужая политика), созданный через `link(2)`, с ловушкой `EXIT/INT/TERM`: удаляется только файл с тем же inode и sha256, что создал этот запуск (подменённый – остаётся, стоп); созданный файл сразу в журнале, так что и после `kill -9` откат уберёт только свой. PID и время старта каждой службы и каждого контейнера до и после сравниваются – различие = стоп.

3. Код на сервер – клон от имени `mpdash` (доступ к репозиторию нужен только на чтение):

```bash
sudo -u mpdash git clone <адрес репозитория> /home/mpdash/app
sudo -u mpdash git -C /home/mpdash/app checkout <проверенный коммит>
```

Дальше root использует только файлы из `/root/mpdash-m1/stage`:

```bash
cd /root/mpdash-m1
# 4. Том стека (6b ниже) – с RequiresMountsFor для user@1002
stage/phase1-system.sh volume
# 5. Делегация cgroup – только для uid 1002 (drop-in в каталоге, созданном шагом volume)
stage/phase1-system.sh delegate
# 6. Общий потолок стека: не больше половины ядер, без swap, вес CPU и диска вдвое ниже
#    соседних сервисов, BPS и IOPS для ПОДТВЕРЖДЁННЫХ MAJ:MIN – диска под /var/lib/mpdash-m1 (MPDASH_IO_DISK из
#    lsblk.txt, скрипт сверяет со своим расчётом) и loop-тома
stage/phase1-system.sh limits     # io.max: обе строки rbps/wbps/riops/wiops числами, memory.swap.max 0, иначе стоп
# 6c. Сокет шлюза (ниже)
stage/phase1-system.sh gateway
# 7. Пользовательские сервисы без входа в систему (если linger ещё не включён)
stage/phase1-system.sh linger
# 8. Перезапуск менеджера только этого пользователя: стоп, если у UID 1002 есть другие процессы
stage/phase1-system.sh user-restart   # контроллеры cpu io memory pids делегированы, io-cap-check OK, иначе стоп
```

Пока у UID 1002 нет процессов, `user-1002.slice` не активен и значений ядра у него нет, поэтому `limits` только задаёт свойства, а `io.max` и `memory.swap.max` проверяет `stage/io-cap-check.sh` – в шаге `user-restart` и **перед каждым стартом** `user@1002` (`ExecStartPre=+` в `mpdash-data.conf`): номер loop-устройства после перезагрузки может смениться, и тогда без полного потолка на новом устройстве менеджер пользователя (весь стек) не стартует, а не работает без ограничения I/O. Новый потолок в этом случае – только с OK владельца (`rollback.sh` части slice, затем `limits`).

Диск. Квота пользователя на uid 1002 не покрывает тома Docker: в rootless их файлы принадлежат subuid. Поэтому жёсткий потолок – отдельная файловая система фиксированного размера `/srv/mpdash-data` для данных Docker (`/srv/mpdash-data/docker`) и бэкапов (`/srv/mpdash-data/backups`, значение `MPDASH_BACKUP_DIR` по умолчанию); стек не может занять на общем диске больше её размера. Точка монтирования – вне `/home/mpdash`, чтобы root не монтировал по пути, который пользователь может подменить ссылкой.

6b. `phase1-system.sh volume`: сначала тот же расчёт резерва, что в шаге `reserve`; свободное место на **той ФС, где ляжет образ**, минус **полный** размер образа должно оставить `MPDASH_NB_RESERVE_DISK_MB` – иначе стоп **до** `fallocate`. Каталог `/var/lib/mpdash-m1`, образ, `/srv/mpdash-data` и юнит `srv-mpdash\x2ddata.mount` должны отсутствовать (ничего не перезаписывается, всё – в журнал). Drop-in `user@1002.service.d/mpdash-data.conf` из stage задаёт `RequiresMountsFor=/srv/mpdash-data`: менеджер пользователя (и его Docker) без тома не стартует и не пишет на общий диск. `preflight.sh` проверяет реальную точку монтирования (`findmnt`: том – loop, `DockerRootDir` и `MPDASH_BACKUP_DIR` разрешаются именно в него), `RequiresMountsFor`, `io.max` для обоих устройств и `memory.swap.max = 0`.

Куда ядро фактически относит I/O loop-тома (к loop-устройству, к диску под образом или к обоим) – проверить **на стенде с той же схемой дисков** до выкладки: под нагрузкой `fio` внутри `/srv/mpdash-data` смотреть `io.stat` slice по обоим `MAJ:MIN`; потолки стоят на обоих, поэтому любой вариант ограничен.

Задержка соседних сервисов. На pull, первом старте и первом бэкапе mpdash идёт под предохранителем `nb-guard` (`deploy/scripts/lib.sh` `nb_guard`): он раз в секунду читает PSI cgroup соседних сервисов (`cpu/io/memory.pressure`, `some avg10`); выше `MPDASH_NB_PSI_MAX` или при нечитаемом PSI шаг убивается и останавливается только mpdash (`compose stop`, `mpdash-backup.service`), без PSI и порога, а также если соседний сервис уже выше порога, шаг не стартует. Шаг идёт в своей группе процессов: убивается вся группа – и `docker`, и плагин `docker compose` (TERM, через `MPDASH_GUARD_KILL_WAIT` секунд, по умолчанию 10, – KILL), и только когда в группе никого не осталось, идёт `compose stop`. Прерывание самого предохранителя (Ctrl-C, обрыв ssh) тоже сначала убивает группу шага. Переменные – в `~/.bashrc` пользователя (фаза 2).

Шлюз. Caddy ходит в `api-gw` не через TCP (к `127.0.0.1` подключается любой процесс сервера, а свободный порт может занять любой пользователь), а через unix-сокет. Новых групп и рестарта Caddy нет – доступ дают POSIX ACL:

- Envoy создаёт сокет в **приватном** каталоге `/srv/mpdash-gw-private` (bind mount в `/run/mpdash-gw`, `deploy/compose.yml`): `mpdash`, `0700`, default ACL `d:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::---`. Envoy ставит сокету `mode: 432` (`0660`): групповые биты отражают ACL mask, запись `group::---` сохраняет запрет для группы, `caddy` получает `rw-`.
- Caddy открывает `/srv/mpdash-gw/gw.sock` в **публичном** каталоге `root:root`, `0700` с ACL `u:caddy:rx,g::---,m::rx,o::---` (`stat` покажет `750` – это mask). `mpdash` в него не пишет и подменить имя, которое открывает Caddy, не может (Caddy разрешает путь при каждом соединении).
- Сокет в публичный каталог публикует root: `deploy/root/publish-gw-socket.sh` – жёсткая ссылка под временным именем через `ln -P -T`, проверка уже созданной ссылки (тип socket, не symlink, UID 1002, ACL только `u:caddy:rw-`) и атомарная замена `gw.sock` (`mv -T`). Оба каталога – на одной ФС. До первой успешной публикации `gw.sock` в публичном каталоге нет – публичный прокси закрыт (502). После **каждого** пересоздания контейнера `api-gw` (новый inode сокета) публикацию повторить, иначе снова 502.

`preflight.sh` проверяет владельцев, режимы, родителя, одну ФС и ACL обоих каталогов численно (`getfacl -cpn`), `healthcheck.sh` – ещё и ACL сокета:

```bash
# 6c. stage/phase1-system.sh gateway: оба каталога создаются mkdir (падает, если есть), всё – в журнал
#   /srv/mpdash-gw          root:root 0700 + setfacl -m 'u:caddy:rx,g::---,m::rx,o::---'
#   /srv/mpdash-gw-private  mpdash 0700 + setfacl -m 'd:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::---'
# затем сверка getfacl -cpn с ожидаемым численно и одна ФС (иначе стоп)
getfacl -cpn /srv/mpdash-gw /srv/mpdash-gw-private              # user:<uid caddy>:r-x, mask::r-x; default:user:<uid caddy>:rw-
```

Исходящие UID 1002 – только если `preflight.sh` в фазе 2 нашёл listener соседних сервисов, доступный из-под UID 1002 (иначе шаг не нужен). Отдельная таблица `inet mpdash_m1` (`deploy/nft/mpdash-egress.nft.in`): `reject` только для сокетов UID 1002 к `127.0.0.0/8`, `::1` и приватным адресам соседних сервисов на её портах; чужие таблицы и правила не читаются и не меняются. Грузит её юнит `mpdash-m1-egress.service` до `user@1002.service`, `stop` удаляет ровно эту таблицу (откат):

```bash
# 6d. root, с OK владельца; MPDASH_NB_ADDRS4 и MPDASH_NB_PORTS – из before/ss.txt, в config.env.
# Стоп, если таблица mpdash_m1 уже есть; шаблон проверяется nft -c до загрузки; файлы и юнит – в журнал
stage/phase1-system.sh egress     # egress OK: … ровно два правила skuid 1002
```

Дополнительно в коде – ограничитель размера: `backup.sh` и `restore-test.sh` отказываются работать, если на диске останется меньше `MPDASH_MIN_FREE_MB` (по умолчанию 5120), `healthcheck.sh` падает, если база с WAL больше `MPDASH_DB_MAX_MB` (10240) или бэкапы больше `MPDASH_BACKUP_MAX_MB` (20480); WAL ограничен `max_wal_size=1GB`, архивирование выключено. Значения по умолчанию – сверить с `df.txt` и подтвердить у владельца. Потолок I/O – `IOReadBandwidthMax`/`IOWriteBandwidthMax` выше, `preflight.sh` требует их в `io.max`.

## Фаза 2. Стек (пользователь mpdash)

Вход – отдельной сессией пользователя (нужны `XDG_RUNTIME_DIR` и user bus): `machinectl shell mpdash@` или ssh под этим пользователем. `sudo -iu` для `systemctl --user` не подходит.

Первым делом – закрепить собственный rootless-сокет. `DOCKER_CONTEXT` в Docker CLI важнее `DOCKER_HOST`, поэтому он должен быть снят; ни одна команда `docker` не запускается до этих строк (скрипты сами проверяют то же и отказываются работать, `deploy/scripts/lib.sh`):

```bash
unset DOCKER_CONTEXT
export DOCKER_HOST=unix:///run/user/1002/docker.sock
# Данные Docker – на томе стека (фаза 1, 6b), до первого запуска демона
mkdir -p ~/.config/docker && printf '{"data-root": "/srv/mpdash-data/docker"}\n' > ~/.config/docker/daemon.json
printf 'unset DOCKER_CONTEXT\nexport DOCKER_HOST=unix:///run/user/1002/docker.sock\n' >> ~/.bashrc
# Сеть rootless – ДО установщика: он сам пишет docker.service и сразу запускает
# демон, поэтому drop-in должен уже лежать. slirp4netns с закрытым loopback хоста, явно.
mkdir -p ~/.config/systemd/user/docker.service.d
printf '[Service]\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=true\n' \
  > ~/.config/systemd/user/docker.service.d/net.conf
# Rootless Docker (один раз)
dockerd-rootless-setuptool.sh install
pgrep -a rootlesskit                          # --net=slirp4netns ... --disable-host-loopback, иначе стоп
docker context show                           # default – значит, работает DOCKER_HOST, а не сохранённый контекст
```

Если установщик просит профиль AppArmor (Ubuntu 24.04 с включённым AppArmor) – стоп, OK владельца. Root не берёт ни файл, ни путь из сообщения установщика (его запускал обычный пользователь): профиль собирается только из шаблона `stage/rootlesskit.apparmor`, сверенного по sha256 (раздел «Подготовка»), для бинарника из пакета, и только добавляется (`-a`), никогда не заменяет уже загруженный профиль другого сервиса:

```bash
# root: бинарник из пакета docker-ce-rootless-extras, root:root 755; файла профиля нет и профиль
# не загружен (иначе стоп); профиль из stage-шаблона, файл через link(2), apparmor_parser -a; в журнал
cd /root/mpdash-m1 && stage/phase1-system.sh apparmor
cat /etc/apparmor.d/usr.bin.rootlesskit   # сверить с текстом установщика: путь бинарника, flags=(unconfined), userns
```

Шаг `apparmor` в коде: `deploy/root/phase1-system.sh`, `step_apparmor`.

Без `systemctl restart apparmor` и без `apparmor_parser -r`. После этого повторить `dockerd-rootless-setuptool.sh install`.

Сеть стека: сеть compose – `internal: true` (`deploy/compose.yml`), у контейнеров нет маршрута наружу вовсе – ни к хосту, ни к `10.0.2.2` slirp, ни к соседним сервисам. До старта `preflight.sh` сам проверяет из-под UID 1002 приватные адреса и порты соседних сервисов (с положительным и отрицательным контролем зонда; ошибка зонда – FAIL, не «нет доступа»). Если listener соседних сервисов доступен из-под UID 1002 – стоп: сначала правило исходящих для этого UID (фаза 1, шаг `egress`), потом повтор preflight. После старта `healthcheck.sh` повторяет проверку из контейнера с рабочим контрольным соединением, root сравнивает успешные снимки `ss -H -lntup` до и после (фаза 4).

```bash
systemctl --user enable docker
# Каталоги соседних сервисов из before/neighbour-paths.txt – доступа к ним быть не должно:
export MPDASH_FOREIGN_PATHS=<<PLACEHOLDER: пути соседних сервисов через двоеточие>>
echo "export MPDASH_FOREIGN_PATHS=$MPDASH_FOREIGN_PATHS" >> ~/.bashrc
# Порты и приватные адреса, на которых слушают соседние сервисы (before/ss.txt): preflight.sh (до старта,
# из-под UID 1002) и healthcheck.sh (из контейнера) проверяют, что до них не достать; без них оба падают.
export MPDASH_FOREIGN_PORTS="<<PLACEHOLDER: порты соседних сервисов через пробел из ss.txt>>"
export MPDASH_HOST_PROBE_ADDRS="<<PLACEHOLDER: приватные адреса хоста из ss.txt, кроме 127.0.0.1 (например 172.17.0.1 системного Docker)>>"
printf 'export MPDASH_FOREIGN_PORTS="%s"\nexport MPDASH_HOST_PROBE_ADDRS="%s"\n' "$MPDASH_FOREIGN_PORTS" "$MPDASH_HOST_PROBE_ADDRS" >> ~/.bashrc
# Предохранитель задержки соседних сервисов для pull, первого старта и первого бэкапа:
# cgroup соседних сервисов (её PSI читается без прав) и порог доли времени простоя, %.
export MPDASH_NB_CGROUP="<<PLACEHOLDER: /sys/fs/cgroup/... – cgroup юнитов соседних сервисов из neighbour-paths.txt>>"
export MPDASH_NB_PSI_MAX="<<PLACEHOLDER: порог some avg10, % – решение владельца>>"
printf 'export MPDASH_NB_CGROUP="%s"\nexport MPDASH_NB_PSI_MAX="%s"\n' "$MPDASH_NB_CGROUP" "$MPDASH_NB_PSI_MAX" >> ~/.bashrc

# Обязательные проверки до старта: нет доступа к системному Docker, admin API Caddy,
# чужим домашним каталогам и каталогам соседних сервисов; свой rootless-сокет, DOCKER_CONTEXT снят; лимиты cgroup в силе;
# каталоги сокета шлюза /srv/mpdash-gw-private и /srv/mpdash-gw (владельцы, режимы, ACL численно, одна ФС).
cd ~/app && deploy/scripts/preflight.sh      # последняя строка PREFLIGHT: PASS, иначе стоп
# Только после PASS: в образе db есть утилиты для учения по восстановлению
docker run --rm --network none --log-driver none --entrypoint bash \
  supabase/postgres:17.6.1.136@sha256:f371b5f3f2ac0a05703f33d6e6134515fb2498cab708fb948a0aeb7481467c00 -c 'command -v initdb pg_ctl pg_restore psql'

# Первый запуск (preflight повторяется внутри)
deploy/scripts/bootstrap.sh     # секреты (700/600), pull, up, миграции, пароли ролей, healthcheck

# Образы закреплены по digest в compose.yml; сверка того, что скачано
docker image ls --digests --format '{{.Repository}}:{{.Tag}} {{.Digest}}' > ~/mpdash-image-digests.txt
```

`bootstrap.sh` откажется работать от root, от другого пользователя, без `DOCKER_HOST` на собственный сокет и с не-rootless демоном. Секреты лежат в `/home/mpdash/.secrets/mpdash/` (`supabase.env`, `db-mpdash_sync.password`, `db-mpdash_app.password`, `db-mpdash_read.password`), повторный запуск их не перезаписывает и значения не печатает: генератор пишет сразу в файл 600, при запуске в контейнере журнал Docker выключен. У `auth` и `rest` свои пароли БД, суперпользователь по сети compose не входит (`pg_hba.conf`). Последняя строка вывода – `RESULT: PASS`.

Бэкап – таймер пользователя, 04:30 МСК (после ночной сверки 03:30), с `Nice=10` и `IOSchedulingClass=idle`:

```bash
mkdir -p ~/.config/systemd/user
cp ~/app/deploy/systemd/user/mpdash-backup.service ~/app/deploy/systemd/user/mpdash-backup.timer ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now mpdash-backup.timer
# первый бэкап руками, с тем же окружением, что у таймера, под предохранителем задержки соседних сервисов
~/app/deploy/scripts/nb-guard.sh systemctl --user start --wait mpdash-backup.service
journalctl --user -u mpdash-backup.service -n 5 # «WARN: backup is NOT encrypted» и «backup ok»
ls -l /srv/mpdash-data/backups                   # drwx------, файлы mpdash-*.dump с -rw-------
latest="$(ls -1t /srv/mpdash-data/backups/mpdash-*.dump /srv/mpdash-data/backups/mpdash-*.dump.age 2>/dev/null | head -1)"; echo "$latest"
~/app/deploy/scripts/restore-test.sh "$latest"   # PASS; для .age – см. ниже
```

Шифрование – решение владельца, по умолчанию **без него**. В `mpdash-backup.service` стоят `Environment=MPDASH_BACKUP_ALLOW_PLAIN=1` и `Environment=MPDASH_BACKUP_KEEP=7`: незашифрованный `pg_dump` лежит на сервере в `/srv/mpdash-data/backups` (папка 700, файлы 600), хранится 7 ночных копий – неделя. Путь с `age` готов: как только появится публичный ключ владельца в `~/.secrets/mpdash/backup-age-recipients.txt` (600) и установлен `age`, `backup.sh` сам начнёт шифровать; под итоговым именем появляется только готовый `.age`, при сбое `age` не остаётся ни открытого, ни частичного файла. Приватный ключ на сервер не кладём, поэтому учение по `.age` идёт там, где ключ, на машине с Postgres 17 (живая база не нужна, `initdb`/`pg_ctl`/`pg_restore` 17 и `age` – в `PATH`, у Homebrew это `/opt/homebrew/opt/postgresql@17/bin`). Расшифровывать руками (`age -d … > mpdash.dump`) нельзя: открытый дамп получил бы права по umask. Скрипт делает это сам: `MPDASH_DRILL_TRUSTED_SHA256=<sha256 из строки «backup ok» журнала mpdash-backup.service на сервере> MPDASH_AGE_IDENTITY=<файл ключа, права 600> MPDASH_DB_MODE=direct MPDASH_BACKUP_DIR="$(mktemp -d)" deploy/scripts/restore-test.sh mpdash-….dump.age` – в режиме `direct` SQL архива выполняется на машине с ключом, поэтому файл принимается только с подтверждённым sha256 (без него или при несовпадении – отказ до любой работы) – открытый дамп появляется только в рабочем каталоге 700 с правами 600 и удаляется при выходе; временный кластер не слушает TCP, сокет лежит в каталоге 700, вход только `peer` под своим пользователем (строка `PASS: scratch cluster – no TCP listener, socket dir 700, peer auth only`), так что другие пользователи этой машины к нему не подключатся. Запуск `backup.sh` без этих переменных (руками, не через юнит) по-прежнему отказывается делать незашифрованный бэкап. Копию вне сервера настройте отдельно.

`restore-test.sh` восстанавливает дамп не в рабочий кластер, а в одноразовый контейнер образа `db` (`--network none`, без томов и capabilities, корневая ФС только для чтения, уникальное имя, удаляется при выходе). Всё, что пишет учение (копия архива и восстановленная база), лежит в tmpfs внутри контейнера размером ровно `MPDASH_RESTORE_MAX_MB` (по умолчанию 512 MiB) и считается в лимит памяти контейнера (`MPDASH_RESTORE_MAX_MB` + 512 MiB, внутри `MemoryMax` slice): хранилище Docker на общем диске не получает ни одной записи. Дамп, которому нужно больше потолка (оценка – 4 размера дампа), отклоняется до запуска контейнера; поднимать потолок – только с OK владельца; рабочие файлы – во временном каталоге внутри каталога бэкапов, не в общем `/tmp`. Принимает только обычный файл этого пользователя, не ссылку и не доступный на запись другим; пользователь и rootless-демон проверяются до любой операции с файлами и каталогом бэкапов. Суперпользователь временного кластера только создаёт базу, роли и схемы; `pg_restore` и все проверки подключаются сразу под `mpdash_drill` (`LOGIN NOSUPERUSER`, peer map) – `RESET ROLE` в SQL архива не возвращает прав суперпользователя. Ошибки `pg_restore` пишутся в закрытый временный файл, в общий вывод – только `FAIL: restore drill – pg_restore failed`. Ожидаемое число строк берётся из самого дампа (блоки `COPY`), поэтому запись воркера во время проверки не даёт ложного FAIL. Не запускать одновременно с профилем `admin`: вместе они близки к `MemoryHigh`.

## Фаза 3. Caddy (root, import – только с OK владельца)

Caddy общий с соседними сервисами. **Рестарта Caddy нет никогда.** `reload` перечитывает всю конфигурацию и по умолчанию **закрывает проксируемые WebSocket-соединения всех сайтов**, включая соседние; хеши файлов не говорят, что именно сейчас работает. Поэтому всё делает `stage/phase3-caddy.sh` (`deploy/root/phase3-caddy.sh`, тест `test-root-scripts.sh` C1–C11 и A1–A3 на настоящем Caddy с настоящим `caddy reload`):

- `check` (только чтение, можно в любой момент): admin endpoint – закрытый unix-сокет `MPDASH_CADDY_ADMIN_SOCK` (root или caddy, без записи для остальных), отвечает и отдаёт активную конфигурацию – она сохраняется в `/root/mpdash-m1/caddy/active.json` (600); активная конфигурация слушает admin именно на нём; `ExecReload` юнита – `caddy reload --config /etc/caddy/Caddyfile` (не сигнал, не restart, тот же адрес); активная конфигурация равна `caddy adapt` Caddyfile на диске (иначе reload применил бы чужие несохранённые изменения); кандидат – копия `/etc/caddy` с нашим vhost (и строкой import, если маски `import sites/*` нет) проходит `caddy validate`, и его JSON **только добавляет** к активному (`caddy-config-diff.py`: ничего не удалено и не изменено, добавления содержат хосты mpdash; список добавлений – `additions.jsonl`; `logs/logger_names/<хост mpdash>` у сервера, где у соседнего сайта есть `log`, – тоже наше добавление); DNS обоих хостов mpdash (`getent ahosts`) указывает только на адреса этого сервера (`ip -o addr show scope global`) – иначе Caddy после reload не получит сертификаты по ACME. При `admin off`, admin на TCP или ином `ExecReload` безопасного reload нет – фаза Caddy останавливается, вопрос владельцу.
- `apply` – только с `MPDASH_CADDY_WINDOW_OK=yes` в `config.env`: окно, согласованное с владельцем, когда обрыв потоков соседних сервисов через Caddy допустим. Повтор `check`; соседний сервис до reload отвечает `MPDASH_NB_HTTP_CODE`, WebSocket (`MPDASH_NB_WS_URL`, если есть) – 101; vhost и одна строка import пишутся без перезаписи (в журнал); записанное равно проверенному кандидату; `validate`; `systemctl reload caddy`; сразу после него (`caddy reload` возвращается, когда новая конфигурация уже работает) – тот же `MainPID` и время старта, активная конфигурация равна кандидату, HTTP и WebSocket соседних сервисов как до reload; любое расхождение – сразу `undo` и стоп. Потом хосты mpdash через сам Caddy (`curl --resolve <хост>:443:127.0.0.1`): сертификаты Caddy получает по ACME уже после reload, в фоне, поэтому каждый хост опрашивается, пока нет TLS, до `MPDASH_CADDY_CERT_WAIT` секунд (по умолчанию 180). Оба 503 – `apply OK`; другой HTTP-код – `undo` и стоп; TLS так и нет – **без undo** (второй reload снова оборвал бы потоки соседних сервисов), vhost остаётся, код выхода 3: смотреть журнал Caddy (ACME), затем `stage/phase3-caddy.sh mpdash-check` (только чтение, ждёт так же).
- `undo` – убирает только записанное (по хешам), `validate`, сверка с `active.json` до reload, `reload`, сверка активной конфигурации с сохранённой.

```bash
cd /root/mpdash-m1
stage/phase3-caddy.sh check     # check OK: … candidate only adds mpdash (N additions)
# только в согласованное окно, с OK владельца на import:
stage/phase3-caddy.sh apply     # apply OK: same Caddy process, neighbour HTTP … and WebSocket 101, mpdash's vhosts on (503)
# код 3 (сертификата ещё нет, ничего не откачено): после выпуска сертификата
stage/phase3-caddy.sh mpdash-check  # mpdash-check OK: mpdash.example.com 503 mpdash-mcp.example.com 503
```

До этого места `/auth/v1/*` отвечает 502: сокет ещё не опубликован. Рестарт Caddy не нужен никогда – доступ даёт ACL, а не группа. Публикация (root), после неё и после каждого пересоздания `api-gw`:

```bash
/root/mpdash-m1/stage/publish-gw-socket.sh     # ссылка проверена и заменена атомарно; caddy: HTTP 200 (MPDASH_ANON_KEY в config.env), nobody: нет соединения
```

## Фаза 4. Приёмка

```bash
# root
set -euo pipefail
cd /root/mpdash-m1 && install -d -m 700 after && cd after
# Успешные снимки слушающих сокетов до (фаза 0) и после – новых listener нет; ошибка ss – стоп
ss -H -lntup > ss.txt
diff <(awk '{print $1, $5}' ../before/ss.txt | sort -u) <(awk '{print $1, $5}' ss.txt | sort -u)   # пусто
stat -c '%U:%G %a %F' /srv/mpdash-gw /srv/mpdash-gw/gw.sock   # root:root 750 directory (750 = ACL mask); mpdash:… 660 socket
getfacl -cpn /srv/mpdash-gw /srv/mpdash-gw/gw.sock /srv/mpdash-gw-private   # u:<uid caddy> r-x / rw-, group::---, other::---
# Через опубликованный сокет: caddy – HTTP 200 с apikey, посторонний UID – EACCES; HTTPS 200 через работающий
# Caddy с тем же MainPID, что в фазе 0. То же повторить после пересоздания api-gw и новой публикации.
/root/mpdash-m1/stage/publish-gw-socket.sh
systemctl show caddy -p MainPID -p ExecMainStartTimestamp | diff ../before/caddy-pid.txt -   # пусто: Caddy не перезапускался
systemctl list-units --type=service --state=running --no-pager > services.txt
diff ../before/services.txt services.txt        # пусто, кроме user@1002 при необходимости
sha256sum -c ../before/caddy.sha256 | grep -v ': OK$'   # только Caddyfile (строка import), чужие sites – OK
app=https://mpdash.example.com; mcp=https://mpdash-mcp.example.com
code() { curl -s -o /dev/null -w '%{http_code}\n' "$@"; }
code "$app/rest/v1/"                                        # 404
code "$mcp/rest/v1/"                                        # 404 – закрыт на обоих хостах
code -X POST "$app/auth/v1/signup"                          # 404
code -X POST "$app/auth/v1/oauth/clients/register"          # 404 – OAuth выключен до M3
# Вход по паролю телом формы (grant_type в теле перекрывает query): 4xx, токена нет
code -X POST -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=password&email=check@example.invalid&password=x' "$app/auth/v1/token?grant_type=refresh_token"
code "$app/"                                                # 503 – web появится в M4
code "$app/api/v1/summary"                                  # 503 – api появится в M3
code -X POST "$mcp/mcp"                                     # 503
```

```bash
# mpdash
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'    # лимиты 1536/256/256/128 MiB
~/app/deploy/scripts/preflight.sh                              # PREFLIGHT: PASS
~/app/deploy/scripts/healthcheck.sh                            # RESULT: PASS (в т. ч. loopback хоста, пароль, pg_hba, диск)
~/app/deploy/scripts/migrate.sh                                # "applied 0, already applied N" – N = число файлов db/migrations
MPDASH_MIGRATE_REAPPLY=1 ~/app/deploy/scripts/migrate.sh         # повтор всех миграций без ошибок
~/app/deploy/scripts/restore-test.sh                           # PASS
# /auth/v1/health через шлюз Supabase требует apikey (публичный anon-ключ):
grep '^ANON_KEY=' ~/.secrets/mpdash/supabase.env | sed 's/^ANON_KEY=/apikey: /' \
  | curl -s -o /dev/null -w '%{http_code}\n' -H @- https://mpdash.example.com/auth/v1/health   # 200
# Ни один секрет (пароли, ключи, JWT-секрет из supabase.env и db-*.password) и синтетический
# токен не попали в журналы контейнеров – с первого старта чистого тома. Скрипт
# сам читает stdout и stderr всех сервисов; ошибка или пустое чтение – FAIL, не «секретов нет».
t="mpdash-logcheck-$(openssl rand -hex 8)"
curl -s -o /dev/null -H "Referer: https://elsewhere.invalid/?token=$t" "https://mpdash.example.com/auth/v1/verify?token=$t&type=magiclink"
sleep 2; ~/app/deploy/scripts/check-logs.sh "$t"                # LOGS: PASS
```

Пароли в журнал Postgres не попадают и при первом старте: образ сам выполняет `ALTER USER supabase_admin WITH PASSWORD` в отдельной сессии `psql`, где `SET` из `roles.sql` не действует, поэтому `compose.yml` задаёт серверу командной строкой `log_statement=none`, `log_min_error_statement=panic`, без duration-логирования, `pg_stat_statements.track_utility=off`, `pgaudit.log=none` (проверка – в `healthcheck.sh`); `set-role-passwords.sh` передаёт серверу только SCRAM-верификаторы, посчитанные на клиенте. `bootstrap.sh` последним шагом запускает `check-logs.sh`: любое совпадение останавливает выкладку.

Заголовки клиента. Caddy перезаписывает `X-Forwarded-For` одним IP клиента (`{client_ip}`), ставит `X-Forwarded-Proto https`, канонический host и порт, удаляет `Sb-Forwarded-For`, `X-Real-Ip`, `Forwarded` (`deploy/caddy/mpdash.caddy`, тест `test-caddy-routes.sh`). Сокет ведёт в отдельный HTTP listener Envoy `mpdash_public` на `127.0.0.1:8001` внутри контейнера (`xff_num_trusted_hops: 1`, `skip_xff_append: true`), внутренний `:8000` доверия к этому хопу не имеет; GoTrue считает лимиты по `X-Forwarded-For` (`GOTRUE_RATE_LIMIT_HEADER`). До открытия Auth – проверка на стенде через HTTPS:

```bash
# подставной XFF не меняет IP, который видит GoTrue: в журнале auth – адрес клиента, не 198.51.100.66 и не 127.0.0.1
curl -s -o /dev/null -H 'X-Forwarded-For: 198.51.100.66' -H 'Sb-Forwarded-For: 198.51.100.66' "https://mpdash.example.com/auth/v1/verify?token=mpdash-xff-check&type=magiclink"
cd ~/app && docker compose --project-directory deploy -f deploy/compose.yml --env-file ~/.secrets/mpdash/supabase.env \
  logs --since 2m auth | grep -cE '"remote_addr":"(6\.6\.6\.6|127\.0\.0\.1)'                     # 0
# лимит срабатывает по IP клиента: серия запросов с разными подставными XFF всё равно получает 429
for i in $(seq 1 40); do curl -s -o /dev/null -w '%{http_code}\n' -H "X-Forwarded-For: 198.51.100.$i" \
  "https://mpdash.example.com/auth/v1/verify?token=mpdash-rl-check-$i&type=magiclink"; done | sort | uniq -c   # есть 429
```

Одноразовый вход по ссылке бота после этого – тоже на стенде, до выкладки на сервер.

Тот же токен root ищет в журнале Caddy – при штатном ответе и при недоступном сокете (до первой публикации сокета или после пересоздания Envoy ответ 502): `journalctl -u caddy --since -10min | grep -c mpdash-logcheck-` – должно быть 0. Хосты mpdash пишут access-лог без query string, `Referer`, `apikey`, `Authorization`, `Cookie`, `Location` и `Set-Cookie` ответа, ошибки обработчика закрывает `handle_errors` (без строки ERROR с полным URI; `deploy/caddy/mpdash.caddy`, тест `test-caddy-routes.sh`). **Любое совпадение блокирует публикацию Auth**: откат Caddy (раздел «Откат»), вопрос владельцу.

## Studio по требованию

```bash
cd ~/app && docker compose --project-directory deploy -f deploy/compose.yml \
  --env-file ~/.secrets/mpdash/supabase.env --profile admin up -d meta studio
# Studio без своего порта: только через api-gw (basic auth DASHBOARD_USERNAME/DASHBOARD_PASSWORD из supabase.env)
# на своей машине – туннель к сокету шлюза (порт 18000 только на своей машине; сокет открывает владелец mpdash):
#   ssh -L 127.0.0.1:18000:/srv/mpdash-gw-private/gw.sock mpdash@<SERVER_IP> -> http://127.0.0.1:18000/
#   (приватный сокет Envoy: публичный каталог /srv/mpdash-gw – только root и caddy)
docker compose --project-directory deploy -f deploy/compose.yml \
  --env-file ~/.secrets/mpdash/supabase.env --profile admin stop meta studio
```

## Откат (только изменения этой выкладки)

Откат – тоже скриптами, сначала пользователь, потом root:

```bash
# mpdash: остановить таймер И идущий бэкап; DOCKER_CONTEXT снят, только свой rootless-сокет;
# compose down с явным --project-name mpdash --profile admin, без -v (тома с базой остаются);
# юниты бэкапа удаляются, только если равны копиям из репозитория; rootless Docker остановлен
~/app/deploy/scripts/rollback-user.sh
```

```bash
# root – только после rollback-user.sh (иначе стоп: у UID 1002 работает Docker)
cd /root/mpdash-m1
stage/rollback.sh               # данные (образ, юнит тома, /srv/mpdash-data) остаются
# stage/rollback.sh --with-data – том с базой и бэкапами тоже, только отдельным решением владельца
sha256sum -c before/caddy.sha256 | grep -v ': OK$'          # пусто: Caddyfile и чужие сайты как в фазе 0
systemctl show user-1002.slice -p MemoryMax,MemoryHigh,MemorySwapMax,CPUQuotaPerSecUSec,CPUWeight,IOWeight,TasksMax \
  | diff before/slice-before.txt -                         # пусто
```

`rollback.sh` до первой записи сверяет **весь** журнал с хостом: каждый файл – с sha256 при записи, каталог – каталог, ссылка сокета – socket UID 1002, `policy-rc.d` – удалён или ещё наш (inode и sha256); любое расхождение – стоп, ничего не тронуто. Затем часть Caddy: откат собирается в копии `/etc/caddy`, проходит `validate` и сравнивается с сохранённой активной конфигурацией (`phase3-caddy.sh undo-check`) – только после этого `undo` с reload, и только с `MPDASH_CADDY_WINDOW_OK=yes` (reload обрывает WebSocket). Потом – объекты журнала от новых к старым: юниты `disable --now` (`mpdash-m1-egress.service` при остановке удаляет свою таблицу nftables), файлы и drop-in (снова по sha256), каталоги – `rmdir` (что-то чужое внутри – отказ, стоп), профиль AppArmor (`apparmor_parser -R`), linger. Пакеты и строки subuid/subgid откат не удаляет: удаление может задеть других; отдельное решение владельца.

## Вход в кабинет

Способы входа описаны в `docs/web/README.md`. Supabase Auth хранит пользователей и сессии. Что уже сделано в M1:

- `DISABLE_SIGNUP=true`, телефон и анонимный вход выключены, SMTP нет;
- `ENABLE_EMAIL_SIGNUP=false` – вход по паролю выключен в самом GoTrue (по исходникам v2.199.0 admin API и `/verify` этот флаг не проверяют); `healthcheck.sh` проверяет отказ прямо на шлюзе, телом формы и JSON;
- OAuth 2.1 сервер выключен до M3 (`OAUTH_SERVER_ENABLED=false`, динамическая регистрация выключена), в Caddy `/auth/v1/oauth/*` и метаданные OAuth – 404;
- в Caddy снаружи закрыты `signup`, `otp`, `magiclink`, `recover`, `invite`, `resend`, `admin/*`, `token?grant_type=password`; `/auth/v1/token` принимает только JSON и только `refresh_token` и `pkce`; `/auth/v1/user` – только чтение;
- `web` и `api` ещё не запущены: Caddy отвечает 503 и не проксирует на свободные порты 18100/18200 – их мог бы занять любой локальный пользователь;
- в `app.allowed_user` добавлен `telegram_id` – связь аккаунта Telegram с разрешённым пользователем; функция поиска по нему доступна только `mpdash_app`.

Ссылку выпускает серверная часть (M3/M4) через admin API GoTrue внутри сети compose; пользователей создаём без пароля. В M3/M4 вместе с запуском `web`/`api` вернуть `reverse_proxy` на их порты (после проверки, что порт слушает именно наш контейнер) и включить OAuth.

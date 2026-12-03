// An installation of the published release (migrations 0001–0021) upgrades to the same schema a
// fresh install gets. The published files are pinned by checksum: an edited file would stop the
// upgrade of every installation (checksum_mismatch), a renumbered one would run twice.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { migrate } from '../src/migrate.ts';
import { testDb } from './helpers.ts';

const MIGRATIONS = join(import.meta.dirname, '..', '..', '..', 'db', 'migrations');
const files = readdirSync(MIGRATIONS).sort();

/** The migrations of the first public release: file name -> sha256. Never edit this list. */
const PUBLISHED: Readonly<Record<string, string>> = {
  '0001_roles_schemas.sql': '7b47896de82d72a944420240b2369a00e0785243263cd7357a1ac7605c3a6ef1',
  '0002_raw.sql': '61bf552cc43502da09d4440361fcdd9049f47d1654d8d7142f1d4274a36176a4',
  '0003_core.sql': '66eff67b45f9781e8375b3df73e78bb3c9623d9f02d320a602ee6cc26d6f644e',
  '0004_app.sql': '01de2e981886d77fa1a7c66b694f76d8fd844d5b14dcd772d1b9d406a5052eb8',
  '0005_mart.sql': '68a1826a8088dc80e420172787cbd8e550e9f3760c8f164608da55df937f51b4',
  '0006_ops.sql': '176a5b45c4c45dedc025651a6237a65f739e4c8540a4f3d4cd02890adc8ac57b',
  '0007_access.sql': '12cf478c1b1ea6999184245240a45fa88aeeb7325cb662f2f4bd86ddd9b55fee',
  '0008_indexes_limits.sql': '983344a036f0b82e1be884649db1f02bf969b9e46f94f01a40609cb9eaca98f4',
  '0009_auth_lookup_item_link.sql': 'a9f179b9c67f3e5b68df2c7ce8b33d5b014d182b69dcaa4db36ba7d3ee7b7f95',
  '0010_mart_period_compare.sql': 'bd71c4d9f560dc3aa67e16d35e3e3312ac85bb417e598f5652d2364bb00fe6ae',
  '0011_sync_run_error_code.sql': '6d65606575c5c21624100ab2cb2c3c7ca8a8b604188a9c08c1dec76b2ffacd0f',
  '0012_raw_dedup_account.sql': '9e9e1dad7ace86825607d9688d1c89e0f4696d3855cd862746975d4a23772650',
  '0013_mart_period_compare_coverage.sql': 'd1753092ad5a5b72ee2e2b4caca09ee7c9f0a93212cd646a8896161829f12cb9',
  '0014_api_key_touch_key_status.sql': '5749e48dee8d92610b080462e2245423786a77a0c63e627256d42a829f4e0ed9',
  '0015_review_untrusted.sql': '65f96ed083c1b76ba9a24856bb2af6f1ede2237108adfedc6685f32fc99c5fc3',
  '0016_sync_run_error_detail.sql': '06948cf5609a94a3b7ef00a76159a6eb0d75552d23517caad1c39da987181f2b',
  '0017_mcp_access_token_hook.sql': 'dc233e2876ea81daa7e3ffb8a2eed98f110bee4672da821e513d891cd2e32e12',
  '0018_mcp_role_clients.sql': '57388c9aad1af03f9aeda4581afb2c04a12c4e4fab5a42354209364771072062',
  '0019_login_nonce.sql': 'a49b05b325bf8e0471461fada775b7274ec4080aa2ee5a786e1a1bb106a36ce9',
  '0020_perf_indexes.sql': '4fea1ea18085537ec04b5d250ca389c0efbb32a82f2cd794eb6f95c9b79ff86c',
  '0021_mcp_resource.sql': '6b5f1f9fcda9c3dc7af5bc903de84d1cf33a0276d922649183196a531687f26d',
};

/**
 * Everything a migration can shape: columns, constraints, indexes, functions, rights, policies.
 * A null ACL and the written-out default are the same rights, so the default is always written out.
 */
async function schemaOf(sql: postgres.Sql): Promise<Record<string, unknown[]>> {
  const schemas = ['raw', 'core', 'app', 'mart', 'ops'];
  return {
    schemas: [...(await sql`select nspname, nspowner::regrole::text as owner, nspacl::text as acl from pg_namespace where nspname = any(${schemas}) order by 1`)],
    relations: [...(await sql`
      select c.oid::regclass::text as name, c.relkind::text as kind, c.relowner::regrole::text as owner, c.relrowsecurity as rls,
             (select array_agg(x::text order by x::text) from unnest(coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's' else 'r' end::"char", c.relowner))) x) as acl, obj_description(c.oid, 'pg_class') as comment
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any(${schemas}) and c.relkind in ('r', 'p', 'v', 'm', 'S') order by 1`)],
    columns: [...(await sql`
      select a.attrelid::regclass::text as rel, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull,
             pg_get_expr(d.adbin, d.adrelid) as dflt, a.attacl::text as acl, col_description(a.attrelid, a.attnum) as comment
      from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = any(${schemas}) and c.relkind in ('r', 'p', 'v', 'm') and a.attnum > 0 and not a.attisdropped order by 1, 2`)],
    constraints: [...(await sql`
      select conrelid::regclass::text as rel, conname, pg_get_constraintdef(x.oid) as def, convalidated
      from pg_constraint x join pg_namespace n on n.oid = x.connamespace where n.nspname = any(${schemas}) order by 1, 2, 3`)],
    indexes: [...(await sql`
      select i.indexrelid::regclass::text as name, pg_get_indexdef(i.indexrelid) as def, i.indisvalid
      from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any(${schemas}) order by 1`)],
    functions: [...(await sql`
      select p.oid::regprocedure::text as name, pg_get_functiondef(p.oid) as def, p.proowner::regrole::text as owner,
             (select array_agg(x::text order by x::text) from unnest(coalesce(p.proacl, acldefault('f', p.proowner))) x) as acl
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = any(${schemas}) order by 1`)],
    triggers: [...(await sql`
      select pg_get_triggerdef(t.oid) as def from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any(${schemas}) and not t.tgisinternal order by 1`)],
    policies: [...(await sql`
      select schemaname, tablename, policyname, permissive, roles::text as roles, cmd, qual, with_check
      from pg_policies where schemaname = any(${schemas}) order by 1, 2, 3`)],
  };
}

const db = testDb();
const pg = inject('pg');
const open: { sql: postgres.Sql; name: string; dir: string }[] = [];

async function database(name: string, pick: (file: string) => boolean): Promise<{ sql: postgres.Sql; dir: string }> {
  await db.admin.unsafe(`drop database if exists ${name} with (force)`);
  await db.admin.unsafe(`create database ${name}`);
  const sql = postgres({ host: pg.host, port: pg.port, database: name, username: 'supabase_admin', max: 1, onnotice: () => {} });
  const dir = mkdtempSync(join(tmpdir(), 'mig'));
  open.push({ sql, name, dir });
  for (const f of files.filter(pick)) copyFileSync(join(MIGRATIONS, f), join(dir, f));
  await migrate(sql, dir);
  return { sql, dir };
}

afterAll(async () => {
  for (const o of open) {
    await o.sql.end();
    rmSync(o.dir, { recursive: true, force: true });
    await db.admin.unsafe(`drop database if exists ${o.name} with (force)`);
  }
  await db.sql.end();
  await db.admin.end();
});

describe('published migrations', () => {
  it('keep their names, numbers and contents', () => {
    const got = files.slice(0, Object.keys(PUBLISHED).length).map((f) => [f, createHash('sha256').update(readFileSync(join(MIGRATIONS, f))).digest('hex')]);
    expect(Object.fromEntries(got)).toEqual(PUBLISHED);
  });
});

describe('an applied migration whose file changed', () => {
  it.each([false, true])('stops the run before anything is applied (reapply: %s)', async (reapply) => {
    if (db.skip) return;
    const { sql, dir } = await database(`upgrade_checksum_${reapply}`, (f) => f < '0003');
    const before = [...(await sql`select version, checksum, applied_at from ops.schema_migration order by version`)];
    writeFileSync(join(dir, '0002_raw.sql'), `${readFileSync(join(dir, '0002_raw.sql'), 'utf8')}\ncreate table public.from_edited_file ();\n`);
    writeFileSync(join(dir, '0003_next.sql'), 'create table public.from_next_file ();');
    await expect(migrate(sql, dir, reapply)).rejects.toMatchObject({ code: 'internal' });
    expect(await sql`select to_regclass('public.from_edited_file') as edited, to_regclass('public.from_next_file') as next`).toEqual([{ edited: null, next: null }]);
    const after = [...(await sql`select version, checksum, applied_at from ops.schema_migration order by version`)];
    // A reapply repeats the unchanged file before the edited one; nothing else moves.
    expect(after.map((r) => [r.version, r.checksum])).toEqual(before.map((r) => [r.version, r.checksum]));
    expect(after[1]?.applied_at).toEqual(before[1]?.applied_at);
  });
});

describe('upgrade of the published release', () => {
  let fresh: postgres.Sql;
  let old: postgres.Sql;
  let oldDir = '';

  beforeAll(async () => {
    if (db.skip) return;
    fresh = (await database('upgrade_fresh', () => true)).sql;
    ({ sql: old, dir: oldDir } = await database('upgrade_old', (f) => f in PUBLISHED));
    // What the release has written: a line of each marketplace, marts, a report line, a funnel row.
    await old`insert into app.mcp_config (resource) values ('https://mcp.example.com/mcp')`;
    await old`insert into core.account (id, marketplace, name, external_id) overriding system value values (1, 'wb', 'WB', null), (2, 'ozon', 'Ozon', '1')`;
    await old`insert into core.product (id, account_id, marketplace, external_id) overriding system value values (1, 1, 'wb', '1001'), (2, 2, 'ozon', '9001')`;
    await old`
      insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_buyer, status) values
        (1, 'wb', 'w1', 1, '2025-10-01T07:00:00Z', 1, 760, 'ordered'), (2, 'ozon', 'p1:9001', 2, '2025-10-01T07:00:00Z', 2, 1000, 'ordered')`;
    await old`
      insert into core.finance_line (account_id, marketplace, line_key, report_id, operation_date, product_id, category, source_type, amount)
      values (1, 'wb', 'l1', '77', '2025-10-01', 1, 'sale', 'retailAmount', 500)`;
    await old`insert into core.funnel_daily (account_id, product_id, stat_date, views, add_to_cart) values (2, 2, '2025-10-01', 3, 1500)`;
    await old`insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, payout) values ('2025-10-01', 1, 'wb', 1, 760, 500), ('2025-10-01', 2, 'ozon', 2, 1000, 0)`;
    await old`insert into mart.total_day (day, orders_qty, orders_sum, payout) values ('2025-10-01', 3, 1760, 500)`;
    await old`insert into ops.sync_cursor (source, job, account_id, cursor) values ('wb', 'wb.cards', 1, '{}')`;
    for (const f of files) copyFileSync(join(MIGRATIONS, f), join(oldDir, f));
    const r = await migrate(old, oldDir);
    expect(r).toEqual({ applied: files.length - Object.keys(PUBLISHED).length, skipped: Object.keys(PUBLISHED).length });
  }, 60_000);

  it('ends in the schema of a fresh install', async (t) => {
    if (db.skip) t.skip();
    const a = await schemaOf(fresh);
    expect(a.columns?.length).toBeGreaterThan(100);
    expect(await schemaOf(old)).toEqual(a);
    const ledger = (sql: postgres.Sql): Promise<unknown> => sql`select version, checksum from ops.schema_migration order by version`.then((x) => [...x]);
    expect(await ledger(old)).toEqual(await ledger(fresh));
  });

  it('replaces the live-orders index of 0020: it answers lines without a product and the seller price', async (t) => {
    if (db.skip) t.skip();
    for (const sql of [fresh, old]) {
      const [idx] = await sql<{ def: string; valid: boolean }[]>`
        select pg_get_indexdef(indexrelid) as def, indisvalid as valid from pg_index where indexrelid = 'core.order_line_live_idx'::regclass`;
      expect(idx).toEqual({
        def: 'CREATE INDEX order_line_live_idx ON core.order_line USING btree (ordered_at) INCLUDE (marketplace, quantity, price_seller, price_with_disc)',
        valid: true,
      });
    }
  });

  it('builds that index before it drops the old one: orders stay readable during the build', async (t) => {
    if (db.skip) t.skip();
    const { sql, dir } = await database('upgrade_index', (f) => f < '0029');
    // Locks of the migration on core.order_line at the end of its CREATE INDEX on that table.
    await sql.unsafe(`
      create table public.build_locks (mode text);
      create function public.note_locks() returns event_trigger language plpgsql as $$
      begin
        if exists (select 1 from pg_event_trigger_ddl_commands() c join pg_index i on i.indexrelid = c.objid where i.indrelid = 'core.order_line'::regclass) then
          insert into public.build_locks select l.mode from pg_locks l where l.pid = pg_backend_pid() and l.relation = 'core.order_line'::regclass;
        end if;
      end $$;
      grant insert on public.build_locks to public;
      create event trigger note_locks on ddl_command_end when tag in ('CREATE INDEX') execute function public.note_locks();`);
    copyFileSync(join(MIGRATIONS, '0029_perf_indexes.sql'), join(dir, '0029_perf_indexes.sql'));
    expect((await migrate(sql, dir)).applied).toBe(1);
    const modes = (await sql<{ mode: string }[]>`select mode from public.build_locks`).map((r) => r.mode);
    expect(modes).toContain('ShareLock'); // the build itself: writers wait, readers do not
    expect(modes).not.toContain('AccessExclusiveLock');
  });

  it('marks the old WB buyouts with row locks only: the marts and core stay readable', async (t) => {
    if (db.skip) t.skip();
    const { sql } = await database('upgrade_marks', (f) => f < '0030');
    await sql`insert into core.account (id, marketplace, name) overriding system value values (1, 'wb', 'WB')`;
    await sql`insert into mart.account_day (day, account_id, marketplace, buyouts_qty, buyouts_sum) values ('2025-10-01', 1, 'wb', 1, 1000)`;
    const modes = await sql.begin(async (tx) => {
      await tx.unsafe(readFileSync(join(MIGRATIONS, '0030_wb_buyouts_unknown.sql'), 'utf8'));
      return tx<{ mode: string }[]>`
        select distinct l.mode from pg_locks l join pg_class c on c.oid = l.relation join pg_namespace n on n.oid = c.relnamespace
        where l.pid = pg_backend_pid() and n.nspname in ('core', 'mart') order by 1`;
    });
    expect(modes.map((m) => m.mode)).toEqual(['AccessShareLock', 'RowExclusiveLock']);
    expect(await sql`select buyouts_unpriced_qty from mart.account_day`).toEqual([{ buyouts_unpriced_qty: 1 }]);
  });

  it('keeps the data: own settings stay, history gets the meaning of the new columns', async (t) => {
    if (db.skip) t.skip();
    expect(await old`select app.mcp_resource() as r`).toEqual([{ r: 'https://mcp.example.com/mcp' }]);
    // No price is invented for old orders.
    expect(await old`select order_key, price_seller, price_buyer from core.order_line order by 1`).toEqual([
      { order_key: 'p1:9001', price_seller: null, price_buyer: '1000.00' },
      { order_key: 'w1', price_seller: null, price_buyer: '760.00' },
    ]);
    // No day counts as financially reported until its reports are loaded again: unknown, not 0.
    expect(await old`select account_id, day::text from core.finance_day`).toEqual([]);
    expect(await old`select account_id, payout from mart.account_day order by 1`).toEqual([{ account_id: 1, payout: null }, { account_id: 2, payout: null }]);
    expect(await old`select payout from mart.total_day`).toEqual([{ payout: null }]);
    expect(await old`select orders::int, views, add_to_cart from core.funnel_daily`).toEqual([{ orders: 3, views: null, add_to_cart: null }]);
    // Cards are read again once, for their photos.
    expect(await old`select job from ops.sync_cursor`).toEqual([]);
  });

  it('a reapply of every file changes neither the schema nor a row of the new worker', async (t) => {
    if (db.skip) t.skip();
    const before = await schemaOf(old);
    // Premium Plus row without units and revenue: looks like a row of the old parse.
    await old`insert into core.funnel_daily (account_id, product_id, stat_date, views, add_to_cart) values (2, 2, '2025-10-02', 10, 4)`;
    await migrate(old, oldDir, true);
    expect(await schemaOf(old)).toEqual(before);
    expect(await old`select orders, views::int, add_to_cart::int from core.funnel_daily where stat_date = '2025-10-02'`).toEqual([{ orders: null, views: 10, add_to_cart: 4 }]);
  });
});

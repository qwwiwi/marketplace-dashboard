// Data of «Настройки», all of it already in the database: the viewer
// in app.allowed_user, the connected cabinets (core.account) and their last successful sync
// (the same sync status as «Состояние»). Read-only; run as mpdash_app.
import { type Ctx, type Db, getSyncStatus } from '@mpdash/queries';
import { hasMarketplace } from '@mpdash/queries/marketplaces';

import type { Role } from './auth.ts';

export interface Profile {
  role: Role;
  /** Whether a Telegram account is bound; the id itself is not shown. */
  telegram: boolean;
}

export interface CabinetSync {
  /** wb, ozon, ozon_perf. */
  source: string;
  last_success_at: string | null;
  stale: boolean;
}

export interface Cabinet {
  id: number;
  marketplace: 'wb' | 'ozon';
  name: string;
  /** Sources of the cabinet that ever ran. */
  syncs: CabinetSync[];
}

export interface SettingsData {
  profile: Profile | null;
  cabinets: Cabinet[];
}

/** Ozon Performance (ads) belongs to the Ozon cabinet. */
const SOURCES: Record<Cabinet['marketplace'], readonly string[]> = { wb: ['wb'], ozon: ['ozon', 'ozon_perf'] };

export async function settingsData(db: Db, email: string, ctx: Ctx): Promise<SettingsData> {
  const users = await db<Profile[]>`
    select role, telegram_id is not null as telegram from app.allowed_user where lower(email) = lower(${email}) limit 1`;
  const accounts = await db<{ id: number; marketplace: Cabinet['marketplace']; name: string }[]>`
    select id, marketplace::text as marketplace, name from core.account order by id`;
  const status = await getSyncStatus(db, {}, ctx);
  const u = users[0];
  return {
    profile: u ? { role: u.role, telegram: u.telegram } : null,
    cabinets: accounts.filter((a) => hasMarketplace(a.marketplace)).map((a) => ({
      id: Number(a.id),
      marketplace: a.marketplace,
      name: a.name,
      syncs: status.data.sources
        .filter((s) => SOURCES[a.marketplace].includes(s.source))
        .map((s) => ({ source: s.source, last_success_at: s.last_success_at, stale: s.stale })),
    })),
  };
}

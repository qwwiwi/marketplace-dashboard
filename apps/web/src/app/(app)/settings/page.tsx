// «Настройки»: a full screen instead of the «···» dropdown, a grouped
// list of what the cabinet already has. «Выйти» is last, apart from the rest, and works even
// when the data cannot be read.
import type { Metadata } from 'next';
import Link from 'next/link';

import { marketplaceShortNames, ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { ErrorNotice } from '@/components/metric.tsx';
import { MpBadge } from '@/components/product.tsx';
import { ThemeChooser } from '@/components/theme.tsx';
import { loadSettings } from '@/lib/data.ts';
import { cabinetName, mpName, mskDateTimeMsk } from '@/lib/format.ts';
import { requireAllowed } from '@/lib/session.ts';
import type { SettingsData } from '@/lib/settings.ts';

import { signOut } from '../../login/actions.ts';

export const metadata: Metadata = { title: 'Настройки' };

const ROLES = { owner: 'Владелец', seller: 'Продавец' } as const;

const LINKS = [
  { href: '/products', title: 'Себестоимость', note: 'Вводится в карточке товара' },
  { href: '/status', title: 'Состояние', note: 'Синхронизация и сроки ключей маркетплейсов' },
  { href: '/keys', title: 'Ключи API', note: 'Доступ к данным для агентов и программ' },
  { href: '/connections', title: 'Подключения и API', note: 'CLI и AI-агенты по ссылке и коду, журнал запросов' },
] as const;

function Cabinets({ list }: { list: SettingsData['cabinets'] }) {
  return (
    <ul className="set-list">
      {list.length === 0 ? <li className="set-row">Кабинеты ещё не подключены.</li> : null}
      {list.map((c) => (
        <li key={c.id} className="set-row stack">
          <span className="set-title">
            <MpBadge marketplace={c.marketplace} /> {cabinetName(c.marketplace, c.name)}
          </span>
          {c.syncs.length === 0 ? <span className="set-note">Синхронизаций ещё не было</span> : null}
          {c.syncs.map((s) => (
            <span key={s.source} className="set-note">
              {s.source === c.marketplace ? 'Синхронизация' : mpName(s.source)}:{' '}
              {s.last_success_at ? mskDateTimeMsk(s.last_success_at) : 'успешной ещё не было'}
              {s.stale && s.last_success_at ? <span className="badge warn">старше 3 часов</span> : null}
            </span>
          ))}
        </li>
      ))}
    </ul>
  );
}

export default async function SettingsPage() {
  const viewer = await requireAllowed();
  let data: SettingsData | null = null;
  try {
    data = await loadSettings();
  } catch {
    data = null;
  }
  const profile = data?.profile ?? null;
  return (
    <>
      <div className="page-head">
        <h1>Настройки</h1>
      </div>
      <div className="settings">
        <section>
          <h2>Профиль</h2>
          <dl className="set-list">
            <div className="set-row">
              <dt>Почта</dt>
              <dd>{viewer.email}</dd>
            </div>
            <div className="set-row">
              <dt>Роль</dt>
              <dd>{ROLES[viewer.role]}</dd>
            </div>
            {profile ? (
              <div className="set-row">
                <dt>Telegram</dt>
                <dd>{profile.telegram ? 'привязан' : 'не привязан'}</dd>
              </div>
            ) : null}
          </dl>
        </section>
        <section>
          <h2>{`Кабинет${ONLY_MARKETPLACE ? '' : 'ы'} ${marketplaceShortNames(' и ')}`}</h2>
          {data ? <Cabinets list={data.cabinets} /> : <ErrorNotice />}
        </section>
        <section>
          <h2>Данные и доступ</h2>
          <ul className="set-list">
            {LINKS.map((l) => (
              <li key={l.href}>
                <Link href={l.href} prefetch={false} className="set-row link" data-haptic="selection">
                  <span className="set-title">
                    {l.title}
                    <span className="set-note">{l.note}</span>
                  </span>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M9 5l7 7-7 7" />
                  </svg>
                </Link>
              </li>
            ))}
          </ul>
        </section>
        <section>
          <h2>Тема</h2>
          <ThemeChooser />
        </section>
        <form action={signOut} className="set-exit">
          <button type="submit" className="btn danger" data-haptic="selection">
            Выйти
          </button>
        </form>
      </div>
    </>
  );
}

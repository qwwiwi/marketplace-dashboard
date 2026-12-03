import type { Metadata } from 'next';

import { MAX_KEY_DAYS } from '@mpdash/queries';

import { Hint } from '@/components/hint.tsx';
import { ErrorNotice } from '@/components/metric.tsx';
import { loadKeys } from '@/lib/data.ts';
import { mskDateTimeMsk } from '@/lib/format.ts';
import { requireAllowed } from '@/lib/session.ts';

import { revokeKey } from './actions.ts';
import { IssueKeyForm } from './issue-form.tsx';

export const metadata: Metadata = { title: 'Ключи API' };

const STATUS = {
  active: { text: 'действует', cls: 'good' },
  expired: { text: 'истёк', cls: 'warn' },
  revoked: { text: 'отозван', cls: 'bad' },
} as const;

export default async function KeysPage() {
  await requireAllowed();
  let keys: Awaited<ReturnType<typeof loadKeys>>;
  try {
    keys = await loadKeys();
  } catch {
    return <ErrorNotice />;
  }
  return (
    <>
      <div className="page-head">
        <h1>
          Ключи API
          <Hint text={`Ключи для REST API (только чтение), срок – до ${MAX_KEY_DAYS} дней. Все даты и время – по Москве.`} />
        </h1>
        <span className="sub">
          <a href="/api/docs">Документация API</a>
        </span>
      </div>
      <section className="card">
        <h2>Новый ключ</h2>
        <IssueKeyForm maxDays={MAX_KEY_DAYS} />
      </section>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="text">Имя</th>
              <th className="tag">Префикс</th>
              <th className="tag">Создал</th>
              <th>Создан</th>
              <th>Действует до</th>
              <th>Использован</th>
              <th className="tag">Статус</th>
              <th className="tag" />
            </tr>
          </thead>
          <tbody>
            {keys.length === 0 ? (
              <tr>
                <td className="text head" colSpan={8}>
                  Ключей нет.
                </td>
              </tr>
            ) : null}
            {keys.map((k) => (
              <tr key={k.id}>
                <td className="text head">{k.name}</td>
                <td className="tag" data-label="Префикс">
                  <code>{k.prefix}…</code>
                </td>
                <td className="tag" data-label="Создал">{k.createdBy}</td>
                <td data-label="Создан">{mskDateTimeMsk(k.createdAt.toISOString())}</td>
                <td data-label="Действует до">{mskDateTimeMsk(k.expiresAt.toISOString())}</td>
                <td data-label="Использован">{k.lastUsedAt ? mskDateTimeMsk(k.lastUsedAt.toISOString()) : 'не использовался'}</td>
                <td className="tag" data-label="Статус">
                  <span className={`badge ${STATUS[k.status].cls}`}>{STATUS[k.status].text}</span>
                </td>
                <td className="tag">
                  {k.status === 'active' ? (
                    <form action={revokeKey}>
                      <input type="hidden" name="id" value={k.id} />
                      <button type="submit" className="btn danger" data-haptic="warning">
                        Отозвать
                      </button>
                    </form>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

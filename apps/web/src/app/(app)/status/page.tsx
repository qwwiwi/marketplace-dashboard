import type { Metadata } from 'next';

import { ErrorNotice } from '@/components/metric.tsx';
import { loadSyncStatus } from '@/lib/data.ts';
import { day, int, mpName, mskDateTime } from '@/lib/format.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Состояние' };

const STATUS_RU: Record<string, { text: string; cls: string }> = {
  ok: { text: 'успешно', cls: 'good' },
  running: { text: 'идёт', cls: '' },
  partial: { text: 'частично', cls: 'warn' },
  skipped: { text: 'пропущено', cls: '' },
  error: { text: 'ошибка', cls: 'bad' },
};

export default async function StatusPage() {
  await requireAllowed();
  let res: Awaited<ReturnType<typeof loadSyncStatus>>;
  try {
    res = await loadSyncStatus();
  } catch {
    return <ErrorNotice />;
  }
  const d = res.data;
  return (
    <>
      <div className="page-head">
        <h1>Состояние</h1>
        <span className="sub">Синхронизация, ошибки, сроки ключей маркетплейсов</span>
      </div>

      <section className="card">
        <h2>Источники</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="tag">Источник</th>
                <th>Последний успех, МСК</th>
                <th>Задач с ошибкой</th>
                <th className="tag">Свежесть</th>
              </tr>
            </thead>
            <tbody>
              {d.sources.length === 0 ? (
                <tr>
                  <td className="tag" colSpan={4}>
                    Синхронизаций ещё не было.
                  </td>
                </tr>
              ) : null}
              {d.sources.map((s) => (
                <tr key={s.source}>
                  <td className="tag">{mpName(s.source)}</td>
                  <td>{mskDateTime(s.last_success_at)}</td>
                  <td>{int(s.failing_jobs)}</td>
                  <td className="tag">{s.stale ? <span className="badge warn">старше 3 часов</span> : <span className="badge good">свежие</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2>Ключи маркетплейсов</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="tag">Ключ</th>
                <th>Действует до</th>
                <th>Осталось дней</th>
                <th>Проверен, МСК</th>
                <th className="tag">Отметка</th>
              </tr>
            </thead>
            <tbody>
              {d.keys.length === 0 ? (
                <tr>
                  <td className="tag" colSpan={5}>
                    Сроки ключей ещё не проверялись.
                  </td>
                </tr>
              ) : null}
              {d.keys.map((k) => (
                <tr key={k.source}>
                  <td className="tag">{mpName(k.source)}</td>
                  <td>{day(k.expires_at)}</td>
                  <td>{int(k.days_left)}</td>
                  <td>{mskDateTime(k.checked_at)}</td>
                  <td className="tag">{k.warning ? <span className="badge bad">перевыпустить</span> : <span className="badge good">в порядке</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2>Последние запуски</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="tag">Источник</th>
                <th className="tag">Задача</th>
                <th className="tag">Статус</th>
                <th>Начало, МСК</th>
                <th>Конец, МСК</th>
                <th>Последний успех</th>
                <th className="text">Ошибка</th>
              </tr>
            </thead>
            <tbody>
              {d.jobs.length === 0 ? (
                <tr>
                  <td className="tag" colSpan={7}>
                    Запусков ещё не было.
                  </td>
                </tr>
              ) : null}
              {d.jobs.map((j) => {
                const st = STATUS_RU[j.status] ?? { text: j.status, cls: '' };
                return (
                  <tr key={`${j.source}-${j.job}`}>
                    <td className="tag">{mpName(j.source)}</td>
                    <td className="tag">{j.job}</td>
                    <td className="tag">
                      <span className={`badge ${st.cls}`}>{st.text}</span>
                    </td>
                    <td>{mskDateTime(j.started_at)}</td>
                    <td>{mskDateTime(j.finished_at)}</td>
                    <td>{mskDateTime(j.last_success_at)}</td>
                    <td className="text">{j.error_message ?? (j.error_code ? j.error_code : '–')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2>OAuth-клиенты MCP</h2>
        <p className="muted">
          Список подключённых приложений пока не показывается: для него нужен служебный доступ к серверу авторизации, которого у
          кабинета нет намеренно.
        </p>
      </section>
    </>
  );
}

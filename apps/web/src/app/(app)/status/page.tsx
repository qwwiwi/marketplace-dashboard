import type { Metadata } from 'next';

import { Hint } from '@/components/hint.tsx';
import { ErrorNotice } from '@/components/metric.tsx';
import { loadSyncStatus } from '@/lib/data.ts';
import { day, int, mskDateTimeMsk } from '@/lib/format.ts';
import { requireAllowed } from '@/lib/session.ts';
import { jobName, sourceName } from '@/lib/sync-labels.ts';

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
        <h1>
          Состояние
          <Hint text="Синхронизация, ошибки, сроки ключей маркетплейсов. Все даты и время – по Москве." />
        </h1>
      </div>

      <section className="card">
        <h2>Источники</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="tag">Источник</th>
                <th>Последний успех</th>
                <th>Задач с ошибкой</th>
                <th className="tag">Свежесть</th>
              </tr>
            </thead>
            <tbody>
              {d.sources.length === 0 ? (
                <tr>
                  <td className="tag head" colSpan={4}>
                    Синхронизаций ещё не было.
                  </td>
                </tr>
              ) : null}
              {d.sources.map((s) => (
                <tr key={s.source}>
                  <td className="tag head">{sourceName(s.source)}</td>
                  <td data-label="Последний успех">{mskDateTimeMsk(s.last_success_at)}</td>
                  <td data-label="Задач с ошибкой">{int(s.failing_jobs)}</td>
                  <td data-label="Свежесть" className="tag">{s.stale ? <span className="badge warn">старше 3 часов</span> : <span className="badge good">свежие</span>}</td>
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
                <th>Проверен</th>
                <th className="tag">Отметка</th>
              </tr>
            </thead>
            <tbody>
              {d.keys.length === 0 ? (
                <tr>
                  <td className="tag head" colSpan={5}>
                    Сроки ключей ещё не проверялись.
                  </td>
                </tr>
              ) : null}
              {d.keys.map((k) => (
                <tr key={k.source}>
                  <td className="tag head">{sourceName(k.source)}</td>
                  <td data-label="Действует до">{day(k.expires_at)}</td>
                  <td data-label="Осталось дней">{int(k.days_left)}</td>
                  <td data-label="Проверен">{mskDateTimeMsk(k.checked_at)}</td>
                  <td data-label="Отметка" className="tag">{k.warning ? <span className="badge bad">перевыпустить</span> : <span className="badge good">в порядке</span>}</td>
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
                <th>Начало</th>
                <th>Конец</th>
                <th>Последний успех</th>
                <th className="text">Ошибка</th>
              </tr>
            </thead>
            <tbody>
              {d.jobs.length === 0 ? (
                <tr>
                  <td className="tag head" colSpan={7}>
                    Запусков ещё не было.
                  </td>
                </tr>
              ) : null}
              {d.jobs.map((j) => {
                const replay = (j.source === 'ozon' || j.source === 'ozon_perf') && j.status === 'ok' && j.finished_at && Date.parse(j.finished_at) < Date.parse(j.started_at);
                const st = STATUS_RU[j.status] ?? { text: j.status, cls: '' };
                return (
                  <tr key={`${j.source}-${j.job}`}>
                    <td className="tag head">{sourceName(j.source)}</td>
                    <td data-label="Задача" className="tag">{jobName(j.job)}</td>
                    <td data-label="Статус" className="tag">
                      <span className={`badge ${st.cls}`}>{st.text}</span>
                    </td>
                    {replay ? (
                      <td colSpan={3}>Данные на {mskDateTimeMsk(j.finished_at)}</td>
                    ) : (
                      <>
                        <td data-label="Начало">{mskDateTimeMsk(j.started_at)}</td>
                        <td data-label="Конец">{mskDateTimeMsk(j.finished_at)}</td>
                        <td data-label="Последний успех">{mskDateTimeMsk(j.last_success_at)}</td>
                      </>
                    )}
                    <td data-label="Ошибка" className="text">{j.error_message ?? (j.error_code ? j.error_code : '–')}</td>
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

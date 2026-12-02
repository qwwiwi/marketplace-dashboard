import { loadSyncStatus } from '@/lib/data.ts';
import { mpName, mskDateTime } from '@/lib/format.ts';

const MAIN_SOURCES = ['wb', 'ozon', 'ozon_perf'];

/** Last successful sync per source at the top of every screen; a warning after 3 hours (4.2). */
export async function Freshness() {
  let status: Awaited<ReturnType<typeof loadSyncStatus>>;
  try {
    status = await loadSyncStatus();
  } catch {
    return <p className="notice error">Не удалось прочитать состояние синхронизации.</p>;
  }
  const sources = status.data.sources.filter((s) => MAIN_SOURCES.includes(s.source));
  const stale = sources.filter((s) => s.stale);
  return (
    <>
      <div className="fresh" aria-label="Свежесть данных">
        <span>Данные обновлены (МСК):</span>
        {sources.length === 0 ? <span>синхронизаций ещё не было</span> : null}
        {sources.map((s) => (
          <span key={s.source} className="nowrap">
            {mpName(s.source)} <b>{mskDateTime(s.last_success_at)}</b>
          </span>
        ))}
      </div>
      {stale.length > 0 ? (
        <p className="notice" role="status">
          Данные {stale.map((s) => mpName(s.source)).join(', ')} не обновлялись больше 3 часов. Цифры могут быть неполными –
          подробности на экране «Состояние».
        </p>
      ) : null}
    </>
  );
}

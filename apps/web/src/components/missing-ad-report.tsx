export const NO_AD_REPORT = 'Рекламные отчёты для этого кабинета не подключены. Это не значит, что расход нулевой.';

export function MissingAdReport() {
  return (
    <section className="card">
      <h2>Данных о рекламе нет</h2>
      <p className="muted">{NO_AD_REPORT}</p>
    </section>
  );
}

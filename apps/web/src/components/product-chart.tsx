'use client';

// The chart of the product card, drawn as one piece. The card streams in behind its placeholder
// (loading.tsx), and server-component rows of a long SVG may come late: React then sends them in
// a helper <svg style="display:none">, which the CSP refuses (no inline styles, lib/csp.ts).
// Inside a client component the whole SVG is one render, still done on the server.
import { rub } from '@/lib/format.ts';

import { LineChart, type Series } from './charts.tsx';

export function ProductChart({
  days,
  orders,
  buyouts,
  unknownBuyouts,
}: {
  days: string[];
  orders: Omit<Series, 'label'>;
  buyouts: Omit<Series, 'label'>;
  /** The accruals of Ozon are not loaded for some day. */
  unknownBuyouts: boolean;
}) {
  const gaps = [orders, buyouts].some((s) => s.notes?.some(Boolean));
  return (
    <LineChart
      title="Заказы и выкупы товара по дням, рубли"
      days={days}
      unit="rub"
      fmt={rub}
      empty={gaps ? (unknownBuyouts ? 'Начисления Ozon за эти дни не загружены – неполные данные.' : 'Цен за эти дни ещё нет – неполные данные.') : 'Нет заказов и выкупов за период.'}
      series={[
        { label: 'Заказы', ...orders },
        { label: 'Выкупы', ...buyouts },
      ]}
    />
  );
}

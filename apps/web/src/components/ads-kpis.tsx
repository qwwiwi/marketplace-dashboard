// The KPI tiles of the ads dashboard, in the style of the summary cards: the total, its change,
// then WB and Ozon.
import type { Delta, Kpi } from '@/lib/ads-dashboard.ts';

import { Hint } from './hint.tsx';
import { MpBadge } from './product.tsx';

function Change({ delta }: { delta: Delta | null }) {
  return delta ? <span className={delta.tone ?? undefined}>{delta.text}</span> : null;
}

export function AdsKpis({ items }: { items: Kpi[] }) {
  return (
    <div className="metrics ads-metrics">
      {items.map((k) => (
        <article key={k.key} className="card metric" data-metric={k.key}>
          <div className="caption">
            {k.label}
            <Hint text={k.hint} />
          </div>
          <div className="value">{k.value}</div>
          {k.delta || k.previous !== null ? (
            <div className="detail">
              <Change delta={k.delta} />
              {k.previous !== null ? <span className="nowrap"> было {k.previous}</span> : null}
            </div>
          ) : null}
          {k.note ? <div className="detail data-note">{k.note}</div> : null}
          {k.split.map((r) => (
            <div key={r.market} className="detail split">
              <MpBadge marketplace={r.market} /> <span className="nowrap">{r.value}</span> <Change delta={r.delta} />
              {r.note ? <span className="data-note"> {r.note}</span> : null}
            </div>
          ))}
        </article>
      ))}
    </div>
  );
}

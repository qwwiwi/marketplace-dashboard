// Rankings of the ads dashboard: campaigns and products by spend with their share of the total.
// The bar is an SVG attribute: the CSP allows no style attributes.
import type { AdsOverviewData } from '@mpdash/queries';
import Link from 'next/link';

import { campaignHref, campaignTitle, money } from '@/lib/ads-dashboard.ts';
import { DASH, pct, rub } from '@/lib/format.ts';
import { PARTIAL, unpricedNote } from '@/lib/unpriced-note.ts';

import { Hint } from './hint.tsx';
import { MpBadge } from './product.tsx';

interface RankRow {
  key: string;
  href: string;
  title: string;
  marketplace: 'wb' | 'ozon';
  spend: number;
  share: number | null;
  drr: number | null;
  /** «без цены N заказов (X%)» or «неполные данные» of the ДРР base. */
  note: string;
}

function Ranking({ title, hint, rows, total, id }: { title: string; hint: string; rows: RankRow[]; total: number; id: string }) {
  return (
    <section className="card ranking" data-ranking={id}>
      <h2>
        {title}
        <Hint text={hint} />
      </h2>
      {rows.length === 0 ? <p className="muted small">Нет расхода за период.</p> : null}
      <ol>
        {rows.map((r) => (
          <li key={r.key}>
            <Link href={r.href} prefetch={false} data-haptic="selection">
              <span className="rank-title">{r.title}</span>
              <span className="rank-spend">{rub(r.spend)}</span>
              <span className="rank-meta">
                <MpBadge marketplace={r.marketplace} /> доля {pct(r.share)} · ДРР {r.drr === null && r.note === PARTIAL ? DASH : pct(r.drr)}
                {r.note ? <span className="data-note"> · {r.note}</span> : null}
              </span>
              <svg className={`rank-bar ${r.marketplace === 'wb' ? 'wb' : 'oz'}`} viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
                <rect className="track" width="100" height="4" />
                <rect fill="currentColor" width={Math.min(100, Math.max(0, (r.share ?? 0) * 100))} height="4" />
              </svg>
            </Link>
          </li>
        ))}
      </ol>
      {total > rows.length ? (
        <p className="detail">
          Показаны первые {rows.length} из {total}
        </p>
      ) : null}
    </section>
  );
}

export function AdsRankings({ data, query }: { data: AdsOverviewData; query: string }) {
  const { campaigns, products } = data;
  return (
    <div className="rankings">
      <Ranking
        id="campaigns"
        title="Кампании по расходу"
        hint="Кампании с наибольшим расходом за период. Доля – от расхода по статистике кампаний («Расход по кампаниям»). ДРР – расход кампании / её заказы по предельной цене; пока заказов без цены меньше 2%, считается по заказам с ценой."
        total={campaigns.total}
        rows={campaigns.items.map((c) => ({
          key: `${c.account_id}-${c.campaign_id}`,
          href: campaignHref(c, query),
          title: campaignTitle(c.name, c.campaign_id),
          marketplace: c.marketplace,
          spend: c.spend,
          share: c.share,
          drr: c.ad_drr,
          note: unpricedNote(c.orders_unpriced_qty, c.orders),
        }))}
      />
      <Ranking
        id="products"
        title="Товары по расходу"
        hint={`Товары с наибольшим расходом на рекламу. Доля – от всего расхода («Расход»). ДРР – расход на товар / все его заказы по предельной цене; пока заказов без цены меньше 2%, считается по заказам с ценой. Расход без привязки к товару за период: ${money(products.unallocated_spend)}.`}
        total={products.total}
        rows={products.items.map((p) => ({
          key: String(p.product_id),
          href: `/products/${p.product_id}${query}`,
          title: p.title ?? p.offer_id ?? `Товар ${p.product_id}`,
          marketplace: p.marketplace,
          spend: p.spend,
          share: p.share,
          drr: p.drr,
          note: unpricedNote(p.orders_unpriced_qty, p.orders_qty),
        }))}
      />
    </div>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { buyoutsUnknownOn, FINANCE_TITLES, mskDate, QueryError } from '@mpdash/queries';
import { ONLY_MARKETPLACE, perMarketplace } from '@mpdash/queries/marketplaces';

import { ResultHaptic } from '@/components/haptics.tsx';
import { BackLink } from '@/components/list-return.tsx';
import { Hint } from '@/components/hint.tsx';
import { Delta, ErrorNotice, PeriodHint, Tile } from '@/components/metric.tsx';
import { NO_AD_REPORT } from '@/components/missing-ad-report.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { MpBadge, Thumb, WarehouseName } from '@/components/product.tsx';
import { ProductActions } from '@/components/product-actions.tsx';
import { ProductChart } from '@/components/product-chart.tsx';
import { loadDaily, loadDaysOfStock, loadItems, loadPhotos, loadProduct } from '@/lib/data.ts';
import { day, stockDays, fin, int, mpName, mskDateTime, mskDateTimeMsk, NO_DATA, pct, rub, rub2 } from '@/lib/format.ts';
import { accrualsNote, historyNotes } from '@/lib/data-start.ts';
import { enumParam, parsePeriod, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';
import { articlesOf } from '@/lib/articles.ts';
import { campaignHref, campaignTitle } from '@/lib/ads-dashboard.ts';
import { PARTIAL, unpricedNote } from '@/lib/unpriced-note.ts';

import { createItemForCard, linkCard, saveCost } from './actions.ts';

export const metadata: Metadata = { title: 'Карточка товара' };

/**
 * The words of «Себестоимость». A cost belongs to a product (app.item) that cards share. With
 * both marketplaces it pairs the WB and Ozon cards; with one there is no pair to speak of.
 */
const WORDS = ONLY_MARKETPLACE
  ? {
      section: 'Себестоимость',
      linked: 'Карточка добавлена к товару.',
      unlinked: 'Карточка убрана из товара.',
      linkInvalid: 'Выберите товар из списка.',
      skuTaken: 'Такой артикул уже есть у другого товара – выберите его в списке.',
      item: 'Товар',
      noItem: 'Себестоимость вводится для товара: создайте его из этой карточки или выберите из списка.',
      pick: 'Товар с общей себестоимостью',
      none: 'Не выбран',
      save: 'Сохранить выбор',
      newItem: 'Новый товар',
      create: 'Создать товар',
    }
  : {
      section: 'Себестоимость и связка WB – Ozon',
      linked: 'Карточка привязана к товару.',
      unlinked: 'Связка снята.',
      linkInvalid: 'Выберите товар для связки.',
      skuTaken: 'Такой артикул уже есть у другого товара – выберите его в списке связки.',
      item: 'Единый товар',
      noItem: 'Карточка не связана с единым товаром. Себестоимость вводится для единого товара.',
      pick: 'Связать с товаром',
      none: 'Без связки',
      save: 'Сохранить связку',
      newItem: 'Новый единый товар',
      create: 'Создать и связать',
    };

const MESSAGES = {
  cost_saved: { ok: true, text: 'Себестоимость сохранена. В марже она появится после следующего пересчёта витрин.' },
  linked: { ok: true, text: WORDS.linked },
  unlinked: { ok: true, text: WORDS.unlinked },
  cost_invalid: { ok: false, text: 'Проверьте дату и себестоимость: число больше нуля, не больше двух знаков после запятой.' },
  item_invalid: { ok: false, text: 'Укажите название товара.' },
  link_invalid: { ok: false, text: WORDS.linkInvalid },
  sku_taken: { ok: false, text: WORDS.skuTaken },
  not_found: { ok: false, text: 'Товар не найден.' },
  failed: { ok: false, text: 'Не удалось сохранить. Попробуйте ещё раз.' },
} as const;

const MSG_KEYS = Object.keys(MESSAGES) as (keyof typeof MESSAGES)[];

/** No campaigns of the product: «нет» only when the statistics of the whole period are loaded. */
const NO_CAMPAIGNS = {
  full: 'Нет рекламы за период.',
  partial: 'Рекламные отчёты загружены не за все дни периода: была ли реклама в остальные дни, неизвестно.',
  none: NO_AD_REPORT,
} as const;

function financeTitle(category: string): string {
  const titles: Record<string, string> = FINANCE_TITLES;
  return titles[category] ?? category;
}

export default async function ProductPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const { id: rawId } = await params;
  if (!/^\d{1,15}$/.test(rawId)) notFound();
  const id = Number(rawId);
  const sp = await searchParams;
  const { state, error } = parsePeriod(sp);
  const msgKey = enumParam(sp, 'msg', MSG_KEYS);
  const msg = msgKey ? MESSAGES[msgKey] : null;

  let card: Awaited<ReturnType<typeof loadProduct>>;
  let daily: Awaited<ReturnType<typeof loadDaily>>;
  let items: Awaited<ReturnType<typeof loadItems>>;
  let photos: Awaited<ReturnType<typeof loadPhotos>>;
  try {
    [card, daily, items, photos] = await Promise.all([
      loadProduct(state, id),
      loadDaily({ ...state, compare: false }, ['orders_sum', 'orders_qty', 'buyouts_sum', 'buyouts_qty'], id),
      loadItems(),
      loadPhotos([id]),
    ]);
  } catch (e) {
    if (e instanceof QueryError && e.code === 'not_found') notFound();
    return <ErrorNotice />;
  }
  const d = card.data;
  const p = d.product;
  const m = d.metrics;
  const c = d.change;
  const prev = d.previous;
  const item = p.item_id !== null ? (items.find((i) => i.id === p.item_id) ?? null) : null;
  const days = daily.data.series.map((x) => x.day);
  const now = new Date();
  const today = mskDate(now);
  // One more figure of the list; without it the card is still whole.
  const daysOfStock = await loadDaysOfStock(state, id, p.external_id).catch(() => null);

  const ordersNote = unpricedNote(m.orders_unpriced_qty, m.orders_qty);
  const buyoutsNote = d.buyouts_incomplete ? PARTIAL : unpricedNote(m.buyouts_unpriced_qty, m.buyouts_qty, 'buyouts');
  // The previous period by its own units.
  const prevOrdersNote = unpricedNote(prev?.orders_unpriced_qty, prev?.orders_qty) || undefined;
  const prevUnknown = prev?.buyouts_qty === null;
  const prevBuyoutsNote = prevUnknown ? PARTIAL : unpricedNote(prev?.buyouts_unpriced_qty, prev?.buyouts_qty, 'buyouts') || undefined;
  const notes = card.period ? historyNotes(d.history_from, [p.marketplace], card.period.from, card.compare_period?.from ?? null) : [];
  if (d.buyouts_incomplete) notes.push(accrualsNote(d.accruals_loaded));
  // «Маржа до себестоимости» needs the payout: none without the finance report.
  const beforeCost = m.payout !== null && m.ad_spend !== null ? m.payout - m.ad_spend : null;

  return (
    <>
      <BackLink fallback={`/products${periodQuery(state)}`} label="Все товары" />
      <div className="product-head">
        <Thumb url={photos.get(id)} />
        <div className="page-head">
          <h1>
            {p.title ?? `Товар ${p.external_id}`}
            <PeriodHint env={card} about={`Заказы – по предельной цене (цене продавца до ${perMarketplace({ wb: 'СПП и ' })}скидок), выкупы – по цене покупателя.`} />
          </h1>
          <span className="sub">
            <MpBadge marketplace={p.marketplace} />
            {p.is_archived ? ' · в архиве' : ''}
          </span>
          <ProductActions articles={articlesOf(p)} url={p.public_url} marketplace={p.marketplace} />
        </div>
      </div>
      <PeriodPicker range={card.period ?? null} today={today} path={`/products/${id}`} state={state} showMarketplace={false} />
      {error ? <p className="notice">{error}</p> : null}
      {notes.map((n) => (
        <p key={n} className="small data-note">
          {n}
        </p>
      ))}

      <div className="tiles">
        <Tile label="Заказы, ₽" value={rub(m.orders_sum)} change={c ? c.orders_sum : undefined} previous={prev ? rub(prev.orders_sum) : null} previousNote={prevOrdersNote} note={ordersNote || undefined} />
        <Tile label="Заказы, шт" value={int(m.orders_qty)} change={c ? c.orders_qty : undefined} previous={prev ? int(prev.orders_qty) : null} />
        <Tile
          label="Выкупы, ₽"
          value={rub(m.buyouts_sum)}
          change={c ? c.buyouts_sum : undefined}
          previous={prev ? rub(prev.buyouts_sum) : null}
          previousNote={prevBuyoutsNote}
          note={buyoutsNote || undefined}
        />
        <Tile
          label="Процент выкупа"
          value={pct(m.buyout_rate)}
          change={c ? c.buyout_rate : undefined}
          previous={prev ? pct(prev.buyout_rate) : null}
          previousNote={prevUnknown ? PARTIAL : undefined}
          note={d.buyouts_incomplete ? PARTIAL : undefined}
        />
        <Tile label="Реклама" value={rub(m.ad_spend)} change={c ? c.ad_spend : undefined} higherIsBetter={false} previous={prev ? rub(prev.ad_spend) : null} />
        <Tile label="ДРР" value={pct(m.drr)} change={c ? c.drr : undefined} higherIsBetter={false} previous={prev ? pct(prev.drr) : null} note={(m.drr !== null || ordersNote === PARTIAL ? ordersNote : '') || undefined} />
        <Tile
          label="К перечислению"
          value={fin(m.payout, d.finance_incomplete)}
          change={c ? c.payout : undefined}
          previous={prev ? fin(prev.payout) : null}
          note={m.payout === null ? (d.finance_incomplete ? 'Финансовый отчёт есть не за все дни периода' : 'Нет финансового отчёта за период') : undefined}
        />
        <Tile
          label={m.margin === null ? 'Маржа до себестоимости' : 'Маржа'}
          value={m.margin === null ? (m.payout === null ? fin(null, d.finance_incomplete) : rub(beforeCost)) : rub(m.margin)}
          note={
            m.payout === null
              ? d.finance_incomplete
                ? 'Финансовый отчёт есть не за все дни: маржу не посчитать'
                : 'Нет финансового отчёта: маржу не посчитать'
              : m.margin === null
                ? 'Нет себестоимости за весь период'
                : `Маржа, %: ${m.margin_pct === null && buyoutsNote === PARTIAL ? PARTIAL : pct(m.margin_pct)}`
          }
        />
      </div>

      <div className="grid">
        <section className="card span-12 all-metrics">
          <h2>Ещё показатели за период</h2>
          <dl className="kv">
            {(
              [
                ['Выкупы, шт', d.buyouts_incomplete ? PARTIAL : int(m.buyouts_qty)],
                ['Комиссия', fin(m.commission, d.finance_incomplete)],
                ['Логистика', fin(m.logistics, d.finance_incomplete)],
                ['Себестоимость', d.buyouts_incomplete ? PARTIAL : rub(m.cogs)],
                ['Маржа, %', m.payout === null ? fin(null, d.finance_incomplete) : m.margin_pct === null && buyoutsNote === PARTIAL ? PARTIAL : pct(m.margin_pct)],
                ['Остаток, шт', d.stocks.total_available === null ? NO_DATA : int(d.stocks.total_available)],
                ['Дней до нуля', stockDays(daysOfStock)],
                // Asked for, but the previous period starts before the history: say so, no number.
                ...(state.compare ? [['Заказы, изм.', c ? <Delta key="delta" change={c.orders_sum} /> : 'без сравнения'] as const] : []),
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="kv-row">
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section className="card span-6">
          <h2>
            Заказы и выкупы по дням, ₽
            <Hint text="Заказы – сумма по предельной цене по дате заказа, выкупы – по цене покупателя по дате выкупа. Дни по МСК." />
          </h2>
          {buyoutsNote ? <p className="small data-note">Выкупы: {buyoutsNote}</p> : null}
          <ProductChart
            days={days}
            unknownBuyouts={d.buyouts_incomplete}
            orders={{
              values: daily.data.series.map((x) => x.values.orders_sum ?? null),
              notes: daily.data.series.map((x) => unpricedNote(x.orders_unpriced_qty, x.values.orders_qty)),
            }}
            buyouts={{
              values: daily.data.series.map((x) => x.values.buyouts_sum ?? null),
              notes: daily.data.series.map((x) => (buyoutsUnknownOn(x) ? PARTIAL : unpricedNote(x.buyouts_unpriced_qty, x.values.buyouts_qty, 'buyouts'))),
            }}
          />
        </section>
        <section className="card span-6">
          <h2>Воронка</h2>
          <div className="funnel">
            <div>
              <span className="muted small">Просмотры</span>
              <b>{int(d.funnel.views)}</b>
            </div>
            <div>
              <span className="muted small">Корзина</span>
              <b>{int(d.funnel.add_to_cart)}</b>
              <span className="muted small">{pct(d.funnel.cart_rate)} от просмотров</span>
            </div>
            <div>
              <span className="muted small">Заказы</span>
              <b>{int(d.funnel.orders_qty)}</b>
              <span className="muted small">{pct(d.funnel.order_rate)} от корзины</span>
            </div>
            <div>
              <span className="muted small">Выкупы</span>
              <b>{int(d.funnel.buyouts_qty)}</b>
              <span className="muted small">{d.buyouts_incomplete ? PARTIAL : `${pct(d.funnel.buyout_rate)} от заказов`}</span>
            </div>
          </div>
          <h3 className="mt">
            Удержания и начисления
          </h3>
          {d.finance === null ? (
            // The report is not loaded for every day: the lines of the other days are not the period's.
            <p className="muted small">
              {d.finance_incomplete ? 'Финансовый отчёт есть не за все дни периода – неполные данные.' : 'Нет финансового отчёта за период.'}
            </p>
          ) : d.finance.length === 0 ? (
            <p className="muted small">Нет строк финансового отчёта за период.</p>
          ) : (
            <dl className="kv">
              {d.finance.map((f) => (
                <div key={f.category} className="kv-row">
                  <dt>{financeTitle(f.category)}</dt>
                  <dd>{rub(f.amount)}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>

        <section className="card span-6">
          <div className="card-head">
            <h2>Остатки по складам</h2>
            <span className="muted small">
              {d.stocks.total_available === null ? 'снимка остатков нет' : `всего ${int(d.stocks.total_available)} шт · обновлено ${mskDateTimeMsk(d.stocks.snapshot_at)}`}
            </span>
          </div>
          {d.stocks.warehouses.length === 0 ? (
            <p className="muted small">Нет данных об остатках.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th className="tag">Склад</th>
                    <th>Доступно</th>
                    <th>К покупателю</th>
                    <th>От покупателя</th>
                  </tr>
                </thead>
                <tbody>
                  {d.stocks.warehouses.map((w) => (
                    <tr key={`${w.seller_warehouse}-${w.warehouse}`}>
                      <td className="tag head"><WarehouseName w={w} /></td>
                      <td data-label="Доступно">{int(w.available)}</td>
                      <td data-label="К покупателю">{int(w.in_way_to_client)}</td>
                      <td data-label="От покупателя">{int(w.in_way_from_client)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card span-6">
          <h2>Кампании товара</h2>
          {d.campaigns.length === 0 ? (
            <p className="muted small">{NO_CAMPAIGNS[d.ads_coverage]}</p>
          ) : (
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Кампании товара">
              <table>
                <thead>
                  <tr>
                    <th className="text">Кампания</th>
                    <th>Расход</th>
                    <th>Клики</th>
                    <th>Заказы</th>
                    <th>Сумма заказов</th>
                  </tr>
                </thead>
                <tbody>
                  {d.campaigns.map((k) => (
                    <tr key={`${k.marketplace}-${k.campaign_id}`}>
                      <td className="text head">
                        <Link href={campaignHref({ ...k, account_id: p.account_id }, periodQuery(state))} prefetch={false} data-haptic="selection">
                          {campaignTitle(k.name, k.campaign_id)}
                        </Link>
                      </td>
                      <td data-label="Расход">{rub(k.spend)}</td>
                      <td data-label="Клики">{int(k.clicks)}</td>
                      <td data-label="Заказы">{int(k.orders)}</td>
                      <td data-label="Сумма заказов">
                        {rub(k.orders_sum)}
                        {k.orders_unpriced_qty ? <div className="muted small">{unpricedNote(k.orders_unpriced_qty, k.orders)}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card span-12">
          <div className="card-head">
            <h2>Отзывы</h2>
            {d.reviews.collected ? (
              <span className="muted small">
                всего {int(d.reviews.count)} · средняя оценка {d.reviews.avg_rating === null ? '–' : d.reviews.avg_rating.toFixed(1).replace('.', ',')}
              </span>
            ) : null}
          </div>
          {d.reviews.latest.length === 0 ? (
            <p className="muted small">{d.reviews.collected ? 'Отзывов нет.' : 'Отзывы для этого кабинета не подключены. Это не значит, что их нет.'}</p>
          ) : (
            d.reviews.latest.map((r) => (
              <div key={r.review_id} className="review">
                <p className="muted small">
                  {mskDateTime(r.created_at)} · оценка {r.rating ?? '–'} · {r.is_answered ? 'есть ответ' : 'без ответа'}
                </p>
                {/* Buyer text: untrusted data, rendered as escaped plain text. */}
                <p>{r.text ?? 'Без текста'}</p>
              </div>
            ))
          )}
        </section>

        <section className="card span-12" id="manual">
          <h2>{WORDS.section}</h2>
          {msg ? (
            <p className={msg.ok ? 'ok-msg' : 'err-msg'} role="status">
              {msg.text}
            </p>
          ) : null}
          {msg ? <ResultHaptic expects="form" kind={msg.ok ? 'success' : 'error'} token={now.getTime()} /> : null}
          {item ? (
            <div className="split">
              <div className="form">
                <p>
                  {WORDS.item}: <b>{item.name}</b>
                  {item.sku_code ? <span className="muted"> · {item.sku_code}</span> : null}
                </p>
                <p className="small muted">
                  Карточки: {item.cards.map((k) => `${mpName(k.marketplace)} ${k.offer_id ?? k.product_id}`).join(', ') || '–'}
                </p>
                {item.costs.length > 0 ? (
                  <dl className="kv">
                    {item.costs.map((k) => (
                      <div key={k.valid_from} className="kv-row">
                        <dt>с {day(k.valid_from)}</dt>
                        <dd>{rub2(k.unit_cost)}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="muted small">Себестоимость не введена.</p>
                )}
              </div>
              <form action={saveCost} className="form">
                <input type="hidden" name="product_id" value={id} />
                <input type="hidden" name="item_id" value={item.id} />
                <div className="form-row">
                  <label className="field">
                    Действует с
                    <input type="date" name="valid_from" required defaultValue={today} min="2000-01-01" max="2099-12-31" />
                  </label>
                  <label className="field">
                    Себестоимость за шт, ₽
                    <input type="text" name="unit_cost" required inputMode="decimal" pattern="[0-9 ]{1,15}([.,][0-9]{1,2})?" maxLength={18} placeholder="350,00" />
                  </label>
                </div>
                <label className="field">
                  Комментарий
                  <input type="text" name="note" maxLength={200} />
                </label>
                <div>
                  <button type="submit" className="btn" data-haptic="light" data-haptic-result="form">
                    Сохранить себестоимость
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <p className="muted">{WORDS.noItem}</p>
          )}
          <div className="split">
            <form action={linkCard} className="form">
              <input type="hidden" name="product_id" value={id} />
              <label className="field">
                {WORDS.pick}
                <select name="item_id" defaultValue={p.item_id ?? 'none'}>
                  <option value="none">{WORDS.none}</option>
                  {items.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                      {i.sku_code ? ` (${i.sku_code})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <button type="submit" className="btn secondary" data-haptic="light" data-haptic-result="form">
                  {WORDS.save}
                </button>
              </div>
            </form>
            {p.item_id === null ? (
              <form action={createItemForCard} className="form">
                <input type="hidden" name="product_id" value={id} />
                <label className="field">
                  {WORDS.newItem}
                  <input type="text" name="name" required maxLength={200} defaultValue={p.title ?? ''} />
                </label>
                <label className="field">
                  Артикул
                  <input type="text" name="sku_code" maxLength={100} defaultValue={p.offer_id ?? ''} />
                </label>
                <div>
                  <button type="submit" className="btn secondary" data-haptic="light" data-haptic-result="form">
                    {WORDS.create}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </section>
      </div>
    </>
  );
}

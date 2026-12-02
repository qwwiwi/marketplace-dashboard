import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { FINANCE_TITLES, mskDate, QueryError } from '@mpdash/queries';

import { LineChart } from '@/components/charts.tsx';
import { ResultHaptic } from '@/components/haptics.tsx';
import { ErrorNotice, PeriodCaption, Tile } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { loadDaily, loadItems, loadProduct } from '@/lib/data.ts';
import { day, int, mpName, mskDateTime, pct, rub, rub2 } from '@/lib/format.ts';
import { enumParam, parsePeriod, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

import { createItemForCard, linkCard, saveCost } from './actions.ts';

export const metadata: Metadata = { title: 'Карточка товара' };

const MESSAGES = {
  cost_saved: { ok: true, text: 'Себестоимость сохранена. В марже она появится после следующего пересчёта витрин.' },
  linked: { ok: true, text: 'Карточка привязана к товару.' },
  unlinked: { ok: true, text: 'Связка снята.' },
  cost_invalid: { ok: false, text: 'Проверьте дату и себестоимость: число больше нуля, не больше двух знаков после запятой.' },
  item_invalid: { ok: false, text: 'Укажите название товара.' },
  link_invalid: { ok: false, text: 'Выберите товар для связки.' },
  sku_taken: { ok: false, text: 'Такой артикул уже есть у другого товара – выберите его в списке связки.' },
  not_found: { ok: false, text: 'Товар не найден.' },
  failed: { ok: false, text: 'Не удалось сохранить. Попробуйте ещё раз.' },
} as const;

const MSG_KEYS = Object.keys(MESSAGES) as (keyof typeof MESSAGES)[];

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
  try {
    [card, daily, items] = await Promise.all([
      loadProduct(state, id),
      loadDaily({ ...state, compare: false }, ['orders_sum', 'buyouts_sum'], id),
      loadItems(),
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

  return (
    <>
      <div className="page-head">
        <h1>{p.title ?? `Товар ${p.external_id}`}</h1>
        <span className="sub">
          {mpName(p.marketplace)} · артикул {p.offer_id ?? '–'} · ID {p.external_id}
          {p.is_archived ? ' · в архиве' : ''}
        </span>
      </div>
      <p className="small">
        <Link href={`/products${periodQuery(state)}`} prefetch={false}>
          ← Все товары
        </Link>{' '}
        <PeriodCaption env={card} />
      </p>
      <PeriodPicker path={`/products/${id}`} state={state} showMarketplace={false} />
      {error ? <p className="notice">{error}</p> : null}

      <div className="tiles">
        <Tile label="Заказы, ₽" value={rub(m.orders_sum)} change={c ? c.orders_sum : undefined} previous={prev ? rub(prev.orders_sum) : null} />
        <Tile label="Заказы, шт" value={int(m.orders_qty)} change={c ? c.orders_qty : undefined} previous={prev ? int(prev.orders_qty) : null} />
        <Tile label="Выкупы, ₽" value={rub(m.buyouts_sum)} change={c ? c.buyouts_sum : undefined} previous={prev ? rub(prev.buyouts_sum) : null} />
        <Tile label="Процент выкупа" value={pct(m.buyout_rate)} change={c ? c.buyout_rate : undefined} previous={prev ? pct(prev.buyout_rate) : null} />
        <Tile label="Реклама" value={rub(m.ad_spend)} change={c ? c.ad_spend : undefined} higherIsBetter={false} previous={prev ? rub(prev.ad_spend) : null} />
        <Tile label="ДРР" value={pct(m.drr)} change={c ? c.drr : undefined} higherIsBetter={false} previous={prev ? pct(prev.drr) : null} />
        <Tile label="К перечислению" value={rub(m.payout)} change={c ? c.payout : undefined} previous={prev ? rub(prev.payout) : null} />
        <Tile
          label={m.margin === null ? 'Маржа до себестоимости' : 'Маржа'}
          value={m.margin === null ? rub(m.payout !== null && m.ad_spend !== null ? m.payout - m.ad_spend : null) : rub(m.margin)}
          note={m.margin === null ? 'Нет себестоимости за весь период' : `Маржа, %: ${pct(m.margin_pct)}`}
        />
      </div>

      <div className="grid">
        <section className="card span-6">
          <h2>Заказы и выкупы по дням, ₽</h2>
          <LineChart
            title="Заказы и выкупы товара по дням, рубли"
            days={days}
            unit="rub"
            fmt={rub}
            series={[
              { label: 'Заказы', values: daily.data.series.map((x) => x.values.orders_sum ?? null) },
              { label: 'Выкупы', values: daily.data.series.map((x) => x.values.buyouts_sum ?? null) },
            ]}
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
              <span className="muted small">{pct(d.funnel.buyout_rate)} от заказов</span>
            </div>
          </div>
          <h3 className="mt">
            Удержания и начисления
          </h3>
          {d.finance.length === 0 ? (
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
              всего {int(d.stocks.total_available)} шт · {day(d.stocks.snapshot_date)}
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
                    <tr key={w.warehouse}>
                      <td className="tag">{w.warehouse}</td>
                      <td>{int(w.available)}</td>
                      <td>{int(w.in_way_to_client)}</td>
                      <td>{int(w.in_way_from_client)}</td>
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
            <p className="muted small">Нет рекламы за период.</p>
          ) : (
            <div className="table-wrap">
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
                      <td className="text">
                        <Link href={`/ads/${k.marketplace}/${encodeURIComponent(k.campaign_id)}${periodQuery(state)}`} prefetch={false} data-haptic="selection">
                          {k.name ?? `Кампания ${k.campaign_id}`}
                        </Link>
                      </td>
                      <td>{rub(k.spend)}</td>
                      <td>{int(k.clicks)}</td>
                      <td>{int(k.orders)}</td>
                      <td>{rub(k.orders_amount)}</td>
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
            <span className="muted small">
              всего {int(d.reviews.count)} · средняя оценка {d.reviews.avg_rating === null ? '–' : d.reviews.avg_rating.toFixed(1).replace('.', ',')}
            </span>
          </div>
          {d.reviews.latest.length === 0 ? (
            <p className="muted small">Отзывов нет.</p>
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
          <h2>Себестоимость и связка WB – Ozon</h2>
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
                  Единый товар: <b>{item.name}</b>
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
            <p className="muted">Карточка не связана с единым товаром. Себестоимость вводится для единого товара.</p>
          )}
          <div className="split">
            <form action={linkCard} className="form">
              <input type="hidden" name="product_id" value={id} />
              <label className="field">
                Связать с товаром
                <select name="item_id" defaultValue={p.item_id ?? 'none'}>
                  <option value="none">Без связки</option>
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
                  Сохранить связку
                </button>
              </div>
            </form>
            {p.item_id === null ? (
              <form action={createItemForCard} className="form">
                <input type="hidden" name="product_id" value={id} />
                <label className="field">
                  Новый единый товар
                  <input type="text" name="name" required maxLength={200} defaultValue={p.title ?? ''} />
                </label>
                <label className="field">
                  Артикул
                  <input type="text" name="sku_code" maxLength={100} defaultValue={p.offer_id ?? ''} />
                </label>
                <div>
                  <button type="submit" className="btn secondary" data-haptic="light" data-haptic-result="form">
                    Создать и связать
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

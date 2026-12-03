// The synthetic Ozon shop of scripts/demo-seed.ts: an invented home-goods seller. Pure and
// deterministic: the same end date and seed give the same rows. Every name and number is made
// up; nothing comes from a real shop. The rows follow what the Ozon jobs of the worker write
// (apps/worker/src/jobs/ozon.ts, ozon-perf.ts): a buyout is a sale accrual of the same day and
// amount, money of an order line is a line total, today has no financial report.
import { addDays } from '../../apps/worker/src/time.ts';

/** Full days before the end date: the cabinet's «90 дней» ends yesterday. */
export const FULL_DAYS = 90;
/** Days of orders before the window: only their later buyouts and charges are written. */
const WARMUP_DAYS = 12;

export interface Product {
  n: number;
  externalId: string;
  offerId: string;
  title: string;
  category: Category;
  price: number;
  unitCost: number;
}

type Category = 'Кухня' | 'Хранение' | 'Текстиль' | 'Ванная' | 'Декор' | 'Уборка';

export interface OrderLine {
  key: string;
  product: number;
  at: string;
  scheme: 'FBO' | 'FBS';
  warehouse: string;
  region: string;
  quantity: number;
  priceSeller: number;
  priceBuyer: number;
  status: 'ordered' | 'cancelled' | 'delivered' | 'returned';
}

export interface SaleEvent {
  key: string;
  type: 'sale' | 'return';
  product: number;
  orderKey: string;
  day: string;
  quantity: number;
  amount: number;
}

export interface FinanceLine {
  key: string;
  day: string;
  category: string;
  sourceType: string;
  product: number | null;
  orderKey: string | null;
  quantity: number | null;
  amount: number;
}

export interface Campaign {
  id: string;
  name: string;
  type: 'SKU' | 'SEARCH_PROMO';
  status: 'active' | 'paused' | 'finished';
  paymentModel: 'cpc' | 'cpm';
}

export interface AdStat {
  campaign: string;
  day: string;
  product: number;
  views: number;
  clicks: number;
  orders: number;
  ordersAmount: number;
  spend: number;
}

export interface Funnel {
  day: string;
  product: number;
  views: number;
  addToCart: number;
  orders: number;
  ordersAmount: number;
}

export interface Stock {
  product: number;
  warehouse: string;
  /** A warehouse of the seller (FBS). */
  own: boolean;
  available: number;
  inWayFromClient: number;
}

export interface Review {
  id: string;
  product: number;
  at: string;
  rating: number;
  text: string | null;
  answered: boolean;
}

export interface Shop {
  from: string;
  to: string;
  products: Product[];
  orders: OrderLine[];
  sales: SaleEvent[];
  finance: FinanceLine[];
  financeDays: string[];
  campaigns: Campaign[];
  adStats: AdStat[];
  funnel: Funnel[];
  stocks: Stock[];
  reviews: Review[];
}

// [title, price RUB, relative demand]
const CATALOG: Record<Category, readonly (readonly [string, number, number])[]> = {
  Кухня: [
    ['Набор контейнеров для еды стеклянных, 3 шт.', 1190, 8],
    ['Доска разделочная из бамбука 38×28 см', 690, 7],
    ['Форма для запекания керамическая 2 л', 1290, 4],
    ['Набор силиконовых лопаток, 5 предметов', 590, 6],
    ['Банка для сыпучих продуктов с крышкой 1,2 л', 450, 9],
    ['Органайзер для столовых приборов раздвижной', 790, 4],
    ['Подставка под горячее из пробки, 4 шт.', 390, 5],
    ['Бутылка для масла с дозатором 500 мл', 420, 6],
    ['Сушилка для посуды двухуровневая', 2390, 2],
  ],
  Хранение: [
    ['Вакуумные пакеты для одежды, 8 шт.', 790, 10],
    ['Корзина для хранения плетёная большая', 1490, 4],
    ['Короб складной с крышкой, набор 3 шт.', 990, 7],
    ['Органайзер для белья с ячейками, 4 шт.', 650, 6],
    ['Вешалки бархатные нескользящие, 20 шт.', 890, 8],
    ['Полка настенная для мелочей', 1150, 2],
    ['Контейнер под кровать на колёсиках', 1590, 3],
  ],
  Текстиль: [
    ['Плед флисовый 150×200 см', 1390, 6],
    ['Комплект кухонных полотенец, 4 шт.', 590, 8],
    ['Скатерть водоотталкивающая 140×180 см', 1090, 3],
    ['Наволочки декоративные, 2 шт.', 690, 5],
    ['Фартук поварской с карманом', 550, 3],
    ['Подушка для стула с завязками', 490, 4],
    ['Шторы для кухни льняные', 1990, 2],
  ],
  Ванная: [
    ['Коврик для ванной с эффектом памяти', 990, 7],
    ['Дозатор для жидкого мыла керамический', 640, 4],
    ['Шторка для ванной тканевая 180×200 см', 890, 4],
    ['Набор махровых полотенец, 2 шт.', 1290, 5],
    ['Органайзер для косметики вращающийся', 1190, 3],
    ['Корзина для белья с крышкой 60 л', 2190, 2],
  ],
  Декор: [
    ['Ароматическая свеча в стекле, ваниль', 540, 6],
    ['Ваза стеклянная рифлёная 25 см', 1190, 3],
    ['Гирлянда светодиодная тёплый свет 10 м', 690, 7],
    ['Рамка для фото деревянная, набор 3 шт.', 850, 2],
    ['Часы настенные бесшумные 30 см', 1750, 2],
    ['Кашпо керамическое с поддоном', 720, 3],
  ],
  Уборка: [
    ['Салфетки из микрофибры, 10 шт.', 390, 10],
    ['Швабра с отжимом и ведром', 2490, 3],
    ['Щётка для чистки с длинной ручкой', 350, 4],
    ['Мешки для стирки белья, 5 шт.', 460, 6],
    ['Гладильная доска настольная', 1690, 2],
  ],
};

/** Ozon commission of the sale, by category. */
const COMMISSION: Record<Category, number> = { Кухня: 0.18, Хранение: 0.19, Текстиль: 0.17, Ванная: 0.18, Декор: 0.2, Уборка: 0.16 };

const WAREHOUSES: readonly (readonly [string, number])[] = [
  ['Хоругвино', 0.42], ['Софьино', 0.2], ['Шушары', 0.18], ['Казань', 0.12], ['Екатеринбург', 0.08],
];
const REGIONS: readonly (readonly [string, number])[] = [
  ['Москва', 0.26], ['Московская область', 0.18], ['Санкт-Петербург', 0.13], ['Краснодарский край', 0.09],
  ['Республика Татарстан', 0.08], ['Свердловская область', 0.08], ['Нижегородская область', 0.06],
  ['Ростовская область', 0.06], ['Новосибирская область', 0.06],
];

// Index 0 = Sunday.
const WEEKDAY = [1.2, 1.1, 1.02, 0.98, 0.97, 0.9, 0.93];
/** The promotion: days before the end date, with the multiplier of the demand. */
const PROMO: ReadonlyMap<number, number> = new Map([[24, 1.55], [23, 2.0], [22, 2.15], [21, 1.95], [20, 1.6]]);
const PROMO_DISCOUNT = 0.85;
/** Units of an ordinary day at the start of the window; it grows by TREND to the end. */
const BASE_UNITS = 46;
const TREND = 0.38;

// Products (by n) that run out soon, with the days of cover left; one is sold out.
const RUNNING_OUT: ReadonlyMap<number, number> = new Map([[1, 4], [10, 7], [17, 3], [32, 9], [38, 11]]);
const SOLD_OUT = 22;

const CAMPAIGNS: readonly (Campaign & {
  products: readonly number[];
  /** Spend as a share of the expected sales of its products. */
  drr: number;
  cpc: number;
  ctr: number;
  /** Days before the end date: [first, last] of the statistics. */
  days: readonly [number, number];
})[] = [
  { id: '9900001', name: 'Поиск – кухня', type: 'SKU', status: 'active', paymentModel: 'cpc', products: [1, 2, 3, 4, 5, 6], drr: 0.095, cpc: 14, ctr: 0.034, days: [FULL_DAYS, 0] },
  { id: '9900002', name: 'Трафареты – хранение', type: 'SKU', status: 'active', paymentModel: 'cpc', products: [10, 11, 12, 14], drr: 0.085, cpc: 12, ctr: 0.029, days: [FULL_DAYS, 0] },
  { id: '9900003', name: 'Текстиль – тёплый дом', type: 'SKU', status: 'active', paymentModel: 'cpm', products: [17, 18, 20], drr: 0.11, cpc: 17, ctr: 0.022, days: [62, 0] },
  { id: '9900004', name: 'Ванная – клики', type: 'SKU', status: 'paused', paymentModel: 'cpc', products: [24, 26, 27], drr: 0.13, cpc: 16, ctr: 0.025, days: [FULL_DAYS, 12] },
  { id: '9900005', name: 'Распродажа – уборка и декор', type: 'SEARCH_PROMO', status: 'finished', paymentModel: 'cpc', products: [30, 32, 36, 39], drr: 0.16, cpc: 11, ctr: 0.041, days: [27, 18] },
  { id: '9900006', name: 'Поиск – салфетки и швабры', type: 'SEARCH_PROMO', status: 'active', paymentModel: 'cpc', products: [36, 37, 39], drr: 0.09, cpc: 9, ctr: 0.045, days: [48, 0] },
];

const REVIEW_TEXTS: Record<number, readonly string[]> = {
  5: [
    'Отличное качество, пришло быстро и хорошо упаковано.',
    'Всё как на фото. Пользуюсь уже неделю, очень довольны.',
    'Хорошая вещь за свои деньги, заказала бы ещё.',
    'Цвет приятный, швы и края ровные, запаха нет.',
    'Брали в подарок – понравилось.',
    'Удобно и аккуратно, место на кухне освободилось.',
  ],
  4: [
    'В целом хорошо, но упаковка немного помялась.',
    'Качество нормальное, размер чуть меньше, чем ожидал.',
    'Доволен покупкой, доставка могла быть быстрее.',
    'Хорошо, но цвет немного темнее, чем на экране.',
  ],
  3: ['Средне. Свою задачу выполняет, но материал тонковат.', 'Ожидали плотнее. Пока пользуемся.'],
  2: ['Пришло с небольшой царапиной, вернуть не стал.', 'Крышка закрывается туго, неудобно.'],
  1: ['Приехал повреждённый товар, оформила возврат.'],
};

/** mulberry32: a small seeded generator, enough for demo figures. */
function randomOf(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const pad = (n: number, w: number): string => String(n).padStart(w, '0');

/** A Moscow wall time of a day as text Postgres reads. */
const msk = (day: string, minutes: number): string => `${day}T${pad(Math.floor(minutes / 60), 2)}:${pad(minutes % 60, 2)}:00+03:00`;

/** The seller articles of the demo products; also the sku_code of their app.item rows. */
export const DEMO_OFFER_IDS: readonly string[] = Object.values(CATALOG)
  .flat()
  .map((_, i) => `DEMO-${String(i + 1).padStart(3, '0')}`);

export function buildShop(end: string, seed: number): Shop {
  const rnd = randomOf(seed);
  const between = (lo: number, hi: number): number => lo + rnd() * (hi - lo);
  const int = (lo: number, hi: number): number => Math.floor(between(lo, hi + 1));
  /** Rounds to a whole number without losing the average of small values. */
  const roll = (x: number): number => Math.floor(x) + (rnd() < x - Math.floor(x) ? 1 : 0);
  const pick = <T>(list: readonly (readonly [T, number])[]): T => {
    let x = rnd() * list.reduce((s, [, w]) => s + w, 0);
    for (const [v, w] of list) {
      x -= w;
      if (x <= 0) return v;
    }
    return (list[list.length - 1] as readonly [T, number])[0];
  };

  const products: Product[] = [];
  const weight: number[] = [0];
  for (const [category, list] of Object.entries(CATALOG) as [Category, (typeof CATALOG)[Category]][]) {
    for (const [title, price, demand] of list) {
      const n = products.length + 1;
      products.push({
        n,
        externalId: String(9_900_000_000 + n),
        offerId: DEMO_OFFER_IDS[n - 1] as string,
        title,
        category,
        price,
        unitCost: Math.round(price * between(0.3, 0.42)),
      });
      weight[n] = demand * between(0.85, 1.15);
    }
  }
  const totalWeight = weight.reduce((s, w) => s + w, 0);

  const from = addDays(end, -FULL_DAYS);
  const dayOf = (back: number): string => addDays(end, -back);
  /** Expected units of a product `back` days before the end. */
  const expected = (n: number, back: number): number => {
    const progress = 1 - back / FULL_DAYS;
    const day = dayOf(back);
    const weekday = WEEKDAY[new Date(`${day}T00:00:00Z`).getUTCDay()] ?? 1;
    return (BASE_UNITS * (1 + TREND * Math.max(progress, 0)) * weekday * (PROMO.get(back) ?? 1) * (weight[n] ?? 0)) / totalWeight;
  };

  const orders: OrderLine[] = [];
  const sales: SaleEvent[] = [];
  const finance: FinanceLine[] = [];
  const inWindow = (day: string): boolean => day >= from && day <= end;
  let financeSeq = 0;
  const charge = (day: string, category: string, sourceType: string, product: number | null, orderKey: string | null, quantity: number | null, amount: number): void => {
    // Today's accruals are still being added: the ledger of the demo ends yesterday.
    if (!inWindow(day) || day === end || amount === 0) return;
    finance.push({ key: `demo:${day}:${++financeSeq}`, day, category, sourceType, product, orderKey, quantity, amount: r2(amount) });
  };
  const event = (e: Omit<SaleEvent, 'key'>): void => {
    if (!inWindow(e.day) || e.day === end) return;
    sales.push({ ...e, key: `demo:${e.type}:${e.orderKey}` });
  };

  /** Ordered units and their seller money by `day|product`. */
  const sold = new Map<string, { units: number; money: number }>();
  let posting = 0;
  for (let back = FULL_DAYS + WARMUP_DAYS; back >= 0; back--) {
    const day = dayOf(back);
    for (const p of products) {
      // The end date is not over: the night and the morning only.
      let units = roll(expected(p.n, back) * between(0.7, 1.3) * (back === 0 ? 0.35 : 1));
      while (units > 0) {
        const quantity = units > 1 && rnd() < 0.08 ? 2 : 1;
        units -= quantity;
        const price = PROMO.has(back) ? Math.round(p.price * PROMO_DISCOUNT) : p.price;
        const priceSeller = price * quantity;
        const minutes = back === 0 ? int(5, 9 * 60) : int(6 * 60, 23 * 60 + 50);
        const key = `DEMO-${day.replaceAll('-', '')}-${pad(++posting, 6)}-1:${p.offerId}`;
        const fate = rnd();
        // 8 % cancelled (a part of them already shipped), the rest is delivered in 2-5 days.
        const cancelled = fate < 0.08;
        const delivery = back - int(2, 5);
        const returned = !cancelled && fate > 0.95;
        const back2 = delivery - int(3, 9);
        let status: OrderLine['status'] = 'ordered';
        if (cancelled && (back >= 2 || rnd() < 0.4)) {
          status = 'cancelled';
          if (rnd() < 0.4) {
            const shipped = dayOf(Math.max(back - 3, 0));
            charge(shipped, 'logistics', 'MarketplaceServiceItemDirectFlowLogistic', p.n, key, quantity, -int(45, 85) * quantity);
            charge(shipped, 'reverse_logistics', 'MarketplaceServiceItemReturnFlowLogistic', p.n, key, quantity, -int(35, 65) * quantity);
          }
        } else if (!cancelled && delivery > 0) {
          status = 'delivered';
          const at = dayOf(delivery);
          const commission = COMMISSION[p.category];
          event({ type: 'sale', product: p.n, orderKey: key, day: at, quantity, amount: priceSeller });
          charge(at, 'sale', 'commission.sale_amount', p.n, key, quantity, priceSeller);
          charge(at, 'commission', 'commission.sale_commission', p.n, key, quantity, -priceSeller * commission);
          charge(at, 'logistics', 'MarketplaceServiceItemDirectFlowLogistic', p.n, key, quantity, -int(42, 72) * quantity);
          charge(at, 'logistics', 'MarketplaceServiceItemDelivToCustomer', p.n, key, quantity, -r2(Math.min(priceSeller * 0.03, 90)));
          charge(at, 'acquiring', 'MarketplaceRedistributionOfAcquiringOperation', p.n, key, quantity, -priceSeller * 0.015);
          if (returned && back2 > 0) {
            status = 'returned';
            const ret = dayOf(back2);
            event({ type: 'return', product: p.n, orderKey: key, day: ret, quantity, amount: -priceSeller });
            charge(ret, 'return', 'commission.sale_amount', p.n, key, quantity, -priceSeller);
            charge(ret, 'commission', 'commission.sale_commission', p.n, key, quantity, priceSeller * commission);
            charge(ret, 'reverse_logistics', 'MarketplaceServiceItemReturnFlowLogistic', p.n, key, quantity, -int(45, 80) * quantity);
          }
        }
        if (day < from) continue;
        const scheme = rnd() < 0.82 ? 'FBO' : 'FBS';
        orders.push({
          key, product: p.n, at: msk(day, minutes), scheme,
          warehouse: scheme === 'FBO' ? pick(WAREHOUSES) : 'Склад продавца',
          region: pick(REGIONS), quantity, priceSeller,
          priceBuyer: Math.round(priceSeller * between(0.78, 0.93)),
          status,
        });
        const k = `${day}|${p.n}`;
        const cur = sold.get(k) ?? { units: 0, money: 0 };
        sold.set(k, { units: cur.units + quantity, money: cur.money + priceSeller });
      }
    }
  }

  // Advertising: statistics by campaign, day and product; the spend follows the expected demand.
  const adStats: AdStat[] = [];
  const adOrdered = new Map<string, number>();
  for (let back = FULL_DAYS; back >= 0; back--) {
    const day = dayOf(back);
    for (const c of CAMPAIGNS) {
      if (back > c.days[0] || back < c.days[1]) continue;
      for (const n of c.products) {
        const p = products[n - 1] as Product;
        const k = `${day}|${n}`;
        const units = sold.get(k)?.units ?? 0;
        const spend = r2(expected(n, back) * p.price * c.drr * between(0.75, 1.25) * (back === 0 ? 0.35 : 1));
        const clicks = Math.max(1, Math.round(spend / (c.cpc * between(0.85, 1.15))));
        // Never more orders from ads than the product had that day.
        const left = units - (adOrdered.get(k) ?? 0);
        const attributed = Math.max(0, Math.min(left, roll(units * between(0.35, 0.7))));
        adOrdered.set(k, (adOrdered.get(k) ?? 0) + attributed);
        adStats.push({
          campaign: c.id, day, product: n,
          views: Math.round(clicks / (c.ctr * between(0.85, 1.15))),
          clicks, orders: attributed, ordersAmount: Math.round(attributed * p.price * 0.92), spend,
        });
      }
    }
  }
  // Performance charges as the accruals show them: out of the payout, already counted in ads.
  const spendByDay = new Map<string, number>();
  for (const a of adStats) spendByDay.set(a.day, (spendByDay.get(a.day) ?? 0) + a.spend);
  for (const [day, spend] of spendByDay) charge(day, 'advertising', 'ozon_perf_dup:Оплата за клик (Performance)', null, null, null, -spend);

  // Charges of the cabinet without a product, storage of the slow movers, rare extras.
  for (let back = FULL_DAYS; back > 0; back--) {
    const day = dayOf(back);
    charge(day, 'storage', 'MarketplaceServiceItemStorage', null, null, null, -int(260, 420));
    if (new Date(`${day}T00:00:00Z`).getUTCDay() === 1) {
      for (const p of products) {
        if ((weight[p.n] ?? 0) < 3.5) charge(day, 'storage', 'MarketplaceServiceItemStorage', p.n, null, null, -int(60, 190));
      }
      charge(day, 'other', 'MarketplaceServiceItemPackaging', null, null, null, -int(200, 600));
    }
    if (back % 31 === 17) charge(day, 'penalty', 'Штраф за несвоевременную отгрузку', null, null, null, -int(300, 900));
    if (back % 37 === 9) charge(day, 'compensation', 'Компенсация за утерянный товар', int(1, 12), null, 1, int(500, 1200));
  }

  const funnel: Funnel[] = [];
  for (let back = FULL_DAYS; back >= 0; back--) {
    const day = dayOf(back);
    for (const p of products) {
      const s = sold.get(`${day}|${p.n}`) ?? { units: 0, money: 0 };
      const addToCart = s.units + roll(Math.max(s.units, 0.6) * between(1.4, 2.6));
      const views = addToCart + roll(Math.max(addToCart, 1) * between(9, 15) * (back === 0 ? 0.6 : 1));
      funnel.push({ day, product: p.n, views, addToCart, orders: s.units, ordersAmount: s.money });
    }
  }

  // Stocks of the end date, from the demand of the 14 full days the stock screen divides by.
  const stocks: Stock[] = [];
  for (const p of products) {
    let units = 0;
    for (let back = 14; back >= 1; back--) units += sold.get(`${dayOf(back)}|${p.n}`)?.units ?? 0;
    const perDay = units / 14;
    const cover = RUNNING_OUT.get(p.n) ?? between(24, 75);
    const total = p.n === SOLD_OUT ? 0 : Math.max(2, Math.round(perDay * cover));
    const names = WAREHOUSES.slice(0, p.n % 3 === 0 ? 4 : p.n % 3 === 1 ? 3 : 2);
    const shares = names.reduce((s, [, w]) => s + w, 0);
    // A quarter of the goods of every fourth product lies at the seller's own place.
    const own = p.n % 4 === 0 ? Math.floor(total / 4) : 0;
    if (own > 0) stocks.push({ product: p.n, warehouse: 'Склад продавца', own: true, available: own, inWayFromClient: 0 });
    let rest = total - own;
    names.forEach(([warehouse, w], i) => {
      const available = i === names.length - 1 ? rest : Math.min(rest, Math.round(((total - own) * w) / shares));
      rest -= available;
      stocks.push({ product: p.n, warehouse, own: false, available, inWayFromClient: rnd() < 0.2 ? int(1, 3) : 0 });
    });
  }

  const reviews: Review[] = [];
  for (let back = FULL_DAYS - 2; back >= 1; back--) {
    const day = dayOf(back);
    for (let i = roll(1.7); i > 0; i--) {
      const product = pick(products.map((p) => [p.n, weight[p.n] ?? 0] as const));
      const rating = pick([[5, 70], [4, 18], [3, 6], [2, 4], [1, 2]] as const);
      const texts = REVIEW_TEXTS[rating] ?? [];
      const text = rnd() < 0.2 ? null : (texts[int(0, texts.length - 1)] ?? null);
      reviews.push({
        id: `demo-review-${pad(reviews.length + 1, 4)}`,
        product, rating, text,
        at: msk(day, int(8 * 60, 22 * 60)),
        answered: back > 6 ? rnd() < 0.92 : rnd() < 0.3,
      });
    }
  }

  const financeDays: string[] = [];
  for (let back = FULL_DAYS; back > 0; back--) financeDays.push(dayOf(back));

  return {
    from, to: end, products, orders, sales, finance, financeDays,
    campaigns: CAMPAIGNS.map(({ id, name, type, status, paymentModel }) => ({ id, name, type, status, paymentModel })),
    adStats, funnel, stocks, reviews,
  };
}

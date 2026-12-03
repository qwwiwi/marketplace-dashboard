// Zod schemas of Ozon Seller and Performance responses. Extra fields pass through
// (looseObject); a missing key field fails the schema -> run status error, nothing written.
//
// ASSUMED: docs.ozon.ru was closed to us (antibot, ozon-seller.md "Статус проверки"), so almost
// every request body and response field below is [не проверено] and follows ozon-*.md plus
// the old public copy of the Ozon docs. Where the wrapper is uncertain both variants are
// accepted (`result: {...}` or the bare object). Every assumption is listed in
// apps/worker/README.md for the first live run.
import { z } from 'zod';

/** Number or numeric string (Ozon sends prices as "1000.0000", Performance reports "1 234,56"). */
export const ozNum = z.union([z.number().finite(), z.string()]);
/** Identifier sent as a number or a string, kept as a string. */
const id = z.union([z.number().int(), z.string().min(1)]).transform(String);
const optStr = z.string().nullish();
const optInt = z.number().int().nullish();

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Accepts `{result: X}` and bare `X`; returns X (no inner schema has a `result` field). */
function orResult<S extends z.ZodType>(inner: S) {
  return z.preprocess((v) => (isRecord(v) && 'result' in v ? v.result : v), inner);
}

// --- Seller 8: /v1/roles (ozon-seller.md 0, 8: expires_at of the key) -------------------
export const ozonRoles = orResult(
  z.looseObject({
    expires_at: z.string().nullish(),
    roles: z.array(z.unknown()).nullish(),
  }),
);

/** Money: a number/string or {amount, currency|currency_code}. */
export const ozMoneyValue = z.union([
  ozNum,
  z.looseObject({ amount: ozNum.nullish(), value: ozNum.nullish(), currency: optStr, currency_code: optStr }),
]);
export type OzMoneyValue = z.infer<typeof ozMoneyValue>;

// --- Seller 1: postings FBO /v3/posting/fbo/list, FBS /v4/posting/fbs/list ----------------
// A price may come as a number, a string or {amount, currency}: all three are
// read. The seller's price in a currency other than RUB fails the answer (ozRub); customer_price is in
// the currency of the buyer, and another one than RUB makes it unknown (ozBuyerRub).
const postingProduct = z.looseObject({
  sku: id,
  offer_id: optStr,
  name: optStr,
  quantity: z.number().int(),
  price: ozMoneyValue.nullish(),
});
// financial_data.products[]: price – «Цена товара с учётом акций, кроме акций за счёт Ozon»,
// the seller price (предельная цена); customer_price – what the buyer paid (FBS;
// the FBO list has no such field in the Swagger copy of 11.09, ASSUMED). product_id is the SKU
// of the posting line (ASSUMED; lines are matched by position when it is not). quantity (FBS
// only) tells apart lines of one sku; a value of an unexpected shape is ignored, not an error.
const financialProduct = z.looseObject({
  product_id: id.nullish(),
  quantity: ozNum.nullish().catch(null),
  old_price: ozMoneyValue.nullish(),
  price: ozMoneyValue.nullish(),
  customer_price: ozMoneyValue.nullish(),
});
export const ozonPosting = z.looseObject({
  posting_number: z.string().min(1),
  status: z.string(),
  created_at: optStr,
  in_process_at: optStr,
  products: z.array(postingProduct),
  analytics_data: z
    .looseObject({ region: optStr, city: optStr, warehouse_name: optStr })
    .nullish(),
  financial_data: z.looseObject({ products: z.array(financialProduct).nullish() }).nullish(),
});
export type OzonPosting = z.infer<typeof ozonPosting>;
// /v3/posting/fbo/list and /v4/posting/fbs/list: postings[], cursor, has_next (ozon-seller.md 1);
// a `result` wrapper is accepted too. A missing has_next means no more pages.
export const ozonPostingList = orResult(
  z.looseObject({
    postings: z.array(ozonPosting),
    cursor: optStr,
    has_next: z.boolean().nullish(),
  }),
);

// --- Seller 2: /v1/analytics/data ---------------------------------------------------------
export const ozonAnalytics = orResult(
  z.looseObject({
    data: z.array(
      z.looseObject({
        dimensions: z.array(z.looseObject({ id: z.string(), name: optStr })),
        metrics: z.array(z.number().nullable()),
      }),
    ),
  }),
);

// --- Seller 3: /v1/analytics/stocks -------------------------------------------------------
export const ozonStocks = orResult(
  z.looseObject({
    items: z.array(
      z.looseObject({
        sku: id,
        offer_id: optStr,
        warehouse_name: optStr,
        cluster_name: optStr,
        available_stock_count: optInt,
        return_from_customer_stock_count: optInt,
      }),
    ),
  }),
);

// --- Seller 3: /v2/product/info/stocks-by-warehouse/fbs -------------------------------------
// Field names of the copy of the specification (ozon-seller.md 3); numbers may come as strings.
export const ozonStocksFbs = orResult(
  z.looseObject({
    products: z.array(
      z.looseObject({
        sku: id,
        offer_id: optStr,
        warehouse_id: id.nullish(),
        warehouse_name: optStr,
        present: ozNum,
        reserved: ozNum.nullish(),
      }),
    ),
    cursor: optStr,
    has_next: z.boolean().nullish(),
  }),
);

// --- Seller 4.1: /v1/finance/accrual/by-day, /types ---------------------------------------
// Contract of ozon-seller.md 4.1: an accrual has its own accrual_id, a category
// (POSTING / ITEM / NON_ITEM / CONTAINER_FEES), total_amount {amount, currency} and the money
// components of its category block, each with a type_id (-> /types) and `accrued`. Whether
// `accrued` is a number, a string or {amount, currency} is [не проверено]: all are accepted.
const typedFee = z.looseObject({ type_id: id, accrued: ozMoneyValue.nullish() });
const skuFees = z.looseObject({ sku: id.nullish(), quantity: optInt, fees: z.array(typedFee).nullish() });
export const ozonAccrual = z.looseObject({
  accrual_id: id,
  date: optStr,
  unit_number: z.union([z.string(), z.number()]).transform(String).nullish(),
  accrued_category: optStr,
  total_amount: ozMoneyValue,
  posting: z
    .looseObject({
      posting_number: optStr,
      delivery_schema: optStr,
      products: z
        .array(
          z.looseObject({
            sku: id.nullish(),
            quantity: optInt,
            // commission.commission: all Ozon deducted, signed; sale_commission may be null or only a part of it.
            commission: z
              .looseObject({
                sale_amount: ozMoneyValue.nullish(),
                sale_commission: ozMoneyValue.nullish(),
                commission: ozMoneyValue.nullish(),
                seller_price: ozMoneyValue.nullish(),
              })
              .nullish(),
            // Where a real answer has the delivery money; posting.delivery below is the documented place.
            delivery: z.looseObject({ services: z.array(typedFee).nullish() }).nullish(),
          }),
        )
        .nullish(),
      delivery: z.looseObject({ services: z.array(typedFee.extend({ sku: id.nullish() })).nullish() }).nullish(),
    })
    .nullish(),
  item_fees: z.looseObject({ fees: z.array(skuFees).nullish() }).nullish(),
  non_item_fee: typedFee.nullish(),
  // Inner shape of container fees is [не проверено]: a typed fee itself or a sku with fees[].
  container_fees: z
    .looseObject({ fees: z.array(skuFees.extend({ type_id: id.nullish(), accrued: ozMoneyValue.nullish() })).nullish() })
    .nullish(),
});
export type OzonAccrual = z.infer<typeof ozonAccrual>;
export const ozonAccrualByDay = orResult(
  z.looseObject({
    accruals: z.array(ozonAccrual),
    last_id: z.union([z.string(), z.number()]).nullish(),
    has_next: z.boolean().nullish(),
  }),
);
export const ozonAccrualTypes = orResult(
  z.looseObject({
    accrual_types: z.array(z.looseObject({ id, name: z.string(), description: optStr })),
  }),
);

// --- Seller 4.2: realization report number + /v1/report/info --------------------------------
/** /v1/report/finance/realization/list: reports[] (number, from, to) of a period ≤ 31 days. */
export const ozonRealizationList = orResult(
  z.looseObject({
    reports: z.array(z.looseObject({ number: z.union([z.string().min(1), z.number().int()]).transform(String), from: optStr, to: optStr })),
  }),
);
export const ozonReportCode = orResult(z.looseObject({ code: z.string().min(1) }));
export const ozonReportInfo = orResult(
  z.looseObject({
    code: optStr,
    status: z.string(),
    file: optStr,
  }),
);

// --- Seller 5: products and prices ----------------------------------------------------------
export const ozonProductList = orResult(
  z.looseObject({
    items: z.array(z.looseObject({ product_id: id, offer_id: optStr, archived: z.boolean().nullish() })),
    last_id: optStr,
    total_items: optInt,
    total: optInt,
  }),
);
const productInfo = z.looseObject({
  id,
  offer_id: optStr,
  name: optStr,
  primary_image: z.unknown().optional(), // both read by sources/photo.ts
  images: z.unknown().optional(),
  sku: id.nullish(),
  sources: z.array(z.looseObject({ sku: id.nullish(), source: optStr })).nullish(),
  is_archived: z.boolean().nullish(),
  is_autoarchived: z.boolean().nullish(),
});
export type OzonProductInfo = z.infer<typeof productInfo>;
export const ozonProductInfo = orResult(z.looseObject({ items: z.array(productInfo) }));
export const ozonPrices = orResult(
  z.looseObject({
    items: z.array(
      z.looseObject({
        product_id: id,
        offer_id: optStr,
        price: z.looseObject({ price: ozNum.nullish(), old_price: ozNum.nullish() }).nullish(),
      }),
    ),
    cursor: optStr,
    last_id: optStr,
  }),
);

// --- Seller 6: /v1/returns/list ---------------------------------------------------------------
export const ozonReturns = orResult(
  z.looseObject({
    returns: z.array(
      z.looseObject({
        id,
        type: optStr,
        schema: optStr,
        posting_number: optStr,
        product: z
          .looseObject({
            sku: id.nullish(),
            offer_id: optStr,
            quantity: optInt,
            price: z.looseObject({ price: ozNum.nullish(), currency_code: optStr }).nullish(),
          })
          .nullish(),
        logistic: z.looseObject({ return_date: optStr }).nullish(),
        visual: z.looseObject({ change_moment: optStr }).nullish(),
      }),
    ),
    has_next: z.boolean().nullish(),
  }),
);

// --- Seller 7: /v2/review/list (reviews[], has_next, last_id; ozon-seller.md 7) ----------------
export const ozonReviews = orResult(
  z.looseObject({
    reviews: z.array(
      z.looseObject({
        id,
        sku: id.nullish(),
        text: optStr,
        published_at: z.string(),
        rating: optInt,
        comments_amount: optInt,
      }),
    ),
    has_next: z.boolean().nullish(),
    last_id: optStr,
  }),
);

// --- Performance ------------------------------------------------------------------------------
export const perfToken = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().nullish(),
});
export const perfCampaigns = z.looseObject({
  list: z.array(
    z.looseObject({
      id,
      title: optStr,
      state: optStr,
      advObjectType: optStr,
      PaymentType: optStr,
      paymentType: optStr,
      createdAt: optStr,
      updatedAt: optStr,
    }),
  ),
  total: z.union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)]).nullish(),
});
/** A report UUID; it becomes a path segment, so anything else fails the schema. */
export const PERF_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const perfUuid = z.string().regex(PERF_UUID_RE);
export const perfReportCreated = z
  .looseObject({ UUID: perfUuid.nullish(), uuid: perfUuid.nullish() })
  .transform((v): string | null => v.UUID ?? v.uuid ?? null);
export const perfReportState = z.looseObject({ state: z.string() });
export const perfReportRow = z.looseObject({
  date: z.string(),
  sku: z.union([z.string(), z.number()]).nullish(),
  views: ozNum.nullish(),
  clicks: ozNum.nullish(),
  orders: ozNum.nullish(),
  ordersMoney: ozNum.nullish(),
  moneySpent: ozNum,
});
export type PerfReportRow = z.infer<typeof perfReportRow>;
/** JSON report: {"<campaignId>": {"report": {"rows": [...]}}} (ASSUMED, ozon-performance.md 3). */
export const perfReport = z.record(
  z.string(),
  z.looseObject({ report: z.looseObject({ rows: z.array(perfReportRow).nullish() }).nullish() }),
);

/** ops.sync_cursor of ozon_perf.ads (src/jobs/ozon-perf.ts PerfState). */
const perfPlan = z.looseObject({
  units: z.array(z.looseObject({ from: z.string(), to: z.string(), campaigns: z.array(z.string()) })),
  next: z.number().int().min(0),
  createdAt: z.string(),
});
export const perfState = z.looseObject({
  plans: z.record(z.string(), perfPlan).nullish(),
  pending: z.looseObject({ uuid: z.string(), createdAt: z.string(), plan: z.string() }).nullish(),
  quota: z.array(z.looseObject({ at: z.string(), n: z.number().int().min(0) })).nullish(),
});

/** ops.sync_cursor of ozon.realization: report numbers whose file is stored. */
export const realizationState = z.looseObject({
  stored: z.record(z.string(), z.looseObject({ sha256: z.string(), from: z.string().nullable(), to: z.string().nullable() })),
});

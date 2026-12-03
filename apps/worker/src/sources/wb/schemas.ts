// Zod schemas of WB responses (docs/apis/wildberries.md). Extra fields pass through
// (looseObject); a missing key field fails the schema -> run status error, nothing written.
//
// Fields marked ASSUMED are not spelled out in wildberries.md (response wrappers, status
// values); they follow the public WB API as known to the author and must be checked on
// the first live run (see apps/worker/README.md).
import { z } from 'zod';

/** Money: WB finance sends strings ("376.99"), statistics sends numbers. Kept as a decimal string. */
export const money = z
  .union([z.string().regex(/^-?\d+(\.\d+)?$/), z.number().finite()])
  .transform((v) => (typeof v === 'number' ? String(v) : v));

const optMoney = money.nullish();
const optInt = z.number().int().nullish();
const optStr = z.string().nullish();

// 1, 2: statistics-api supplier/orders, supplier/sales
export const wbOrderRow = z.looseObject({
  date: z.string(),
  lastChangeDate: z.string(),
  warehouseName: optStr,
  warehouseType: optStr,
  regionName: optStr,
  oblastOkrugName: optStr,
  supplierArticle: optStr,
  nmId: z.number().int(),
  barcode: optStr,
  category: optStr,
  subject: optStr,
  brand: optStr,
  totalPrice: optMoney,
  finishedPrice: optMoney,
  priceWithDisc: optMoney,
  isCancel: z.boolean().nullish(),
  cancelDate: optStr,
  srid: z.string().min(1),
});
export const wbOrders = z.array(wbOrderRow);
export type WbOrderRow = z.infer<typeof wbOrderRow>;

export const wbSaleRow = wbOrderRow.extend({
  saleID: z.string().min(1),
  forPay: optMoney,
  paymentSaleAmount: optMoney,
});
export const wbSales = z.array(wbSaleRow);
export type WbSaleRow = z.infer<typeof wbSaleRow>;

// 3: order feed
export const wbOrderFeed = z.looseObject({
  data: z.looseObject({
    snapshotTime: z.string().nullish(),
    currency: optStr,
    orders: z.array(
      z.looseObject({
        nmId: z.number().int(),
        chrtId: optInt,
        srid: z.string().min(1),
        createdAt: z.string(),
        updatedAt: optStr,
        status: optStr,
        cancelType: optStr,
        warehouseName: optStr,
        warehouseRegion: optStr,
        // «Цена продавца со скидкой продавца (без учёта скидки WB Клуба …)» – предельная цена
        // (the order feed specification). ASSUMED until the first live answer shows it.
        sellerPrice: optMoney,
      }),
    ),
  }),
});

// 4.1: stocks on WB warehouses
export const wbStocks = z.looseObject({
  data: z.looseObject({
    items: z.array(
      z.looseObject({
        nmId: z.number().int(),
        chrtId: optInt,
        warehouseId: optInt,
        warehouseName: z.string(),
        regionName: optStr,
        quantity: z.number().int(),
        inWayToClient: optInt,
        inWayFromClient: optInt,
      }),
    ),
  }),
});

// 5.1: list of realization reports
export const wbReportList = z.array(
  z.looseObject({
    reportId: z.union([z.number().int(), z.string()]).transform(String),
    dateFrom: z.string(),
    dateTo: z.string(),
    createDate: optStr,
    currency: optStr,
    reportType: z.union([z.number(), z.string()]).nullish(),
    forPaySum: money,
    retailAmountSum: optMoney,
  }),
);
// ASSUMED: the list may come wrapped as {data: [...]}; both shapes are accepted.
export const wbReportListResponse = z.union([wbReportList, z.looseObject({ data: wbReportList })]).transform((v) =>
  Array.isArray(v) ? v : v.data,
);
export type WbReport = z.infer<typeof wbReportList>[number];

// 5.2: detailed report rows
export const wbDetailRow = z.looseObject({
  reportId: z.union([z.number().int(), z.string()]).transform(String),
  rrdId: z.union([z.number().int(), z.string().regex(/^\d+$/)]).transform(String),
  nmId: optInt,
  vendorCode: optStr,
  docTypeName: optStr,
  sellerOperName: optStr,
  quantity: optInt,
  retailAmount: optMoney,
  forPay: optMoney,
  acquiringFee: optMoney,
  deliveryService: optMoney,
  penalty: optMoney,
  additionalPayment: optMoney,
  paidStorage: optMoney,
  deduction: optMoney,
  paidAcceptance: optMoney,
  bonusTypeName: optStr,
  rrDate: optStr,
  saleDt: optStr,
  orderDt: optStr,
  srid: optStr,
});
const wbDetailRows = z.array(wbDetailRow);
// ASSUMED: rows as an array or wrapped as {data: [...]}.
export const wbDetailResponse = z.union([wbDetailRows, z.looseObject({ data: wbDetailRows })]).transform((v) =>
  Array.isArray(v) ? v : v.data,
);
export type WbDetailRow = z.infer<typeof wbDetailRow>;

// 6: paid storage (async). ASSUMED wrappers {data: {taskId}} and {data: {status}}.
export const wbTaskCreated = z.looseObject({ data: z.looseObject({ taskId: z.string().min(1) }) });
export const wbTaskStatus = z.looseObject({ data: z.looseObject({ status: z.string() }) });
export const wbPaidStorage = z.array(
  z.looseObject({
    date: z.string(),
    warehouse: optStr,
    nmId: optInt,
    chrtId: optInt,
    barcode: optStr,
    vendorCode: optStr,
    warehousePrice: optMoney,
  }),
);

// 6: item returns. ASSUMED wrapper {report: [...]}; plain array accepted too.
const wbReturnRows = z.array(
  z.looseObject({
    nmId: optInt,
    srid: optStr,
    orderId: z.union([z.number(), z.string()]).nullish(),
    returnType: optStr,
    status: optStr,
    completedDt: optStr,
  }),
);
export const wbItemReturns = z.union([wbReturnRows, z.looseObject({ report: wbReturnRows })]).transform((v) =>
  Array.isArray(v) ? v : v.report,
);

// 7.1: funnel by day. ASSUMED: {data: [{product, history}]}; plain array accepted too.
const wbFunnelItems = z.array(
  z.looseObject({
    product: z.looseObject({ nmId: z.number().int(), title: optStr, vendorCode: optStr, brandName: optStr, subjectName: optStr }),
    history: z.array(
      z.looseObject({
        date: z.string(),
        openCount: optInt,
        cartCount: optInt,
        orderCount: optInt,
        orderSum: optMoney,
        buyoutCount: optInt,
        buyoutSum: optMoney,
      }),
    ),
  }),
);
export const wbFunnel = z.union([wbFunnelItems, z.looseObject({ data: wbFunnelItems })]).transform((v) =>
  Array.isArray(v) ? v : v.data,
);

// 8: ads. ASSUMED shape of promotion/count: {adverts: [{type, status, advert_list: [{advertId, changeTime}]}]}.
export const wbPromotionCount = z.looseObject({
  adverts: z
    .array(
      z.looseObject({
        type: z.number().int(),
        status: z.number().int(),
        advert_list: z.array(z.looseObject({ advertId: z.number().int(), changeTime: z.string() })),
      }),
    )
    .nullish(),
});
const wbAdvert = z.looseObject({
  advertId: z.number().int(),
  status: z.number().int().nullish(),
  settings: z.looseObject({ name: optStr, paymentType: optStr }).nullish(),
  timestamps: z.looseObject({ created: optStr, updated: optStr }).nullish(),
});
// ASSUMED: {adverts: [...]} or a plain array.
export const wbAdverts = z.union([z.array(wbAdvert), z.looseObject({ adverts: z.array(wbAdvert) })]).transform((v) =>
  Array.isArray(v) ? v : v.adverts,
);
export const wbFullstats = z.looseObject({
  rows: z
    .array(
      z.looseObject({
        advertId: z.number().int(),
        nmId: optInt,
        date: z.string(),
        placement: optStr,
        conversionType: z.string().default('direct'),
        views: optInt,
        clicks: optInt,
        atbs: optInt,
        orders: optInt,
        sum: money,
        sumPrice: optMoney,
      }),
    )
    .nullish(),
});
export const wbUpd = z
  .array(
    z.looseObject({
      updNum: z.union([z.number(), z.string()]).transform(String),
      updTime: z.string(),
      updSum: money,
      advertId: z.number().int(),
      campName: optStr,
      advertType: z.union([z.number(), z.string()]).nullish(),
      paymentType: optStr,
    }),
  )
  .nullable()
  .transform((v) => v ?? []);

// 9.1: cards
export const wbCards = z.looseObject({
  cards: z.array(
    z.looseObject({
      nmID: z.number().int(),
      vendorCode: optStr,
      brand: optStr,
      title: optStr,
      subjectName: optStr,
      photos: z.unknown().optional(), // read by sources/photo.ts
      sizes: z
        .array(z.looseObject({ chrtID: optInt, techSize: optStr, skus: z.array(z.string()).nullish() }))
        .nullish(),
      updatedAt: optStr,
    }),
  ),
  cursor: z.looseObject({ updatedAt: optStr, nmID: optInt, total: z.number().int() }),
});

// 9.2: prices
export const wbPrices = z.looseObject({
  data: z.looseObject({
    listGoods: z.array(
      z.looseObject({
        nmID: z.number().int(),
        vendorCode: optStr,
        sizes: z.array(z.looseObject({ price: optMoney, discountedPrice: optMoney })).nullish(),
      }),
    ),
  }),
});

// 10: feedbacks
export const wbFeedbacks = z.looseObject({
  data: z.looseObject({
    feedbacks: z.array(
      z.looseObject({
        id: z.string().min(1),
        text: optStr,
        productValuation: optInt,
        createdDate: z.string(),
        answer: z.looseObject({ text: optStr }).nullish(),
        productDetails: z.looseObject({ nmId: optInt }).nullish(),
      }),
    ),
  }),
});

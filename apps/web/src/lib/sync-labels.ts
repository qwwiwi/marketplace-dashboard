// Russian names of the sync sources and jobs on «Состояние»: the
// codes of apps/worker/config/schedule.json stay visible only for a job not named here.

const SOURCES: Record<string, string> = {
  wb: 'WB',
  ozon: 'Ozon',
  ozon_perf: 'Ozon Реклама',
  mart: 'Витрины',
  ops: 'Служебные',
  qa: 'Проверки данных',
};

const JOBS: Record<string, string> = {
  'mart.recompute': 'Пересчёт витрин',
  'ops.check_keys': 'Проверка ключей',
  'ops.raw_cleanup': 'Очистка сырых ответов',
  'ozon.analytics': 'Аналитика',
  'ozon.finance': 'Начисления',
  'ozon.key_expiry': 'Срок ключа',
  'ozon.postings_fbo': 'Отправления FBO',
  'ozon.postings_fbs': 'Отправления FBS',
  'ozon.prices': 'Цены',
  'ozon.products': 'Товары',
  'ozon.realization': 'Отчёт о реализации',
  'ozon.returns': 'Возвраты',
  'ozon.reviews': 'Отзывы',
  'ozon.stocks': 'Остатки',
  'ozon.stocks_fbs': 'Остатки на своих складах (FBS)',
  'ozon_perf.ads': 'Статистика рекламы',
  'qa.key_expiry': 'Сроки ключей',
  'qa.mart_gaps': 'Пропуски в витринах',
  'qa.stocks_fresh': 'Свежесть остатков',
  'qa.wb_finance_week': 'Недельный отчёт WB',
  'wb.ad_costs': 'История затрат на рекламу',
  'wb.ads': 'Статистика рекламы',
  'wb.cards': 'Карточки товаров',
  'wb.feedbacks': 'Отзывы',
  'wb.finance': 'Финансовый отчёт',
  'wb.funnel': 'Воронка',
  'wb.order_feed': 'Лента заказов',
  'wb.orders': 'Заказы',
  'wb.prices': 'Цены',
  'wb.returns': 'Возвраты',
  'wb.sales': 'Продажи',
  'wb.stocks': 'Остатки',
  'wb.storage': 'Платное хранение',
};

export function sourceName(source: string): string {
  return SOURCES[source] ?? source;
}

export function jobName(job: string): string {
  return JOBS[job] ?? job;
}

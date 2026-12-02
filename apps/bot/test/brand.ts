import { parseBrand } from '@mpdash/queries/brand';

/** A brand of the tests: they must not depend on the seller's own brand.json. */
export const BRAND = parseBrand({
  name: 'Test Shop',
  shortName: 'Shop',
  description: 'Аналитика продаж',
  logo: 'brand/logo.svg',
  colors: { background: '#f5f5f3', accent: '#111111', chart1: '#257de0', chart2: '#f47230' },
  bot: {
    greeting: '{name} – аналитика Wildberries и Ozon',
    open: 'Доступ открыт',
    closed: 'Доступа пока нет',
    hint: 'Нажмите «Старт» или «Мой доступ».',
    requested: 'Запрос отправлен администратору.',
    pending: 'Запрос уже отправлен. Дождитесь ответа администратора.',
    failed: 'Не удалось отправить запрос. Попробуйте позже.',
    tooFast: 'Слишком часто. Подождите немного.',
    linkTitle: 'Ссылка для входа <в браузере>:',
    linkNote: 'Ссылка одноразовая & действует 10 минут.',
    linkTooMany: 'Ссылок слишком много. Подождите 10 минут.',
    adminRequest: 'Запрос доступа в {name}',
    buttonStart: 'Старт',
    buttonAccess: 'Мой доступ',
    buttonOpen: 'Открыть кабинет',
    buttonRequest: 'Запросить доступ',
    buttonLink: 'Ссылка для входа в браузере',
    menuButton: 'Кабинет',
  },
});

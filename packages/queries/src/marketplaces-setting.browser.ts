// The same value in the browser, which has no environment: the web app writes it on <html>
// (apps/web/src/app/layout.tsx); without the attribute it is the default.
export const setting: { name: string; value: string | undefined } = {
  name: 'data-marketplaces',
  value: document.documentElement.dataset.marketplaces,
};

// The value of MPDASH_MARKETPLACES in a service. In the browser bundle package.json puts
// marketplaces-setting.browser.ts in its place.
export const setting: { name: string; value: string | undefined } = {
  name: 'MPDASH_MARKETPLACES',
  value: process.env.MPDASH_MARKETPLACES,
};

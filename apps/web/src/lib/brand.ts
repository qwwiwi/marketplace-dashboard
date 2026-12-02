// Colours of brand.json as the CSS variables of globals.css.
import type { Brand } from '@mpdash/queries/brand';

/** `html:root` beats the defaults in globals.css whatever the order. Values are checked #rrggbb. */
export function brandCss(colors: Brand['colors']): string {
  return `html:root{--bg:${colors.background};--ink:${colors.accent};--series-1:${colors.chart1};--series-2:${colors.chart2}}`;
}

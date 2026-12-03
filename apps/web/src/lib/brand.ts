// Colours of brand.json as the CSS variables of globals.css.
import type { Brand } from '@mpdash/queries/brand';

/**
 * The light theme only: `html:root` beats the defaults of `:root` in globals.css whatever the
 * order, and `:root.dark` beats it. Values are checked #rrggbb.
 */
export function brandCss(colors: Brand['colors']): string {
  return `html:root{--bg:${colors.background};--accent:${colors.accent};--series-1:${colors.chart1};--series-2:${colors.chart2}}`;
}

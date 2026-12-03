// Everything a person or an agent reads from one installation: every page of the web app, the
// texts that appear only after a tap (chart tooltips, menus, the filter sheet), the bot, the
// OpenAPI document and the MCP server. Used by test/marketplaces-output.test.ts, which mocks the
// request scope (session, database handle, Next.js) and sets MPDASH_MARKETPLACES before the import.
import { globSync } from 'node:fs';
import { join } from 'node:path';

import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Its declaration of inject('mcpPassword'), which the MCP helpers read.
import type {} from '../../mcp/test/global-setup.ts';
import type { TestDb } from './helpers.ts';

/** The request scope the mocks of the test file answer from. */
export interface Scope {
  sql: unknown;
  viewer: { kind: 'allowed'; email: string; role: string } | { kind: 'forbidden'; email: string } | { kind: 'anonymous' };
}

export interface Output {
  /** Text by the place it is read in. */
  output: Map<string, string>;
  /** Screens of src/app, and those of them that were rendered. */
  files: string[];
  rendered: string[];
}

type Query = Record<string, string>;
type Page = (p: { params: Promise<Query>; searchParams: Promise<Query> }) => Promise<ReactElement> | ReactElement;

const appDir = join(import.meta.dirname, '..', 'src', 'app');

/** Attributes whose value a person sees, hears or follows. */
const READ_ATTRS = /\s(?:title|aria-label|alt|placeholder|href|action|content|value|data-label)="[^"]*"/g;

/** HTML as lines of text with the attributes that are read; classes, scripts and styles dropped. */
export function readable(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')
    .replace(/<[a-z][^>]*>/g, (tag) => {
      const kept = tag.match(READ_ATTRS)?.map((a) => a.trim()) ?? [];
      return kept.length ? `\n[${kept.join(' ')}]\n` : '\n';
    })
    .replace(/<[/!][^>]*>/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .join('\n');
}

const render = (node: ReactNode): string => readable(renderToStaticMarkup(createElement('div', null, node)));
const lines = (v: unknown): string => JSON.stringify(v, null, 1);

/** `own` – a marketplace the installation has; the links of the other one are opened too. */
export async function collectOutput(db: TestDb, scope: Scope, own: 'wb' | 'ozon' = 'ozon'): Promise<Output> {
  const other = own === 'ozon' ? 'wb' : 'ozon';
  const output = new Map<string, string>();
  const rendered = new Set<string>();
  const owner = scope.viewer;

  const page = async (name: string, file: string, query: Query = {}, params: Query = {}): Promise<void> => {
    const mod = (await import(join(appDir, file))) as { default: Page; metadata?: unknown };
    const node = await mod.default({ params: Promise.resolve(params), searchParams: Promise.resolve(query) });
    output.set(`page ${name}`, `${mod.metadata ? `${lines(mod.metadata)}\n` : ''}${render(node)}`);
    rendered.add(file);
  };

  await page('summary', '(app)/page.tsx');
  await page(`summary of a saved ${other} link`, '(app)/page.tsx', { period: 'day', marketplace: other });
  await page('products', '(app)/products/page.tsx');
  await page(`products of ${other}`, '(app)/products/page.tsx', { marketplace: other, period: 'week' });
  await page('products nothing found', '(app)/products/page.tsx', { q: 'no such product' });
  await page(`product of ${own}`, '(app)/products/[id]/page.tsx', { period: 'week' }, { id: own === 'ozon' ? '3' : '1' });
  await page('ads', '(app)/ads/page.tsx', { period: 'week' });
  await page(`ads of ${other}`, '(app)/ads/page.tsx', { marketplace: other });
  await page(`campaign of ${own}`, '(app)/ads/[marketplace]/[id]/page.tsx', { period: 'week' }, { marketplace: own, id: own === 'ozon' ? 'c2' : 'c1' });
  await page('stocks', '(app)/stocks/page.tsx');
  await page(`stocks of ${other}`, '(app)/stocks/page.tsx', { marketplace: other });
  await page('status', '(app)/status/page.tsx');
  await page('settings', '(app)/settings/page.tsx');
  await page('keys', '(app)/keys/page.tsx');
  await page('connections', '(app)/connections/page.tsx');
  await page('device', 'device/page.tsx', { code: '123456' });
  await page('consent', 'oauth/consent/page.tsx', { authorization_id: 'demo' });
  await page('consent broken link', 'oauth/consent/page.tsx');
  scope.viewer = { kind: 'forbidden', email: 'stranger@test.invalid' };
  await page('forbidden', 'forbidden/page.tsx');
  await page('login no access', 'login/page.tsx');
  await page('device no access', 'device/page.tsx');
  await page('consent no access', 'oauth/consent/page.tsx', { authorization_id: 'demo' });
  scope.viewer = { kind: 'anonymous' };
  await page('login', 'login/page.tsx');
  await page('link login', 'login/link/page.tsx', { e: 'used' });
  await page('device login', 'device/page.tsx');
  await page('consent login', 'oauth/consent/page.tsx', { authorization_id: 'demo' });
  scope.viewer = owner;
  await page('not found', 'not-found.tsx');
  const { default: CabinetError } = await import('../src/app/(app)/error.tsx');
  output.set('page error', render(createElement(CabinetError, { error: new Error('x'), reset: () => {} })));
  rendered.add('(app)/error.tsx');
  for (const f of globSync('**/loading.tsx', { cwd: appDir }).sort()) await page(`loading ${f}`, f);

  // Around the pages: their common metadata, the freshness line, the menu.
  const root = (await import('../src/app/layout.tsx')) as { metadata: unknown };
  output.set('root metadata', lines(root.metadata));
  rendered.add('layout.tsx');
  const { Freshness } = await import('../src/components/freshness.tsx');
  const { Shell } = await import('../src/components/shell.tsx');
  const { brand } = await import('@mpdash/queries/brand');
  output.set('cabinet frame', render(createElement(Shell, { email: 'owner@test.invalid', signOut: async () => {}, name: brand.name, children: await Freshness() })));
  rendered.add('(app)/layout.tsx');
  const { default: manifest } = await import('../src/app/manifest.ts');
  output.set('manifest', lines(manifest()));

  // Texts drawn by scripts after a tap.
  const v3 = await import('../src/lib/summary-v3.ts');
  const data = await import('../src/lib/data.ts');
  const ads = await import('../src/lib/ads-dashboard.ts');
  const { ProductFilterSheet } = await import('../src/components/product-filter-sheet.tsx');
  const days = await data.loadSummaryDays();
  const view = { data: days, period: 7, market: '' as const };
  const last = days.days.length - 1;
  output.set(
    'summary menus and tooltips',
    [lines(v3.LAYOUTS), lines(v3.CHARTS), v3.periodHint(view), v3.historyNote({ ...view, period: 90 }), ...([0, 1, 2] as const).map((c) => readable(v3.dailyTip(view, c, last)))].join('\n'),
  );
  const overview = ads.overviewDays((await data.loadAdsOverview({ period: 'week', compare: true, marketplace: 'all' })).data);
  const colors = { wb: '#1', ozon: '#2', muted: '#3', ink: '#4', line: '#5' };
  output.set(
    'ads plots and tooltips',
    ads
      .adPlots(false)
      .map((p) => [p.title, p.hint, lines(ads.adSeries(p.id, overview, colors).series), ...overview.slice(-1).map((d) => readable(ads.adTip(p.id, d)))].join('\n'))
      .join('\n'),
  );
  output.set(
    'filter sheet',
    render(
      createElement(ProductFilterSheet, {
        initial: { period: 'week', from: '2026-11-20', to: '2026-11-26', marketplace: 'all', sort: 'orders_sum', order: 'desc' },
        fields: [{ key: 'orders_sum', label: 'Заказы, ₽' }],
        today: '2026-11-27',
        unchanged: () => false,
        onApply: () => {},
        onClose: () => {},
      }),
    ),
  );

  // Every answer of the bot takes its text from here (apps/bot/src/handler.ts, runner.ts).
  output.set('bot', lines(brand.bot));

  const { openapiYaml } = await import('../../api/src/openapi.ts');
  output.set('openapi', await openapiYaml());
  const { listMetrics } = await import('@mpdash/queries');
  output.set('metric dictionary', lines(listMetrics()));

  // MCP as a client sees it: instructions, tools, resource metadata.
  const mcp = await import('../../mcp/test/helpers.ts');
  const { protectedResourceMetadata } = await import('../../mcp/src/auth.ts');
  const signer = await mcp.signer();
  // Only the lists are asked for: which database role reads them does not matter here.
  const { app } = mcp.testMcp({ ...db, read: db.admin }, signer);
  const token = await signer.sign(mcp.ownerClaims());
  const init = await mcp.post(app, token, {
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  });
  const tools = await mcp.post(app, token, { method: 'tools/list' });
  if (init.status !== 200 || tools.status !== 200) throw new Error(`MCP answered ${init.status}, ${tools.status}`);
  output.set('mcp initialize', lines((init.body as { result: unknown }).result));
  output.set('mcp tools', lines((tools.body as { result: unknown }).result));
  output.set('mcp resource metadata', lines(protectedResourceMetadata({ resource: mcp.RESOURCE, issuer: mcp.ISSUER, docs: 'https://mpdash.example.com/api/docs' })));

  const files = globSync('**/{page,layout,loading,error,global-error,not-found}.tsx', { cwd: appDir });
  return { output, files: files.sort(), rendered: [...rendered].sort() };
}

// brand.json: one file changes the look of the cabinet and the texts of the bot.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { brand, brandJsonSchema, ICON_SIZES, parseBrand } from '@mpdash/queries/brand';

import { brandCss } from '../src/lib/brand.ts';

const root = new URL('../../../', import.meta.url);
const file = (path: string) => readFileSync(new URL(path, root));
const raw = () => JSON.parse(file('brand.json').toString('utf8')) as Record<string, Record<string, unknown>>;

describe('brand.json', () => {
  it('is valid, and brand.schema.json (help in the editor) is generated from the same rules', () => {
    expect(parseBrand(raw())).toEqual(brand);
    expect(JSON.parse(file('brand.schema.json').toString('utf8'))).toEqual(brandJsonSchema());
  });

  it.each([
    ['an unknown field', { nmae: 'Shop' }, /nmae/],
    ['an empty name', { name: ' ' }, /name/],
    ['a name with a line break', { name: 'Shop\nTwo' }, /name/],
    ['a logo outside the repository', { logo: '../logo.png' }, /logo/],
    ['a colour that is not #rrggbb', { colors: { ...raw().colors, accent: 'red;}body{display:none' } }, /colors\.accent/],
    ['white button text on a pale accent', { colors: { ...raw().colors, accent: '#ffe000' } }, /colors\.accent.*contrast/],
    ['grey text on a dark background', { colors: { ...raw().colors, background: '#333333' } }, /colors\.background.*contrast/],
    ['an unknown placeholder', { bot: { ...raw().bot, greeting: 'Привет, {user}' } }, /bot\.greeting/],
    ['a missing text', { bot: { ...raw().bot, closed: undefined } }, /bot\.closed/],
    ['two keyboard buttons with one label', { bot: { ...raw().bot, buttonAccess: raw().bot!.buttonStart } }, /bot\.buttonAccess/],
  ])('refuses %s and names the field', (_name, change, error) => {
    expect(() => parseBrand({ ...raw(), ...change })).toThrow(error);
  });

  it('{name} in the texts becomes the name of the brand', () => {
    const own = parseBrand({ ...raw(), name: 'Лавка', bot: { ...raw().bot, greeting: '{name}! {name}?' } });
    expect(own.bot.greeting).toBe('Лавка! Лавка?');
  });

  it('{marketplaces} in the description and the bot texts becomes the marketplaces of the installation', () => {
    const own = parseBrand({ ...raw(), description: 'Продажи {marketplaces}', bot: { ...raw().bot, greeting: 'Аналитика {marketplaces}' } });
    expect([own.description, own.bot.greeting]).toEqual(['Продажи Wildberries и Ozon', 'Аналитика Wildberries и Ozon']);
  });

  it('every icon exists with its size', () => {
    for (const size of ICON_SIZES) {
      const png = file(`apps/web/public/brand/icon-${size}.png`);
      expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    }
  });

  it('the colours reach the CSS variables', () => {
    expect(brandCss({ background: '#fafafa', accent: '#123456', chart1: '#111111', chart2: '#222222' })).toBe(
      'html:root{--bg:#fafafa;--accent:#123456;--series-1:#111111;--series-2:#222222}',
    );
  });
});

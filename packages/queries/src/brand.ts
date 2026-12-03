// The brand of this installation: brand.json in the repository root, checked here once at start.
// Server side only (zod): client components get single values as props.
// Domains and Telegram ids are not here, they belong to the server (deploy/shared/env.example).
import { z } from 'zod';

import raw from '../../../brand.json' with { type: 'json' };
import { marketplaceNames } from './marketplaces.ts';

/** apps/web/public/brand/icon-<size>.png, made from `logo` by `node scripts/brand.ts icons`. */
export const ICON_SIZES = [16, 32, 64, 112, 180, 192, 512] as const;

/** One line of visible text: no line breaks, not only spaces. */
const line = (max: number) => z.string().max(max).regex(/^[^\s\p{C}]([^\r\n\t]*[^\s\p{C}])?$/u, 'one line of text without spaces at the ends');
/** A bot text; {name} and {marketplaces} are the only placeholders. */
const botText = (max: number) => z.string().max(max).regex(/^(?=\s*\S)([^{}]|\{name\}|\{marketplaces\})+$/, 'text; the only placeholders are {name} and {marketplaces}, no other { }');
const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour like #1f3a5f');

const BrandSchema = z.strictObject({
  $schema: z.string().optional(),
  name: line(40).describe('Name in the header, on the login page and in the bot'),
  shortName: line(20).describe('Name under the icon on the phone screen, best up to 12 characters'),
  description: line(120).describe('One line under the name; {marketplaces} becomes the marketplaces of the installation'),
  logo: z
    .string()
    .regex(/^brand\/[A-Za-z0-9_-]+\.(svg|png|jpg)$/, 'a file like brand/logo.svg or brand/logo.png')
    .describe('Square source image; run `node scripts/brand.ts icons` after a change'),
  colors: z.strictObject({
    background: Color.describe('Page background, light'),
    accent: Color.describe('Buttons of the light theme; the text on them is white, so take a dark colour'),
    chart1: Color.describe('First line of the charts in the light theme'),
    chart2: Color.describe('Second line of the charts in the light theme'),
  }),
  bot: z.strictObject({
    greeting: botText(1000),
    open: botText(1000),
    closed: botText(1000),
    hint: botText(1000),
    requested: botText(1000),
    pending: botText(1000),
    failed: botText(1000),
    // Telegram shows at most 200 characters in the answer to a button press.
    tooFast: botText(200),
    linkTitle: botText(500),
    linkNote: botText(500),
    linkTooMany: botText(1000),
    adminRequest: botText(500).describe('First line of the message to the admins'),
    buttonStart: line(40),
    buttonAccess: line(40),
    buttonOpen: line(40),
    buttonRequest: line(40),
    buttonLink: line(40),
    menuButton: line(20).describe('Button next to the message field'),
  }),
});

export type Brand = Omit<z.infer<typeof BrandSchema>, '$schema'>;
export type BotTexts = Brand['bot'];

/** Contrast of two colours, 1 to 21 (WCAG 2). */
function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [r = 0, g = 0, bl = 0] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Readable text needs 4.5. */
const MIN_CONTRAST = 4.5;
/** --mut of globals.css: the grey text on the page background. */
const GREY_TEXT = '#55555a';

const Checked = BrandSchema.superRefine((b, ctx) => {
  if (contrast(b.colors.accent, '#ffffff') < MIN_CONTRAST) {
    ctx.addIssue({ code: 'custom', path: ['colors', 'accent'], message: 'too little contrast with the white text on buttons, take a darker colour' });
  }
  if (contrast(b.colors.background, GREY_TEXT) < MIN_CONTRAST) {
    ctx.addIssue({ code: 'custom', path: ['colors', 'background'], message: 'too little contrast with the grey text, take a lighter colour' });
  }
  if (b.bot.buttonStart === b.bot.buttonAccess) {
    ctx.addIssue({ code: 'custom', path: ['bot', 'buttonAccess'], message: 'must differ from buttonStart: the bot tells the buttons apart by their text' });
  }
});

/** Checks a brand file and fills {name} and {marketplaces} in its texts. One line per problem, with the field. */
export function parseBrand(value: unknown): Brand {
  const parsed = Checked.safeParse(value);
  if (!parsed.success) {
    throw new Error(`brand.json: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`);
  }
  const { $schema: _schema, ...brand } = parsed.data;
  const marketplaces = (text: string): string => text.replaceAll('{marketplaces}', marketplaceNames(' и '));
  const bot = { ...brand.bot };
  for (const key of Object.keys(bot) as (keyof BotTexts)[]) bot[key] = marketplaces(bot[key]).replaceAll('{name}', () => brand.name);
  return { ...brand, description: marketplaces(brand.description), bot };
}

/** brand.schema.json: hints in the editor. The rules above stay the real check. */
export function brandJsonSchema(): unknown {
  return z.toJSONSchema(BrandSchema, { io: 'input' });
}

export const brand: Brand = parseBrand(raw);

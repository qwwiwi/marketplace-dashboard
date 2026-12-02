// Brand helper. After `npm ci`, from the repository root:
//   node scripts/brand.ts check    checks brand.json
//   node scripts/brand.ts icons    makes apps/web/public/brand/icon-*.png from the `logo` of brand.json
//   node scripts/brand.ts schema   writes brand.schema.json (after a change in packages/queries/src/brand.ts)
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (name: string): string => fileURLToPath(new URL(`../${name}`, import.meta.url));

try {
  // Imported here, so that a broken brand.json gives one line and not a stack trace.
  const { brand, brandJsonSchema, ICON_SIZES } = await import('../packages/queries/src/brand.ts');
  switch (process.argv[2]) {
    case 'check':
      console.log(`brand.json is fine: ${brand.name}`);
      break;
    case 'icons': {
      // sharp comes with next.
      const { default: sharp } = await import('sharp');
      const { width, height } = await sharp(path(brand.logo)).metadata();
      if (width !== height) throw new Error(`${brand.logo}: the logo must be square, it is ${width}x${height}`);
      for (const size of ICON_SIZES) {
        await sharp(path(brand.logo), { density: 300 }).resize(size, size).png({ compressionLevel: 9 }).toFile(path(`apps/web/public/brand/icon-${size}.png`));
      }
      console.log(`${ICON_SIZES.length} icons made from ${brand.logo}`);
      break;
    }
    case 'schema':
      writeFileSync(path('brand.schema.json'), `${JSON.stringify(brandJsonSchema(), null, 2)}\n`);
      console.log('brand.schema.json written');
      break;
    default:
      throw new Error('usage: node scripts/brand.ts check|icons|schema');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

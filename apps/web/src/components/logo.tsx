// The logo of brand.json (`node scripts/brand.ts icons` makes the files), the same in both themes.

export function LogoMark({ size }: { size: number }) {
  // Twice the size for sharp screens.
  return <img className="logo-mark" src={size > 32 ? '/brand/icon-112.png' : '/brand/icon-64.png'} width={size} height={size} alt="" />;
}

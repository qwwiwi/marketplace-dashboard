'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { LinkPending } from './link-pending.tsx';

const ITEMS = [
  { href: '/', label: 'Сводка' },
  { href: '/products', label: 'Товары' },
  { href: '/ads', label: 'Реклама' },
  { href: '/stocks', label: 'Остатки' },
  { href: '/status', label: 'Состояние' },
  { href: '/keys', label: 'Ключи API' },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav className="nav" aria-label="Разделы">
      {ITEMS.map((i) => {
        const active = i.href === '/' ? path === '/' : path === i.href || path.startsWith(`${i.href}/`);
        return (
          <Link key={i.href} href={i.href} aria-current={active ? 'page' : undefined} prefetch={false} data-haptic="selection">
            {i.label}
            <LinkPending />
          </Link>
        );
      })}
    </nav>
  );
}

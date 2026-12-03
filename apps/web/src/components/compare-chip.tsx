'use client';

// «Сравнение» next to the title of «Товары»: a link that works as a toggle button.
import Link from 'next/link';

export function CompareChip({ href, on }: { href: string; on: boolean }) {
  return (
    <Link
      className="chip"
      role="button"
      aria-pressed={on}
      href={href}
      prefetch={false}
      data-haptic="selection"
      // A link answers Enter only; a button is pressed by the space bar too.
      onKeyDown={(e) => {
        if (e.key !== ' ') return;
        e.preventDefault();
        e.currentTarget.click();
      }}
    >
      {on ? (
        <svg className="f-icon sm" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      ) : null}
      Сравнение
    </Link>
  );
}

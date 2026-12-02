// Placeholders shown while a screen loads (loading.tsx of the cabinet and Suspense fallbacks):
// the same blocks as the real screen (head, tiles, card, table), so nothing jumps when the data
// arrives. Plain CSS classes of globals.css, no scripts; the shimmer stops for people who ask
// the system for reduced motion.

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

/** Lines of a list inside a card that streams in later. Decoration only: the owner announces loading. */
export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="skeleton-rows" aria-hidden="true">
      {range(rows).map((i) => (
        <div key={i} className="skeleton-line" />
      ))}
    </div>
  );
}

function SkeletonTiles({ count }: { count: number }) {
  return (
    <div className="tiles" aria-hidden="true">
      {range(count).map((i) => (
        <div key={i} className="tile">
          <span className="skeleton-line skeleton-label" />
          <span className="skeleton-line skeleton-value" />
        </div>
      ))}
    </div>
  );
}

function SkeletonTable({ rows, cols }: { rows: number; cols: number }) {
  // No inline style: the CSP allows styles only from the stylesheet (lib/csp.ts).
  return (
    <div className="table-wrap skeleton-table" aria-hidden="true">
      {range(rows).map((r) => (
        <div key={r} className="skeleton-row">
          {range(cols).map((c) => (
            <span key={c} className="skeleton-line" />
          ))}
        </div>
      ))}
    </div>
  );
}

function SkeletonCards({ count }: { count: number }) {
  return (
    <div className="grid" aria-hidden="true">
      {range(count).map((i) => (
        <section key={i} className="card span-6">
          <span className="skeleton-line skeleton-label" />
          <div className="skeleton-block" />
        </section>
      ))}
    </div>
  );
}

/**
 * Whole-screen placeholder. `tiles`, `cards` and `table` choose which blocks the real screen has;
 * the default is the generic one of the cabinet (head, controls, tiles, a table).
 */
export function PageSkeleton({
  tiles = 4,
  cards = 0,
  table = { rows: 8, cols: 6 },
}: {
  tiles?: number;
  cards?: number;
  table?: { rows: number; cols: number } | null;
}) {
  return (
    <div className="skeleton-page" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Загружаем данные…</span>
      <div className="page-head" aria-hidden="true">
        <span className="skeleton-line skeleton-title" />
      </div>
      <div className="controls" aria-hidden="true">
        <span className="skeleton-line skeleton-controls" />
      </div>
      {tiles > 0 ? <SkeletonTiles count={tiles} /> : null}
      {cards > 0 ? <SkeletonCards count={cards} /> : null}
      {table ? <SkeletonTable rows={table.rows} cols={table.cols} /> : null}
    </div>
  );
}

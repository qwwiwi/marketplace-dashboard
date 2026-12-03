'use client';

// «?» next to a metric: how it is calculated. A small window next to the
// button that opens toward the side with room and stays inside the screen.
// It is drawn in <body>, so no card or column can cut it. Its position is set through
// the CSSOM: the CSP allows no style attributes.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { placePopover } from '@/lib/popover.ts';

/** Time to move the mouse from the button into the window, ms. */
const LEAVE_MS = 150;

/** A mouse opens the window on hover; a finger by a tap. */
const hovers = (): boolean => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/** The lowest line a window may reach: the floating menu where it is shown. */
function viewBottom(): number {
  const menu = document.querySelector('.prk-tabbar')?.getBoundingClientRect();
  return menu && menu.height > 0 ? Math.min(menu.top, window.innerHeight) : window.innerHeight;
}

export function Hint({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const leave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const focusFrame = useRef(0);
  const id = useId();

  const stay = (): void => clearTimeout(leave.current);
  const show = (): void => {
    stay();
    setOpen(true);
  };
  const hoverClose = (): void => {
    if (!hovers()) return;
    stay();
    leave.current = setTimeout(() => setOpen(false), LEAVE_MS);
  };
  // Keyboard focus scrolls the page to the button, and the scroll event comes with the next
  // frame: a window opened at once would take it for the page moving away and close. Scroll
  // events are delivered before the frame's callbacks, so the window opens in one.
  const showAfterScroll = (): void => {
    stay();
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current = requestAnimationFrame(show);
  };
  useEffect(
    () => () => {
      stay();
      cancelAnimationFrame(focusFrame.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const el = panel.current;
    const anchor = button.current;
    if (!open || !el || !anchor) return;
    el.style.maxHeight = '';
    const p = placePopover(
      anchor.getBoundingClientRect(),
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: document.documentElement.clientWidth, bottom: viewBottom() },
    );
    el.style.left = `${p.left}px`;
    el.style.top = `${p.top}px`;
    el.style.maxHeight = `${p.maxHeight}px`;
  }, [open, text]);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null): boolean => target instanceof Node && (panel.current?.contains(target) === true || button.current?.contains(target) === true);
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    // The window belongs to the place of its button: it goes when the page moves under it, and
    // on a tap or click anywhere else.
    const away = (e: Event): void => {
      if (!inside(e.target)) setOpen(false);
    };
    const resized = (): void => setOpen(false);
    document.addEventListener('keydown', key);
    document.addEventListener('scroll', away, true);
    document.addEventListener('pointerdown', away);
    window.addEventListener('resize', resized);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('scroll', away, true);
      document.removeEventListener('pointerdown', away);
      window.removeEventListener('resize', resized);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className="hint"
        aria-label="Как считается"
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        data-haptic="selection"
        onClick={() => {
          // A second tap closes; after a hover a click keeps the window.
          if (open && !hovers()) setOpen(false);
          else show();
        }}
        onMouseEnter={() => {
          if (hovers()) show();
        }}
        onMouseLeave={hoverClose}
        onFocus={(e) => {
          if (hovers() && e.currentTarget.matches(':focus-visible')) showAfterScroll();
        }}
        onBlur={() => {
          cancelAnimationFrame(focusFrame.current);
          hoverClose();
        }}
      >
        ?
      </button>
      {open
        ? createPortal(
            <div ref={panel} id={id} className="hint-pop" role="tooltip" onMouseEnter={stay} onMouseLeave={hoverClose}>
              {text}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

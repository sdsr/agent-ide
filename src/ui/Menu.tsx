// Small floating panels: a button's menu, and the popovers next to the message box. They are placed on the page itself
// (not inside the button's box), so a scrolling list or a narrow panel never cuts them off.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './icons';
import { tabStops } from './util';

export interface MenuItem {
  label: string;
  icon?: IconName;
  /** Small text at the right end: a shortcut, or the current value. */
  hint?: string;
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}
/** An item, a line between groups, or a line of small text. Empty values are left out. */
export type MenuEntry = MenuItem | 'line' | { text: string } | null | undefined | false;

const GAP = 6;
const EDGE = 8;

export function Popover({ anchor, onClose, children, align = 'start', side = 'bottom', className, label, role = 'dialog' }: { anchor: HTMLElement; onClose: () => void; children: ReactNode; align?: 'start' | 'end'; side?: 'top' | 'bottom'; className?: string; label?: string; role?: 'dialog' | 'menu' }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  const place = () => {
    const el = ref.current;
    if (!el) return;
    const a = anchor.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = el;
    const left = align === 'end' ? a.right - w : a.left;
    const above = a.top - GAP - h;
    const below = a.bottom + GAP;
    const fitsBelow = below + h <= window.innerHeight - EDGE;
    const top = side === 'top' ? (above >= EDGE || !fitsBelow ? above : below) : fitsBelow || above < EDGE ? below : above;
    el.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE))}px`;
    el.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - h - EDGE))}px`;
  };
  // Its content can change while it is open (another mode shows other settings): placed again each time.
  useLayoutEffect(place);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !anchor.contains(t)) close.current();
    };
    // Taken before anything else sees it: Esc closes the panel, and does not stop the agents or close the dialog under it.
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        const box = ref.current;
        const at = document.activeElement as HTMLElement | null;
        // The focus went elsewhere by itself (a shortcut): the panel goes, the key does what it does there.
        if (!box?.contains(at)) return close.current();
        // Tab walks through a panel of settings and closes it at its end; a menu it closes at once.
        const stops = role === 'menu' ? [] : tabStops(box);
        if (stops.length && at !== (e.shiftKey ? stops[0] : stops.at(-1)) && !(e.shiftKey && at === box)) return;
      } else if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
      anchor.focus();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor]);

  // Clicks in here must not reach the row the button sits in: React passes them up through a portal.
  return createPortal(
    <div ref={ref} className={`popover ${className ?? ''}`} role={role} aria-label={label} tabIndex={-1} onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
      {children}
    </div>,
    document.body,
  );
}

/** A button that opens a popover. `children` is the popover's content; it gets a function that closes it. */
export function PopButton({ button, title, className = 'icon-btn', disabled, children, role, ...pop }: { button: ReactNode; title: string; className?: string; disabled?: boolean; children: (close: () => void) => ReactNode; align?: 'start' | 'end'; side?: 'top' | 'bottom'; popClass?: string; role?: 'dialog' | 'menu' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`${className}${open ? ' open' : ''}`}
        title={title}
        aria-label={title}
        aria-haspopup={role === 'menu' ? 'menu' : 'dialog'}
        aria-expanded={open}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        {button}
      </button>
      {open && ref.current && (
        <Popover anchor={ref.current} onClose={close} align={pop.align} side={pop.side} className={pop.popClass} label={title} role={role}>
          {/* Closed from inside: the focus goes back to the button, not to the top of the page. */}
          {children(() => {
            close();
            ref.current?.focus({ preventScroll: true });
          })}
        </Popover>
      )}
    </>
  );
}

/** A button with a list of actions (⋯ by default); nothing when there is nothing to do. */
export function MenuButton({ items, title, button, className, align = 'end', side, disabled }: { items: MenuEntry[]; title: string; button?: ReactNode; className?: string; align?: 'start' | 'end'; side?: 'top' | 'bottom'; disabled?: boolean }) {
  if (!items.some((x) => x && x !== 'line' && 'onClick' in x)) return null;
  return (
    <PopButton button={button ?? <Icon name="more" />} title={title} className={className} align={align} side={side} disabled={disabled} popClass="menu" role="menu">
      {(close) => <MenuList items={items} close={close} />}
    </PopButton>
  );
}

/** Up and down move between the buttons of a list. */
export function arrowKeys(e: { key: string; preventDefault: () => void }, box: HTMLElement | null): void {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const all = [...(box?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  if (!all.length) return;
  e.preventDefault();
  const at = all.indexOf(document.activeElement as HTMLButtonElement);
  all[e.key === 'ArrowDown' ? (at + 1) % all.length : at <= 0 ? all.length - 1 : at - 1].focus();
}

function MenuList({ items, close }: { items: MenuEntry[]; close: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  // The popover around the list has the focus first, so a mouse user sees no item marked. Once the focus is elsewhere
  // (the message box, after a shortcut) the arrows are that place's again.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (box.current?.closest('.popover')?.contains(document.activeElement)) arrowKeys(e, box.current);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  // A group whose items are all left out leaves no line behind.
  const shown: Exclude<MenuEntry, null | undefined | false>[] = [];
  for (const x of items) if (x && (x !== 'line' || (shown.length > 0 && shown.at(-1) !== 'line'))) shown.push(x);
  if (shown.at(-1) === 'line') shown.pop();
  return (
    <div ref={box}>
      {shown.map((x, i) =>
        x === 'line' ? (
          <hr key={i} />
        ) : 'text' in x ? (
          <div key={i} className="menu-text">
            {x.text}
          </div>
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            className={x.danger ? 'danger' : ''}
            disabled={x.disabled}
            title={x.title}
            onClick={() => {
              close();
              x.onClick();
            }}
          >
            {x.icon && <Icon name={x.icon} />}
            <span className="menu-label">{x.label}</span>
            {x.hint && <span className="menu-hint">{x.hint}</span>}
          </button>
        ),
      )}
    </div>
  );
}

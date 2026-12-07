import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "../toast";
import { CheckCircleIcon } from "./icons";

/** Matches --dur-fast so the delay and the animation agree. */
const EXIT_MS = 150;

/** One entry: either a separator string or an actionable item. */
export type MenuItem =
  | "sep"
  | {
      label: string;
      onClick: () => void;
      danger?: boolean;
      /** Marks the item as the current choice (check + aria-checked).
       *  Turns the menu into a single-select list rather than a command list. */
      checked?: boolean;
    };

interface ContextMenuProps {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
  /**
   * Element that opened the menu. Clicks inside it are ignored by the
   * outside-click handler — otherwise a click on the trigger would close the
   * menu on mousedown and the button's own click would immediately re-open it,
   * so the menu could never be toggled shut.
   */
  anchorRef?: { current: HTMLElement | null };
}

/** Focusable items only — separators are skipped when arrowing around. */
function menuButtons(root: HTMLElement | null): HTMLButtonElement[] {
  return root ? Array.from(root.querySelectorAll<HTMLButtonElement>("button.ctx-item")) : [];
}

/**
 * Fixed-position menu (right-click, or a dropdown anchored to a control).
 * Portaled to <body> so scroll containers can't clip it; clamped inside the
 * viewport; closes on outside click, Escape, resize or any scroll.
 *
 * Keyboard: Up/Down/Home/End move between items, Enter/Space activate, Escape
 * dismisses. Focus starts on the checked item (falling back to the first) and
 * returns to whatever opened the menu on close.
 */
export function ContextMenu({ x, y, items, onClose, anchorRef }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [exiting, setExiting] = useState(false);
  const exitTimer = useRef<number | null>(null);

  /**
   * Closing is *requested*: the menu stays mounted for EXIT_MS so `.is-closing`
   * can play the out animation, and only then tells the parent to unmount it.
   * Without this every menu vanished on the frame it closed, while opening was
   * animated — an obvious asymmetry.
   */
  const requestClose = useCallback(() => {
    if (document.documentElement.dataset.gaming === "1") {
      onClose();
      return;
    }
    if (exitTimer.current !== null) return;
    setExiting(true);
    exitTimer.current = window.setTimeout(() => {
      exitTimer.current = null;
      onClose();
    }, EXIT_MS);
  }, [onClose]);

  useEffect(
    () => () => {
      if (exitTimer.current !== null) clearTimeout(exitTimer.current);
    },
    [],
  );
  const restoreTo = useRef<HTMLElement | null>(null);

  // Clamp to the viewport once the menu has real dimensions.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const nx = Math.max(8, Math.min(x, window.innerWidth - r.width - 8));
    const ny = Math.max(8, Math.min(y, window.innerHeight - r.height - 8));
    setPos({ x: nx, y: ny });
  }, [x, y]);

  // Park focus inside the menu (on the current selection when there is one),
  // and hand it back to what opened it when we close.
  //
  // Prefer `anchorRef` over document.activeElement: the anchor is known
  // explicitly, whereas activeElement only holds the trigger if the browser
  // happened to focus it on click — a keyboard-opened menu, or any path where
  // focus was elsewhere, used to dump focus back onto <body>.
  useEffect(() => {
    restoreTo.current = anchorRef?.current ?? (document.activeElement as HTMLElement | null);
    const btns = menuButtons(ref.current);
    const initial = btns.findIndex((b) => b.dataset.checked === "true");
    (initial >= 0 ? btns[initial] : btns[0])?.focus();
    return () => restoreTo.current?.focus?.();
  }, [anchorRef]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      // Click on the trigger itself: animate closed here. If we simply ignored
      // it, the trigger's own click would set the parent state to null and the
      // menu would unmount on the frame instead of animating out.
      if (anchorRef?.current?.contains(target)) {
        requestClose();
        return;
      }
      requestClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Registered on `document`, which runs before any `window` listener —
        // stop here so Escape dismisses the menu without also closing an open
        // Modal behind it.
        e.stopPropagation();
        requestClose();
        return;
      }
      const btns = menuButtons(ref.current);
      if (btns.length === 0) return;
      const i = btns.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        btns[(i + 1) % btns.length].focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        btns[(i - 1 + btns.length) % btns.length].focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        btns[0].focus();
      } else if (e.key === "End") {
        e.preventDefault();
        btns[btns.length - 1].focus();
      }
    };
    // Capture phase so scrolling *any* ancestor also dismisses the menu.
    // Scrolls INSIDE the menu itself (it scrolls when taller than the
    // viewport) must NOT dismiss it — that would trap it at the top.
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      requestClose();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onScroll);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose, requestClose, anchorRef]);

  return createPortal(
    <div className={`ctx-menu ${exiting ? "is-closing" : ""}`} ref={ref} style={{ left: pos.x, top: pos.y }} role="menu">
      {items.map((item, i) =>
        item === "sep" ? (
          <div key={i} className="ctx-sep" />
        ) : (
          <button
            key={i}
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={item.checked === undefined ? undefined : item.checked}
            data-checked={item.checked ? "true" : undefined}
            className={`ctx-item ${item.danger ? "danger" : ""} ${item.checked ? "checked" : ""}`}
            title={item.label}
            onClick={() => {
              if (exiting) return;
              requestClose();
              item.onClick();
            }}
          >
            <span className="ctx-item-label">{item.label}</span>
            {item.checked && <CheckCircleIcon size={16} className="ctx-item-check" />}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/** Copy a file path to the clipboard, reporting success *and* failure.
 *  The old version swallowed a clipboard rejection (denied permission, non-
 *  secure origin, hidden window) so the click simply did nothing. */
export async function copyPath(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(path);
    toast("Path copied");
  } catch {
    toast("Couldn't copy the path to the clipboard", "error");
  }
}

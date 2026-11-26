import { useEffect, useRef } from "react";
import { comboFromEvent } from "../shortcuts";
import type { ShortcutAction, ShortcutMap } from "../shortcuts";

/** True when the user is typing in an editable field (don't hijack keys). */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/**
 * True when focus sits on an interactive control that OWNS Space/Enter for activation.
 */
function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.closest(
      'button, a[href], [role="button"], [role="switch"], [role="checkbox"], [role="menuitem"], [role="tab"]',
    ) !== null
  );
}

/**
 * While the Settings shortcut-recorder is capturing the next key press, the
 * global handler stands down so "Change shortcut" never also triggers actions.
 */
let shortcutCapture = false;
export function setShortcutCapture(on: boolean): void {
  shortcutCapture = on;
}

export interface ShortcutHandlers {
  /** Current combo per action (defaults merged with user overrides). */
  shortcuts: ShortcutMap;
  onTogglePlay?: () => void;
  onNext?: () => void;
  onPrev?: () => void;
  onSeekBy?: (seconds: number) => void;
  onSearchFocus?: () => void;
}

/**
 * Global keyboard shortcuts driven by the (remappable) shortcut map:
 * the pressed combo is matched against every configured binding and the
 * matching action fires. Typing in a field is always left alone.
 *
 * Handlers live in a ref so the listener binds once — no add/remove churn.
 */
export function useKeyboard(h: ShortcutHandlers): void {
  const ref = useRef(h);
  ref.current = h;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // App-wide: TAB must not move focus (owner request). This stops the
      // browser/Electron from focusing items and controls, so no focus ring or
      // focus-driven state can appear anywhere. Mouse/touch is untouched.
      // Typing fields keep native Tab: moving between the Settings form's
      // inputs is regular text entry, and swallowing it there contradicts the
      // hook's own "typing is always left alone" contract.
      if (e.key === "Tab" && !isTyping(e.target) && !shortcutCapture) {
        e.preventDefault();
        return;
      }
      if (shortcutCapture) return;
      if (isTyping(e.target)) return;
      // Holding a shortcut key fires OS auto-repeat (~30/s): next/prev used to
      // rip through the queue and spam play history at that rate.
      if (e.repeat) return;
      const combo = comboFromEvent(e);
      if (!combo) return;

      const action = Object.entries(ref.current.shortcuts).find(
        ([, bound]) => bound === combo,
      )?.[0] as ShortcutAction | undefined;
      if (!action) return;

      // Controls like buttons and checkboxes own Space/Enter for their own activation.
      // Other global shortcuts (Ctrl+F, Ctrl+Arrow, etc.) must still pass through.
      if (action === "togglePlay" && isInteractiveControl(e.target)) return;
      if (
        (action === "seekFwd" || action === "seekBack") &&
        e.target instanceof HTMLElement &&
        e.target.tagName === "INPUT"
      ) {
        return;
      }

      const hh = ref.current;
      switch (action) {
        case "togglePlay":
          e.preventDefault();
          hh.onTogglePlay?.();
          break;
        case "next":
          e.preventDefault();
          hh.onNext?.();
          break;
        case "prev":
          e.preventDefault();
          hh.onPrev?.();
          break;
        case "seekFwd":
          e.preventDefault();
          hh.onSeekBy?.(10);
          break;
        case "seekBack":
          e.preventDefault();
          hh.onSeekBy?.(-10);
          break;
        case "search":
          e.preventDefault();
          hh.onSearchFocus?.();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { XMarkIcon } from "./icons";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Matches --dur-fast so the delay and the animation agree. */
const EXIT_MS = 150;

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}

export function Modal({ title, onClose, children, width = 420 }: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  const restoreTo = useRef<HTMLElement | null>(null);
  const [exiting, setExiting] = useState(false);
  const timer = useRef<number | null>(null);

  /**
   * Close is *requested*, not performed: the dialog stays mounted for EXIT_MS
   * so `.is-closing` can play the out animation, and only then tells the
   * parent to unmount it. Every close path (button, backdrop, Escape) goes
   * through here so none of them can cut the animation short.
   */
  const requestClose = useCallback(() => {
    if (document.documentElement.dataset.gaming === "1") {
      onClose();
      return;
    }
    if (timer.current !== null) return;
    setExiting(true);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      onClose();
    }, EXIT_MS);
  }, [onClose]);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  useEffect(() => {
    // Remember where focus came from so closing puts it back.
    restoreTo.current = document.activeElement as HTMLElement | null;
    // Focus the dialog itself (tabIndex -1), not a button inside it: that keeps
    // Space available for the global play/pause shortcut while still making the
    // dialog the starting point for Tab.
    ref.current?.focus();
    return () => restoreTo.current?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        requestClose();
        return;
      }
      if (e.key !== "Tab") return;
      // Trap: without this, Tab walked out of the dialog into the page behind.
      const nodes = Array.from(
        ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [],
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (nodes.length === 0) {
        e.preventDefault();
        ref.current?.focus();
        return;
      }
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === ref.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, requestClose]);

  return (
    <div
      className={`modal-backdrop ${exiting ? "is-closing" : ""}`}
      onClick={requestClose}
    >
      <div
        ref={ref}
        className="modal"
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <div className="modal-header">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={requestClose}>
            <XMarkIcon size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

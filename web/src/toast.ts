/**
 * Fire-and-forget transient message; App renders it (bottom center).
 *
 * `kind` drives the status glyph — status is never carried by text alone, and
 * never by colour: an info toast gets a check-circle, an error an alert-circle,
 * each beside its message.
 */
export type ToastKind = "info" | "error";

export interface ToastDetail {
  message: string;
  kind: ToastKind;
}

/** Currently-attached renderers (only App subscribes). */
const handlers = new Set<(detail: ToastDetail) => void>();

/**
 * Toasts raised before the App has mounted (downloads.restore() runs before
 * the first render) used to be dispatched into an empty room and lost. They
 * are queued here and flushed the moment the first handler subscribes.
 */
const pending: ToastDetail[] = [];

export function toast(message: string, kind: ToastKind = "info"): void {
  const detail: ToastDetail = { message, kind };
  if (handlers.size === 0) {
    pending.push(detail);
    if (pending.length > 5) pending.shift(); // bound: these are fire-and-forget
    return;
  }
  // Call the attached renderers directly. This used to dispatch a window
  // "opera:toast" event that nothing listened to (onToast only registers in
  // `handlers`), so every toast raised after App mounted went into the void.
  for (const h of handlers) h(detail);
}

/** Convenience for the (very common) failure path. */
export function toastError(message: string): void {
  toast(message, "error");
}

export function onToast(fn: (detail: ToastDetail) => void): () => void {
  handlers.add(fn);
  for (const detail of pending.splice(0)) fn(detail);
  return () => {
    handlers.delete(fn);
  };
}

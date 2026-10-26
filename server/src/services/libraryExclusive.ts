/**
 * The one library writer at a time.
 *
 * A restore closes and swaps the SQLite file; a finalize moves a file into the
 * library and writes its row. Both are short, synchronous-at-entry operations,
 * so a flag written before the first await is enough to keep them apart. The
 * UI already disables the buttons, but two tabs (or the API directly) do not.
 */
let restore = false;
let finalizes = 0;

export const isRestoreActive = (): boolean => restore;
export const beginRestore = (): void => {
  restore = true;
};
export const endRestore = (): void => {
  restore = false;
};

export const isFinalizeActive = (): boolean => finalizes > 0;
export const beginFinalize = (): void => {
  finalizes += 1;
};
export const endFinalize = (): void => {
  finalizes = Math.max(0, finalizes - 1);
};

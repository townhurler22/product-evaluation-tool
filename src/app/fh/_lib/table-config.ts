// Ideas table virtualisation settings (PERF-11, PERF-B06, D-08). A unit test checks the DOM bound.
export const ROW_HEIGHT = 36;
export const OVERSCAN = 12;
/** Rows in the DOM for a viewport of the given height: visible rows plus overscan on both sides. */
export const domRowsFor = (viewportPx: number) => Math.ceil(viewportPx / ROW_HEIGHT) + 1 + 2 * OVERSCAN;
/**
 * Rows are keyed by slot (index modulo ROW_SLOTS), not by idea id, so a row scrolling out is reused for the row
 * scrolling in: React updates text and attributes in place instead of removing and creating every cell (PT-04).
 * Must exceed the rows in the DOM at once (a unit test checks domRowsFor against it).
 */
export const ROW_SLOTS = 128;
/** Columns rendered beyond each side of the horizontal viewport. */
export const COL_OVERSCAN = 2;

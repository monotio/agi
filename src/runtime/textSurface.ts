/**
 * Character-cell text surface (spec "Text geometry and surfaces"): 40
 * columns by 25 rows of cells, each cell a character byte and a colour
 * attribute byte (foreground nibble low, background nibble high).
 *
 * The surface is an overlay the engine owns. A character byte of zero means
 * "no text here": the presentation shows the picture through the cell. Every
 * other byte — including a space — is an opaque cell painted with its
 * background colour, which is how clear.lines / clear.text.rect / the
 * alternate text mode cover the picture. Later picture writes can cover
 * individual pixels of an otherwise opaque cell.
 *
 * Glyph bitmaps are a font input (spec "Font boundary"); the engine deals
 * only in codes. A game's own text bytes are stored as they are, 0x80..0xff
 * included: a translated game prints code-page letters there (0x82 is é on
 * the PC). The box and cursor glyphs this engine's windows use are private
 * control codes which no catalogued message prints (docs/fidelity.md "Text
 * beyond ASCII"); a font must supply them.
 *
 * The code assignments are a persisted contract: host-image checkpoints
 * (format version 1) store these bytes verbatim and restore them unchanged,
 * so a code once shipped keeps its meaning forever. 0x01..0x07 are the 1.x
 * assignments below; 0x08/0x09 were never assigned (a 1.x checkpoint cannot
 * contain them); the window-frame glyphs added later live at 0x0A upward.
 */

import { SCREEN_HEIGHT, SCREEN_WIDTH } from "../types.ts";

export const TEXT_COLS = 40;
export const TEXT_ROWS = 25;

/**
 * Box-drawing and cursor glyph codes exactly as 1.x checkpoints store them
 * (thin single lines through cell row 3 / column 3; the cursor is the
 * bottom two cell rows solid — see app/src/render/font8x8.ts).
 */
export const GLYPH_H = 0x01;
export const GLYPH_V = 0x02;
export const GLYPH_TL = 0x03;
export const GLYPH_TR = 0x04;
export const GLYPH_BL = 0x05;
export const GLYPH_BR = 0x06;
export const GLYPH_CURSOR = 0x07;

export type WindowFrameGeometry = "pc-2.001" | "pc" | "amiga" | "iigs";

/**
 * A filled gadget of an Amiga confirmation window (docs/fidelity.md
 * F-persistence-05-gadgets): the inclusive fill rectangle, its pen, and the
 * label cells inside it, which draw the glyphs over the pen themselves.
 */
export interface GadgetFill {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly pen: number;
  readonly label: {
    readonly x0: number;
    readonly y0: number;
    readonly x1: number;
    readonly y1: number;
  };
}

/**
 * A gadget as the presentation draws it: the inclusive fill rectangle in
 * `pen`, and its label in pen 15 at a pixel position the original chose
 * off the cell grid (Intuition IntuiText LeftEdge 4, TopEdge 2 inside the
 * gadget; docs/fidelity.md F-persistence-05-gadgets).
 */
export interface GadgetLabel {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly pen: number;
  readonly text: string;
  readonly textX: number;
  readonly textY: number;
}

export interface WindowOverlay {
  readonly geometry: WindowFrameGeometry;
  readonly textTop: number;
  readonly textLeft: number;
  readonly textRows: number;
  readonly textCols: number;
  /** Inclusive 320x200 screen-pixel bounds of the window fill. */
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  /** Write stamp of the window overlay on `TextSurface`. */
  seq: number;
  /** Frame pixel indices (y * 320 + x) erased since the window opened; omitted when intact. */
  erased?: number[];
  /** Gadget fills inside the text interior; omitted for windows without gadgets. */
  gadgets?: readonly GadgetFill[];
}

/**
 * A cell as readable text: a transparent cell is a space, printable ASCII
 * itself, and anything else — the engine's border and cursor glyphs, a game's
 * code-page characters — '#'.
 */
export function cellChar(ch: number): string {
  return ch === 0 ? " " : ch < 0x20 || ch >= 0x80 ? "#" : String.fromCharCode(ch);
}

/** Pack a foreground/background colour pair into one attribute byte. */
export function attr(fg: number, bg: number): number {
  return (fg & 0x0f) | ((bg & 0x0f) << 4);
}

export interface SavedRect {
  /** The saved cells' write stamps, restored with them so their age under screen objects survives a window. */
  written: Uint32Array;
  top: number;
  left: number;
  bottom: number;
  right: number;
  cells: Uint8Array;
  /** One 32-bit mask per saved cell, in the same order as `written`. */
  pixelCover?: Uint32Array;
  /** Scratch History playback's whole-cell erasures. */
  releasedErased?: Uint8Array;
}

const OVERLAY_WIDTH = 320;
const OVERLAY_HEIGHT = 200;
const TITLE_FILL_HEIGHT = 11;
export const TITLE_FILL_PIXELS = OVERLAY_WIDTH * TITLE_FILL_HEIGHT;
const TITLE_PICTURE_BIT = 0x80000000;
/** Leave the picture visible through both the text cell and its overlay. */
export const OVERLAY_PICTURE = 0xff;
const CELL_PICTURE_COLS = 4;

/** Fixed-width fallback for fragmented coverage, eight hex digits per cell. */
export function packPixelCover(masks: Uint32Array): string {
  return Array.from(masks, (mask) => mask.toString(16).padStart(8, "0")).join("");
}

/** Decode the mask of the cells it covers, checking bounds before allocation. */
export function unpackPixelCover(packed: unknown, cellCount: number): Uint32Array {
  if (
    typeof packed !== "string" ||
    packed.length !== cellCount * 8 ||
    packed.length === 0 ||
    /[^0-9a-f]/.test(packed)
  ) {
    throw new RangeError("Text pixel cover dimensions or encoding are invalid.");
  }
  const masks = new Uint32Array(cellCount);
  for (let i = 0; i < cellCount; i++)
    masks[i] = Number.parseInt(packed.slice(i * 8, i * 8 + 8), 16);
  return masks;
}

/** Coverage is owned by a written cell and an empty mask is omitted. */
export function validatePixelCover(masks: Uint32Array, cells: ArrayLike<number>): void {
  if (masks.length * 2 !== cells.length || !masks.some((mask) => mask !== 0))
    throw new RangeError("Text pixel cover dimensions or contents are invalid.");
  if (masks.some((mask, i) => mask !== 0 && !cells[i * 2]))
    throw new RangeError("Text pixel cover belongs to a transparent cell.");
}

export class TextSurface {
  /** Row-major cells: [char, attr] per cell, TEXT_COLS * TEXT_ROWS pairs. */
  readonly cells = new Uint8Array(TEXT_COLS * TEXT_ROWS * 2);
  /**
   * Pixel-resolution window frame overlay (320x200): 0 = transparent,
   * 1..16 = EGA palette index + 1 (16 = white fill, 5 = red border bar).
   */
  readonly overlay = new Uint8Array(OVERLAY_WIDTH * OVERLAY_HEIGHT);
  readonly overlayWritten = new Uint32Array(OVERLAY_WIDTH * OVERLAY_HEIGHT);
  hasOverlay = false;
  /** Increments on every mutation; presentation layers poll it. */
  dirty = 0;
  /**
   * The interpreters draw text into the same screen as the graphics, so a cel
   * drawn later repaints the pixels under it, text included. This layer keeps
   * text apart from the graphics; `seq` counts writes and `written` stamps
   * every cell with the write that set it. A graphics write compares its
   * order with this stamp before changing coverage.
   */
  seq = 0;
  readonly written = new Uint32Array(TEXT_COLS * TEXT_ROWS);
  /**
   * Permanent holes in screen coordinates. Each 4×8 logical-pixel mask
   * belongs to the cell's current write. Replacing the cell clears its mask;
   * saving the cell carries its mask and write stamp together.
   */
  readonly pixelCover = new Uint32Array(TEXT_COLS * TEXT_ROWS);
  private coveredCells = 0;
  // Used only by released split-digest playback. Released checkpoints already
  // carry the erased cells, so the tracker starts empty at each anchor.
  private readonly releasedErased?: Uint8Array;
  /**
   * Per-pixel write stamps across window rows 0..10 (320 * 11 = 3,520 pixels):
   * low 31 bits hold the write sequence, and `TITLE_PICTURE_BIT` distinguishes
   * a later picture write from the Amiga status.line.off pen-0 RectFill(0, 0, 319, 10)
   * so neither resurrects older text in row 1 while leaving rows 11..15 intact.
   */
  readonly titleFill = new Uint32Array(TITLE_FILL_PIXELS);
  hasTitleFill = false;
  /** Whether a message with an escaped character may still be on the screen. */
  escaped = false;

  constructor(trackReleasedTextErasure = false) {
    if (trackReleasedTextErasure) this.releasedErased = new Uint8Array(TEXT_COLS * TEXT_ROWS);
  }

  clear(): void {
    this.cells.fill(0);
    this.written.fill(0);
    this.pixelCover.fill(0);
    this.coveredCells = 0;
    this.escaped = false;
    this.releasedErased?.fill(0);
    if (this.hasTitleFill) {
      this.titleFill.fill(0);
      this.hasTitleFill = false;
    }
    if (this.hasOverlay) {
      this.overlay.fill(0);
      this.overlayWritten.fill(0);
      this.hasOverlay = false;
    }
    this.dirty++;
  }

  clearWindowOverlay(): void {
    if (!this.hasOverlay) return;
    this.overlay.fill(0);
    this.overlayWritten.fill(0);
    this.hasOverlay = false;
    this.dirty++;
  }

  /** Stamp the Amiga status.line.off pen-0 fill across window rows 0..10 (y = 0..10, x = 0..319). */
  fillTitleBar(): void {
    const stamp = ++this.seq;
    this.titleFill.fill(stamp);
    this.hasTitleFill = true;
    this.cells.fill(0, 0, TEXT_COLS * 2);
    this.written.fill(0, 0, TEXT_COLS);
    if (this.coveredCells > 0) {
      for (let col = 0; col < TEXT_COLS; col++) this.setCellCover(col, 0);
    }
    if (this.hasOverlay) {
      this.overlay.fill(0, 0, TITLE_FILL_PIXELS);
      this.overlayWritten.fill(0, 0, TITLE_FILL_PIXELS);
    }
    this.dirty++;
  }

  /** Supersede any title-fill pixels covered by a full picture or priority blit at `baseRow`. */
  clearPictureTitleFill(baseRow: number): void {
    if (!this.hasTitleFill) return;
    const y0 = Math.max(0, baseRow * 8);
    const y1 = Math.min(TITLE_FILL_HEIGHT, baseRow * 8 + 168);
    if (y0 >= y1) return;
    const picStamp = (++this.seq | TITLE_PICTURE_BIT) >>> 0;
    for (let y = y0; y < y1; y++) {
      const row = y >> 3;
      const rowBase = y * OVERLAY_WIDTH;
      const cellRowBase = row * TEXT_COLS;
      for (let col = 0; col < TEXT_COLS; col++) {
        const val = this.cells[(cellRowBase + col) * 2] !== 0 ? picStamp : 0;
        const x0 = rowBase + col * 8;
        this.titleFill.fill(val, x0, x0 + 8);
      }
    }
    if (!this.titleFill.some((s) => s !== 0)) this.hasTitleFill = false;
    this.dirty++;
  }

  /** Replace the title-fill stamp array from a host checkpoint. */
  restoreTitleFill(stamps?: Uint32Array): void {
    if (stamps && stamps.some((s) => s !== 0)) {
      this.titleFill.set(stamps);
      this.hasTitleFill = true;
    } else {
      this.titleFill.fill(0);
      this.hasTitleFill = false;
    }
    this.dirty++;
  }

  /**
   * Compose the window, uncovered Amiga title fill and permanent holes
   * into `target` (320x200). Returns true when an overlay was composed.
   */
  composeOverlay(target: Uint8Array): boolean {
    if (!this.hasOverlay && !this.hasTitleFill && this.coveredCells === 0) return false;
    if (this.hasOverlay) target.set(this.overlay);
    else target.fill(0);
    if (this.hasTitleFill) {
      for (let y = 0; y < TITLE_FILL_HEIGHT; y++) {
        const row = y >> 3;
        const rowBase = y * OVERLAY_WIDTH;
        const cellRowBase = row * TEXT_COLS;
        for (let col = 0; col < TEXT_COLS; col++) {
          const cell = cellRowBase + col;
          const cellStamp = this.cells[cell * 2] !== 0 ? this.written[cell]! : 0;
          const x0 = rowBase + col * 8;
          for (let dx = 0; dx < 8; dx++) {
            const idx = x0 + dx;
            const raw = this.titleFill[idx]!;
            const fillStamp = raw & 0x7fffffff;
            if (fillStamp === 0 || cellStamp >= fillStamp) continue;
            const winStamp =
              this.hasOverlay && this.overlay[idx] !== 0 ? this.overlayWritten[idx]! : 0;
            if (fillStamp > winStamp) {
              target[idx] =
                (raw & TITLE_PICTURE_BIT) === 0 ? 1 : cellStamp > 0 ? OVERLAY_PICTURE : 0;
            }
          }
        }
      }
    }
    if (this.coveredCells > 0) {
      for (let cell = 0; cell < this.pixelCover.length; cell++) {
        const mask = this.pixelCover[cell]!;
        if (mask === 0) continue;
        const top = Math.floor(cell / TEXT_COLS) * 8 * OVERLAY_WIDTH;
        const left = (cell % TEXT_COLS) * 8;
        for (let bit = 0; bit < 32; bit++) {
          if ((mask & (1 << bit)) === 0) continue;
          const idx = top + (bit >> 2) * OVERLAY_WIDTH + left + (bit & 3) * 2;
          if (target[idx] === 0) target[idx] = OVERLAY_PICTURE;
          if (target[idx + 1] === 0) target[idx + 1] = OVERLAY_PICTURE;
        }
      }
    }
    return true;
  }

  /** Write stamp of the composed overlay pixel at `idx` (window border or title fill). */
  overlayStampAt(idx: number): number {
    const w = this.overlayWritten[idx]!;
    if (this.hasTitleFill && idx < TITLE_FILL_PIXELS) {
      const f = this.titleFill[idx]! & 0x7fffffff;
      if (f > w) return f;
    }
    return w;
  }

  private clearCellOverlay(row: number, col: number): void {
    const y0 = row * 8;
    const x0 = col * 8;
    for (let dy = 0; dy < 8; dy++) {
      const base = (y0 + dy) * OVERLAY_WIDTH + x0;
      for (let dx = 0; dx < 8; dx++) {
        this.overlay[base + dx] = 0;
        this.overlayWritten[base + dx] = 0;
      }
    }
  }

  private setCellCover(cell: number, mask: number): void {
    this.coveredCells += Number(mask !== 0) - Number(this.pixelCover[cell] !== 0);
    this.pixelCover[cell] = mask;
  }

  /** Restore screen-anchored coverage after checkpoint cells and stamps are in place. */
  restorePixelCover(masks?: Uint32Array): void {
    this.pixelCover.fill(0);
    this.coveredCells = 0;
    this.releasedErased?.fill(0);
    if (masks) {
      for (let cell = 0; cell < masks.length; cell++) this.setCellCover(cell, masks[cell]!);
    }
    this.dirty++;
  }

  private maskCellPixel(cell: number, x: number, y: number): void {
    const mask = (this.pixelCover[cell]! | (1 << ((y & 7) * CELL_PICTURE_COLS + (x & 3)))) >>> 0;
    if (mask === this.pixelCover[cell]) return;
    this.setCellCover(cell, mask);
    this.dirty++;
  }

  charAt(row: number, col: number): number {
    return this.cells[(row * TEXT_COLS + col) * 2]!;
  }

  attrAt(row: number, col: number): number {
    return this.cells[(row * TEXT_COLS + col) * 2 + 1]!;
  }

  put(row: number, col: number, ch: number, a: number): void {
    if (row < 0 || row >= TEXT_ROWS || col < 0 || col >= TEXT_COLS) return;
    const at = (row * TEXT_COLS + col) * 2;
    this.cells[at] = ch & 0xff;
    this.cells[at + 1] = a & 0xff;
    this.written[row * TEXT_COLS + col] = ++this.seq;
    if (this.releasedErased) this.releasedErased[at / 2] = 0;
    if (this.coveredCells > 0) this.setCellCover(at / 2, 0);
    if (this.hasOverlay) this.clearCellOverlay(row, col);
    this.dirty++;
  }

  /** Write text left to right from (row, col); clips at the right edge. */
  write(row: number, col: number, text: string, a: number): void {
    for (let i = 0; i < text.length; i++) {
      this.put(row, col + i, text.charCodeAt(i), a);
    }
  }

  /** Fill an inclusive cell rectangle with one character and attribute. */
  fill(top: number, left: number, bottom: number, right: number, ch: number, a: number): void {
    const stamp = ++this.seq;
    for (let r = Math.max(0, top); r <= Math.min(TEXT_ROWS - 1, bottom); r++) {
      for (let c = Math.max(0, left); c <= Math.min(TEXT_COLS - 1, right); c++) {
        const at = (r * TEXT_COLS + c) * 2;
        this.cells[at] = ch & 0xff;
        this.cells[at + 1] = a & 0xff;
        this.written[r * TEXT_COLS + c] = stamp;
        if (this.releasedErased) this.releasedErased[at / 2] = 0;
        if (this.coveredCells > 0) this.setCellCover(at / 2, 0);
        if (this.hasOverlay) this.clearCellOverlay(r, c);
      }
    }
    this.dirty++;
  }

  /**
   * Permanently cover one logical pixel of text. A cel stamp covers through
   * its draw age and used to erase the whole cell. An overlay picture write
   * has no age limit and used to leave the glyph intact.
   */
  maskPicturePixel(pixel: number, baseRow: number, upTo?: number): void {
    const y = Math.floor(pixel / SCREEN_WIDTH) + baseRow * 8;
    if (y < 0 || y >= OVERLAY_HEIGHT) return;
    const x = pixel % SCREEN_WIDTH;
    const cell = (y >> 3) * TEXT_COLS + (x >> 2);
    if (this.cells[cell * 2] !== 0 && this.written[cell]! <= (upTo ?? this.seq)) {
      if (this.releasedErased && upTo !== undefined) this.releasedErased[cell] = 1;
      this.maskCellPixel(cell, x, y);
    }
  }

  /** Remove older window and title pixels when a visible cel is baked into the picture. */
  dropPicturePixelOverlayUpTo(pixel: number, baseRow: number, stamp: number): void {
    if (!this.hasOverlay && !this.hasTitleFill) return;
    const oIdx = baseRow * 8 * OVERLAY_WIDTH + pixel * 2;
    if (oIdx < 0 || oIdx + 1 >= this.overlay.length) return;
    let changed = false;
    for (let idx = oIdx; idx <= oIdx + 1; idx++) {
      if (this.hasOverlay && this.overlay[idx] !== 0 && this.overlayWritten[idx]! <= stamp) {
        this.overlay[idx] = 0;
        this.overlayWritten[idx] = 0;
        changed = true;
      }
      if (this.hasTitleFill && idx < TITLE_FILL_PIXELS) {
        const fill = this.titleFill[idx]!;
        if (fill !== 0 && (fill & TITLE_PICTURE_BIT) === 0 && fill <= stamp) {
          this.titleFill[idx] = 0;
          changed = true;
        }
      }
    }
    if (changed) this.dirty++;
  }

  /** Drop the two 320x200 window-overlay or title-fill pixels covered by a painted 160x168 picture pixel. */
  dropPicturePixelOverlay(pixel: number, baseRow: number, stamp?: number): void {
    if (!this.hasOverlay && !this.hasTitleFill) return;
    const oIdx = baseRow * 8 * OVERLAY_WIDTH + pixel * 2;
    let changed = false;
    if (this.hasOverlay && oIdx >= 0 && oIdx + 1 < this.overlay.length) {
      if (this.overlay[oIdx] !== 0) {
        this.overlay[oIdx] = 0;
        this.overlayWritten[oIdx] = 0;
        changed = true;
      }
      if (this.overlay[oIdx + 1] !== 0) {
        this.overlay[oIdx + 1] = 0;
        this.overlayWritten[oIdx + 1] = 0;
        changed = true;
      }
    }
    if (this.hasTitleFill && oIdx >= 0 && oIdx + 1 < TITLE_FILL_PIXELS) {
      const y = (oIdx / OVERLAY_WIDTH) | 0;
      const col = (oIdx % OVERLAY_WIDTH) >> 3;
      const cell = (y >> 3) * TEXT_COLS + col;
      const nextVal =
        this.cells[cell * 2] !== 0 ? ((stamp ?? ++this.seq) | TITLE_PICTURE_BIT) >>> 0 : 0;
      if (this.titleFill[oIdx] !== nextVal) {
        this.titleFill[oIdx] = nextVal;
        changed = true;
      }
      if (this.titleFill[oIdx + 1] !== nextVal) {
        this.titleFill[oIdx + 1] = nextVal;
        changed = true;
      }
    }
    if (changed) this.dirty++;
  }

  /**
   * Restore a cel's previous draw rectangle. Text and window pixels written
   * after that draw are replaced inside the rectangle. The text cell and its
   * mask still describe the surviving pixels outside it.
   */
  coverPicture(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    baseRow: number,
    since: number,
  ): void {
    if (this.releasedErased) {
      // Released restores rounded the full draw rectangle to cells before clipping.
      const left = Math.max(0, Math.floor(x0 / CELL_PICTURE_COLS));
      const right = Math.min(TEXT_COLS - 1, Math.floor(x1 / CELL_PICTURE_COLS));
      const top = Math.max(0, baseRow + Math.floor(y0 / 8));
      const bottom = Math.min(TEXT_ROWS - 1, baseRow + Math.floor(y1 / 8));
      for (let row = top; row <= bottom; row++) {
        for (let col = left; col <= right; col++) {
          const cell = row * TEXT_COLS + col;
          if (this.written[cell]! > since) this.releasedErased[cell] = 1;
        }
      }
    }
    const left = Math.max(0, x0);
    const right = Math.min(SCREEN_WIDTH - 1, x1);
    const top = Math.max(0, baseRow * 8 + Math.max(0, y0));
    const bottom = Math.min(OVERLAY_HEIGHT - 1, baseRow * 8 + Math.min(SCREEN_HEIGHT - 1, y1));
    let changed = false;
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const cell = (y >> 3) * TEXT_COLS + (x >> 2);
        const cellStamp = this.written[cell]!;
        const coversText = cellStamp > since && this.cells[cell * 2] !== 0;
        if (coversText) this.maskCellPixel(cell, x, y);
        if (!this.hasOverlay && !this.hasTitleFill) continue;
        const idx = y * OVERLAY_WIDTH + x * 2;
        for (let out = idx; out <= idx + 1; out++) {
          if (this.hasOverlay && this.overlayWritten[out]! > since && this.overlay[out] !== 0) {
            this.overlay[out] = 0;
            this.overlayWritten[out] = 0;
            changed = true;
          }
          if (this.hasTitleFill && out < TITLE_FILL_PIXELS) {
            const raw = this.titleFill[out]!;
            if (
              raw !== 0 &&
              ((coversText && (raw & 0x7fffffff) < cellStamp) ||
                ((raw & TITLE_PICTURE_BIT) === 0 && raw > since))
            ) {
              this.titleFill[out] = 0;
              changed = true;
            }
          }
        }
      }
    }
    if (changed) this.dirty++;
  }

  /** Copy out an inclusive rectangle so a modal window can restore it later. */
  save(top: number, left: number, bottom: number, right: number): SavedRect {
    const t = Math.max(0, top);
    const l = Math.max(0, left);
    const b = Math.min(TEXT_ROWS - 1, bottom);
    const r = Math.min(TEXT_COLS - 1, right);
    if (b < t || r < l) {
      // A verbatim print.at override can place the window fully off-screen:
      // nothing was covered, so the canonical empty rect — in range for the
      // serialized replay contract — restores as a no-op.
      return {
        top: 0,
        left: 1,
        bottom: 0,
        right: 0,
        cells: new Uint8Array(0),
        written: new Uint32Array(0),
      };
    }
    const w = r - l + 1;
    const h = b - t + 1;
    const cells = new Uint8Array(w * h * 2);
    const written = new Uint32Array(w * h);
    const pixelCover = this.coveredCells > 0 ? new Uint32Array(w * h) : undefined;
    const releasedErased = this.releasedErased ? new Uint8Array(w * h) : undefined;
    for (let y = 0; y < h; y++) {
      const src = (t + y) * TEXT_COLS + l;
      cells.set(this.cells.subarray(src * 2, (src + w) * 2), y * w * 2);
      written.set(this.written.subarray(src, src + w), y * w);
      pixelCover?.set(this.pixelCover.subarray(src, src + w), y * w);
      if (this.releasedErased)
        releasedErased?.set(this.releasedErased.subarray(src, src + w), y * w);
    }
    return {
      top: t,
      left: l,
      bottom: b,
      right: r,
      cells,
      written,
      ...(pixelCover?.some((mask) => mask !== 0) ? { pixelCover } : {}),
      ...(releasedErased ? { releasedErased } : {}),
    };
  }

  restore(saved: SavedRect): void {
    const w = saved.right - saved.left + 1;
    // The canonical empty rect: an off-screen window covered nothing.
    if (w <= 0 || saved.bottom < saved.top) return;
    // The restored text keeps its age: what a screen object hid before the window
    // stays hidden after it, and what lay on top stays on top.
    for (let y = 0; y <= saved.bottom - saved.top; y++) {
      const dst = (saved.top + y) * TEXT_COLS + saved.left;
      this.cells.set(saved.cells.subarray(y * w * 2, (y + 1) * w * 2), dst * 2);
      this.written.set(saved.written.subarray(y * w, (y + 1) * w), dst);
      if (saved.releasedErased) {
        this.releasedErased?.set(saved.releasedErased.subarray(y * w, (y + 1) * w), dst);
      } else {
        this.releasedErased?.fill(0, dst, dst + w);
      }
      if (saved.pixelCover || this.coveredCells > 0) {
        for (let x = 0; x < w; x++) this.setCellCover(dst + x, saved.pixelCover?.[y * w + x] ?? 0);
      }
    }
    this.dirty++;
  }

  /** A copy of the text whose open window, over the cells saved in `under`, starts on row `top`. */
  withWindowAt(under: SavedRect, top: number): TextSurface {
    const copy = new TextSurface(this.releasedErased !== undefined);
    copy.restore(this.save(0, 0, TEXT_ROWS - 1, TEXT_COLS - 1));
    copy.restore(under);
    const window = this.save(under.top, under.left, under.bottom, under.right);
    const bottom = Math.min(TEXT_ROWS - 1, top + window.bottom - window.top);
    copy.restore({ ...window, top, bottom });
    return copy;
  }

  /** The row as text; transparent cells read as spaces, glyph codes as '#'. */
  rowText(row: number, overlay?: TextSurface, releasedErasure = false): string {
    const erased = releasedErasure ? this.releasedErased : undefined;
    let s = "";
    for (let col = 0; col < TEXT_COLS; col++) {
      const covered = erased?.[row * TEXT_COLS + col];
      s += cellChar(overlay?.charAt(row, col) || (covered ? 0 : this.charAt(row, col)));
    }
    return s;
  }
}

/**
 * Greedy word wrap for modal windows, verified across all 20 shipped PC, Amiga
 * and IIgs binaries (FormStr wrap block, docs/fidelity.md): explicit newlines
 * start a new line; when a line is full the LAST space on it is consumed —
 * overwritten by the break and excluded from the line's width — and every
 * space that would lead the continuation line is dropped; a line with no space
 * is hard-split at exactly the width.
 */
export function wrapLines(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    let stripContinuationSpaces = false;
    for (let i = 0; i < paragraph.length; i++) {
      if (line.length >= width) {
        const space = line.lastIndexOf(" ");
        if (space >= 0) {
          out.push(line.slice(0, space));
          // The break space is consumed; the tail after it holds no spaces.
          line = line.slice(space + 1);
          stripContinuationSpaces = true;
        } else {
          out.push(line.slice(0, width));
          line = line.slice(width);
          stripContinuationSpaces = false;
        }
      }
      const ch = paragraph[i]!;
      if (stripContinuationSpaces && line.length === 0 && ch === " ") continue;
      line += ch;
    }
    out.push(line);
  }
  return out;
}

/**
 * Window text formatting, verified across all 20 shipped PC, Amiga and IIgs
 * binaries (WindowNoWait verbose check, docs/fidelity.md): a message
 * formatting to more than winBot−1 lines (18 in PC 2.001, 19 in 2.089+ / Amiga
 * / IIgs) is replaced by the verbose notice quoting its first 20 characters,
 * then re-formatted — the window never silently clips.
 */
export function windowLines(text: string, width: number, maxLines = 19): string[] {
  const lines = wrapLines(text, width);
  if (lines.length <= maxLines) return lines;
  return wrapLines(
    `Message too verbose:\n\n"${text.slice(0, 20)}..."\n\nPress ESC to continue.`,
    width,
  );
}

/**
 * The layout a profile's print/show.obj windows open with (docs/fidelity.md
 * "Original window and status-line text"): the wrapped-line budget of its
 * WindowNoWait verbose check (18 on pc-2.001, 19 elsewhere), the display base
 * row the build boots with (the Amiga load image starts the picture at row 0;
 * every other build at row 1), and its pixel-exact frame geometry. A game's
 * `configure.screen` can move the base afterwards; this is the boot layout.
 */
export function printWindowLayout(profile: {
  readonly windowFrameGeometry: WindowFrameGeometry;
  readonly presentation: "pc" | "amiga" | "iigs";
}): { displayBase: number; maxLines: number; geometry: WindowFrameGeometry } {
  return {
    displayBase: profile.presentation === "amiga" ? 0 : 1,
    maxLines: profile.windowFrameGeometry === "pc-2.001" ? 18 : 19,
    geometry: profile.windowFrameGeometry,
  };
}

export interface WindowBox {
  top: number;
  left: number;
  /** Total window size in cells including the one-cell border. */
  rows: number;
  cols: number;
}

/**
 * Place a cell-bordered dialog box (used by engine-owned menus and the save
 * selector).
 */
export function placeWindow(
  lines: readonly string[],
  displayBase: number,
  override?: { row?: number | undefined; col?: number | undefined },
): WindowBox {
  const textWidth = lines.reduce((m, l) => Math.max(m, l.length), 0);
  const cols = Math.min(TEXT_COLS, textWidth + 2);
  const rows = Math.min(TEXT_ROWS, lines.length + 2);
  let top = override?.row ?? displayBase + Math.floor((21 - rows) / 2);
  let left = override?.col ?? Math.floor((TEXT_COLS - cols) / 2);
  if (top + rows > TEXT_ROWS) top = TEXT_ROWS - rows;
  if (left + cols > TEXT_COLS) left = TEXT_COLS - cols;
  if (top < 0) top = 0;
  if (left < 0) left = 0;
  return { top, left, rows, cols };
}

/**
 * Draw a cell-bordered dialog box with the 1.x thin-line glyphs 0x01..0x06
 * (used by engine-owned menus and the save selector).
 */
export function drawWindow(
  surface: TextSurface,
  box: WindowBox,
  lines: readonly string[],
  textAttr: number,
  borderAttr: number,
): void {
  const bottom = box.top + box.rows - 1;
  const right = box.left + box.cols - 1;
  surface.fill(box.top, box.left, bottom, right, 0x20, textAttr);
  for (let c = box.left + 1; c < right; c++) {
    surface.put(box.top, c, GLYPH_H, borderAttr);
    surface.put(bottom, c, GLYPH_H, borderAttr);
  }
  for (let r = box.top + 1; r < bottom; r++) {
    surface.put(r, box.left, GLYPH_V, borderAttr);
    surface.put(r, right, GLYPH_V, borderAttr);
  }
  surface.put(box.top, box.left, GLYPH_TL, borderAttr);
  surface.put(box.top, right, GLYPH_TR, borderAttr);
  surface.put(bottom, box.left, GLYPH_BL, borderAttr);
  surface.put(bottom, right, GLYPH_BR, borderAttr);
  for (let i = 0; i < lines.length && box.top + 1 + i < bottom; i++) {
    surface.write(box.top + 1 + i, box.left + 1, lines[i]!.slice(0, box.cols - 2), textAttr);
  }
}

/**
 * Compute text origin and screen-space (320x200) fill bounds for a print /
 * print.at / show.obj message window (docs/fidelity.md "Original window and
 * status-line text"):
 * - Centered text origin: topRow = ((winBot - 1 - rows) >> 1) + 1 + displayBase
 *   (winBot = 19 in PC 2.001, 20 in PC 2.089+, Amiga and IIgs),
 *   leftCol = (40 - cols) >> 1.
 * - Override text origin (print.at / print.at.v): topRow = displayBase + row,
 *   leftCol = col verbatim, with no clamping.
 * - Fill bounds:
 *   - PC (all 13 builds) & IIgs: [8*leftCol - 10, 8*(leftCol + cols) + 9] x
 *     [8*topRow - 5, 8*(topRow + rows) + 4]
 *   - Amiga (all 6 builds, inclusive RectFill):
 *     [8*leftCol - 10, 8*(leftCol + cols) + 10] x
 *     [8*topRow - 6, 8*(topRow + rows) + 4]
 */
export function placePrintWindow(
  lines: readonly string[],
  displayBase: number,
  geometry: WindowFrameGeometry = "pc",
  override?: { row?: number | undefined; col?: number | undefined },
): WindowOverlay {
  const textRows = lines.length;
  const textCols = lines.reduce((m, l) => Math.max(m, l.length), 0);
  const winBot = geometry === "pc-2.001" ? 19 : 20;
  const textTop = displayBase + (override?.row ?? ((winBot - 1 - textRows) >> 1) + 1);
  const textLeft = override?.col ?? (TEXT_COLS - textCols) >> 1;
  const x0 = 8 * textLeft - 10;
  const x1 = 8 * (textLeft + textCols) + (geometry === "amiga" ? 10 : 9);
  const y0 = 8 * textTop - (geometry === "amiga" ? 6 : 5);
  const y1 = 8 * (textTop + textRows) + 4;
  return {
    geometry,
    textTop,
    textLeft,
    textRows,
    textCols,
    x0,
    y0,
    x1,
    y1,
    seq: 0,
  };
}

/**
 * Return the flat 320x200 indices of any frame pixels of `win` that have been
 * erased from `surface.overlay` since the window opened, or undefined when the
 * entire frame is intact.
 */
export function captureWindowErased(
  surface: TextSurface,
  win: WindowOverlay,
): number[] | undefined {
  const x0 = Math.max(0, win.x0);
  const x1 = Math.min(OVERLAY_WIDTH - 1, win.x1);
  const y0 = Math.max(0, win.y0);
  const y1 = Math.min(OVERLAY_HEIGHT - 1, win.y1);
  if (x1 < x0 || y1 < y0) return undefined;

  const intX0 = win.textLeft * 8;
  const intX1 = (win.textLeft + win.textCols) * 8 - 1;
  const intY0 = win.textTop * 8;
  const intY1 = (win.textTop + win.textRows) * 8 - 1;

  let erased: number[] | undefined;
  for (let y = y0; y <= y1; y++) {
    const inIntY = y >= intY0 && y <= intY1;
    const rowBase = y * OVERLAY_WIDTH;
    for (let x = x0; x <= x1; x++) {
      if (inIntY && x >= intX0 && x <= intX1) continue;
      const idx = rowBase + x;
      if (surface.overlay[idx] === 0) (erased ??= []).push(idx);
    }
  }
  return erased;
}

/**
 * Stamp the outer margin fill (white, EGA 15 -> 16) and border bars (red,
 * EGA 4 -> 5) of `win` onto `surface.overlay` at `win.seq`, leaving the
 * interior text cells to `surface.cells`. When `preserveNewerCells` is true
 * (checkpoint restore), cells written after `win.seq` and any frame pixels
 * recorded in `win.erased` keep priority over the overlay.
 */
export function stampWindowOverlayOnly(
  surface: TextSurface,
  win: WindowOverlay,
  preserveNewerCells = false,
): void {
  const x0 = Math.max(0, win.x0);
  const x1 = Math.min(OVERLAY_WIDTH - 1, win.x1);
  const y0 = Math.max(0, win.y0);
  const y1 = Math.min(OVERLAY_HEIGHT - 1, win.y1);
  if (x1 < x0 || y1 < y0) return;

  const intX0 = win.textLeft * 8;
  const intX1 = (win.textLeft + win.textCols) * 8 - 1;
  const intY0 = win.textTop * 8;
  const intY1 = (win.textTop + win.textRows) * 8 - 1;

  const isPc = win.geometry === "pc" || win.geometry === "pc-2.001";
  const barTopY = win.y0 + (isPc ? 1 : 2);
  const barBotY = win.y1 - (isPc ? 1 : 2);
  const barLeftX0 = win.x0 + 2;
  const barLeftX1 = win.x0 + (isPc ? 3 : 2);
  const barRightX0 = win.x1 - (isPc ? 3 : 2);
  const barRightX1 = win.x1 - 2;
  const barHorizX0 = win.x0 + 2;
  const barHorizX1 = win.x1 - 2;
  const erased = win.erased && win.erased.length > 0 ? new Set(win.erased) : null;

  let wrote = false;
  for (let y = y0; y <= y1; y++) {
    const row = y >> 3;
    const inIntY = y >= intY0 && y <= intY1;
    const rowBase = y * OVERLAY_WIDTH;
    for (let x = x0; x <= x1; x++) {
      if (inIntY && x >= intX0 && x <= intX1) continue;
      const idx = rowBase + x;
      if (erased?.has(idx)) continue;
      if (preserveNewerCells) {
        const cell = row * TEXT_COLS + (x >> 3);
        if (surface.cells[cell * 2] !== 0 && surface.written[cell]! > win.seq) continue;
      }
      const isHorizBar = (y === barTopY || y === barBotY) && x >= barHorizX0 && x <= barHorizX1;
      const isVertBar =
        y >= barTopY &&
        y <= barBotY &&
        ((x >= barLeftX0 && x <= barLeftX1) || (x >= barRightX0 && x <= barRightX1));
      surface.overlay[idx] = isHorizBar || isVertBar ? 5 : 16;
      surface.overlayWritten[idx] = win.seq;
      wrote = true;
    }
  }
  // Gadget fills sit inside the text interior. The label cells draw their
  // own glyphs over the pen, so the fill skips them, and the cell rows that
  // hang below the fill are painted white so no pen shows outside it.
  for (const g of win.gadgets ?? []) {
    const gy0 = Math.max(0, g.y0);
    const gy1 = Math.min(OVERLAY_HEIGHT - 1, Math.max(g.y1, g.label.y1));
    for (let y = gy0; y <= gy1; y++) {
      const rowBase = y * OVERLAY_WIDTH;
      for (let x = Math.max(0, g.x0); x <= Math.min(OVERLAY_WIDTH - 1, g.x1); x++) {
        const inLabel = x >= g.label.x0 && x <= g.label.x1 && y >= g.label.y0 && y <= g.label.y1;
        const inFill = y <= g.y1;
        if (inFill && inLabel) continue;
        if (!inFill && !inLabel) continue;
        const idx = rowBase + x;
        if (erased?.has(idx)) continue;
        surface.overlay[idx] = inFill ? g.pen + 1 : 16;
        surface.overlayWritten[idx] = win.seq;
        wrote = true;
      }
    }
  }
  if (wrote) {
    surface.hasOverlay = true;
    surface.dirty++;
  }
}

/**
 * Draw a message window: write the interior text cells on the 40x25 grid, then
 * stamp the pixel-exact outer fill and border bars into `surface.overlay`.
 */
export function stampWindow(
  surface: TextSurface,
  win: WindowOverlay,
  lines: readonly string[],
  textAttr: number,
): void {
  if (win.textRows > 0 && win.textCols > 0) {
    surface.fill(
      win.textTop,
      win.textLeft,
      win.textTop + win.textRows - 1,
      win.textLeft + win.textCols - 1,
      0x20,
      textAttr,
    );
    const formatted = lines
      .slice(0, win.textRows)
      .map((line) => line.slice(0, win.textCols))
      .join("\n");
    let r = win.textTop;
    let c = win.textLeft;
    const lineBreak = (): void => {
      if (r < TEXT_ROWS - 1) r++;
      c = win.textLeft;
    };
    for (let i = 0; i < formatted.length; i++) {
      const ch = formatted.charCodeAt(i);
      if (ch === 0x0a || ch === 0x0d) {
        lineBreak();
        continue;
      }
      surface.put(r, c, ch, textAttr);
      if (++c > TEXT_COLS - 1) lineBreak();
    }
  } else {
    surface.seq++;
  }
  win.seq = surface.seq;
  stampWindowOverlayOnly(surface, win, false);
}

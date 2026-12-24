/** Source records, their identities and the limits shared by image intake and generation. */

/** Lowercase hex SHA-256 over exact bytes. */
type BlobHash = string;
/** A creative record's stable id. */
type RecordId = string;
/** The {id, incarnation, revision} identity triple every record carries. */
export interface VersionRef {
  readonly id: RecordId;
  readonly incarnation: string;
  readonly revision: number;
}
/** Positive-integer rectangle with half-open pixel edges. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
/** Content-addressed pointer at an immutable stored blob. */
export interface BlobRef {
  readonly hash: BlobHash;
  readonly byteLength: number;
  readonly mime: string;
}
/** Canonical raster: orientation applied once, tightly packed RGBA8. */
export interface RasterRef {
  readonly blob: BlobRef;
  readonly format: "rgba8-srgb-unpremultiplied-v1";
  readonly width: number;
  readonly height: number;
}

export const CREATIVE_SOURCE_FORMAT = "agi.creative-source";
export const RASTER_FORMAT = "rgba8-srgb-unpremultiplied-v1";

/** One source: exact original bytes plus the canonical raster. */
export interface CreativeSource {
  readonly format: typeof CREATIVE_SOURCE_FORMAT;
  readonly version: 1;
  readonly identity: VersionRef;
  /** Upload/provider output bytes, immutable. */
  readonly encoded: BlobRef;
  readonly availability: "original";
  /** Orientation applied once; the stable recipe input. */
  readonly normalized: RasterRef;
  readonly origin: {
    readonly kind: "import" | "generated";
    readonly title: string;
  };
}

/** One source's placement on the reference board. */
export interface CreativeBoardEntry {
  readonly identity: VersionRef;
  readonly source: VersionRef;
  readonly derivative?: VersionRef | undefined;
  readonly roles: readonly ("style" | "composition" | "character-identity" | "exact-source")[];
  readonly approval: "unapproved" | "approved";
  readonly notes: string;
}

/** Declared policy bounds. Defaults to measure, not a browser quota promise. */
export const CREATIVE_LIMITS = Object.freeze({
  /** One encoded original file. */
  maxFileBytes: 8 * 1024 * 1024,
  /** Decoded pixels per canonical raster. */
  maxDecodedPixels: 16 * 1024 * 1024,
  /** Longest decoded raster side. */
  maxDecodedSide: 8192,
} as const);

/** Refusal of image data outside these limits. */
export class CreativeCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreativeCatalogError";
  }
}

export function versionRefKey(ref: VersionRef): string {
  return `${ref.id} ${ref.incarnation} ${ref.revision}`;
}

export function sameVersionRef(a: VersionRef, b: VersionRef): boolean {
  return a.id === b.id && a.incarnation === b.incarnation && a.revision === b.revision;
}

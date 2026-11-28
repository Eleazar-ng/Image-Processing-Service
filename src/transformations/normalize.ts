import { createHash } from 'node:crypto';
import {
  type ImageFormat,
  formatForMimeType,
} from '../images/image-formats.js';
import { invalidTransformation, type TransformationProblem } from './errors.js';
import { PIPELINE_VERSION } from './pipeline-version.js';
import type { Operation, TransformRequest } from './transformations.schemas.js';

type Gravity =
  | 'center'
  | 'north'
  | 'northeast'
  | 'east'
  | 'southeast'
  | 'south'
  | 'southwest'
  | 'west'
  | 'northwest';

export type ResizeFit = 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
export type ResizePosition = Gravity | 'entropy' | 'attention';

export interface NormalizedCrop {
  type: 'crop';
  left: number;
  top: number;
  width: number;
  height: number;
}
/** Clockwise degrees, always greater than 0 and less than 360. */
export interface NormalizedRotate {
  type: 'rotate';
  degrees: number;
}
export interface NormalizedFlip {
  type: 'flip';
}
export interface NormalizedMirror {
  type: 'mirror';
}
export interface NormalizedResize {
  type: 'resize';
  width: number | null;
  height: number | null;
  fit: ResizeFit;
  position: ResizePosition;
  withoutEnlargement: boolean;
}
export interface NormalizedGrayscale {
  type: 'grayscale';
}
export interface NormalizedSepia {
  type: 'sepia';
}
export interface NormalizedBlur {
  type: 'blur';
  sigma: number;
}
export interface NormalizedSharpen {
  type: 'sharpen';
  sigma: number;
}
export interface NormalizedWatermark {
  type: 'watermark';
  text: string;
  position: Gravity;
  size: number;
  opacity: number;
  color: string;
}

export type NormalizedOperation =
  | NormalizedCrop
  | NormalizedRotate
  | NormalizedFlip
  | NormalizedMirror
  | NormalizedResize
  | NormalizedGrayscale
  | NormalizedSepia
  | NormalizedBlur
  | NormalizedSharpen
  | NormalizedWatermark;

export interface NormalizedOutput {
  format: ImageFormat;
  quality: number | null;
  compressionLevel: number | null;
}

/** The one canonical form of a request: defaults filled, order fixed. */
export interface NormalizedTransformation {
  operations: NormalizedOperation[];
  output: NormalizedOutput;
  background: string | null;
}

/**
 * The order operations always run in, whatever order they were requested in
 * (D-087): geometry first, then color, then the watermark.
 */
export const CANONICAL_ORDER = [
  'crop',
  'rotate',
  'flip',
  'mirror',
  'resize',
  'grayscale',
  'sepia',
  'blur',
  'sharpen',
  'watermark',
] as const satisfies readonly NormalizedOperation['type'][];

const DEFAULT_QUALITY: Partial<Record<ImageFormat, number>> = {
  jpeg: 80,
  webp: 80,
  avif: 50,
  tiff: 80,
};
const DEFAULT_PNG_COMPRESSION = 6;
const DEFAULT_BLUR_SIGMA = 2;
const DEFAULT_SHARPEN_SIGMA = 1;

type AddProblem = (message: string, operation?: string) => void;

function normalizeResize(
  operation: Extract<Operation, { type: 'resize' }>,
  add: AddProblem,
): NormalizedResize {
  const width = operation.width ?? null;
  const height = operation.height ?? null;
  const fit = operation.fit ?? 'inside';
  const needsBoth = fit === 'cover' || fit === 'contain' || fit === 'fill';

  if (width === null && height === null) {
    add('Give a width, a height, or both.', 'resize');
  }
  if (needsBoth && (width === null || height === null)) {
    add(`The "${fit}" fit needs both width and height.`, 'resize');
  }
  // A setting that does not apply to the chosen fit is rejected only when it
  // differs from its default. Spelling out a default means the same request,
  // so it is accepted and shares one variant with the short form (D-088).
  if (operation.withoutEnlargement === true && needsBoth) {
    add(
      'withoutEnlargement only applies to the "inside" and "outside" fits.',
      'resize',
    );
  }
  if (
    operation.position !== undefined &&
    operation.position !== 'center' &&
    fit !== 'cover' &&
    fit !== 'contain'
  ) {
    add('position only applies to the "cover" and "contain" fits.', 'resize');
  }
  if (
    (operation.position === 'entropy' || operation.position === 'attention') &&
    fit !== 'cover'
  ) {
    add(
      'The "entropy" and "attention" positions only work with the "cover" fit.',
      'resize',
    );
  }

  return {
    type: 'resize',
    width,
    height,
    fit,
    position: operation.position ?? 'center',
    withoutEnlargement: operation.withoutEnlargement ?? false,
  };
}

function normalizeOperation(
  operation: Operation,
  add: AddProblem,
): NormalizedOperation | null {
  switch (operation.type) {
    case 'crop':
      return {
        type: 'crop',
        left: operation.left,
        top: operation.top,
        width: operation.width,
        height: operation.height,
      };
    case 'rotate': {
      const degrees =
        Math.round((((operation.degrees % 360) + 360) % 360) * 1000) / 1000;
      // A full turn changes nothing, so it is not part of the transformation.
      return degrees === 0 || degrees === 360 ? null : { type: 'rotate', degrees };
    }
    case 'flip':
      return { type: 'flip' };
    case 'mirror':
      return { type: 'mirror' };
    case 'resize':
      return normalizeResize(operation, add);
    case 'grayscale':
      return { type: 'grayscale' };
    case 'sepia':
      return { type: 'sepia' };
    case 'blur':
      return { type: 'blur', sigma: operation.sigma ?? DEFAULT_BLUR_SIGMA };
    case 'sharpen':
      return { type: 'sharpen', sigma: operation.sigma ?? DEFAULT_SHARPEN_SIGMA };
    case 'watermark':
      return {
        type: 'watermark',
        text: operation.text,
        position: operation.position ?? 'southeast',
        size: operation.size ?? 5,
        opacity: operation.opacity ?? 0.5,
        color: (operation.color ?? '#ffffff').toLowerCase(),
      };
  }
}

/**
 * Turns a validated request into its canonical form, applying defaults and
 * rejecting combinations that make no sense. The original's format is kept
 * unless the request names another. Throws 400 INVALID_TRANSFORMATION.
 */
export function normalizeTransformation(
  request: TransformRequest,
  sourceMimeType: string,
): NormalizedTransformation {
  const problems: TransformationProblem[] = [];
  const add: AddProblem = (message, operation) =>
    problems.push(operation ? { operation, message } : { message });

  const byType = new Map<NormalizedOperation['type'], NormalizedOperation>();
  for (const operation of request.operations ?? []) {
    const normalized = normalizeOperation(operation, add);
    if (normalized) {
      byType.set(normalized.type, normalized);
    }
  }

  if (byType.has('grayscale') && byType.has('sepia')) {
    add('grayscale and sepia cannot be combined: sepia already removes color.');
  }

  const sourceFormat = formatForMimeType(sourceMimeType);
  if (!sourceFormat && request.output?.format === undefined) {
    add('The original image format is not supported for transformation.');
  }
  const format: ImageFormat = request.output?.format ?? sourceFormat ?? 'jpeg';

  const supportsQuality = format in DEFAULT_QUALITY;
  if (request.output?.quality !== undefined && !supportsQuality) {
    add(`quality does not apply to ${format} output.`, 'output');
  }
  if (request.output?.compressionLevel !== undefined && format !== 'png') {
    add('compressionLevel only applies to png output.', 'output');
  }

  const hasOutputSetting =
    request.output?.format !== undefined ||
    request.output?.quality !== undefined ||
    request.output?.compressionLevel !== undefined;
  if (byType.size === 0 && !hasOutputSetting) {
    add('Nothing to do: give at least one operation or an output setting.');
  }

  if (problems.length > 0) {
    throw invalidTransformation(problems);
  }

  return {
    operations: CANONICAL_ORDER.flatMap((type) => byType.get(type) ?? []),
    output: {
      format,
      quality: supportsQuality
        ? (request.output?.quality ?? DEFAULT_QUALITY[format] ?? null)
        : null,
      compressionLevel:
        format === 'png'
          ? (request.output?.compressionLevel ?? DEFAULT_PNG_COMPRESSION)
          : null,
    },
    background: request.background?.toLowerCase() ?? null,
  };
}

/** JSON with sorted keys, so equal values always serialize identically. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}

/**
 * Identifies a variant: the image, the canonical transformation, and the
 * pipeline version. Requests that mean the same thing share one key (D-090).
 */
export function computeCacheKey(
  imageId: string,
  transformation: NormalizedTransformation,
): string {
  return createHash('sha256')
    .update(stableStringify({ v: PIPELINE_VERSION, imageId, transformation }))
    .digest('hex');
}

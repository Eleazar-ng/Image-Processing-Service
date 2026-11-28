import { cropOutOfBounds, outputTooLarge } from './errors.js';
import type {
  NormalizedOperation,
  NormalizedResize,
  NormalizedTransformation,
  NormalizedWatermark,
  ResizePosition,
} from './normalize.js';
import { MAX_DIMENSION, MAX_OUTPUT_PIXELS } from './transformations.schemas.js';

export interface Size {
  width: number;
  height: number;
}

export interface PlannedResize extends Size {
  fit: 'cover' | 'contain' | 'fill';
  position: ResizePosition;
}

/** Everything the engine needs, with the result size already worked out. */
export interface TransformPlan {
  crop: { left: number; top: number; width: number; height: number } | null;
  flip: boolean;
  mirror: boolean;
  /** The angle to hand to Sharp (see planRotation). Null when not rotating. */
  sharpRotation: number | null;
  resize: PlannedResize | null;
  grayscale: boolean;
  sepia: boolean;
  blur: number | null;
  sharpen: number | null;
  watermark: NormalizedWatermark | null;
  finalWidth: number;
  finalHeight: number;
}

/** The bounding box of a rotated image (clockwise degrees, 0 to 360). */
export function rotatedSize(size: Size, degrees: number): Size {
  const angle = degrees % 360;
  if (angle === 90 || angle === 270) {
    return { width: size.height, height: size.width };
  }
  if (angle === 0 || angle === 180) {
    return { ...size };
  }
  const radians = (angle * Math.PI) / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  return {
    width: Math.ceil(size.width * cos + size.height * sin),
    height: Math.ceil(size.width * sin + size.height * cos),
  };
}

/**
 * Sharp always flips before it rotates, but a request means "rotate, then
 * flip". Reflecting reverses the direction of a rotation, so rotating by A
 * and then reflecting once equals reflecting and then rotating by -A. With
 * both flips (a half turn) the rotation commutes, so the angle is unchanged.
 */
export function planRotation(
  degrees: number,
  flip: boolean,
  mirror: boolean,
): number {
  return flip !== mirror ? 360 - degrees : degrees;
}

/**
 * Works out the exact target size. "inside" and "outside" are resolved to
 * explicit dimensions here, so the plan and Sharp's output always agree.
 */
export function planResize(
  source: Size,
  resize: NormalizedResize,
): PlannedResize {
  const { width, height, fit, position, withoutEnlargement } = resize;

  if (fit === 'cover' || fit === 'contain' || fit === 'fill') {
    if (width === null || height === null) {
      throw new Error(`The "${fit}" fit needs both dimensions.`);
    }
    return { width, height, fit, position };
  }

  const ratios: number[] = [];
  if (width !== null) {
    ratios.push(width / source.width);
  }
  if (height !== null) {
    ratios.push(height / source.height);
  }
  let scale = fit === 'inside' ? Math.min(...ratios) : Math.max(...ratios);
  if (withoutEnlargement) {
    scale = Math.min(scale, 1);
  }

  return {
    width: Math.max(1, Math.round(source.width * scale)),
    height: Math.max(1, Math.round(source.height * scale)),
    fit: 'fill',
    position,
  };
}

/**
 * Plans a transformation against the original's displayed size. Throws 422
 * CROP_OUT_OF_BOUNDS when the crop does not fit, and 422 OUTPUT_TOO_LARGE when
 * the result would exceed the limits, before any pixels are touched.
 */
export function planTransformation(
  source: Size,
  transformation: NormalizedTransformation,
): TransformPlan {
  const find = <T extends NormalizedOperation['type']>(type: T) =>
    transformation.operations.find(
      (operation): operation is Extract<NormalizedOperation, { type: T }> =>
        operation.type === type,
    );

  let size: Size = { ...source };

  const crop = find('crop');
  if (crop) {
    if (
      crop.left + crop.width > size.width ||
      crop.top + crop.height > size.height
    ) {
      throw cropOutOfBounds(
        `The crop region (left ${String(crop.left)}, top ${String(crop.top)}, ` +
          `${String(crop.width)} x ${String(crop.height)}) does not fit inside ` +
          `the ${String(size.width)} x ${String(size.height)} image.`,
      );
    }
    size = { width: crop.width, height: crop.height };
  }

  const flip = find('flip') !== undefined;
  const mirror = find('mirror') !== undefined;

  const rotate = find('rotate');
  let sharpRotation: number | null = null;
  if (rotate) {
    size = rotatedSize(size, rotate.degrees);
    sharpRotation = planRotation(rotate.degrees, flip, mirror);
  }

  const resizeOperation = find('resize');
  const resize = resizeOperation ? planResize(size, resizeOperation) : null;
  if (resize) {
    size = { width: resize.width, height: resize.height };
  }

  if (
    size.width > MAX_DIMENSION ||
    size.height > MAX_DIMENSION ||
    size.width * size.height > MAX_OUTPUT_PIXELS
  ) {
    throw outputTooLarge(size.width, size.height);
  }

  return {
    crop: crop
      ? {
          left: crop.left,
          top: crop.top,
          width: crop.width,
          height: crop.height,
        }
      : null,
    flip,
    mirror,
    sharpRotation,
    resize,
    grayscale: find('grayscale') !== undefined,
    sepia: find('sepia') !== undefined,
    blur: find('blur')?.sigma ?? null,
    sharpen: find('sharpen')?.sigma ?? null,
    watermark: find('watermark') ?? null,
    finalWidth: size.width,
    finalHeight: size.height,
  };
}

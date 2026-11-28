import sharp, { type Sharp } from 'sharp';
import { FORMATS, type ImageFormat } from '../images/image-formats.js';
import { MAX_INPUT_PIXELS } from '../images/upload.constants.js';
import type {
  NormalizedTransformation,
  NormalizedWatermark,
} from './normalize.js';
import type { TransformPlan } from './plan.js';

export interface TransformResult {
  data: Buffer;
  format: ImageFormat;
  mimeType: string;
  extension: string;
  width: number;
  height: number;
  sizeBytes: number;
}

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

const SEPIA_MATRIX: [
  [number, number, number],
  [number, number, number],
  [number, number, number],
] = [
  [0.3588, 0.7044, 0.1368],
  [0.299, 0.587, 0.114],
  [0.2392, 0.4696, 0.0912],
];

// ------------------------------------------------------------ watermark

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export interface WatermarkOverlay {
  svg: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * A small SVG holding just the text, plus where to composite it. Only the
 * text box is rendered (not a full-size layer), so memory use stays small.
 * Returns null when the image is too small to hold a watermark.
 */
export function watermarkOverlay(
  watermark: NormalizedWatermark,
  imageWidth: number,
  imageHeight: number,
): WatermarkOverlay | null {
  const fontSize = Math.max(8, Math.round((imageWidth * watermark.size) / 100));
  const margin = Math.max(
    2,
    Math.round(Math.min(imageWidth, imageHeight) * 0.02),
  );
  const padding = Math.ceil(fontSize * 0.25);

  // A generous estimate of the text width: wide glyphs for non-ASCII text.
  const estimated = Array.from(watermark.text).reduce(
    (sum, char) =>
      sum + fontSize * ((char.codePointAt(0) ?? 0) < 128 ? 0.7 : 1.05),
    0,
  );
  const width = Math.min(
    imageWidth - 2 * margin,
    Math.ceil(estimated) + 2 * padding,
  );
  const height = Math.min(imageHeight - 2 * margin, Math.ceil(fontSize * 1.5));
  if (width < 1 || height < 1) {
    return null;
  }

  const { position } = watermark;
  const horizontal = position.includes('west')
    ? 'start'
    : position.includes('east')
      ? 'end'
      : 'middle';
  const vertical = position.startsWith('north')
    ? 'top'
    : position.startsWith('south')
      ? 'bottom'
      : 'middle';

  const left =
    horizontal === 'start'
      ? margin
      : horizontal === 'end'
        ? imageWidth - margin - width
        : Math.round((imageWidth - width) / 2);
  const top =
    vertical === 'top'
      ? margin
      : vertical === 'bottom'
        ? imageHeight - margin - height
        : Math.round((imageHeight - height) / 2);

  const x =
    horizontal === 'start'
      ? padding
      : horizontal === 'end'
        ? width - padding
        : width / 2;
  const y = Math.round(height / 2 + fontSize * 0.35);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}">` +
    `<text x="${String(x)}" y="${String(y)}" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" ` +
    `font-size="${String(fontSize)}" fill="${watermark.color}" fill-opacity="${String(watermark.opacity)}" ` +
    `text-anchor="${horizontal}">${escapeXml(watermark.text)}</text></svg>`;

  return { svg, left, top, width, height };
}

// ------------------------------------------------------------- pipeline

function applyGeometry(
  pipeline: Sharp,
  plan: TransformPlan,
  fill: NormalizedTransformation['background'] | typeof TRANSPARENT,
): Sharp {
  let result = pipeline;
  const background = fill ?? TRANSPARENT;

  // Order matters to Sharp: extract before rotate, and flips happen before the
  // rotation whatever the call order (the planner adjusts the angle for that).
  if (plan.crop) {
    result = result.extract(plan.crop);
  }
  if (plan.flip) {
    result = result.flip();
  }
  if (plan.mirror) {
    result = result.flop();
  }
  if (plan.sharpRotation !== null) {
    result = result.rotate(plan.sharpRotation, { background });
  }
  if (plan.resize) {
    result = result.resize({
      width: plan.resize.width,
      height: plan.resize.height,
      fit: plan.resize.fit,
      position: plan.resize.position,
      background,
    });
  }
  return result;
}

function applyColor(pipeline: Sharp, plan: TransformPlan): Sharp {
  let result = pipeline;
  if (plan.grayscale) {
    result = result.grayscale();
  }
  if (plan.sepia) {
    result = result.recomb(SEPIA_MATRIX);
  }
  if (plan.blur !== null) {
    result = result.blur(plan.blur);
  }
  if (plan.sharpen !== null) {
    result = result.sharpen({ sigma: plan.sharpen });
  }
  return result;
}

function encode(
  pipeline: Sharp,
  transformation: NormalizedTransformation,
): Sharp {
  const { format, quality, compressionLevel } = transformation.output;

  switch (format) {
    case 'jpeg':
      // JPEG has no transparency: fill it.
      return pipeline
        .flatten({ background: transformation.background ?? '#ffffff' })
        .jpeg({ quality: quality ?? 80 });
    case 'png':
      return pipeline.png({ compressionLevel: compressionLevel ?? 6 });
    case 'webp':
      return pipeline.webp({ quality: quality ?? 80 });
    case 'avif':
      return pipeline.avif({ quality: quality ?? 50 });
    case 'gif':
      return pipeline.gif();
    case 'tiff':
      return pipeline.tiff({ quality: quality ?? 80 });
  }
}

/**
 * Applies a planned transformation in one pass: auto-orient, crop, flips,
 * rotation, resize, color filters, watermark, then encode. Metadata is not
 * carried over, so derived images carry no EXIF or GPS data (D-029).
 */
export async function runTransformation(
  source: Buffer,
  transformation: NormalizedTransformation,
  plan: TransformPlan,
): Promise<TransformResult> {
  let pipeline = sharp(source, {
    limitInputPixels: MAX_INPUT_PIXELS,
    failOn: 'error',
  }).autoOrient();
  pipeline = applyGeometry(pipeline, plan, transformation.background);
  pipeline = applyColor(pipeline, plan);

  if (plan.watermark) {
    let width = plan.finalWidth;
    let height = plan.finalHeight;

    // Sharp may apply color filters after compositing. To keep the watermark's
    // own color, finish the filters first and composite onto the raw result.
    const hasColorStep =
      plan.grayscale ||
      plan.sepia ||
      plan.blur !== null ||
      plan.sharpen !== null;
    if (hasColorStep) {
      const staged = await pipeline.raw().toBuffer({ resolveWithObject: true });
      width = staged.info.width;
      height = staged.info.height;
      pipeline = sharp(staged.data, {
        raw: {
          width: staged.info.width,
          height: staged.info.height,
          channels: staged.info.channels,
        },
      });
    }

    const overlay = watermarkOverlay(plan.watermark, width, height);
    if (overlay) {
      pipeline = pipeline.composite([
        {
          input: Buffer.from(overlay.svg),
          left: overlay.left,
          top: overlay.top,
        },
      ]);
    }
  }

  const { data, info } = await encode(pipeline, transformation).toBuffer({
    resolveWithObject: true,
  });
  const { format } = transformation.output;

  return {
    data,
    format,
    mimeType: FORMATS[format].mimeType,
    extension: FORMATS[format].extension,
    width: info.width,
    height: info.height,
    sizeBytes: info.size,
  };
}

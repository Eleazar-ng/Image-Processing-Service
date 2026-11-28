import { z } from 'zod';
import { IMAGE_FORMATS } from '../images/image-formats.js';

export const MAX_OPERATIONS = 12;
export const MAX_DIMENSION = 8000;
export const MAX_OUTPUT_PIXELS = 50_000_000;
export const MAX_WATERMARK_TEXT = 100;

export const GRAVITIES = [
  'center',
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
] as const;

export const RESIZE_POSITIONS = [...GRAVITIES, 'entropy', 'attention'] as const;
export const RESIZE_FITS = [
  'cover',
  'contain',
  'fill',
  'inside',
  'outside',
] as const;

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a #rrggbb color.');
const dimension = z.number().int().min(1).max(MAX_DIMENSION);
const region = z.number().int().min(0).max(100_000);

const hasNoControlCharacters = (text: string) =>
  Array.from(text).every((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code > 0x1f && code !== 0x7f;
  });

const crop = z.strictObject({
  type: z.literal('crop'),
  left: region,
  top: region,
  width: z.number().int().min(1).max(100_000),
  height: z.number().int().min(1).max(100_000),
});

const rotate = z.strictObject({
  type: z.literal('rotate'),
  /** Clockwise. Multiples of 90 are lossless; other angles fill with `background`. */
  degrees: z.number().min(-360).max(360),
});

const flip = z.strictObject({ type: z.literal('flip') });
const mirror = z.strictObject({ type: z.literal('mirror') });

const resize = z.strictObject({
  type: z.literal('resize'),
  width: dimension.optional(),
  height: dimension.optional(),
  fit: z.enum(RESIZE_FITS).optional(),
  position: z.enum(RESIZE_POSITIONS).optional(),
  withoutEnlargement: z.boolean().optional(),
});

const grayscale = z.strictObject({ type: z.literal('grayscale') });
const sepia = z.strictObject({ type: z.literal('sepia') });

const blur = z.strictObject({
  type: z.literal('blur'),
  sigma: z.number().min(0.3).max(50).optional(),
});

const sharpen = z.strictObject({
  type: z.literal('sharpen'),
  sigma: z.number().min(0.3).max(10).optional(),
});

const watermark = z.strictObject({
  type: z.literal('watermark'),
  text: z
    .string()
    .trim()
    .min(1)
    .max(MAX_WATERMARK_TEXT)
    .refine(hasNoControlCharacters, 'Text cannot contain control characters.'),
  position: z.enum(GRAVITIES).optional(),
  /** Font size as a percentage of the image width. */
  size: z.number().int().min(1).max(50).optional(),
  opacity: z.number().min(0.05).max(1).optional(),
  color: color.optional(),
});

export const operationSchema = z.discriminatedUnion('type', [
  crop,
  rotate,
  flip,
  mirror,
  resize,
  grayscale,
  sepia,
  blur,
  sharpen,
  watermark,
]);

export const outputSchema = z.strictObject({
  format: z.enum(IMAGE_FORMATS).optional(),
  /** JPEG, WebP, AVIF, and TIFF. */
  quality: z.number().int().min(1).max(100).optional(),
  /** PNG only. */
  compressionLevel: z.number().int().min(0).max(9).optional(),
});

export const transformRequestSchema = z.strictObject({
  operations: z
    .array(operationSchema)
    .max(MAX_OPERATIONS)
    .refine(
      (operations) =>
        new Set(operations.map((operation) => operation.type)).size ===
        operations.length,
      'Each operation can appear at most once.',
    )
    .optional(),
  output: outputSchema.optional(),
  /** Fills transparency when it has to go (JPEG output) and the corners of angled rotations. */
  background: color.optional(),
});

export const variantIdParamSchema = z.object({
  variantId: z.string().min(1).max(64),
});

export type Operation = z.infer<typeof operationSchema>;
export type TransformRequest = z.infer<typeof transformRequestSchema>;
export type VariantIdParam = z.infer<typeof variantIdParamSchema>;

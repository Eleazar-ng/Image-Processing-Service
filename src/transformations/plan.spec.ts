import { UnprocessableEntityException } from '@nestjs/common';
import { type NormalizedResize, normalizeTransformation } from './normalize.js';
import {
  planResize,
  planRotation,
  planTransformation,
  rotatedSize,
} from './plan.js';
import { transformRequestSchema } from './transformations.schemas.js';

const plan = (source: { width: number; height: number }, body: unknown) =>
  planTransformation(
    source,
    normalizeTransformation(transformRequestSchema.parse(body), 'image/png'),
  );

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return (
      (error as UnprocessableEntityException).getResponse() as {
        errorCode: string;
      }
    ).errorCode;
  }
  return undefined;
};

const resizeOp = (partial: Partial<NormalizedResize>): NormalizedResize => ({
  type: 'resize',
  width: null,
  height: null,
  fit: 'inside',
  position: 'center',
  withoutEnlargement: false,
  ...partial,
});

describe('rotatedSize', () => {
  const size = { width: 8, height: 6 };

  it('swaps for quarter turns and keeps for half turns', () => {
    expect(rotatedSize(size, 90)).toEqual({ width: 6, height: 8 });
    expect(rotatedSize(size, 270)).toEqual({ width: 6, height: 8 });
    expect(rotatedSize(size, 180)).toEqual(size);
  });

  it('uses the bounding box for other angles', () => {
    // (8 + 6) * cos 45 = 9.9 -> 10
    expect(rotatedSize(size, 45)).toEqual({ width: 10, height: 10 });
  });
});

describe('planRotation', () => {
  it('keeps the angle with no flip or with both flips', () => {
    expect(planRotation(90, false, false)).toBe(90);
    expect(planRotation(90, true, true)).toBe(90);
  });

  it('reverses the angle for exactly one flip', () => {
    expect(planRotation(90, true, false)).toBe(270);
    expect(planRotation(90, false, true)).toBe(270);
    expect(planRotation(30, true, false)).toBe(330);
  });
});

describe('planResize', () => {
  const source = { width: 800, height: 600 };

  it.each([
    [
      'inside, width only',
      resizeOp({ width: 400 }),
      { width: 400, height: 300 },
    ],
    [
      'inside, height only',
      resizeOp({ height: 300 }),
      { width: 400, height: 300 },
    ],
    [
      'inside, both (width limits)',
      resizeOp({ width: 400, height: 400 }),
      { width: 400, height: 300 },
    ],
    [
      'inside, both (height limits)',
      resizeOp({ width: 1000, height: 300 }),
      { width: 400, height: 300 },
    ],
    [
      'outside, both',
      resizeOp({ width: 400, height: 400, fit: 'outside' }),
      { width: 533, height: 400 },
    ],
    [
      'outside, width only',
      resizeOp({ width: 400, fit: 'outside' }),
      { width: 400, height: 300 },
    ],
    [
      'inside enlarges by default',
      resizeOp({ width: 1600 }),
      { width: 1600, height: 1200 },
    ],
    [
      'inside, no enlargement',
      resizeOp({ width: 1600, withoutEnlargement: true }),
      { width: 800, height: 600 },
    ],
    [
      'outside, no enlargement',
      resizeOp({
        width: 2000,
        height: 2000,
        fit: 'outside',
        withoutEnlargement: true,
      }),
      { width: 800, height: 600 },
    ],
    [
      'tiny result stays at least 1px',
      resizeOp({ width: 1 }),
      { width: 1, height: 1 },
    ],
  ])('%s', (_label, resize, expected) => {
    expect(planResize(source, resize)).toMatchObject({
      ...expected,
      fit: 'fill',
    });
  });

  it.each(['cover', 'contain', 'fill'] as const)(
    '%s uses the exact box',
    (fit) => {
      expect(
        planResize(
          source,
          resizeOp({ width: 300, height: 200, fit, position: 'north' }),
        ),
      ).toEqual({
        width: 300,
        height: 200,
        fit,
        position: 'north',
      });
    },
  );
});

describe('planTransformation', () => {
  const source = { width: 800, height: 600 };

  it('returns the source size when nothing changes it', () => {
    const result = plan(source, { operations: [{ type: 'grayscale' }] });

    expect(result).toMatchObject({
      finalWidth: 800,
      finalHeight: 600,
      grayscale: true,
      crop: null,
      resize: null,
      sharpRotation: null,
    });
  });

  it('applies crop, then rotation, then resize to work out the size', () => {
    const result = plan(source, {
      operations: [
        { type: 'resize', width: 100 },
        { type: 'rotate', degrees: 90 },
        { type: 'crop', left: 0, top: 0, width: 400, height: 200 },
      ],
    });

    // crop 400x200 -> rotate 90 -> 200x400 -> resize width 100 -> 100x200
    expect(result).toMatchObject({ finalWidth: 100, finalHeight: 200 });
  });

  it('adjusts the Sharp angle for a single flip', () => {
    expect(
      plan(source, {
        operations: [{ type: 'rotate', degrees: 90 }, { type: 'flip' }],
      }).sharpRotation,
    ).toBe(270);
    expect(
      plan(source, {
        operations: [
          { type: 'rotate', degrees: 90 },
          { type: 'flip' },
          { type: 'mirror' },
        ],
      }).sharpRotation,
    ).toBe(90);
    expect(
      plan(source, { operations: [{ type: 'rotate', degrees: 90 }] })
        .sharpRotation,
    ).toBe(90);
  });

  it('carries the filters and watermark', () => {
    const result = plan(source, {
      operations: [
        { type: 'blur', sigma: 3 },
        { type: 'sharpen' },
        { type: 'sepia' },
        { type: 'watermark', text: 'hi' },
      ],
    });

    expect(result).toMatchObject({
      blur: 3,
      sharpen: 1,
      sepia: true,
      grayscale: false,
    });
    expect(result.watermark).toMatchObject({ text: 'hi' });
  });

  describe('crop bounds', () => {
    it('accepts a region touching the edges', () => {
      expect(() =>
        plan(source, {
          operations: [
            { type: 'crop', left: 700, top: 500, width: 100, height: 100 },
          ],
        }),
      ).not.toThrow();
    });

    it.each([
      ['past the right edge', { left: 701, top: 0, width: 100, height: 10 }],
      ['past the bottom edge', { left: 0, top: 501, width: 10, height: 100 }],
      ['larger than the image', { left: 0, top: 0, width: 801, height: 10 }],
    ])('rejects a region %s with CROP_OUT_OF_BOUNDS', (_label, region) => {
      expect(
        code(() => plan(source, { operations: [{ type: 'crop', ...region }] })),
      ).toBe('CROP_OUT_OF_BOUNDS');
    });
  });

  describe('output limits', () => {
    it('rejects a result over the pixel limit even though each side is allowed', () => {
      expect(
        code(() =>
          plan(
            { width: 100, height: 100 },
            {
              operations: [
                { type: 'resize', width: 8000, height: 8000, fit: 'fill' },
              ],
            },
          ),
        ),
      ).toBe('OUTPUT_TOO_LARGE');
    });

    it('rejects more than 50 megapixels', () => {
      // 7500 x 7000 = 52.5 MP, each side within 8000
      expect(
        code(() =>
          plan(
            { width: 100, height: 100 },
            {
              operations: [
                { type: 'resize', width: 7500, height: 7000, fit: 'fill' },
              ],
            },
          ),
        ),
      ).toBe('OUTPUT_TOO_LARGE');
    });

    it('accepts the largest allowed result', () => {
      // 7000 x 7000 = 49 MP
      expect(() =>
        plan(
          { width: 100, height: 100 },
          {
            operations: [
              { type: 'resize', width: 7000, height: 7000, fit: 'fill' },
            ],
          },
        ),
      ).not.toThrow();
    });

    it('catches an angled rotation that grows past the limit', () => {
      expect(
        code(() =>
          plan(
            { width: 7000, height: 7000 },
            { operations: [{ type: 'rotate', degrees: 45 }] },
          ),
        ),
      ).toBe('OUTPUT_TOO_LARGE');
    });

    it('checks the size after the whole chain, not before', () => {
      expect(() =>
        plan(
          { width: 7000, height: 7000 },
          {
            operations: [
              { type: 'rotate', degrees: 45 },
              { type: 'resize', width: 1000 },
            ],
          },
        ),
      ).not.toThrow();
    });
  });
});

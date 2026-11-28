import sharp from 'sharp';
import { runTransformation, watermarkOverlay } from './engine.js';
import {
  type NormalizedWatermark,
  normalizeTransformation,
} from './normalize.js';
import { planTransformation } from './plan.js';
import { transformRequestSchema } from './transformations.schemas.js';

type Pixel = number[];
const RED: Pixel = [255, 0, 0];
const GREEN: Pixel = [0, 255, 0];
const BLUE: Pixel = [0, 0, 255];
const YELLOW: Pixel = [255, 255, 0];

/** 8 x 6: red top-left, green top-right, blue bottom-left, yellow bottom-right. */
function quadrantRaw(width = 8, height = 6): Buffer {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const left = x < width / 2;
      const top = y < height / 2;
      const color = top ? (left ? RED : GREEN) : left ? BLUE : YELLOW;
      data.set(color, (y * width + x) * 3);
    }
  }
  return data;
}

const quadrants = (width = 8, height = 6) =>
  sharp(quadrantRaw(width, height), { raw: { width, height, channels: 3 } });

const quadrantPng = () => quadrants().png().toBuffer();

const solid = (
  width: number,
  height: number,
  background: string | object,
  channels: 3 | 4 = 3,
) => sharp({ create: { width, height, channels, background } });

/** Left half one gray, right half another: a hard vertical edge. */
function edgeImage(left: number, right: number, width = 8, height = 6): Buffer {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data.fill(
        x < width / 2 ? left : right,
        (y * width + x) * 3,
        (y * width + x) * 3 + 3,
      );
    }
  }
  return data;
}

async function decode(buffer: Buffer) {
  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): Pixel => {
    const i = (y * info.width + x) * 4;
    return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0];
  };
  return { width: info.width, height: info.height, at, data };
}

function nameOf([r = 0, g = 0, b = 0]: Pixel): string {
  if (r > 200 && g < 80 && b < 80) return 'red';
  if (g > 200 && r < 80 && b < 80) return 'green';
  if (b > 200 && r < 80 && g < 80) return 'blue';
  if (r > 200 && g > 200 && b < 80) return 'yellow';
  return `rgb(${String(r)},${String(g)},${String(b)})`;
}

/** [top-left, top-right, bottom-left, bottom-right] */
async function corners(buffer: Buffer): Promise<string[]> {
  const image = await decode(buffer);
  const { width, height, at } = image;
  return [
    at(0, 0),
    at(width - 1, 0),
    at(0, height - 1),
    at(width - 1, height - 1),
  ].map(nameOf);
}

async function apply(
  source: Buffer,
  body: unknown,
  size = { width: 8, height: 6 },
  mime = 'image/png',
) {
  const transformation = normalizeTransformation(
    transformRequestSchema.parse(body),
    mime,
  );
  const plan = planTransformation(size, transformation);
  return runTransformation(source, transformation, plan);
}

const png = { format: 'png' } as const;

// ---------------------------------------------------------------- geometry

describe('geometry', () => {
  it.each([
    [
      'flip (vertical)',
      [{ type: 'flip' }],
      8,
      6,
      ['blue', 'yellow', 'red', 'green'],
    ],
    [
      'mirror (horizontal)',
      [{ type: 'mirror' }],
      8,
      6,
      ['green', 'red', 'yellow', 'blue'],
    ],
    [
      'rotate 90',
      [{ type: 'rotate', degrees: 90 }],
      6,
      8,
      ['blue', 'red', 'yellow', 'green'],
    ],
    [
      'rotate 180',
      [{ type: 'rotate', degrees: 180 }],
      8,
      6,
      ['yellow', 'blue', 'green', 'red'],
    ],
    [
      'rotate 270',
      [{ type: 'rotate', degrees: 270 }],
      6,
      8,
      ['green', 'yellow', 'red', 'blue'],
    ],
    [
      'rotate -90',
      [{ type: 'rotate', degrees: -90 }],
      6,
      8,
      ['green', 'yellow', 'red', 'blue'],
    ],
  ])('%s', async (_label, operations, width, height, expected) => {
    const result = await apply(await quadrantPng(), {
      operations,
      output: png,
    });

    expect([result.width, result.height]).toEqual([width, height]);
    expect(await corners(result.data)).toEqual(expected);
  });

  // The request means "rotate first, then flip". Sharp flips first, so the
  // planner adjusts the angle; these cases pin down the intended result.
  it.each([
    ['rotate 90 then flip', 90, ['flip'], ['yellow', 'green', 'blue', 'red']],
    [
      'rotate 90 then mirror',
      90,
      ['mirror'],
      ['red', 'blue', 'green', 'yellow'],
    ],
    [
      'rotate 90 then flip and mirror',
      90,
      ['flip', 'mirror'],
      ['green', 'yellow', 'red', 'blue'],
    ],
    ['rotate 270 then flip', 270, ['flip'], ['red', 'blue', 'green', 'yellow']],
    [
      'rotate 180 then mirror',
      180,
      ['mirror'],
      ['blue', 'yellow', 'red', 'green'],
    ],
  ])('%s', async (_label, degrees, flips, expected) => {
    const operations = [
      { type: 'rotate', degrees },
      ...flips.map((type) => ({ type })),
    ];

    const result = await apply(await quadrantPng(), {
      operations,
      output: png,
    });

    expect(await corners(result.data)).toEqual(expected);
  });

  it('rotates by an arbitrary angle onto a transparent background', async () => {
    const result = await apply(await quadrantPng(), {
      operations: [{ type: 'rotate', degrees: 45 }],
      output: png,
    });
    const image = await decode(result.data);

    expect([result.width, result.height]).toEqual([10, 10]);
    expect(image.at(0, 0)[3]).toBe(0);
  });

  it('fills the corners of an angled rotation with the background color', async () => {
    const result = await apply(await quadrantPng(), {
      operations: [{ type: 'rotate', degrees: 45 }],
      output: png,
      background: '#0000ff',
    });
    const [r, g, b, a] = (await decode(result.data)).at(0, 0);

    expect([r, g, b, a]).toEqual([0, 0, 255, 255]);
  });

  describe('crop', () => {
    it('extracts the requested region', async () => {
      const result = await apply(await quadrantPng(), {
        operations: [{ type: 'crop', left: 4, top: 0, width: 4, height: 3 }],
        output: png,
      });

      expect([result.width, result.height]).toEqual([4, 3]);
      expect(await corners(result.data)).toEqual([
        'green',
        'green',
        'green',
        'green',
      ]);
    });

    it('crops before rotating', async () => {
      // Left half (red over blue), then turned 90 degrees clockwise.
      const result = await apply(await quadrantPng(), {
        operations: [
          { type: 'rotate', degrees: 90 },
          { type: 'crop', left: 0, top: 0, width: 4, height: 6 },
        ],
        output: png,
      });

      expect([result.width, result.height]).toEqual([6, 4]);
      expect(await corners(result.data)).toEqual([
        'blue',
        'red',
        'blue',
        'red',
      ]);
    });

    it('crops before flipping', async () => {
      const result = await apply(await quadrantPng(), {
        operations: [
          { type: 'flip' },
          { type: 'crop', left: 0, top: 0, width: 4, height: 6 },
        ],
        output: png,
      });

      expect(await corners(result.data)).toEqual([
        'blue',
        'blue',
        'red',
        'red',
      ]);
    });

    it('uses displayed coordinates for an image with an EXIF orientation', async () => {
      // Stored 8 x 6 with orientation 6, so it is displayed 6 x 8 and the
      // displayed top-left pixel is the stored bottom-left one (blue).
      const source = await quadrants()
        .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
        .withMetadata({ orientation: 6 })
        .toBuffer();

      const result = await apply(
        source,
        {
          operations: [{ type: 'crop', left: 0, top: 0, width: 1, height: 1 }],
          output: png,
        },
        { width: 6, height: 8 },
        'image/jpeg',
      );

      expect([result.width, result.height]).toEqual([1, 1]);
      expect(nameOf((await decode(result.data)).at(0, 0))).toBe('blue');
    });
  });
});

// ------------------------------------------------------------------ resize

describe('resize', () => {
  const run = (operation: object, size = { width: 8, height: 6 }) =>
    quadrantPng().then((source) =>
      apply(source, { operations: [operation], output: png }, size),
    );

  it.each([
    ['inside by width', { type: 'resize', width: 4 }, [4, 3]],
    ['inside by height', { type: 'resize', height: 3 }, [4, 3]],
    ['inside in a square box', { type: 'resize', width: 4, height: 4 }, [4, 3]],
    [
      'outside in a square box',
      { type: 'resize', width: 4, height: 4, fit: 'outside' },
      [5, 4],
    ],
    ['fill', { type: 'resize', width: 5, height: 5, fit: 'fill' }, [5, 5]],
    ['cover', { type: 'resize', width: 4, height: 4, fit: 'cover' }, [4, 4]],
    [
      'contain',
      { type: 'resize', width: 10, height: 10, fit: 'contain' },
      [10, 10],
    ],
    ['enlarging', { type: 'resize', width: 16 }, [16, 12]],
    [
      'without enlargement',
      { type: 'resize', width: 16, withoutEnlargement: true },
      [8, 6],
    ],
  ])('%s', async (_label, operation, [width, height]) => {
    const result = await run(operation);

    expect([result.width, result.height]).toEqual([width, height]);
  });

  it('cover keeps the corners of the original', async () => {
    const result = await run({
      type: 'resize',
      width: 4,
      height: 4,
      fit: 'cover',
    });

    expect(await corners(result.data)).toEqual([
      'red',
      'green',
      'blue',
      'yellow',
    ]);
  });

  it('contain pads with transparency by default', async () => {
    const result = await run({
      type: 'resize',
      width: 10,
      height: 10,
      fit: 'contain',
    });

    expect((await decode(result.data)).at(5, 0)[3]).toBe(0);
  });

  it('contain pads with the background color when given', async () => {
    const source = await quadrantPng();
    const result = await apply(source, {
      operations: [{ type: 'resize', width: 10, height: 10, fit: 'contain' }],
      output: png,
      background: '#ffffff',
    });

    expect((await decode(result.data)).at(5, 0)).toEqual([255, 255, 255, 255]);
  });
});

// ----------------------------------------------------------------- filters

describe('filters', () => {
  it('grayscale removes all color', async () => {
    const result = await apply(await quadrantPng(), {
      operations: [{ type: 'grayscale' }],
      output: png,
    });
    const image = await decode(result.data);

    for (const [x, y] of [
      [0, 0],
      [7, 0],
      [0, 5],
      [7, 5],
    ] as const) {
      const [r, g, b] = image.at(x, y);
      expect(
        Math.abs(r - g),
        `r-g at ${String(x)},${String(y)}`,
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(g - b),
        `g-b at ${String(x)},${String(y)}`,
      ).toBeLessThanOrEqual(1);
    }
    expect(nameOf(image.at(0, 0))).not.toBe('red');
  });

  it('sepia gives gray a warm tone', async () => {
    const source = await solid(4, 4, { r: 128, g: 128, b: 128 })
      .png()
      .toBuffer();

    const result = await apply(
      source,
      { operations: [{ type: 'sepia' }], output: png },
      { width: 4, height: 4 },
    );
    const [r, g, b] = (await decode(result.data)).at(1, 1);

    expect(r).toBeGreaterThan(g);
    expect(g).toBeGreaterThan(b);
  });

  it('blur softens a hard edge', async () => {
    const source = await sharp(edgeImage(0, 255), {
      raw: { width: 8, height: 6, channels: 3 },
    })
      .png()
      .toBuffer();

    const result = await apply(source, {
      operations: [{ type: 'blur', sigma: 2 }],
      output: png,
    });

    expect((await decode(result.data)).at(3, 3)[0]).toBeGreaterThan(10);
  });

  it('sharpen exaggerates a hard edge', async () => {
    const source = await sharp(edgeImage(100, 200), {
      raw: { width: 8, height: 6, channels: 3 },
    })
      .png()
      .toBuffer();

    const result = await apply(source, {
      operations: [{ type: 'sharpen' }],
      output: png,
    });

    expect((await decode(result.data)).at(3, 3)[0]).toBeLessThan(100);
  });
});

// --------------------------------------------------------------- watermark

describe('watermarkOverlay', () => {
  const watermark = (
    partial: Partial<NormalizedWatermark> = {},
  ): NormalizedWatermark => ({
    type: 'watermark',
    text: 'Sample',
    position: 'southeast',
    size: 5,
    opacity: 0.5,
    color: '#ffffff',
    ...partial,
  });

  it.each([
    'center',
    'north',
    'northeast',
    'east',
    'southeast',
    'south',
    'southwest',
    'west',
    'northwest',
  ] as const)('keeps the %s overlay inside the image', (position) => {
    const overlay = watermarkOverlay(watermark({ position }), 400, 300);

    expect(overlay).not.toBeNull();
    const { left, top, width, height } = overlay!;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(400);
    expect(top + height).toBeLessThanOrEqual(300);
  });

  it('places corners and the center where they belong', () => {
    const at = (position: NormalizedWatermark['position']) =>
      watermarkOverlay(watermark({ position }), 400, 300)!;

    expect(at('northwest').left).toBeLessThan(at('northeast').left);
    expect(at('northwest').top).toBeLessThan(at('southwest').top);
    expect(at('southeast').left + at('southeast').width).toBeGreaterThan(300);
    expect(
      Math.abs(at('center').left + at('center').width / 2 - 200),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(at('center').top + at('center').height / 2 - 150),
    ).toBeLessThanOrEqual(1);
  });

  it('sizes the font as a percentage of the image width', () => {
    expect(watermarkOverlay(watermark({ size: 10 }), 400, 300)?.svg).toContain(
      'font-size="40"',
    );
    expect(watermarkOverlay(watermark({ size: 1 }), 400, 300)?.svg).toContain(
      'font-size="8"',
    );
  });

  it('writes the color and opacity', () => {
    const svg = watermarkOverlay(
      watermark({ color: '#ff0000', opacity: 0.25 }),
      400,
      300,
    )?.svg;

    expect(svg).toContain('fill="#ff0000"');
    expect(svg).toContain('fill-opacity="0.25"');
  });

  it('escapes characters that are special in XML', () => {
    const svg =
      watermarkOverlay(watermark({ text: `<&>"'` }), 400, 300)?.svg ?? '';

    expect(svg).toContain('&lt;&amp;&gt;&quot;&apos;');
    expect(svg).not.toContain('<&>');
  });

  it('skips a watermark that cannot fit', () => {
    expect(watermarkOverlay(watermark(), 4, 4)).toBeNull();
  });

  it('still fits on a very small image', () => {
    const overlay = watermarkOverlay(watermark(), 12, 12);

    expect(overlay).not.toBeNull();
    expect(overlay!.left + overlay!.width).toBeLessThanOrEqual(12);
  });
});

// Rendering text needs system fonts. If these two fail on a machine or
// container with no fonts installed, install one (the Dockerfile adds DejaVu).
describe('watermark rendering', () => {
  const bigText = (extra: object = {}) => ({
    type: 'watermark',
    text: 'WM',
    position: 'center',
    size: 40,
    opacity: 1,
    color: '#ffffff',
    ...extra,
  });

  it('draws visible text', async () => {
    const source = await solid(200, 100, '#000000').png().toBuffer();

    const result = await apply(
      source,
      { operations: [bigText()], output: png },
      { width: 200, height: 100 },
    );
    const image = await decode(result.data);

    expect([result.width, result.height]).toEqual([200, 100]);
    let bright = 0;
    for (let i = 0; i < image.data.length; i += 4) {
      if ((image.data[i] ?? 0) > 150) bright += 1;
    }
    expect(bright).toBeGreaterThan(20);
  });

  it('keeps its own color on a grayscale image', async () => {
    const source = await solid(200, 100, '#3366cc').png().toBuffer();

    const result = await apply(
      source,
      {
        operations: [{ type: 'grayscale' }, bigText({ color: '#ff0000' })],
        output: png,
      },
      { width: 200, height: 100 },
    );
    const image = await decode(result.data);

    let red = 0;
    for (let i = 0; i < image.data.length; i += 4) {
      if (
        (image.data[i] ?? 0) > 200 &&
        (image.data[i + 1] ?? 255) < 80 &&
        (image.data[i + 2] ?? 255) < 80
      )
        red += 1;
    }
    expect(red).toBeGreaterThan(20);
  });

  it('does not fail on a tiny image or on special characters', async () => {
    const tiny = await solid(6, 6, '#808080').png().toBuffer();
    const normal = await solid(100, 60, '#808080').png().toBuffer();

    await expect(
      apply(
        tiny,
        { operations: [bigText()], output: png },
        { width: 6, height: 6 },
      ),
    ).resolves.toMatchObject({ width: 6, height: 6 });
    await expect(
      apply(
        normal,
        { operations: [bigText({ text: `<script>&"'` })], output: png },
        { width: 100, height: 60 },
      ),
    ).resolves.toMatchObject({ width: 100, height: 60 });
  });
});

// ------------------------------------------------------------------ output

describe('output', () => {
  it.each([
    ['jpeg', 'image/jpeg', 'jpg', 'jpeg'],
    ['png', 'image/png', 'png', 'png'],
    ['webp', 'image/webp', 'webp', 'webp'],
    ['avif', 'image/avif', 'avif', 'heif'],
    ['gif', 'image/gif', 'gif', 'gif'],
    ['tiff', 'image/tiff', 'tiff', 'tiff'],
  ] as const)(
    'encodes %s',
    async (format, mimeType, extension, sharpFormat) => {
      const result = await apply(await quadrantPng(), { output: { format } });
      const metadata = await sharp(result.data).metadata();

      expect(result).toMatchObject({
        format,
        mimeType,
        extension,
        width: 8,
        height: 6,
      });
      expect(result.sizeBytes).toBe(result.data.length);
      expect(metadata.format).toBe(sharpFormat);
    },
  );

  it('lower quality makes a smaller JPEG', async () => {
    const noisy = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: '#000000',
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .png()
      .toBuffer();

    const low = await apply(
      noisy,
      { output: { format: 'jpeg', quality: 10 } },
      { width: 200, height: 200 },
    );
    const high = await apply(
      noisy,
      { output: { format: 'jpeg', quality: 95 } },
      { width: 200, height: 200 },
    );

    expect(low.sizeBytes).toBeLessThan(high.sizeBytes);
  });

  it('a higher PNG compression level makes a smaller file', async () => {
    const source = await solid(300, 300, '#336699')
      .png({ compressionLevel: 0 })
      .toBuffer();

    const none = await apply(
      source,
      { output: { format: 'png', compressionLevel: 0 } },
      { width: 300, height: 300 },
    );
    const best = await apply(
      source,
      { output: { format: 'png', compressionLevel: 9 } },
      { width: 300, height: 300 },
    );

    expect(best.sizeBytes).toBeLessThan(none.sizeBytes);
  });

  it('fills transparency with white when converting to JPEG', async () => {
    const source = await solid(4, 4, { r: 0, g: 0, b: 0, alpha: 0 }, 4)
      .png()
      .toBuffer();

    const result = await apply(
      source,
      { output: { format: 'jpeg' } },
      { width: 4, height: 4 },
    );
    const [r, g, b] = (await decode(result.data)).at(1, 1);

    expect(Math.min(r, g, b)).toBeGreaterThan(240);
  });

  it('fills transparency with the background color when converting to JPEG', async () => {
    const source = await solid(4, 4, { r: 0, g: 0, b: 0, alpha: 0 }, 4)
      .png()
      .toBuffer();

    const result = await apply(
      source,
      { output: { format: 'jpeg' }, background: '#ff0000' },
      { width: 4, height: 4 },
    );

    expect(nameOf((await decode(result.data)).at(1, 1))).toBe('red');
  });

  it('keeps transparency in PNG and WebP', async () => {
    const source = await solid(4, 4, { r: 0, g: 0, b: 0, alpha: 0 }, 4)
      .png()
      .toBuffer();

    for (const format of ['png', 'webp'] as const) {
      const result = await apply(
        source,
        { output: { format } },
        { width: 4, height: 4 },
      );
      expect((await decode(result.data)).at(1, 1)[3], format).toBe(0);
    }
  });

  it('applies the EXIF orientation and drops all metadata', async () => {
    const source = await quadrants()
      .jpeg({ quality: 100 })
      .withMetadata({ orientation: 6 })
      .withExif({ IFD0: { Copyright: 'someone' } })
      .toBuffer();

    const result = await apply(
      source,
      { operations: [{ type: 'grayscale' }], output: { format: 'jpeg' } },
      { width: 6, height: 8 },
      'image/jpeg',
    );
    const metadata = await sharp(result.data).metadata();

    expect([result.width, result.height]).toEqual([6, 8]);
    expect(metadata.exif).toBeUndefined();
    expect(metadata.orientation).toBeUndefined();
  });
});

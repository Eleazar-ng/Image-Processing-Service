import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  computeCacheKey,
  normalizeTransformation,
  stableStringify,
} from './normalize.js';
import { PIPELINE_VERSION } from './pipeline-version.js';
import { transformRequestSchema } from './transformations.schemas.js';

const parse = (body: unknown) => transformRequestSchema.parse(body);
const normalize = (body: unknown, mime = 'image/png') =>
  normalizeTransformation(parse(body), mime);

function problems(body: unknown, mime = 'image/png'): string[] {
  try {
    normalize(body, mime);
  } catch (error) {
    const response = (error as BadRequestException).getResponse() as {
      errorCode: string;
      errors: { message: string }[];
    };
    expect(response.errorCode).toBe('INVALID_TRANSFORMATION');
    return response.errors.map((item) => item.message);
  }
  throw new Error('expected the request to be rejected');
}

describe('normalizeTransformation', () => {
  it('puts operations in canonical order whatever order they were given', () => {
    const result = normalize({
      operations: [
        { type: 'watermark', text: 'x' },
        { type: 'sharpen' },
        { type: 'resize', width: 10 },
        { type: 'mirror' },
        { type: 'grayscale' },
        { type: 'flip' },
        { type: 'rotate', degrees: 90 },
        { type: 'crop', left: 0, top: 0, width: 5, height: 5 },
        { type: 'blur' },
      ],
    });

    expect(result.operations.map((operation) => operation.type)).toEqual([
      'crop', 'rotate', 'flip', 'mirror', 'resize', 'grayscale', 'blur', 'sharpen', 'watermark',
    ]);
  });

  it('fills in defaults', () => {
    const result = normalize({
      operations: [
        { type: 'resize', width: 10 },
        { type: 'blur' },
        { type: 'sharpen' },
        { type: 'watermark', text: 'hi' },
      ],
    });

    expect(result.operations).toEqual([
      { type: 'resize', width: 10, height: null, fit: 'inside', position: 'center', withoutEnlargement: false },
      { type: 'blur', sigma: 2 },
      { type: 'sharpen', sigma: 1 },
      { type: 'watermark', text: 'hi', position: 'southeast', size: 5, opacity: 0.5, color: '#ffffff' },
    ]);
    expect(result.background).toBeNull();
  });

  it('lowercases colors', () => {
    const result = normalize({
      operations: [{ type: 'watermark', text: 'x', color: '#ABCDEF' }],
      background: '#FFAA00',
    });

    expect(result.operations[0]).toMatchObject({ color: '#abcdef' });
    expect(result.background).toBe('#ffaa00');
  });

  describe('rotation', () => {
    it.each([
      [90, 90], [-90, 270], [360, null], [-360, null], [0, null], [450 - 360, 90], [-45, 315], [180, 180],
    ])('normalizes %s degrees to %s', (input, expected) => {
      const result = normalize({
        operations: [{ type: 'rotate', degrees: input }, { type: 'flip' }],
      });
      const rotate = result.operations.find((operation) => operation.type === 'rotate');

      expect(rotate === undefined ? null : (rotate as { degrees: number }).degrees).toBe(expected);
    });

    it('treats a full turn as nothing to do', () => {
      expect(problems({ operations: [{ type: 'rotate', degrees: 360 }] })).toEqual([
        'Nothing to do: give at least one operation or an output setting.',
      ]);
    });
  });

  describe('output', () => {
    it('keeps the original format by default', () => {
      expect(normalize({ operations: [{ type: 'flip' }] }, 'image/jpeg').output.format).toBe('jpeg');
      expect(normalize({ operations: [{ type: 'flip' }] }, 'image/webp').output.format).toBe('webp');
    });

    it('uses the requested format', () => {
      expect(normalize({ output: { format: 'avif' } }, 'image/png').output.format).toBe('avif');
    });

    it.each([
      ['jpeg', { format: 'jpeg' }, { quality: 80, compressionLevel: null }],
      ['webp', { format: 'webp' }, { quality: 80, compressionLevel: null }],
      ['avif', { format: 'avif' }, { quality: 50, compressionLevel: null }],
      ['tiff', { format: 'tiff' }, { quality: 80, compressionLevel: null }],
      ['png', { format: 'png' }, { quality: null, compressionLevel: 6 }],
      ['gif', { format: 'gif' }, { quality: null, compressionLevel: null }],
    ])('defaults for %s', (_name, output, expected) => {
      expect(normalize({ output }).output).toMatchObject(expected);
    });

    it('keeps an explicit quality or compression level', () => {
      expect(normalize({ output: { format: 'jpeg', quality: 42 } }).output.quality).toBe(42);
      expect(normalize({ output: { format: 'png', compressionLevel: 9 } }).output.compressionLevel).toBe(9);
    });

    it('rejects quality for png and gif, and compressionLevel for anything but png', () => {
      expect(problems({ output: { format: 'png', quality: 50 } })).toEqual(['quality does not apply to png output.']);
      expect(problems({ output: { format: 'gif', quality: 50 } })).toEqual(['quality does not apply to gif output.']);
      expect(problems({ output: { format: 'jpeg', compressionLevel: 5 } })).toEqual(['compressionLevel only applies to png output.']);
    });

    it('judges quality against the original format when none is requested', () => {
      expect(problems({ output: { quality: 50 } }, 'image/png')).toEqual(['quality does not apply to png output.']);
      expect(normalize({ output: { quality: 50 } }, 'image/jpeg').output.quality).toBe(50);
    });
  });

  describe('resize rules', () => {
    it.each([
      ['no dimensions', { type: 'resize' }, 'Give a width, a height, or both.'],
      ['cover with one dimension', { type: 'resize', width: 10, fit: 'cover' }, 'The "cover" fit needs both width and height.'],
      ['contain with one dimension', { type: 'resize', height: 10, fit: 'contain' }, 'The "contain" fit needs both width and height.'],
      ['fill with one dimension', { type: 'resize', width: 10, fit: 'fill' }, 'The "fill" fit needs both width and height.'],
      ['withoutEnlargement with cover', { type: 'resize', width: 10, height: 10, fit: 'cover', withoutEnlargement: true }, 'withoutEnlargement only applies to the "inside" and "outside" fits.'],
      ['position with inside', { type: 'resize', width: 10, position: 'north' }, 'position only applies to the "cover" and "contain" fits.'],
      ['entropy with contain', { type: 'resize', width: 10, height: 10, fit: 'contain', position: 'entropy' }, 'The "entropy" and "attention" positions only work with the "cover" fit.'],
    ])('rejects %s', (_label, operation, message) => {
      expect(problems({ operations: [operation] })).toContain(message);
    });

    it('accepts a setting that equals its default even when the fit ignores it', () => {
      for (const operation of [
        { type: 'resize', width: 10, position: 'center' },
        { type: 'resize', width: 10, fit: 'outside', position: 'center' },
        { type: 'resize', width: 10, height: 10, fit: 'fill', position: 'center' },
        { type: 'resize', width: 10, height: 10, fit: 'cover', withoutEnlargement: false },
        { type: 'resize', width: 10, height: 10, fit: 'contain', withoutEnlargement: false },
        { type: 'resize', width: 10, height: 10, fit: 'fill', withoutEnlargement: false },
      ]) {
        expect(() => normalize({ operations: [operation] }), JSON.stringify(operation)).not.toThrow();
      }
    });

    it('produces the same canonical form whether or not those defaults are spelled out', () => {
      const short = normalize({ operations: [{ type: 'resize', width: 10, height: 10, fit: 'fill' }] });
      const spelled = normalize({
        operations: [{ type: 'resize', width: 10, height: 10, fit: 'fill', position: 'center', withoutEnlargement: false }],
      });

      expect(spelled).toEqual(short);
    });

    it('still rejects a setting that differs from its default when the fit ignores it', () => {
      expect(problems({ operations: [{ type: 'resize', width: 10, position: 'south' }] })).toContain(
        'position only applies to the "cover" and "contain" fits.',
      );
      expect(problems({ operations: [{ type: 'resize', width: 10, height: 10, fit: 'fill', withoutEnlargement: true }] })).toContain(
        'withoutEnlargement only applies to the "inside" and "outside" fits.',
      );
    });

    it('accepts the valid combinations', () => {
      for (const operation of [
        { type: 'resize', width: 10 },
        { type: 'resize', height: 10, fit: 'outside', withoutEnlargement: true },
        { type: 'resize', width: 10, height: 10, fit: 'cover', position: 'attention' },
        { type: 'resize', width: 10, height: 10, fit: 'contain', position: 'south' },
        { type: 'resize', width: 10, height: 10, fit: 'fill' },
      ]) {
        expect(() => normalize({ operations: [operation] })).not.toThrow();
      }
    });
  });

  it('rejects grayscale together with sepia', () => {
    expect(problems({ operations: [{ type: 'grayscale' }, { type: 'sepia' }] })).toEqual([
      'grayscale and sepia cannot be combined: sepia already removes color.',
    ]);
  });

  it('rejects a request with nothing to do', () => {
    expect(problems({})).toEqual(['Nothing to do: give at least one operation or an output setting.']);
    expect(problems({ operations: [], output: {} })).toEqual(['Nothing to do: give at least one operation or an output setting.']);
  });

  it('reports every problem at once, naming the operation', () => {
    try {
      normalize({
        operations: [{ type: 'resize', fit: 'cover' }, { type: 'grayscale' }, { type: 'sepia' }],
        output: { format: 'png', quality: 5 },
      });
      throw new Error('expected a rejection');
    } catch (error) {
      const { errors } = (error as BadRequestException).getResponse() as {
        errors: { operation?: string; message: string }[];
      };
      expect(errors.length).toBeGreaterThanOrEqual(4);
      expect(errors.some((item) => item.operation === 'resize')).toBe(true);
      expect(errors.some((item) => item.operation === 'output')).toBe(true);
    }
  });
});

describe('stableStringify', () => {
  it('sorts keys at every depth', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    );
  });

  it('drops undefined and keeps null', () => {
    expect(stableStringify({ a: undefined, b: null })).toBe('{"b":null}');
  });
});

describe('computeCacheKey', () => {
  const base = { operations: [{ type: 'resize', width: 100 }, { type: 'grayscale' }] };

  it('is a SHA-256 hex digest', () => {
    expect(computeCacheKey('img1', normalize(base))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not depend on the order operations were requested in', () => {
    const reordered = { operations: [{ type: 'grayscale' }, { type: 'resize', width: 100 }] };

    expect(computeCacheKey('img1', normalize(reordered))).toBe(computeCacheKey('img1', normalize(base)));
  });

  it('does not depend on whether defaults were spelled out', () => {
    const explicit = {
      operations: [
        { type: 'resize', width: 100, fit: 'inside', position: 'center', withoutEnlargement: false },
        { type: 'grayscale' },
      ],
      output: { format: 'png', compressionLevel: 6 },
      background: undefined,
    };

    expect(computeCacheKey('img1', normalize(explicit))).toBe(computeCacheKey('img1', normalize(base)));
  });

  it('does not depend on color case', () => {
    const upper = { operations: [{ type: 'watermark', text: 'x', color: '#AABBCC' }] };
    const lower = { operations: [{ type: 'watermark', text: 'x', color: '#aabbcc' }] };

    expect(computeCacheKey('img1', normalize(upper))).toBe(computeCacheKey('img1', normalize(lower)));
  });

  it('differs by image', () => {
    expect(computeCacheKey('img1', normalize(base))).not.toBe(computeCacheKey('img2', normalize(base)));
  });

  it.each([
    ['a parameter', { operations: [{ type: 'resize', width: 101 }, { type: 'grayscale' }] }],
    ['an operation', { operations: [{ type: 'resize', width: 100 }, { type: 'sepia' }] }],
    ['the output format', { ...base, output: { format: 'webp' } }],
    ['the quality', { ...base, output: { format: 'jpeg', quality: 70 } }],
    ['the background', { ...base, background: '#112233' }],
  ])('differs by %s', (_label, other) => {
    expect(computeCacheKey('img1', normalize(other))).not.toBe(computeCacheKey('img1', normalize(base)));
  });

  it('differs by pipeline version', () => {
    const t = normalize(base);
    const current = computeCacheKey('img1', t);
    const bumped = createHash('sha256')
      .update(stableStringify({ v: PIPELINE_VERSION + 1, imageId: 'img1', transformation: t }))
      .digest('hex');

    expect(bumped).not.toBe(current);
  });
});

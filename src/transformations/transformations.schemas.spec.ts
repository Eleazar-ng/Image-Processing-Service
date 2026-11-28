import { transformRequestSchema } from './transformations.schemas.js';

const valid = (body: unknown) => transformRequestSchema.safeParse(body).success;

describe('transformRequestSchema', () => {
  it('accepts every operation with its options', () => {
    expect(
      valid({
        operations: [
          { type: 'crop', left: 0, top: 0, width: 10, height: 10 },
          { type: 'rotate', degrees: 45.5 },
          { type: 'flip' },
          { type: 'mirror' },
          {
            type: 'resize',
            width: 100,
            height: 50,
            fit: 'cover',
            position: 'entropy',
          },
          { type: 'grayscale' },
          { type: 'blur', sigma: 3 },
          { type: 'sharpen', sigma: 2 },
          {
            type: 'watermark',
            text: '© Me',
            position: 'north',
            size: 8,
            opacity: 0.4,
            color: '#FF0000',
          },
        ],
        output: { format: 'webp', quality: 70 },
        background: '#00ff00',
      }),
    ).toBe(true);
  });

  it('accepts an output-only request and an empty one', () => {
    expect(valid({ output: { format: 'png' } })).toBe(true);
    expect(valid({})).toBe(true);
  });

  it('rejects an unknown operation type', () => {
    expect(valid({ operations: [{ type: 'explode' }] })).toBe(false);
  });

  it('rejects the same operation twice', () => {
    expect(valid({ operations: [{ type: 'flip' }, { type: 'flip' }] })).toBe(
      false,
    );
  });

  it('rejects unknown keys everywhere', () => {
    expect(valid({ operations: [], extra: 1 })).toBe(false);
    expect(valid({ operations: [{ type: 'flip', amount: 2 }] })).toBe(false);
    expect(valid({ output: { format: 'png', speed: 'fast' } })).toBe(false);
  });

  it.each([
    ['width 0', { type: 'resize', width: 0 }],
    ['width over the limit', { type: 'resize', width: 8001 }],
    ['fractional width', { type: 'resize', width: 10.5 }],
    ['unknown fit', { type: 'resize', width: 10, fit: 'stretch' }],
    ['unknown position', { type: 'resize', width: 10, position: 'middle' }],
    ['rotate over 360', { type: 'rotate', degrees: 361 }],
    [
      'negative crop offset',
      { type: 'crop', left: -1, top: 0, width: 1, height: 1 },
    ],
    ['zero-size crop', { type: 'crop', left: 0, top: 0, width: 0, height: 1 }],
    ['blur sigma too small', { type: 'blur', sigma: 0.1 }],
    ['blur sigma too large', { type: 'blur', sigma: 51 }],
    ['sharpen sigma too large', { type: 'sharpen', sigma: 11 }],
    ['empty watermark', { type: 'watermark', text: '   ' }],
    ['long watermark', { type: 'watermark', text: 'x'.repeat(101) }],
    ['control character in watermark', { type: 'watermark', text: 'a\u0000b' }],
    [
      'watermark opacity too low',
      { type: 'watermark', text: 'x', opacity: 0.01 },
    ],
    ['watermark size too large', { type: 'watermark', text: 'x', size: 51 }],
    ['bad watermark color', { type: 'watermark', text: 'x', color: 'red' }],
  ])('rejects %s', (_label, operation) => {
    expect(valid({ operations: [operation] })).toBe(false);
  });

  it.each([
    ['unknown format', { format: 'bmp' }],
    ['quality 0', { quality: 0 }],
    ['quality 101', { quality: 101 }],
    ['compression level 10', { compressionLevel: 10 }],
    ['fractional quality', { quality: 80.5 }],
  ])('rejects output with %s', (_label, output) => {
    expect(valid({ output })).toBe(false);
  });

  it('rejects an invalid background color', () => {
    expect(valid({ background: 'white' })).toBe(false);
    expect(valid({ background: '#fff' })).toBe(false);
  });

  it('trims the watermark text', () => {
    const parsed = transformRequestSchema.parse({
      operations: [{ type: 'watermark', text: '  hello  ' }],
    });

    expect(parsed.operations?.[0]).toMatchObject({ text: 'hello' });
  });
});

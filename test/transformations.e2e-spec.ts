import type { S3Client } from '@aws-sdk/client-s3';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import { vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp, createFastifyAdapter } from '../src/app.setup.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { StorageService } from '../src/storage/storage.service.js';
import { TransformBusyException } from '../src/transformations/errors.js';
import { computeCacheKey, normalizeTransformation } from '../src/transformations/normalize.js';
import { TransformEngine } from '../src/transformations/transform-engine.service.js';
import { transformRequestSchema } from '../src/transformations/transformations.schemas.js';
import { STALE_PROCESSING_MS, TransformationsService } from '../src/transformations/transformations.service.js';
import { createTestPrisma, truncateAll } from './support/database.js';
import { buildMultipart } from './support/multipart.js';
import { clearBucket, createTestS3, listKeys } from './support/storage.js';

interface VariantBody {
  id: string;
  imageId: string;
  status: string;
  transformation: {
    operations: Record<string, unknown>[];
    output: { format: string; quality: number | null; compressionLevel: number | null };
    background: string | null;
  };
  result: { format: string; mimeType: string; sizeBytes: number; width: number; height: number } | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

interface PageBody {
  items: VariantBody[];
  nextCursor: string | null;
}

interface Problem {
  status: number;
  errorCode?: string;
  errors?: unknown[];
}

interface Account {
  id: string;
  token: string;
}

const PASSWORD = 'correct-horse-battery';
const PROBLEM_JSON = 'application/problem+json';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sourcePng = () =>
  sharp({ create: { width: 40, height: 30, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();

describe('Transformations (e2e)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaClient;
  let s3: S3Client;
  let storage: StorageService;
  let engine: TransformEngine;
  let transformations: TransformationsService;
  let alice: Account;
  let bob: Account;
  let imageId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter());
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    prisma = createTestPrisma();
    s3 = createTestS3();
    storage = app.get(StorageService);
    engine = app.get(TransformEngine);
    transformations = app.get(TransformationsService);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    s3.destroy();
    await app.close();
  });

  const signUp = async (email: string): Promise<Account> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: PASSWORD },
    });
    const body = res.json<{ user: { id: string }; tokens: { accessToken: string } }>();
    return { id: body.user.id, token: body.tokens.accessToken };
  };

  const uploadImage = async (account: Account, filename = 'holiday.png'): Promise<string> => {
    const { payload, headers } = buildMultipart([
      { name: 'file', value: await sourcePng(), filename, contentType: 'application/octet-stream' },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/images',
      payload,
      headers: { ...headers, authorization: `Bearer ${account.token}` },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  };

  beforeEach(async () => {
    await truncateAll(prisma);
    await clearBucket(s3);
    alice = await signUp('alice@example.com');
    bob = await signUp('bob@example.com');
    imageId = await uploadImage(alice);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // `null` means "no token". (Not `undefined`: a default parameter would replace it.)
  const auth = (account: Account | null) =>
    account ? { authorization: `Bearer ${account.token}` } : {};

  const transform = (body: unknown, account: Account | null = alice, id = imageId) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/images/${id}/transform`,
      payload: body as object,
      headers: auth(account),
    });

  const get = (url: string, account: Account | null = alice, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers: { ...auth(account), ...headers } });

  const del = (url: string, account: Account | null = alice) =>
    app.inject({ method: 'DELETE', url, headers: auth(account) });

  const created = async (body: unknown, account: Account = alice, id = imageId): Promise<VariantBody> => {
    const res = await transform(body, account, id);
    expect([200, 201]).toContain(res.statusCode);
    return res.json<VariantBody>();
  };

  const resizeTo = (width: number) => ({ operations: [{ type: 'resize', width }], output: { format: 'webp' } });

  const keyFor = (id: string, body: unknown) =>
    computeCacheKey(id, normalizeTransformation(transformRequestSchema.parse(body), 'image/png'));

  const seedVariant = (
    forImage: string,
    cacheKey: string,
    status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED',
    createdAt = new Date(),
  ) =>
    prisma.imageVariant.create({
      data: { imageId: forImage, cacheKey, operations: {}, status, createdAt },
    });

  const variantKeys = async () => (await listKeys(s3)).filter((key) => key.includes('/variants/'));

  const waitFor = async (check: () => Promise<boolean>, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await sleep(25);
    }
    throw new Error('condition not met in time');
  };

  // -------------------------------------------------------------- creation

  describe('POST /images/:id/transform', () => {
    it('requires authentication', async () => {
      const res = await transform(resizeTo(20), null);

      expect(res.statusCode).toBe(401);
      expect(res.headers['content-type']).toContain(PROBLEM_JSON);
    });

    it('creates a variant: 201, a Location header, and the finished result', async () => {
      const res = await transform(resizeTo(20));
      const body = res.json<VariantBody>();

      expect(res.statusCode).toBe(201);
      expect(res.headers.location).toBe(`/api/v1/variants/${body.id}`);
      expect(body).toMatchObject({
        imageId,
        status: 'COMPLETED',
        error: null,
        result: { format: 'webp', mimeType: 'image/webp', width: 20, height: 15 },
      });
      expect(body.result?.sizeBytes).toBeGreaterThan(0);
      expect(body.completedAt).toEqual(expect.any(String));
    });

    it('exposes only safe fields', async () => {
      const body = (await transform(resizeTo(20))).json<VariantBody>();

      expect(Object.keys(body).sort()).toEqual([
        'completedAt', 'createdAt', 'error', 'id', 'imageId', 'result', 'status', 'transformation',
      ]);
    });

    it('echoes the transformation in canonical order with defaults filled in', async () => {
      const body = await created({
        operations: [{ type: 'grayscale' }, { type: 'resize', width: 10 }],
      });

      expect(body.transformation).toEqual({
        operations: [
          { type: 'resize', width: 10, height: null, fit: 'inside', position: 'center', withoutEnlargement: false },
          { type: 'grayscale' },
        ],
        output: { format: 'png', quality: null, compressionLevel: 6 },
        background: null,
      });
    });

    it('keeps the original format when none is requested', async () => {
      const body = await created({ operations: [{ type: 'grayscale' }] });

      expect(body.result).toMatchObject({ format: 'png', mimeType: 'image/png' });
    });

    it('stores the result under the owner prefix and records its file', async () => {
      const body = await created(resizeTo(20));

      const row = await prisma.imageVariant.findUniqueOrThrow({ where: { id: body.id } });

      expect(row.storageKey).toMatch(new RegExp(`^users/${alice.id}/variants/${body.id}\\.webp$`));
      expect(await variantKeys()).toEqual([row.storageKey]);
    });

    it('applies every operation in one request', async () => {
      const body = await created({
        operations: [
          { type: 'crop', left: 0, top: 0, width: 20, height: 20 },
          { type: 'rotate', degrees: 90 },
          { type: 'flip' },
          { type: 'mirror' },
          { type: 'resize', width: 10 },
          { type: 'blur', sigma: 1 },
          { type: 'sharpen' },
          { type: 'watermark', text: '© test' },
        ],
        output: { format: 'jpeg', quality: 70 },
        background: '#ffffff',
      });

      expect(body.status).toBe('COMPLETED');
      expect(body.result).toMatchObject({ format: 'jpeg', width: 10, height: 10 });
    });

    it('applies a watermark together with a color filter', async () => {
      const body = await created({
        operations: [{ type: 'sepia' }, { type: 'watermark', text: 'staged', position: 'center' }],
      });

      expect(body.status).toBe('COMPLETED');
      expect(body.result).toMatchObject({ width: 40, height: 30 });
    });

    it.each(['jpeg', 'png', 'webp', 'avif', 'gif', 'tiff'])('produces %s output', async (format) => {
      const body = await created({ output: { format } });

      expect(body.result?.format).toBe(format);
    });

    it('rejects a transformation of someone else’s image with 404', async () => {
      const res = await transform(resizeTo(20), bob);

      expect(res.statusCode).toBe(404);
      expect(res.json<Problem>().errorCode).toBe('IMAGE_NOT_FOUND');
    });

    it('rejects an unknown image with 404', async () => {
      expect((await transform(resizeTo(20), alice, 'does-not-exist')).statusCode).toBe(404);
    });

    it('rejects a deleted image with 404', async () => {
      await del(`/api/v1/images/${imageId}`);

      expect((await transform(resizeTo(20))).statusCode).toBe(404);
    });

    it('creates nothing for a rejected request', async () => {
      await transform({ operations: [{ type: 'crop', left: 30, top: 0, width: 20, height: 10 }] });
      await transform({});

      expect(await prisma.imageVariant.count()).toBe(0);
      expect(await variantKeys()).toEqual([]);
    });
  });

  // ------------------------------------------------------------ validation

  describe('validation', () => {
    it.each([
      ['an unknown operation', { operations: [{ type: 'explode' }] }],
      ['a repeated operation', { operations: [{ type: 'flip' }, { type: 'flip' }] }],
      ['an unknown top-level key', { operations: [{ type: 'flip' }], extra: true }],
      ['a zero width', { operations: [{ type: 'resize', width: 0 }] }],
      ['an empty watermark', { operations: [{ type: 'watermark', text: '  ' }] }],
      ['a bad background', { operations: [{ type: 'flip' }], background: 'red' }],
      ['an out-of-range quality', { output: { quality: 101 } }],
    ])('rejects %s with 400 and a list of errors', async (_label, body) => {
      const res = await transform(body);

      expect(res.statusCode).toBe(400);
      expect(res.headers['content-type']).toContain(PROBLEM_JSON);
      expect(Array.isArray(res.json<Problem>().errors)).toBe(true);
    });

    it.each([
      ['nothing to do', {}],
      ['only a full turn', { operations: [{ type: 'rotate', degrees: 360 }] }],
      ['cover with one dimension', { operations: [{ type: 'resize', width: 10, fit: 'cover' }] }],
      ['withoutEnlargement with cover', { operations: [{ type: 'resize', width: 10, height: 10, fit: 'cover', withoutEnlargement: true }] }],
      ['position with the default fit', { operations: [{ type: 'resize', width: 10, position: 'north' }] }],
      ['quality for a PNG', { output: { quality: 50 } }],
      ['compressionLevel for a JPEG', { output: { format: 'jpeg', compressionLevel: 3 } }],
      ['grayscale with sepia', { operations: [{ type: 'grayscale' }, { type: 'sepia' }] }],
    ])('rejects %s with 400 INVALID_TRANSFORMATION', async (_label, body) => {
      const res = await transform(body);
      const problem = res.json<Problem>();

      expect(res.statusCode).toBe(400);
      expect(problem.errorCode).toBe('INVALID_TRANSFORMATION');
      expect(problem.errors?.length).toBeGreaterThan(0);
    });

    it('rejects a crop outside the image with 422 CROP_OUT_OF_BOUNDS', async () => {
      const res = await transform({ operations: [{ type: 'crop', left: 30, top: 0, width: 20, height: 10 }] });

      expect(res.statusCode).toBe(422);
      expect(res.json<Problem>().errorCode).toBe('CROP_OUT_OF_BOUNDS');
    });

    it('rejects a result that is too large with 422 OUTPUT_TOO_LARGE', async () => {
      const res = await transform({ operations: [{ type: 'resize', width: 8000, height: 8000, fit: 'fill' }] });

      expect(res.statusCode).toBe(422);
      expect(res.json<Problem>().errorCode).toBe('OUTPUT_TOO_LARGE');
    });
  });

  // --------------------------------------------------------------- caching

  describe('caching', () => {
    it('returns the existing variant for an identical request: 200, same ID', async () => {
      const first = (await transform(resizeTo(20))).json<VariantBody>();

      const again = await transform(resizeTo(20));

      expect(again.statusCode).toBe(200);
      expect(again.json<VariantBody>().id).toBe(first.id);
      expect(again.headers.location).toBeUndefined();
      expect(await prisma.imageVariant.count()).toBe(1);
      expect(await variantKeys()).toHaveLength(1);
    });

    it('does not reprocess a cached request', async () => {
      await transform(resizeTo(20));
      const run = vi.spyOn(engine, 'run');

      await transform(resizeTo(20));

      expect(run).not.toHaveBeenCalled();
    });

    it('treats operations in a different order as the same request', async () => {
      const first = await created({ operations: [{ type: 'grayscale' }, { type: 'resize', width: 10 }] });

      const reordered = await transform({ operations: [{ type: 'resize', width: 10 }, { type: 'grayscale' }] });

      expect(reordered.statusCode).toBe(200);
      expect(reordered.json<VariantBody>().id).toBe(first.id);
    });

    it('treats spelled-out defaults as the same request', async () => {
      const first = await created({ operations: [{ type: 'resize', width: 10 }] });

      const explicit = await transform({
        operations: [{ type: 'resize', width: 10, fit: 'inside', position: 'center', withoutEnlargement: false }],
        output: { format: 'png', compressionLevel: 6 },
      });

      expect(explicit.json<VariantBody>().id).toBe(first.id);
    });

    it('creates a new variant when a parameter changes', async () => {
      const first = await created(resizeTo(20));

      const other = await transform(resizeTo(21));

      expect(other.statusCode).toBe(201);
      expect(other.json<VariantBody>().id).not.toBe(first.id);
    });

    it('keeps variants of different images apart', async () => {
      const second = await uploadImage(alice, 'other.png');

      const a = await created(resizeTo(20), alice, imageId);
      const b = await created(resizeTo(20), alice, second);

      expect(a.id).not.toBe(b.id);
    });

    it('builds the same variant exactly once under simultaneous identical requests', async () => {
      const responses = await Promise.all(Array.from({ length: 6 }, () => transform(resizeTo(20))));
      const statuses = responses.map((res) => res.statusCode);

      expect(statuses.every((status) => [200, 201, 202].includes(status))).toBe(true);
      expect(statuses.filter((status) => status === 201)).toHaveLength(1);
      expect(new Set(responses.map((res) => res.json<VariantBody>().id)).size).toBe(1);

      const [{ id }] = await prisma.imageVariant.findMany();
      await waitFor(async () => (await prisma.imageVariant.findUniqueOrThrow({ where: { id: id ?? '' } })).status === 'COMPLETED');
      expect(await prisma.imageVariant.count()).toBe(1);
      expect(await variantKeys()).toHaveLength(1);
    });
  });

  // ---------------------------------------------------- state and recovery

  describe('failed, abandoned, and running variants', () => {
    it('retries a failed variant on the same record', async () => {
      const seeded = await seedVariant(imageId, keyFor(imageId, resizeTo(20)), 'FAILED');

      const res = await transform(resizeTo(20));
      const body = res.json<VariantBody>();

      expect(res.statusCode).toBe(201);
      expect(body).toMatchObject({ id: seeded.id, status: 'COMPLETED', error: null });
    });

    it('retries a variant stuck in PROCESSING for longer than the limit', async () => {
      const seeded = await seedVariant(
        imageId,
        keyFor(imageId, resizeTo(20)),
        'PROCESSING',
        new Date(Date.now() - STALE_PROCESSING_MS - 60_000),
      );

      const res = await transform(resizeTo(20));

      expect(res.statusCode).toBe(201);
      expect(res.json<VariantBody>()).toMatchObject({ id: seeded.id, status: 'COMPLETED' });
    });

    it('answers 202 for a variant that is still being produced, without reprocessing', async () => {
      const seeded = await seedVariant(imageId, keyFor(imageId, resizeTo(20)), 'PROCESSING');
      const run = vi.spyOn(engine, 'run');

      const res = await transform(resizeTo(20));

      expect(res.statusCode).toBe(202);
      expect(res.headers.location).toBe(`/api/v1/variants/${seeded.id}`);
      expect(res.json<VariantBody>()).toMatchObject({ id: seeded.id, status: 'PROCESSING', result: null });
      expect(run).not.toHaveBeenCalled();
    });

    it('marks a variant FAILED when processing fails, then recovers on retry', async () => {
      vi.spyOn(engine, 'run').mockRejectedValueOnce(new Error('boom: data is corrupt'));

      const failed = await transform(resizeTo(20));
      const row = await prisma.imageVariant.findFirstOrThrow();

      expect(failed.statusCode).toBe(422);
      expect(failed.json<Problem>().errorCode).toBe('TRANSFORMATION_FAILED');
      expect(row.status).toBe('FAILED');
      expect(row.error).toContain('boom');
      expect(await variantKeys()).toEqual([]);

      const retry = await transform(resizeTo(20));

      expect(retry.statusCode).toBe(201);
      expect(retry.json<VariantBody>()).toMatchObject({ id: row.id, status: 'COMPLETED', error: null });
    });

    it('marks a variant FAILED when the result cannot be stored, then recovers', async () => {
      vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('disk full'));

      const failed = await transform(resizeTo(20));
      const row = await prisma.imageVariant.findFirstOrThrow();

      expect(failed.statusCode).toBe(500);
      expect(failed.headers['content-type']).toContain(PROBLEM_JSON);
      expect(row).toMatchObject({ status: 'FAILED', error: 'The result could not be stored.' });

      expect((await transform(resizeTo(20))).statusCode).toBe(201);
    });

    it('answers 404 and marks the variant FAILED when the original is missing from storage', async () => {
      const original = await prisma.image.findUniqueOrThrow({ where: { id: imageId } });
      await storage.delete(original.storageKey);

      const res = await transform(resizeTo(20));

      expect(res.statusCode).toBe(404);
      expect(res.json<Problem>().errorCode).toBe('IMAGE_NOT_FOUND');
      expect((await prisma.imageVariant.findFirstOrThrow()).status).toBe('FAILED');
    });

    it('answers 503 with Retry-After when every slot stays busy', async () => {
      vi.spyOn(transformations, 'transform').mockRejectedValueOnce(new TransformBusyException(10));

      const res = await transform(resizeTo(20));

      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('10');
      expect(res.headers['content-type']).toContain(PROBLEM_JSON);
      expect(res.json<Problem>().errorCode).toBe('TRANSFORM_BUSY');
    });
  });

  describe('variant cap', () => {
    it('refuses a new variant at 50, but still serves an existing one', async () => {
      const existing = await created(resizeTo(20));
      for (let i = 1; i < 50; i += 1) {
        await seedVariant(imageId, `seed-${String(i)}`, 'COMPLETED');
      }

      const refused = await transform(resizeTo(21));
      const cached = await transform(resizeTo(20));

      expect(refused.statusCode).toBe(422);
      expect(refused.json<Problem>().errorCode).toBe('VARIANT_LIMIT_REACHED');
      expect(cached.statusCode).toBe(200);
      expect(cached.json<VariantBody>().id).toBe(existing.id);
    });
  });

  // ------------------------------------------------------------------ read

  describe('GET /variants/:id', () => {
    it('returns the variant and its status', async () => {
      const made = await created(resizeTo(20));

      const res = await get(`/api/v1/variants/${made.id}`);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(made);
    });

    it('reports a running variant without a result', async () => {
      const seeded = await seedVariant(imageId, 'running', 'PROCESSING');

      const body = (await get(`/api/v1/variants/${seeded.id}`)).json<VariantBody>();

      expect(body).toMatchObject({ status: 'PROCESSING', result: null });
    });

    it('answers 404 for unknown, other users’, and unauthenticated-then-known requests', async () => {
      const made = await created(resizeTo(20));

      expect((await get('/api/v1/variants/does-not-exist')).json<Problem>().errorCode).toBe('VARIANT_NOT_FOUND');
      expect((await get(`/api/v1/variants/${made.id}`, bob)).statusCode).toBe(404);
      expect((await get(`/api/v1/variants/${made.id}`, null)).statusCode).toBe(401);
    });

    it('is unreachable once the image is deleted', async () => {
      const made = await created(resizeTo(20));
      await del(`/api/v1/images/${imageId}`);

      expect((await get(`/api/v1/variants/${made.id}`)).statusCode).toBe(404);
      expect((await get(`/api/v1/variants/${made.id}/file`)).statusCode).toBe(404);
      expect((await get(`/api/v1/images/${imageId}/variants`)).statusCode).toBe(404);
      expect((await del(`/api/v1/variants/${made.id}`)).statusCode).toBe(404);
    });
  });

  describe('GET /images/:id/variants', () => {
    it('lists the image’s variants newest first, across pages, and no others', async () => {
      const other = await uploadImage(alice, 'other.png');
      await created(resizeTo(10));
      await created(resizeTo(11));
      await created(resizeTo(12));
      await created(resizeTo(10), alice, other);
      const expected = (
        await prisma.imageVariant.findMany({
          where: { imageId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
      ).map((row) => row.id);

      const first = (await get(`/api/v1/images/${imageId}/variants?limit=2`)).json<PageBody>();
      const second = (
        await get(`/api/v1/images/${imageId}/variants?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`)
      ).json<PageBody>();

      expect(first.items).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect([...first.items, ...second.items].map((item) => item.id)).toEqual(expected);
    });

    it('includes variants that are running or failed', async () => {
      await seedVariant(imageId, 'running', 'PROCESSING');
      await seedVariant(imageId, 'failed', 'FAILED');

      const body = (await get(`/api/v1/images/${imageId}/variants`)).json<PageBody>();

      expect(body.items.map((item) => item.status).sort()).toEqual(['FAILED', 'PROCESSING']);
    });

    it('answers 404 for someone else’s image and 400 for a bad cursor', async () => {
      expect((await get(`/api/v1/images/${imageId}/variants`, bob)).statusCode).toBe(404);

      const bad = await get(`/api/v1/images/${imageId}/variants?cursor=garbage`);
      expect(bad.statusCode).toBe(400);
      expect(bad.json<Problem>().errorCode).toBe('INVALID_CURSOR');
    });
  });

  describe('GET /variants/:id/file', () => {
    it('streams the result with the right headers', async () => {
      const made = await created(resizeTo(20));

      const res = await get(`/api/v1/variants/${made.id}/file`);
      const metadata = await sharp(res.rawPayload).metadata();

      expect(res.statusCode).toBe(200);
      expect([metadata.format, metadata.width, metadata.height]).toEqual(['webp', 20, 15]);
      expect(res.headers['content-type']).toBe('image/webp');
      expect(res.headers['content-length']).toBe(String(made.result?.sizeBytes));
      expect(res.headers.etag).toEqual(expect.stringMatching(/^"[0-9a-f]{64}"$/));
      expect(res.headers['cache-control']).toBe('private, no-cache');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-disposition']).toBe(`inline; filename="holiday.webp"; filename*=UTF-8''holiday.webp`);
    });

    it('answers 304 without reading storage when the ETag matches', async () => {
      const made = await created(resizeTo(20));
      const { etag } = (await get(`/api/v1/variants/${made.id}/file`)).headers;
      const read = vi.spyOn(storage, 'get');

      const res = await get(`/api/v1/variants/${made.id}/file`, alice, { 'if-none-match': String(etag) });

      expect(res.statusCode).toBe(304);
      expect(res.body).toBe('');
      expect(read).not.toHaveBeenCalled();
    });

    it('does not let a matching ETag bypass access control', async () => {
      const made = await created(resizeTo(20));
      const { etag } = (await get(`/api/v1/variants/${made.id}/file`)).headers;

      const res = await get(`/api/v1/variants/${made.id}/file`, bob, { 'if-none-match': String(etag) });

      expect(res.statusCode).toBe(404);
    });

    it('sends an attachment named after the original with ?download=true', async () => {
      const made = await created(resizeTo(20));

      const res = await get(`/api/v1/variants/${made.id}/file?download=true`);

      expect(res.headers['content-disposition']).toBe(`attachment; filename="holiday.webp"; filename*=UTF-8''holiday.webp`);
    });

    it('rejects an invalid download value with 400', async () => {
      const made = await created(resizeTo(20));

      expect((await get(`/api/v1/variants/${made.id}/file?download=maybe`)).statusCode).toBe(400);
    });

    it.each(['PROCESSING', 'FAILED'] as const)('answers 409 VARIANT_NOT_READY while %s', async (status) => {
      const seeded = await seedVariant(imageId, `not-ready-${status}`, status);

      const res = await get(`/api/v1/variants/${seeded.id}/file`);

      expect(res.statusCode).toBe(409);
      expect(res.json<Problem>().errorCode).toBe('VARIANT_NOT_READY');
    });

    it('answers 404 for someone else’s variant and requires authentication', async () => {
      const made = await created(resizeTo(20));

      expect((await get(`/api/v1/variants/${made.id}/file`, bob)).statusCode).toBe(404);
      expect((await get(`/api/v1/variants/${made.id}/file`, null)).statusCode).toBe(401);
    });

    it('answers 404 VARIANT_NOT_FOUND when the object is missing from storage', async () => {
      const made = await created(resizeTo(20));
      const row = await prisma.imageVariant.findUniqueOrThrow({ where: { id: made.id } });
      await storage.delete(row.storageKey ?? '');

      const res = await get(`/api/v1/variants/${made.id}/file`);

      expect(res.statusCode).toBe(404);
      expect(res.json<Problem>().errorCode).toBe('VARIANT_NOT_FOUND');
      expect(res.headers.etag).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------- delete

  describe('DELETE /variants/:id', () => {
    it('removes the record and its file, then answers 404', async () => {
      const made = await created(resizeTo(20));
      expect(await variantKeys()).toHaveLength(1);

      const res = await del(`/api/v1/variants/${made.id}`);

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(await prisma.imageVariant.count()).toBe(0);
      expect(await variantKeys()).toEqual([]);
      expect((await get(`/api/v1/variants/${made.id}`)).statusCode).toBe(404);
      expect((await del(`/api/v1/variants/${made.id}`)).statusCode).toBe(404);
    });

    it('disappears from the list and does not touch the original', async () => {
      const made = await created(resizeTo(20));
      const originalKeys = (await listKeys(s3)).filter((key) => key.includes('/images/'));

      await del(`/api/v1/variants/${made.id}`);

      expect((await get(`/api/v1/images/${imageId}/variants`)).json<PageBody>().items).toEqual([]);
      expect((await listKeys(s3)).filter((key) => key.includes('/images/'))).toEqual(originalKeys);
      expect((await get(`/api/v1/images/${imageId}/file`)).statusCode).toBe(200);
    });

    it('cannot delete someone else’s variant', async () => {
      const made = await created(resizeTo(20));

      expect((await del(`/api/v1/variants/${made.id}`, bob)).statusCode).toBe(404);
      expect((await get(`/api/v1/variants/${made.id}`)).statusCode).toBe(200);
    });

    it('requires authentication', async () => {
      const made = await created(resizeTo(20));

      expect((await del(`/api/v1/variants/${made.id}`, null)).statusCode).toBe(401);
    });

    it('lets the same transformation be created again, as a new variant', async () => {
      const first = await created(resizeTo(20));
      await del(`/api/v1/variants/${first.id}`);

      const again = await transform(resizeTo(20));

      expect(again.statusCode).toBe(201);
      expect(again.json<VariantBody>().id).not.toBe(first.id);
    });

    it('frees a slot under the variant cap', async () => {
      const first = await created(resizeTo(20));
      for (let i = 1; i < 50; i += 1) {
        await seedVariant(imageId, `seed-${String(i)}`, 'COMPLETED');
      }
      expect((await transform(resizeTo(21))).statusCode).toBe(422);

      await del(`/api/v1/variants/${first.id}`);

      expect((await transform(resizeTo(21))).statusCode).toBe(201);
    });

    it('leaves nothing behind when a variant is deleted while it is being produced', async () => {
      const real = engine.run.bind(engine);
      vi.spyOn(engine, 'run').mockImplementation(async (...args) => {
        await sleep(400);
        return real(...args);
      });

      const pending = transform(resizeTo(20));
      await waitFor(async () => (await prisma.imageVariant.count()) === 1);
      const row = await prisma.imageVariant.findFirstOrThrow();

      const deleted = await del(`/api/v1/variants/${row.id}`);
      const response = await pending;

      expect(deleted.statusCode).toBe(204);
      expect(response.statusCode).toBe(404);
      expect(response.json<Problem>().errorCode).toBe('VARIANT_NOT_FOUND');
      expect(await prisma.imageVariant.count()).toBe(0);
      expect(await variantKeys()).toEqual([]);
    });
  });
});

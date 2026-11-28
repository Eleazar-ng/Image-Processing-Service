import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthUser } from '../auth/auth.types.js';
import { isUniqueViolation } from '../common/database/prisma-errors.js';
import {
  type Page,
  afterCursor,
  decodeCursor,
  toPage,
} from '../common/pagination/cursor.js';
import type { PaginationQuery } from '../common/pagination/pagination.schemas.js';
import { streamToBuffer } from '../common/streams/stream-to-buffer.js';
import type { Env } from '../config/env.schema.js';
import type {
  Image,
  ImageVariant,
  Prisma,
} from '../generated/prisma/client.js';
import { imageNotFound } from '../images/image-errors.js';
import { ImagesService } from '../images/images.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import {
  variantLimitReached,
  variantNotFound,
  variantNotReady,
  transformationFailed,
} from './errors.js';
import { ConcurrencyLimiter } from './limiter.js';
import {
  type NormalizedTransformation,
  computeCacheKey,
  normalizeTransformation,
} from './normalize.js';
import { type TransformPlan, planTransformation } from './plan.js';
import { TransformEngine } from './transform-engine.service.js';
import type { TransformRequest } from './transformations.schemas.js';
import { type VariantResponse, toVariantResponse } from './variant-response.js';
import { buildVariantKey } from './variant-key.js';

/** A variant that has been PROCESSING this long is assumed to belong to a crashed process (D-094). */
export const STALE_PROCESSING_MS = 5 * 60 * 1000;
/** A guard against unbounded storage use until rate limiting arrives (D-095). */
export const MAX_VARIANTS_PER_IMAGE = 50;

export type TransformOutcome = 'created' | 'cached' | 'in-progress';

export interface TransformAnswer {
  outcome: TransformOutcome;
  variant: VariantResponse;
}

/** What the file route needs to serve a finished variant. */
export interface VariantFile {
  id: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  cacheKey: string;
  originalFilename: string;
}

type Claim = { answer: TransformAnswer } | { variant: ImageVariant };

const toJson = (value: NormalizedTransformation): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

@Injectable()
export class TransformationsService {
  private readonly logger = new Logger(TransformationsService.name);
  private readonly limiter: ConcurrencyLimiter;
  private readonly waitMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly images: ImagesService,
    private readonly engine: TransformEngine,
    config: ConfigService<Env, true>,
  ) {
    this.limiter = new ConcurrencyLimiter(
      config.get('TRANSFORM_CONCURRENCY', { infer: true }),
    );
    this.waitMs = config.get('TRANSFORM_WAIT_MS', { infer: true });
  }

  /**
   * Applies a transformation to one of the caller's images, or returns the
   * variant a previous identical request already produced. Everything is
   * checked and planned before any pixel is touched.
   */
  async transform(
    owner: AuthUser,
    imageId: string,
    request: TransformRequest,
  ): Promise<TransformAnswer> {
    const image = await this.images.findOwned(owner, imageId);
    const normalized = normalizeTransformation(request, image.mimeType);
    const plan = planTransformation(
      { width: image.width, height: image.height },
      normalized,
    );
    const cacheKey = computeCacheKey(image.id, normalized);

    const known = this.answerFromState(
      await this.prisma.imageVariant.findUnique({ where: { cacheKey } }),
    );
    if (known) {
      return known;
    }

    // A slot is taken before any record is written, so a refused (503)
    // request leaves nothing behind.
    return this.limiter.run(async () => {
      const claim = await this.claim(image, normalized, cacheKey);
      if ('answer' in claim) {
        return claim.answer;
      }
      return this.run(image, claim.variant, normalized, plan);
    }, this.waitMs);
  }

  async list(
    owner: AuthUser,
    imageId: string,
    { limit, cursor }: PaginationQuery,
  ): Promise<Page<VariantResponse>> {
    await this.images.findOwned(owner, imageId);
    const after = cursor ? afterCursor(decodeCursor(cursor)) : {};

    const rows = await this.prisma.imageVariant.findMany({
      where: { imageId, ...after },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return toPage(rows, limit, toVariantResponse);
  }

  async get(owner: AuthUser, variantId: string): Promise<VariantResponse> {
    const { variant } = await this.findOwned(owner, variantId);
    return toVariantResponse(variant);
  }

  /** The details the file route needs, once the variant is finished. */
  async findForFile(owner: AuthUser, variantId: string): Promise<VariantFile> {
    const { variant, image } = await this.findOwned(owner, variantId);

    if (
      variant.status !== 'COMPLETED' ||
      variant.storageKey === null ||
      variant.mimeType === null ||
      variant.sizeBytes === null
    ) {
      throw variantNotReady(variant.status);
    }

    return {
      id: variant.id,
      storageKey: variant.storageKey,
      mimeType: variant.mimeType,
      sizeBytes: variant.sizeBytes,
      cacheKey: variant.cacheKey,
      originalFilename: image.originalFilename,
    };
  }

  /**
   * Deletes a variant for good: the record first (so it is gone at once and
   * cannot be served), then its stored file. A transformation still running
   * for it notices and cleans up after itself.
   */
  async remove(owner: AuthUser, variantId: string): Promise<void> {
    const { variant } = await this.findOwned(owner, variantId);

    const { count } = await this.prisma.imageVariant.deleteMany({
      where: { id: variant.id },
    });
    if (count === 0) {
      throw variantNotFound();
    }
    if (variant.storageKey) {
      await this.discard(variant.storageKey);
    }
  }

  // ----------------------------------------------------------- internals

  private async findOwned(
    owner: AuthUser,
    variantId: string,
  ): Promise<{ variant: ImageVariant; image: Image }> {
    const found = await this.prisma.imageVariant.findFirst({
      where: { id: variantId, image: { ownerId: owner.id, deletedAt: null } },
      include: { image: true },
    });
    if (!found) {
      throw variantNotFound();
    }
    const { image, ...variant } = found;
    return { variant, image };
  }

  private isFresh(variant: ImageVariant): boolean {
    return Date.now() - variant.createdAt.getTime() < STALE_PROCESSING_MS;
  }

  /** A finished variant, or one another request is still producing. */
  private answerFromState(
    variant: ImageVariant | null,
  ): TransformAnswer | null {
    if (!variant) {
      return null;
    }
    if (variant.status === 'COMPLETED') {
      return { outcome: 'cached', variant: toVariantResponse(variant) };
    }
    if (variant.status === 'PROCESSING' && this.isFresh(variant)) {
      return { outcome: 'in-progress', variant: toVariantResponse(variant) };
    }
    return null;
  }

  private async currentAnswer(
    where: { id: string } | { cacheKey: string },
  ): Promise<TransformAnswer> {
    const variant = await this.prisma.imageVariant.findUnique({ where });
    if (!variant) {
      throw variantNotFound();
    }
    return (
      this.answerFromState(variant) ?? {
        outcome: 'in-progress',
        variant: toVariantResponse(variant),
      }
    );
  }

  /**
   * Decides whether this request should do the work: it may find the result
   * ready, find another request already working, take over a failed or
   * abandoned variant, or create a new one. All of these are atomic.
   */
  private async claim(
    image: Image,
    normalized: NormalizedTransformation,
    cacheKey: string,
  ): Promise<Claim> {
    const existing = await this.prisma.imageVariant.findUnique({
      where: { cacheKey },
    });

    if (existing) {
      const answer = this.answerFromState(existing);
      if (answer) {
        return { answer };
      }
      // FAILED, or PROCESSING for too long: retry on the same record. The
      // conditional update lets exactly one concurrent request take over.
      // createdAt doubles as "when this attempt started".
      const { count } = await this.prisma.imageVariant.updateMany({
        where: {
          id: existing.id,
          status: existing.status,
          createdAt: existing.createdAt,
        },
        data: {
          status: 'PROCESSING',
          error: null,
          createdAt: new Date(),
          completedAt: null,
        },
      });
      if (count === 0) {
        return { answer: await this.currentAnswer({ id: existing.id }) };
      }
      return {
        variant: await this.prisma.imageVariant.findUniqueOrThrow({
          where: { id: existing.id },
        }),
      };
    }

    const total = await this.prisma.imageVariant.count({
      where: { imageId: image.id },
    });
    if (total >= MAX_VARIANTS_PER_IMAGE) {
      throw variantLimitReached(MAX_VARIANTS_PER_IMAGE);
    }

    try {
      const variant = await this.prisma.imageVariant.create({
        data: {
          imageId: image.id,
          cacheKey,
          operations: toJson(normalized),
          status: 'PROCESSING',
        },
      });
      return { variant };
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      // An identical request created it between our check and our insert.
      return { answer: await this.currentAnswer({ cacheKey }) };
    }
  }

  /** Reads the original, transforms it, stores the result, and records it. */
  private async run(
    image: Image,
    variant: ImageVariant,
    normalized: NormalizedTransformation,
    plan: TransformPlan,
  ): Promise<TransformAnswer> {
    let source: Buffer;
    try {
      const object = await this.storage.get(image.storageKey);
      if (!object) {
        this.logger.error(
          { imageId: image.id, storageKey: image.storageKey },
          'Image record exists but its object is missing from storage',
        );
        await this.fail(
          variant.id,
          'The original image is missing from storage.',
        );
        throw imageNotFound();
      }
      source = await streamToBuffer(object.body);
    } catch (error) {
      if (!(error instanceof HttpException)) {
        await this.fail(variant.id, 'The original image could not be read.');
      }
      throw error;
    }

    let result: Awaited<ReturnType<TransformEngine['run']>>;
    try {
      result = await this.engine.run(source, normalized, plan);
    } catch (error) {
      const reason =
        error instanceof Error
          ? (error.message.split('\n')[0] ?? '').slice(0, 200)
          : 'unknown error';
      this.logger.warn(
        { err: error, variantId: variant.id },
        'Transformation failed',
      );
      await this.fail(variant.id, `Processing failed: ${reason}`);
      throw transformationFailed(
        `The transformation could not be applied: ${reason}`,
      );
    }

    const storageKey = buildVariantKey(
      image.ownerId,
      variant.id,
      result.extension,
    );
    try {
      await this.storage.put(storageKey, result.data, result.mimeType);
    } catch (error) {
      await this.fail(variant.id, 'The result could not be stored.');
      throw error;
    }

    const { count } = await this.prisma.imageVariant.updateMany({
      where: { id: variant.id },
      data: {
        storageKey,
        mimeType: result.mimeType,
        sizeBytes: result.sizeBytes,
        width: result.width,
        height: result.height,
        status: 'COMPLETED',
        error: null,
        completedAt: new Date(),
      },
    });
    if (count === 0) {
      // The variant was deleted while it was being produced.
      await this.discard(storageKey);
      throw variantNotFound();
    }

    const done = await this.prisma.imageVariant.findUniqueOrThrow({
      where: { id: variant.id },
    });
    return { outcome: 'created', variant: toVariantResponse(done) };
  }

  /** Marks a variant FAILED so the next identical request retries it. */
  private async fail(variantId: string, message: string): Promise<void> {
    try {
      await this.prisma.imageVariant.updateMany({
        where: { id: variantId, status: 'PROCESSING' },
        data: {
          status: 'FAILED',
          error: message.slice(0, 500),
          completedAt: new Date(),
        },
      });
    } catch (error) {
      this.logger.error(
        { err: error, variantId },
        'Could not mark a variant as failed',
      );
    }
  }

  /** Best-effort: a leftover object is removed later by the cleanup job. */
  private async discard(storageKey: string): Promise<void> {
    try {
      await this.storage.delete(storageKey);
    } catch (error) {
      this.logger.error(
        { err: error, storageKey },
        'Failed to delete a variant object; the cleanup job will remove it',
      );
    }
  }
}

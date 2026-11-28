import type { ImageVariant } from '../generated/prisma/client.js';
import {
  type ImageFormat,
  formatForMimeType,
} from '../images/image-formats.js';
import type { NormalizedTransformation } from './normalize.js';

export interface VariantResult {
  format: ImageFormat | null;
  mimeType: string | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
}

export interface VariantResponse {
  id: string;
  imageId: string;
  status: ImageVariant['status'];
  /** What was asked for, in its canonical form (defaults filled, fixed order). */
  transformation: NormalizedTransformation;
  /** What was produced. Null until the variant is COMPLETED. */
  result: VariantResult | null;
  error: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export function toVariantResponse(variant: ImageVariant): VariantResponse {
  const done =
    variant.status === 'COMPLETED' &&
    variant.mimeType !== null &&
    variant.sizeBytes !== null &&
    variant.width !== null &&
    variant.height !== null;

  return {
    id: variant.id,
    imageId: variant.imageId,
    status: variant.status,
    transformation: variant.operations as unknown as NormalizedTransformation,
    result: done
      ? {
          format: formatForMimeType(variant?.mimeType) ?? null,
          mimeType: variant.mimeType,
          sizeBytes: variant.sizeBytes,
          width: variant.width,
          height: variant.height,
        }
      : null,
    error: variant.error,
    createdAt: variant.createdAt,
    completedAt: variant.completedAt,
  };
}

import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

export interface TransformationProblem {
  operation?: string;
  message: string;
}

export function invalidTransformation(
  problems: TransformationProblem[],
): BadRequestException {
  console.log(problems)
  return new BadRequestException({
    message: 'The transformation is not valid.',
    errorCode: 'INVALID_TRANSFORMATION',
    errors: problems,
  });
}

export function cropOutOfBounds(message: string): UnprocessableEntityException {
  return new UnprocessableEntityException(message, {
    errorCode: 'CROP_OUT_OF_BOUNDS',
  });
}

export function outputTooLarge(
  width: number,
  height: number,
): UnprocessableEntityException {
  return new UnprocessableEntityException(
    `The result would be ${String(width)} x ${String(height)} pixels, which exceeds the limit.`,
    { errorCode: 'OUTPUT_TOO_LARGE' },
  );
}

export function transformationFailed(
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException(message, {
    errorCode: 'TRANSFORMATION_FAILED',
  });
}

export function variantNotFound(): NotFoundException {
  return new NotFoundException('Variant not found', {
    errorCode: 'VARIANT_NOT_FOUND',
  });
}

export function variantNotReady(status: string): ConflictException {
  return new ConflictException(
    `The variant is ${status.toLowerCase()}, so there is no file to download yet.`,
    { errorCode: 'VARIANT_NOT_READY' },
  );
}

export function variantLimitReached(max: number): UnprocessableEntityException {
  return new UnprocessableEntityException(
    `This image already has the maximum of ${String(max)} variants. Delete some to create more.`,
    { errorCode: 'VARIANT_LIMIT_REACHED' },
  );
}

/** Thrown when every transformation slot stayed busy for the whole wait. */
export class TransformBusyException extends ServiceUnavailableException {
  constructor(readonly retryAfterSeconds: number) {
    super('The server is busy with other transformations. Try again shortly.', {
      errorCode: 'TRANSFORM_BUSY',
    });
  }
}

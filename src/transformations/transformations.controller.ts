import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { Page } from '../common/pagination/cursor.js';
import { paginationQuerySchema } from '../common/pagination/pagination.schemas.js';
import type { PaginationQuery } from '../common/pagination/pagination.schemas.js';
import { downloadFilename } from '../images/download-filename.js';
import { ImageFileService } from '../images/image-file.service.js';
import {
  type FileQuery,
  type ImageIdParam,
  fileQuerySchema,
  imageIdParamSchema,
} from '../images/images.schemas.js';
import { variantNotFound } from './errors.js';
import {
  type TransformRequest,
  type VariantIdParam,
  transformRequestSchema,
  variantIdParamSchema,
} from './transformations.schemas.js';
import { TransformationsService } from './transformations.service.js';
import type { VariantResponse } from './variant-response.js';

@ApiTags('transformations')
@ApiBearerAuth()
@Controller()
export class TransformationsController {
  constructor(
    private readonly transformations: TransformationsService,
    private readonly files: ImageFileService,
  ) {}

  @Post('images/:id/transform')
  @ApiOperation({
    summary: 'Transform one of your images',
    description:
      'Returns 201 for a new variant, 200 when an identical one already exists, ' +
      'and 202 while an identical request is still running (poll the variant).',
  })
  async transform(
    @CurrentUser() user: AuthUser,
    @Param({ schema: imageIdParamSchema }) params: ImageIdParam,
    @Body({ schema: transformRequestSchema }) body: TransformRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { outcome, variant } = await this.transformations.transform(
      user,
      params.id,
      body,
    );
    const status =
      outcome === 'created' ? 201 : outcome === 'cached' ? 200 : 202;

    if (outcome !== 'cached') {
      reply.header('location', `/api/v1/variants/${variant.id}`);
    }
    await reply.status(status).send(variant);
  }

  @Get('images/:id/variants')
  @ApiOperation({
    summary: 'List the variants of one of your images, newest first',
  })
  list(
    @CurrentUser() user: AuthUser,
    @Param({ schema: imageIdParamSchema }) params: ImageIdParam,
    @Query({ schema: paginationQuerySchema }) query: PaginationQuery,
  ): Promise<Page<VariantResponse>> {
    return this.transformations.list(user, params.id, query);
  }

  @Get('variants/:variantId')
  @ApiOperation({ summary: 'Get a variant and its status' })
  get(
    @CurrentUser() user: AuthUser,
    @Param({ schema: variantIdParamSchema }) params: VariantIdParam,
  ): Promise<VariantResponse> {
    return this.transformations.get(user, params.variantId);
  }

  @Get('variants/:variantId/file')
  @ApiOperation({
    summary: 'Download the result of a variant',
    description:
      'Add `?download=true` for an attachment. Returns 409 until the variant is completed.',
  })
  async file(
    @CurrentUser() user: AuthUser,
    @Param({ schema: variantIdParamSchema }) params: VariantIdParam,
    @Query({ schema: fileQuerySchema }) query: FileQuery,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const variant = await this.transformations.findForFile(
      user,
      params.variantId,
    );

    await this.files.sendFile(
      request,
      reply,
      {
        id: variant.id,
        storageKey: variant.storageKey,
        mimeType: variant.mimeType,
        sizeBytes: variant.sizeBytes,
        // The cache key already identifies the exact transformation of the exact image.
        etag: `"${variant.cacheKey}"`,
        filename: downloadFilename(variant.originalFilename, variant.mimeType),
      },
      query.download === 'true',
      variantNotFound,
    );
  }

  @Delete('variants/:variantId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a variant and its file' })
  remove(
    @CurrentUser() user: AuthUser,
    @Param({ schema: variantIdParamSchema }) params: VariantIdParam,
  ): Promise<void> {
    return this.transformations.remove(user, params.variantId);
  }
}

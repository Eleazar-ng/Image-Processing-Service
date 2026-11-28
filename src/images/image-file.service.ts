import { Injectable, Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Image } from '../generated/prisma/client.js';
import { StorageService } from '../storage/storage.service.js';
import {
  buildContentDisposition,
  downloadFilename,
} from './download-filename.js';
import { matchesEtag } from './etag.js';
import { imageNotFound } from './image-errors.js';

/** A stored file ready to be served. */
export interface StoredFile {
  id: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  /** A quoted validator that changes whenever the bytes could change. */
  etag: string;
  /** The name to offer when the file is saved. */
  filename: string;
}

/** Streams stored files to the client with caching and download headers. */
@Injectable()
export class ImageFileService {
  private readonly logger = new Logger(ImageFileService.name);

  constructor(private readonly storage: StorageService) {}

  /** Serves an original image. Its checksum is its ETag. */
  send(
    request: FastifyRequest,
    reply: FastifyReply,
    image: Image,
    download: boolean,
  ): Promise<void> {
    return this.sendFile(
      request,
      reply,
      {
        id: image.id,
        storageKey: image.storageKey,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        etag: `"${image.checksum}"`,
        filename: downloadFilename(image.originalFilename, image.mimeType),
      },
      download,
    );
  }

  /**
   * Files never change once written, so the ETag lets a client that already
   * has the bytes get a 304 without us touching storage. The private,
   * no-cache policy still makes every request pass access control.
   * `missing` builds the error for a record whose object has vanished.
   */
  async sendFile(
    request: FastifyRequest,
    reply: FastifyReply,
    file: StoredFile,
    download: boolean,
    missing: () => Error = imageNotFound,
  ): Promise<void> {
    if (matchesEtag(request.headers['if-none-match'], file.etag)) {
      await reply
        .header('etag', file.etag)
        .header('cache-control', 'private, no-cache')
        .status(304)
        .send();
      return;
    }

    const object = await this.storage.get(file.storageKey);
    if (!object) {
      this.logger.error(
        { fileId: file.id, storageKey: file.storageKey },
        'A record exists but its object is missing from storage',
      );
      throw missing();
    }

    await reply
      .header('content-type', file.mimeType)
      .header('content-length', String(object.contentLength ?? file.sizeBytes))
      .header('etag', file.etag)
      .header('cache-control', 'private, no-cache')
      .header('x-content-type-options', 'nosniff')
      .header(
        'content-disposition',
        buildContentDisposition(
          download ? 'attachment' : 'inline',
          file.filename,
        ),
      )
      .send(object.body);
  }
}

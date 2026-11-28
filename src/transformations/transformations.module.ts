import { Module } from '@nestjs/common';
import { ImagesModule } from '../images/images.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { TransformEngine } from './transform-engine.service.js';
import { TransformationsController } from './transformations.controller.js';
import { TransformationsService } from './transformations.service.js';

@Module({
  imports: [PrismaModule, StorageModule, ImagesModule],
  controllers: [TransformationsController],
  providers: [TransformationsService, TransformEngine],
})
export class TransformationsModule {}

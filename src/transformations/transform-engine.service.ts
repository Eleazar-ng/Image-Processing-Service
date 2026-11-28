import { Injectable } from '@nestjs/common';
import { type TransformResult, runTransformation } from './engine.js';
import type { NormalizedTransformation } from './normalize.js';
import type { TransformPlan } from './plan.js';

/** The engine as an injectable, so tests can slow it down or make it fail. */
@Injectable()
export class TransformEngine {
  run(
    source: Buffer,
    transformation: NormalizedTransformation,
    plan: TransformPlan,
  ): Promise<TransformResult> {
    return runTransformation(source, transformation, plan);
  }
}

import { jobs } from '@/core/db/jobs';
import { type JobRunner, startJobRunner } from '@/core/jobs/runner';
import { imageWorkerSupported } from '@/core/workers/image-client';
import { livePipelineDeps } from './live';
import { createHandlers } from './pipeline';

/**
 * Start the §7.7 pipeline. Reached only by a dynamic import after boot, so the
 * runner, the handlers and everything they import stay out of the entry chunk.
 *
 * Where OffscreenCanvas is missing (Safari before 16.4, some in-app webviews)
 * no runner starts. Jobs stay queued, every card keeps the visual it was saved
 * with — each already valid, because the ladder is total (F-5) — and the work
 * runs on the first boot in a browser that can do it. Degrade the path, not
 * the product.
 */

let started: JobRunner | null | undefined;

export function startPipeline(): JobRunner | null {
  if (started !== undefined) return started;
  started = imageWorkerSupported()
    ? startJobRunner({
        queue: jobs,
        handlers: createHandlers(livePipelineDeps()),
        onError: (job, error) => console.warn(`[pipeline] ${job.kind} for ${job.cardId}:`, error),
      })
    : null;
  return started;
}

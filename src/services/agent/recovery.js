import { QUEUES } from '../../constants/events.js';
import { AgentRunRepository } from '../../modules/agent/agent.repository.js';
import { enqueueJob } from '../../queues/producers/job.producer.js';
import { logger } from '../../utils/logger.js';

/**
 * Boot-time recovery (report section 4.8). In-process BullMQ-less timers and
 * any run a worker had in memory are gone after a restart, so every run left
 * in 'queued' or 'running' is re-enqueued; processRun() itself finds and
 * repairs a step it left dangling in 'running' (the actual crash-mid-step
 * handling lives there, not here — this just gets the run processing again).
 * 'awaiting_approval' runs need no action: they resume when a decision is made.
 */
export async function recoverStaleAgentRuns() {
  const stale = await AgentRunRepository.findMany({ status: { $in: ['queued', 'running'] } });
  for (const run of stale) {
    await enqueueJob(
      QUEUES.AGENT,
      'process-agent-run',
      { runId: String(run._id) },
      { jobId: `agent-recover-${String(run._id)}-${Date.now()}`, attempts: 1 }
    );
  }
  if (stale.length > 0) {
    logger.info('Recovered agent runs left queued or running at boot', { count: stale.length });
  }
  return stale.length;
}

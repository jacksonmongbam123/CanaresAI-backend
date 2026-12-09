import { registerAllTools } from '../services/agent/tools/index.js';
import { processRun } from '../services/agent/orchestrator.js';
import { logger } from '../utils/logger.js';

export async function processAgentJob(data) {
  registerAllTools();
  try {
    await processRun(data.runId);
  } catch (err) {
    // processRun already records failures onto the run itself; this is a last-resort
    // guard so a bug in the engine can never crash the worker process.
    logger.error('Unhandled error processing agent run', {
      runId: data.runId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

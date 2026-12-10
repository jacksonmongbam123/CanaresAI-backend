import { registerAllTools } from '../services/agent/tools/index.js';
import { processRun } from '../services/agent/orchestrator.js';
import { getRunForDelivery, whatsappAgentBridge } from '../services/agent/whatsapp-bridge.service.js';
import { logger } from '../utils/logger.js';

const TERMINAL_OR_PAUSED = ['completed', 'failed', 'awaiting_approval'];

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
    return;
  }

  // Task 7: a run that came in over WhatsApp has nobody polling GET /runs/:id for
  // it, so the worker itself is what tells the user it's done (or paused, or
  // failed) — the orchestrator above is completely unaware this hook exists.
  try {
    const run = await getRunForDelivery(data.runId);
    if (run?.channel === 'whatsapp' && TERMINAL_OR_PAUSED.includes(run.status)) {
      await whatsappAgentBridge.deliverRunOutcome(run);
    }
  } catch (err) {
    logger.error('WhatsApp outcome delivery failed', {
      runId: data.runId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

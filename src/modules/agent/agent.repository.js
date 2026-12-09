import { CollectionRepository } from '../../utils/store.js';
import {
  AgentApprovalModel,
  AgentMemoryModel,
  AgentMessageModel,
  AgentRunModel,
  AgentStepModel,
  AgentThreadModel,
} from './models/agent.model.js';

export const AgentThreadRepository = new CollectionRepository('agentThreads', AgentThreadModel);
export const AgentMessageRepository = new CollectionRepository('agentMessages', AgentMessageModel);
export const AgentRunRepository = new CollectionRepository('agentRuns', AgentRunModel);
export const AgentStepRepository = new CollectionRepository('agentSteps', AgentStepModel);
export const AgentApprovalRepository = new CollectionRepository('agentApprovals', AgentApprovalModel);
export const AgentMemoryRepository = new CollectionRepository('agentMemories', AgentMemoryModel);

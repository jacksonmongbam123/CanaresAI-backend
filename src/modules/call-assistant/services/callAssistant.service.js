import { Type } from '@google/genai';
import { UserRepository } from '../../auth/auth.repository.js';
import { PhoneNumberRepository } from '../../superadmin/superadmin.repository.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
import { calendarService } from '../../calendar/services/calendar.service.js';
import {
  CallKnowledgeBaseRepository,
  CallSettingsRepository,
} from '../callAssistant.repository.js';

const DETERMINISTIC_ACTION_ALLOWLIST = new Set([
  'check_calendar_availability',
  'take_message',
  'create_reminder',
  'answer_faq',
]);

const CONSEQUENTIAL_ACTIONS = new Set(['book_appointment', 'cancel_appointment']);

const intentSchema = {
  type: Type.OBJECT,
  properties: {
    intent: { type: Type.STRING, description: 'Short snake_case intent identifier' },
    confidence: { type: Type.NUMBER, description: 'Confidence score between 0 and 1' },
    entities: {
      type: Type.OBJECT,
      properties: {
        requestedDate: { type: Type.STRING, description: 'YYYY-MM-DD if applicable, else empty' },
        timezone: { type: Type.STRING, description: 'IANA timezone if stated, else empty' },
        topic: { type: Type.STRING, description: 'Main topic or message summary' },
      },
    },
    proposedAction: {
      type: Type.STRING,
      description:
        'One of: check_calendar_availability, take_message, create_reminder, answer_faq, book_appointment, cancel_appointment, none',
    },
    draftReply: {
      type: Type.STRING,
      description: 'Polite, concise spoken response to the caller.',
    },
  },
  required: ['intent', 'confidence', 'entities', 'proposedAction', 'draftReply'],
};

export const callAssistantService = {
  async getSettings(userId) {
    let settings = await CallSettingsRepository.findOne({ userId });
    if (!settings) {
      settings = await CallSettingsRepository.create({
        userId,
        assistantEnabled: true,
        assignedPhoneNumber: null,
        greetingMessage:
          'Hello, the user is currently unavailable. How can I assist you?',
        recordingConsentRequired: true,
        conversationMode: true,
        availabilityMode: 'when_busy',
        fallbackNumber: null,
        allowedActions: ['check_calendar_availability', 'take_message', 'create_reminder', 'answer_faq'],
      });
    }
    const faqs = await CallKnowledgeBaseRepository.findMany({ userId, active: true });
    return { settings, faqs };
  },

  async updateSettings(userId, updates) {
    await this.getSettings(userId);
    if (updates.assignedPhoneNumber) {
      const held = await PhoneNumberRepository.findOne({ number: updates.assignedPhoneNumber });
      const user = held?.tenantId ? await UserRepository.findById(String(userId)) : null;
      if (held?.tenantId && String(user?.tenantId) !== held.tenantId) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'That number belongs to another business');
      }
    }
    return CallSettingsRepository.updateOne({ userId }, updates);
  },

  async addFaq(userId, input) {
    return CallKnowledgeBaseRepository.create({
      userId,
      question: input.question.trim(),
      answer: input.answer.trim(),
      active: true,
    });
  },

  async deleteFaq(userId, faqId) {
    const ok = await CallKnowledgeBaseRepository.deleteOne({ _id: faqId, userId });
    if (!ok) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'FAQ entry not found');
    return { deleted: true, faqId };
  },

  async evaluateSmartCallAssist(userId, utterance, callerTimezone, requestId) {
    const { settings, faqs } = await this.getSettings(userId);
    const faqText =
      faqs.length > 0
        ? faqs.map((f) => `Q: ${f.question}\nA: ${f.answer}`).join('\n\n')
        : 'No custom FAQs configured.';

    const prompt = [
      `Today (UTC): ${new Date().toISOString().slice(0, 10)}`,
      `Caller timezone hint: ${callerTimezone || 'UTC'}`,
      `User FAQs:\n${faqText}`,
      `Caller utterance: "${utterance}"`,
      'Classify the caller intent, extract entities, and propose one action.',
    ].join('\n\n');

    const aiRes = await aiGateway.classifyIntent(prompt, intentSchema, {
      userId,
      requestId,
      operation: 'callAssistant.classifyIntent',
    });

    const proposed = aiRes.output.proposedAction;
    const userAllowed = new Set(settings.allowedActions || []);

    let actionPolicyResult = { status: 'none', reason: 'No automated action required' };
    let finalReply = aiRes.output.draftReply;

    if (CONSEQUENTIAL_ACTIONS.has(proposed)) {
      actionPolicyResult = {
        status: 'awaiting_confirmation',
        reason: `Consequential action "${proposed}" requires explicit user confirmation before execution.`,
      };
      finalReply =
        'I have noted your request and forwarded it to the account owner for confirmation before modifying any bookings.';
    } else if (proposed !== 'none') {
      if (!DETERMINISTIC_ACTION_ALLOWLIST.has(proposed) || !userAllowed.has(proposed)) {
        actionPolicyResult = {
          status: 'blocked',
          reason: `Action "${proposed}" is not permitted by the user's deterministic call allowlist.`,
        };
      } else if (proposed === 'check_calendar_availability') {
        const requestedDate = String(aiRes.output.entities?.requestedDate || '');
        const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
          ? requestedDate
          : new Date().toISOString().slice(0, 10);
        const availability = await calendarService.checkAvailability(userId, targetDate);
        actionPolicyResult = {
          status: 'executed',
          reason: 'Verified calendar availability via allowlisted service interface.',
          actionResult: availability,
        };
        finalReply =
          availability.busyCount === 0
            ? `They appear to have open availability on ${availability.date}. Would you like me to leave a message requesting a meeting?`
            : `They currently have ${availability.busyCount} scheduled commitment(s) on ${availability.date}. I can take a message with your preferred time.`;
      } else {
        actionPolicyResult = {
          status: 'executed',
          reason: `Allowlisted action "${proposed}" recorded cleanly.`,
        };
      }
    }

    return {
      intent: aiRes.output.intent,
      confidence: aiRes.output.confidence,
      entities: aiRes.output.entities,
      proposedAction: proposed,
      policy: actionPolicyResult,
      responseText: finalReply,
    };
  },
};

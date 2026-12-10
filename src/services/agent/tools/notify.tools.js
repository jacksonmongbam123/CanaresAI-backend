import { z } from 'zod';
import { registerTool } from '../registry.js';
import { notificationService } from '../../../services/email/notification.service.js';

export function registerNotifyTools() {
  registerTool({
    name: 'notify.send_to_self',
    specialist: 'communication',
    description:
      "Send the user a notification (in-app, and by email if they have email notifications on) with a title and body. Use for anything the user should see even if they are not watching this conversation.",
    // Any outbound message is sensitive per the policy table (section 4.5), even one
    // addressed back to the user themselves rather than a third party.
    risk: 'sensitive',
    idempotent: false,
    args: z.object({ title: z.string().min(1).max(200), body: z.string().min(1).max(2000) }),
    async handler(ctx, args) {
      const idempotencyKey = `agent-notify-${ctx.runId}-${ctx.stepIndex}`;
      await notificationService.dispatch({
        userId: ctx.userId,
        type: 'system',
        title: args.title,
        body: args.body,
        idempotencyKey,
        metadata: { source: 'agent', runId: ctx.runId },
      });
      return { sent: true, title: args.title };
    },
    summarize(result) {
      return `Sent notification "${result.title}".`;
    },
  });
}

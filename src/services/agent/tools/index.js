import { registerAppointmentsTools } from './appointments.tools.js';
import { registerCalendarTools } from './calendar.tools.js';
import { registerCircleTools } from './circle.tools.js';
import { registerDocumentsTools } from './documents.tools.js';
import { registerNotesTools } from './notes.tools.js';
import { registerRemindersTools } from './reminders.tools.js';
import { registerTasksTools } from './tasks.tools.js';
import { registerNotifyTools } from './notify.tools.js';
import { registerPlannerTools } from './planner.tools.js';
import { registerOcrTools } from './ocr.tools.js';
import { registerCallsTools } from './calls.tools.js';
import { registerContactsTools } from './contacts.tools.js';
import { registerContactsSendTools } from './contacts-send.tools.js';
import { registerSmsTools } from './sms.tools.js';
import { registerWhatsappTools } from './whatsapp.tools.js';
import { registerWebTools } from './web.tools.js';
import { registerDelegateTools } from './delegate.tools.js';

let registered = false;

/**
 * Registers every built-in tool exactly once per process. Idempotent so it is
 * safe to call from both app boot and a test file that imports it directly.
 *
 * ocr.tools.js only exposes *read* access to OCR records the user already
 * has (extracted text), plus re-running extraction on an already-uploaded
 * image — never uploading a new image. Subscription-changing tools are
 * still deliberately never registered here (report section 9.5) —
 * payments/plan changes are never exposed to the model.
 *
 * calls.place_call, appointments.request, sms.send and WhatsApp sending
 * (whatsapp.tools.js) *are* registered — outbound calling was previously
 * withheld here for cost and hardening reasons, and SMS sending simply
 * hadn't been built — but only
 * behind risk: 'sensitive', which policy.js makes an unconditional approval
 * gate: the user must tap Approve before Twilio is ever asked to dial or
 * text, no matter what the model says or what autonomy setting is in
 * effect. See each tool file's own header comment for details.
 */
export function registerAllTools() {
  if (registered) return;
  registerCalendarTools();
  registerCircleTools();
  registerDocumentsTools();
  registerNotesTools();
  registerRemindersTools();
  registerTasksTools();
  registerNotifyTools();
  registerPlannerTools();
  registerOcrTools();
  registerCallsTools();
  registerAppointmentsTools();
  registerContactsTools();
  registerContactsSendTools();
  registerSmsTools();
  registerWhatsappTools();
  registerWebTools();
  // Task 5 (multi-agent coordination): one delegate.* tool per specialist, registered
  // last so every specialist's own tools (above) already exist for registry.js to group.
  registerDelegateTools();
  registered = true;
}

import { registerCalendarTools } from './calendar.tools.js';
import { registerDocumentsTools } from './documents.tools.js';
import { registerNotesTools } from './notes.tools.js';
import { registerRemindersTools } from './reminders.tools.js';
import { registerNotifyTools } from './notify.tools.js';
import { registerOcrTools } from './ocr.tools.js';
import { registerCallsTools } from './calls.tools.js';
import { registerWhatsappTools } from './whatsapp.tools.js';
import { registerWebTools } from './web.tools.js';
import { registerDelegateTools } from './delegate.tools.js';

let registered = false;

/**
 * Registers every built-in tool exactly once per process. Idempotent so it is
 * safe to call from both app boot and a test file that imports it directly.
 *
 * calls.tools.js and ocr.tools.js only expose *read* access to call/OCR records
 * the user already has (summaries, transcripts, caller intent, extracted text)
 * plus re-running extraction on an already-uploaded image — never placing a
 * call or uploading a new image. Outbound call placement and
 * subscription-changing tools are still deliberately never registered here
 * (report section 4.4 / section 9.5) — payments/plan changes are never
 * exposed to the model, and placing a real phone call has its own cost and
 * hardening needs that haven't been done yet.
 *
 * WhatsApp sending (whatsapp.tools.js) *is* registered, but only behind
 * risk: 'sensitive', which policy.js makes an unconditional approval gate —
 * see that file's own header comment for why this is safe to expose.
 */
export function registerAllTools() {
  if (registered) return;
  registerCalendarTools();
  registerDocumentsTools();
  registerNotesTools();
  registerRemindersTools();
  registerNotifyTools();
  registerOcrTools();
  registerCallsTools();
  registerWhatsappTools();
  registerWebTools();
  // Task 5 (multi-agent coordination): one delegate.* tool per specialist, registered
  // last so every specialist's own tools (above) already exist for registry.js to group.
  registerDelegateTools();
  registered = true;
}

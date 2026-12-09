import { registerCalendarTools } from './calendar.tools.js';
import { registerDocumentsTools } from './documents.tools.js';
import { registerNotesTools } from './notes.tools.js';
import { registerRemindersTools } from './reminders.tools.js';
import { registerNotifyTools } from './notify.tools.js';

let registered = false;

/**
 * Registers every built-in tool exactly once per process. Idempotent so it is
 * safe to call from both app boot and a test file that imports it directly.
 * WhatsApp, telephony and subscription-changing tools are deliberately never
 * registered here (report section 4.4 / section 9.5) — the shared inbox and
 * unreviewed auto-reply need their own hardening first, and payments/plan
 * changes are never exposed to the model.
 */
export function registerAllTools() {
  if (registered) return;
  registerCalendarTools();
  registerDocumentsTools();
  registerNotesTools();
  registerRemindersTools();
  registerNotifyTools();
  registered = true;
}

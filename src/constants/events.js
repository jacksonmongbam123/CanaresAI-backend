export const QUEUES = {
  AI_CALL: 'ai-call-queue',
  DOCUMENT: 'document-queue',
  EMBEDDING: 'embedding-queue',
  OCR: 'ocr-queue',
  REMINDER: 'reminder-queue',
  NOTIFICATION: 'notification-queue',
  CALENDAR_SYNC: 'calendar-sync-queue',
};

export const SOCKET_EVENTS = {
  NOTIFICATION_NEW: 'notification:new',
  DOCUMENT_PROCESSING: 'document:processing',
  DOCUMENT_COMPLETED: 'document:completed',
  OCR_COMPLETED: 'ocr:completed',
  CALL_INCOMING: 'call:incoming',
  CALL_STATUS: 'call:status',
  CALL_COMPLETED: 'call:completed',
  REMINDER_TRIGGERED: 'reminder:triggered',
  CALENDAR_UPDATED: 'calendar:updated',
};

export const SUBSCRIPTION_PLANS = {
  free: {
    id: 'free',
    name: 'Starter',
    monthlyPriceUsd: 0,
    limits: {
      maxDocuments: 25,
      maxFileSizeBytes: 10 * 1024 * 1024,
      maxOcrJobsPerMonth: 50,
      maxAiTokensPerMonth: 250_000,
      maxCallMinutesPerMonth: 30,
      maxReminders: 100,
    },
    features: ['Document Intelligence & RAG Chat', 'OCR Image Extraction', 'Natural Language Reminders'],
  },
  pro: {
    id: 'pro',
    name: 'Pro Assistant',
    monthlyPriceUsd: 29,
    limits: {
      maxDocuments: 500,
      maxFileSizeBytes: 25 * 1024 * 1024,
      maxOcrJobsPerMonth: 1000,
      maxAiTokensPerMonth: 5_000_000,
      maxCallMinutesPerMonth: 500,
      maxReminders: 2500,
    },
    features: ['All Starter capabilities', 'AI Call Assistant & Smart Call Assist', 'Unified Google Calendar Sync'],
  },
  enterprise: {
    id: 'enterprise',
    name: 'Enterprise Operations',
    monthlyPriceUsd: 149,
    limits: {
      maxDocuments: 10_000,
      maxFileSizeBytes: 50 * 1024 * 1024,
      maxOcrJobsPerMonth: 25_000,
      maxAiTokensPerMonth: 50_000_000,
      maxCallMinutesPerMonth: 10_000,
      maxReminders: 50_000,
    },
    features: ['Dedicated Worker Concurrency', 'Audit Trails & Custom Retention', 'Priority Telephony Routing'],
  },
};

# My Smart Assistant AI — MERN Backend (JavaScript)

Modular monolith backend built with **Node.js (ES Modules), Express, MongoDB (Mongoose), Redis, BullMQ, Socket.IO, Zod, and Google Gemini AI**.

## Product Capabilities
1. **AI Call Assistant** — Telephony webhooks, call recording storage keys, transcripts, AI summaries, and real-time call lifecycle updates.
2. **Smart Call Assist** — Structured caller intent classification routed through a deterministic allowlist and permission check.
3. **Document Intelligence** — Validated file uploads, private storage, background text extraction, AI summarization, and classification.
4. **Interactive Document Chat (RAG)** — Semantic chunking, `gemini-embedding-2` embeddings, strict `userId` + `documentId` retrieval filtering, citation tracking, and prompt-injection safeguards.
5. **AI Image-to-Text (OCR)** — Receipt/note image uploads, vision OCR extraction with confidence tracking, structured field normalization, and review/correction workflow.
6. **Unified AI Calendar** — Internal + Google Calendar OAuth 2.0 integration (encrypted refresh tokens at rest), UTC + IANA timezone support, recurrence, and overlap conflict detection.
7. **Natural Language AI Reminders** — NLP date/time/intent parsing, IANA timezone resolution, BullMQ delayed scheduling, recurrence occurrences, and multi-channel notifications.

## Running Standalone JavaScript Backend
```bash
# Development API server
npm run backend:dev

# Dedicated background worker process
npm run backend:worker

# Full Docker Compose stack (API + Worker + MongoDB + Redis)
docker compose -f backend/docker-compose.yml up --build
```

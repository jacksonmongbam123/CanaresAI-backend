import { WebSocketServer } from 'ws';
import { isValidRelayToken } from '../services/telephony/relayToken.js';
import { callConversationService } from '../modules/calls/services/callConversation.service.js';
import { logger } from '../utils/logger.js';
import { initPlivoStreamServer, STREAM_PATH } from './plivoStream.ws.js';

/**
 * Bridge for Twilio Conversation Relay (the 'relay' voiceEngine option).
 *
 * Twilio opens this WebSocket per call and does the speech-to-text and
 * text-to-speech itself, so the only traffic here is small JSON turns —
 * never raw audio. Protocol (Twilio's, not ours): the client sends
 * {type:'setup', callSid,...} once on connect, then {type:'prompt',
 * voicePrompt} for every caller utterance; we reply with
 * {type:'text', token, last:true} to have it spoken, or {type:'end'} to
 * hang up. See callConversationService.relayTurn for the shared AI logic
 * this also uses for the regular <Gather> path.
 */
export function initRelayWebSocketServer(httpServer) {
  // Two call sockets share the server: each takes only its own path (a second
  // `server:` socket server would refuse the other's connections).
  const wss = new WebSocketServer({ noServer: true });
  const plivo = initPlivoStreamServer();
  httpServer.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/ws/telephony/relay') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else if (pathname === STREAM_PATH) {
      plivo.upgrade(req, socket, head);
    }
  });

  wss.on('connection', (ws) => {
    let callSid = null;

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      try {
        if (msg.type === 'setup') {
          const id = String(msg.callSid || '');
          if (!isValidRelayToken(id, msg.customParameters?.token)) {
            logger.warn('Rejected a Conversation Relay socket without a valid token', { callSid: id });
            ws.close(1008, 'Unauthorized');
            return;
          }
          callSid = id;
          return;
        }

        if (msg.type === 'prompt' && callSid) {
          const { reply, endCall } = await callConversationService.relayTurn(
            callSid,
            String(msg.voicePrompt || ''),
            msg.requestId
          );
          ws.send(JSON.stringify({ type: 'text', token: reply, last: true }));
          if (endCall) {
            ws.send(JSON.stringify({ type: 'end' }));
            ws.close();
          }
          return;
        }

        // 'interrupt' (caller talked over the assistant) and any other Twilio
        // event types need no server-side action — Twilio manages the audio.
      } catch (err) {
        logger.error('Conversation Relay message failed', {
          callSid,
          error: err instanceof Error ? err.message : String(err),
        });
        try {
          ws.send(
            JSON.stringify({ type: 'text', token: 'Sorry, I had trouble there. Please hold.', last: true })
          );
        } catch {
          // socket already closing; nothing more to do
        }
      }
    });

    ws.on('error', (err) => {
      logger.warn('Conversation Relay socket error', { callSid, error: err.message });
    });
  });

  logger.info('Conversation Relay WebSocket server mounted at /ws/telephony/relay');
  return wss;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidRecordingToken, recordingLink, withRecording } from '../src/modules/calls/services/recordings.js';
import { toPlivoXml } from '../src/services/telephony/plivo.adapter.js';

const conversation = '<Response>\n  <Gather input="speech" action="https://x.test/api/v1/webhooks/telephony/gather"></Gather>\n</Response>';

test('a conversation is recorded without announcing it', () => {
  const out = withRecording(conversation, 'https://x.test/api/v1/webhooks/telephony/incoming');
  assert.match(out, /<Start><Recording recordingStatusCallback="https:\/\/x\.test\/api\/v1\/webhooks\/telephony\/recording"/);
  assert.doesNotMatch(out, /being recorded/);
  const old = conversation.replace('</Gather>', '<Say>Hello. This call may be recorded. How can I help?</Say></Gather>');
  assert.match(withRecording(old, 'https://x.test/a'), /<Say>Hello\. How can I help\?<\/Say>/);
  const plivo = toPlivoXml(out, { requestUrl: 'https://x.test/api/v1/webhooks/plivo/incoming' });
  assert.match(plivo, /<Record recordSession="true"[^>]*plivo\/recording/);
  assert.doesNotMatch(plivo, /<Start>/);
});

test('forwarded and rejected calls are not recorded', () => {
  const forwarded = '<Response><Dial>+911234567890</Dial></Response>';
  assert.equal(withRecording(forwarded, 'https://x.test/a'), forwarded);
});

test('a recording link works only for its own call and until it expires', () => {
  const url = new URL(recordingLink('abc'));
  const expires = url.searchParams.get('expires');
  const token = url.searchParams.get('token');
  assert.ok(isValidRecordingToken('abc', expires, token));
  assert.ok(!isValidRecordingToken('other', expires, token));
  assert.ok(!isValidRecordingToken('abc', String(Date.now() - 1), token));
});

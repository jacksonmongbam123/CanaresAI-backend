import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toPlivoXml, toTwilioPayload } from '../src/services/telephony/plivo.adapter.js';
import { telephonyAdapter } from '../src/services/telephony/telephony.adapter.js';

const base = 'https://x.test/api/v1/webhooks/telephony';

describe('Plivo calls', () => {
  it('maps a forwarded call to the Twilio field names', () => {
    const p = toTwilioPayload({ CallUUID: 'u', From: '919448066046', To: '918000000000', ForwardedFrom: '919000000000', Speech: 'hi' });
    assert.deepEqual([p.CallSid, p.From, p.To, p.ForwardedFrom, p.SpeechResult], ['u', '+919448066046', '+918000000000', '+919000000000', 'hi']);
  });

  it('turns a gathered greeting into Speak and a recorded reply on the Plivo routes', () => {
    const xml = toPlivoXml(
      telephonyAdapter.buildGatherTwiml({ prompt: 'Hello', actionUrl: `${base}/gather`, noInputUrl: `${base}/gather?noinput=1` }),
      { requestUrl: `${base}/incoming` }
    );
    assert.match(xml, /<Record action="https:\/\/x\.test\/api\/v1\/webhooks\/plivo\/gather\?noinput=1"/);
    assert.match(xml, /<Speak voice="Polly\.Aditi" language="en-IN">Hello<\/Speak>/);
    assert.match(xml, /plivo\/gather\?noinput=1<\/Redirect>/);
    assert.doesNotMatch(xml, /Gather|GetInput|<Say/);
  });
});

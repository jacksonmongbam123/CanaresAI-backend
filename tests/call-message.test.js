// calls.place_call with something to say: the message is spoken when the callee
// answers, and an Indian number typed as "+9876543210" is dialled with +91.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';
import { toDialablePhoneNumber } from '../src/utils/phone.js';

let h;
let service;
const placed = [];

before(async () => {
  h = await startHarness();
  const { twilioRestAdapter } = await import('../src/services/telephony/twilioRest.adapter.js');
  twilioRestAdapter.createCall = async (args) => {
    placed.push(args);
    return { sid: `CAmsg${Date.now()}${placed.length}`, status: 'queued' };
  };
  ({ callsService: service } = await import('../src/modules/calls/services/calls.service.js'));
});
after(async () => {
  await h.stop();
});

async function answer(message) {
  const user = await h.newUser();
  await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: '+15553000001' } });
  const me = (await h.api('GET', '/auth/me', { token: user.token })).data;
  const call = await service.placeOutboundCall(String((me.user ?? me)._id ?? (me.user ?? me).id), {
    phoneNumber: '+7204074692',
    message,
  });
  return h.twilio('incoming', { CallSid: call.providerCallId, To: '+917204074692', From: '+15553000001' });
}

describe('dialable numbers', () => {
  it('adds 91 to an Indian mobile and leaves real international numbers alone', () => {
    assert.equal(toDialablePhoneNumber('+7204074692'), '+917204074692');
    assert.equal(toDialablePhoneNumber('72040 74692'), '+917204074692');
    assert.equal(toDialablePhoneNumber('+917204074692'), '+917204074692');
    assert.equal(toDialablePhoneNumber('+6591234567'), '+6591234567');
    assert.equal(toDialablePhoneNumber('+9607771234'), '+9607771234');
    assert.equal(toDialablePhoneNumber('+15551230088'), '+15551230088');
  });
});

describe('a call with a message', () => {
  it('speaks the message before listening', async () => {
    const res = await answer('Please call me back at 7 pm.');
    assert.equal(placed.at(-1).to, '+917204074692');
    assert.equal(res.status, 200);
    const said = res.text.indexOf('Please call me back at 7 pm.');
    assert.ok(said > -1, res.text);
    assert.ok(said < res.text.indexOf('<Gather'), 'said outside <Gather>, so it is not cut off');
  });

  it('keeps the usual greeting when there is no message', async () => {
    const res = await answer(undefined);
    assert.ok(!res.text.includes('with a message'), res.text);
  });
});

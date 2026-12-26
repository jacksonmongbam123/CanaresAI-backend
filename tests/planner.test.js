import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPlan } from '../src/services/agent/planner.js';

test('everyday one-line requests skip the extra planning call', () => {
  assert.equal(needsPlan('remind Pradeep to call me at 7pm'), false);
  assert.equal(needsPlan('send a whatsapp to all contacts starting with A'), false);
});

test('multi-step requests are still planned', () => {
  assert.equal(needsPlan('find a dentist nearby, then call them and add it to my calendar'), true);
});

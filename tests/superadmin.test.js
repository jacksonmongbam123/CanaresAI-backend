import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sleep, startHarness } from './helpers/harness.js';

let h;
let boss;
let outsider;

before(async () => {
  h = await startHarness();
  boss = await h.newUser();
  outsider = await h.newUser();
  process.env.SUPERADMIN_EMAILS = `${boss.email},${outsider.email}`;
  const { promoteSuperAdmins } = await import('../src/modules/auth/services/auth.service.js');
  await promoteSuperAdmins();
});
after(async () => h.stop());

const admin = (method, route, body) => h.api(method, `/superadmin${route}`, { token: boss.token, body });

describe('superadmin', () => {
  let tenant;
  let member;
  let number;

  it('promotes only the first administrator or a verified account', async () => {
    assert.equal((await admin('GET', '/overview')).status, 200);
    assert.equal((await h.api('GET', '/superadmin/overview', { token: outsider.token })).status, 403);
    assert.equal((await h.api('GET', '/superadmin/overview')).status, 401);
  });

  it('creates a tenant with a signed-in-ready account', async () => {
    const res = await admin('POST', '/tenants', { name: 'Acme', owner: { name: 'Asha', email: 'asha@acme.test' } });
    assert.equal(res.status, 201, res.text);
    tenant = res.data.tenant;
    member = res.data.account.user;
    const login = await h.api('POST', '/auth/login', { body: { email: member.email, password: res.data.account.password } });
    assert.equal(login.status, 200);
    member.token = login.data.accessToken;
    member.password = res.data.account.password;
    assert.equal((await h.api('GET', '/superadmin/users', { token: member.token })).status, 403);
  });

  it('assigns a number to the tenant and uses it', async () => {
    const added = await admin('POST', '/numbers', { number: '+919812300000', provider: 'twilio' });
    assert.equal(added.status, 201, added.text);
    number = added.data;
    const wrong = await admin('PATCH', `/numbers/${number.id}`, { tenantId: tenant.id, uses: ['forwarding'] });
    assert.equal(wrong.status, 400);
    const res = await admin('PATCH', `/numbers/${number.id}`, { tenantId: tenant.id, uses: ['voice', 'sms', 'whatsapp'] });
    assert.equal(res.status, 200, res.text);
    const { assignmentOf, numberFor } = await import('../src/services/telephony/numbers.js');
    assert.equal(await numberFor(member.id, 'sms'), '+919812300000');
    assert.equal(await numberFor(outsider.id, 'sms'), null);
    assert.equal((await assignmentOf('whatsapp:+919812300000', 'whatsapp')).ownerUserId, member.id);
  });

  it('stops another account claiming a tenant’s number', async () => {
    const res = await h.api('PUT', '/call-settings', { token: outsider.token, body: { assignedPhoneNumber: '+919812300000' } });
    assert.equal(res.status, 403, res.text);
    const own = await h.api('PUT', '/call-settings', { token: member.token, body: { assignedPhoneNumber: '+919812300000' } });
    assert.equal(own.status, 200, own.text);
  });

  it('logs signed-in requests without query strings', async () => {
    await h.api('GET', '/users/profile?secret=1', { token: member.token });
    await sleep(100);
    const res = await admin('GET', `/logs/activity?tenantId=${tenant.id}`);
    assert.equal(res.status, 200, res.text);
    assert.ok(res.data.rows.some((r) => r.path === '/api/v1/users/profile'));
    assert.ok(!res.text.includes('secret=1'));
    assert.ok((await admin('GET', '/logs/sessions')).data.sessions.some((s) => s.userId === member.id));
    assert.equal((await admin('GET', `/users/${member.id}/records`)).status, 200);
  });

  it('suspends and restores a tenant', async () => {
    assert.equal((await admin('PATCH', `/tenants/${tenant.id}`, { status: 'suspended' })).status, 200);
    assert.equal((await h.api('GET', '/users/profile', { token: member.token })).status, 401);
    const login = () => h.api('POST', '/auth/login', { body: { email: member.email, password: member.password } });
    assert.equal((await login()).status, 401);
    await admin('PATCH', `/tenants/${tenant.id}`, { status: 'active' });
    assert.equal((await login()).status, 200);
    const reset = await admin('POST', `/users/${member.id}/password`);
    assert.equal((await login()).status, 401);
    assert.ok(reset.data.password.length >= 10);
  });

  it('reports billing and keeps entered bills', async () => {
    const month = new Date().toISOString().slice(0, 7);
    const made = await admin('POST', '/billing/bills', { service: 'Render', month, amount: 600 });
    assert.equal(made.status, 201, made.text);
    const res = await admin('GET', `/billing?month=${month}`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.manual[0].service, 'Render');
    assert.equal(res.data.plivo.configured, false);
    assert.equal((await admin('GET', '/billing?month=nope')).status, 400);
  });

  it('writes nothing outside the schemas', () => {
    assert.deepEqual(h.schemaViolations, []);
  });
});

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, closeDb } = require('./helpers/setup');
const { createUser, loginAgent, TEST_PASSWORD } = require('./helpers/users');
const request = require('supertest');
const app = require('../server');

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test('rejects login with a wrong password', async () => {
  await createUser('Alice Salesman', 'salesman');
  const res = await request(app).post('/api/auth/login').send({ name: 'Alice Salesman', password: 'wrong-password' });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'invalid_credentials');
});

test('rejects login for a name that does not exist', async () => {
  const res = await request(app).post('/api/auth/login').send({ name: 'Nobody Here', password: 'whatever123' });
  assert.equal(res.status, 401);
});

test('logs in with correct credentials and reports the session via /me', async () => {
  const user = await createUser('Bob Salesman', 'salesman');
  const agent = await loginAgent(request, app, 'Bob Salesman');
  const me = await agent.get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, user.id);
  assert.equal(me.body.user.role, 'salesman');
});

test('/me reports null when not logged in', async () => {
  const res = await request(app).get('/api/auth/me');
  assert.equal(res.status, 200);
  assert.equal(res.body.user, null);
});

test('logout clears the session', async () => {
  await createUser('Carol Admin', 'admin');
  const agent = await loginAgent(request, app, 'Carol Admin');
  await agent.post('/api/auth/logout');
  const me = await agent.get('/api/auth/me');
  assert.equal(me.body.user, null);
});

test('roster lists only salesmen, never admins', async () => {
  await createUser('Dana Admin', 'admin');
  await createUser('Eve Salesman', 'salesman');
  const res = await request(app).get('/api/auth/roster');
  assert.deepEqual(res.body.salesmen, ['Eve Salesman']);
});

test('a protected route 401s with no session', async () => {
  const res = await request(app).get('/api/leads');
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'not_authenticated');
});

test('password change requires the current password to be correct', async () => {
  await createUser('Frank Salesman', 'salesman');
  const agent = await loginAgent(request, app, 'Frank Salesman');
  const bad = await agent.put('/api/auth/password').send({ currentPassword: 'nope', newPassword: 'new-password-123' });
  assert.equal(bad.status, 401);
  const good = await agent.put('/api/auth/password').send({ currentPassword: TEST_PASSWORD, newPassword: 'new-password-123' });
  assert.equal(good.status, 200);
});

test('password change rejects a new password under 8 characters', async () => {
  await createUser('Grace Salesman', 'salesman');
  const agent = await loginAgent(request, app, 'Grace Salesman');
  const res = await agent.put('/api/auth/password').send({ currentPassword: TEST_PASSWORD, newPassword: 'short' });
  assert.equal(res.status, 400);
});

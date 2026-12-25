const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, closeDb } = require('./helpers/setup');
const { createUser, loginAgent } = require('./helpers/users');
const request = require('supertest');
const app = require('../server');

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test('a salesman cannot add a team member', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const res = await agent.post('/api/team').send({ name: 'New Guy', password: 'password123' });
  assert.equal(res.status, 403);
});

test('an admin can add a salesman, and the new password must be at least 8 characters', async () => {
  await createUser('AdminUser', 'admin');
  const agent = await loginAgent(request, app, 'AdminUser');
  const tooShort = await agent.post('/api/team').send({ name: 'New Guy', password: 'short' });
  assert.equal(tooShort.status, 400);
  const ok = await agent.post('/api/team').send({ name: 'New Guy', password: 'password123' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.user.role, 'salesman');
});

test('an admin cannot remove themselves', async () => {
  const admin = await createUser('AdminUser', 'admin');
  const agent = await loginAgent(request, app, 'AdminUser');
  const res = await agent.delete('/api/team/' + admin.id);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'cannot_remove_self');
});

test('removing a salesman with leads on file is blocked, to protect historical records', async () => {
  await createUser('AdminUser', 'admin');
  const salesman = await createUser('Alice', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const adminAgent = await loginAgent(request, app, 'AdminUser');
  const res = await adminAgent.delete('/api/team/' + salesman.id);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'has_records');
});

test('removing a salesman with no records succeeds', async () => {
  await createUser('AdminUser', 'admin');
  const salesman = await createUser('Alice', 'salesman');
  const adminAgent = await loginAgent(request, app, 'AdminUser');
  const res = await adminAgent.delete('/api/team/' + salesman.id);
  assert.equal(res.status, 200);
});

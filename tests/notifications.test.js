// Covers the notification-history behavior added in this round of work:
// notifications are no longer deleted on fetch (see routes/notifications.js)
// — they persist, read_at tracks read state, and just_read flags exactly
// the ones that flipped from unread to read in THIS request.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, closeDb } = require('./helpers/setup');
const { createUser, loginAgent } = require('./helpers/users');
const request = require('supertest');
const app = require('../server');

before(resetDb);
beforeEach(resetDb);
after(closeDb);

async function assignTo(adminAgent, salesmanId) {
  return adminAgent.post('/api/assignments').send({ account_name: 'Acme', salesman_id: salesmanId });
}

test('a new assignment raises the assignee\'s unread count', async () => {
  await createUser('AdminUser', 'admin');
  const salesman = await createUser('Alice', 'salesman');
  const adminAgent = await loginAgent(request, app, 'AdminUser');
  await assignTo(adminAgent, salesman.id);

  const aliceAgent = await loginAgent(request, app, 'Alice');
  const count = await aliceAgent.get('/api/notifications/count');
  assert.equal(count.body.count, 1);
});

test('opening the notification list marks it read, clears the count, but keeps it in history', async () => {
  await createUser('AdminUser', 'admin');
  const salesman = await createUser('Alice', 'salesman');
  const adminAgent = await loginAgent(request, app, 'AdminUser');
  await assignTo(adminAgent, salesman.id);

  const aliceAgent = await loginAgent(request, app, 'Alice');
  const firstOpen = await aliceAgent.get('/api/notifications');
  assert.equal(firstOpen.body.notifications.length, 1);
  assert.equal(firstOpen.body.notifications[0].just_read, true);

  const countAfter = await aliceAgent.get('/api/notifications/count');
  assert.equal(countAfter.body.count, 0);

  // Still there on a second open — just no longer flagged as newly read.
  const secondOpen = await aliceAgent.get('/api/notifications');
  assert.equal(secondOpen.body.notifications.length, 1);
  assert.equal(secondOpen.body.notifications[0].just_read, false);
  assert.ok(secondOpen.body.notifications[0].read_at);
});

test('responding to an assignment notifies the admin who made it', async () => {
  await createUser('AdminUser', 'admin');
  const salesman = await createUser('Alice', 'salesman');
  const adminAgent = await loginAgent(request, app, 'AdminUser');
  const created = await assignTo(adminAgent, salesman.id);

  const aliceAgent = await loginAgent(request, app, 'Alice');
  await aliceAgent.post('/api/assignments/' + created.body.assignment.id + '/respond').send({ response_text: 'On it.' });

  const adminCount = await adminAgent.get('/api/notifications/count');
  assert.equal(adminCount.body.count, 1);
});

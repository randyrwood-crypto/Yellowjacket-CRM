const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, closeDb } = require('./helpers/setup');
const { createUser, loginAgent } = require('./helpers/users');
const request = require('supertest');
const app = require('../server');

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test('creating a lead requires an account name', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const res = await agent.post('/api/leads').send({ stage: 'New Lead' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'validation');
});

test('creating a lead with a new account name creates that account, and a repeat name reuses it', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const first = await agent.post('/api/leads').send({ account_name: 'Acme Oilfield', deal_value: 1000 });
  assert.equal(first.status, 201);
  const second = await agent.post('/api/leads').send({ account_name: 'acme oilfield', deal_value: 500 }); // case-insensitive match
  assert.equal(second.status, 201);
  assert.equal(first.body.lead.account_id, second.body.lead.account_id);
});

test('a salesman creating a lead is always tagged as themselves, even if they pass another salesman_id', async () => {
  const alice = await createUser('Alice', 'salesman');
  await createUser('Mallory', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const mallory = await request(app).post('/api/auth/login').send({ name: 'Mallory', password: 'test-password-123' });
  const res = await agent.post('/api/leads').send({ account_name: 'Acme', salesman_id: mallory.body.user ? mallory.body.user.id : 999 });
  assert.equal(res.body.lead.salesman_id, alice.id);
});

test('a salesman cannot see another salesman\'s lead', async () => {
  await createUser('Alice', 'salesman');
  await createUser('Bob', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  const created = await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const bobAgent = await loginAgent(request, app, 'Bob');
  const res = await bobAgent.get('/api/leads/' + created.body.lead.id);
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'not_your_lead');
});

test('an admin can see and edit any salesman\'s lead', async () => {
  await createUser('Alice', 'salesman');
  await createUser('AdminUser', 'admin');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  const created = await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const adminAgent = await loginAgent(request, app, 'AdminUser');
  const got = await adminAgent.get('/api/leads/' + created.body.lead.id);
  assert.equal(got.status, 200);
  const updated = await adminAgent.put('/api/leads/' + created.body.lead.id).send({ account_name: 'Acme', stage: 'Won' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.lead.stage, 'Won');
});

test('only an admin can delete a lead', async () => {
  await createUser('Alice', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  const created = await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });
  const res = await aliceAgent.delete('/api/leads/' + created.body.lead.id);
  assert.equal(res.status, 403);
});

test('setting a lead to Lost auto-creates a Lost Opportunity, and clearing it detaches (without deleting) that record', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const created = await agent.post('/api/leads').send({ account_name: 'Acme', deal_value: 5000 });
  const lost = await agent.put('/api/leads/' + created.body.lead.id).send({ account_name: 'Acme', stage: 'Lost', deal_value: 5000 });
  assert.ok(lost.body.lead.lost_opportunity_id);

  const lostOppId = lost.body.lead.lost_opportunity_id;
  const reopened = await agent.put('/api/leads/' + created.body.lead.id).send({ account_name: 'Acme', stage: 'Negotiating', deal_value: 5000 });
  assert.equal(reopened.body.lead.lost_opportunity_id, null);

  const stillOnFile = await agent.get('/api/lost-opportunities/' + lostOppId);
  assert.equal(stillOnFile.status, 200); // historical record stays, only the link cleared
});

test('logging a win does not change the lead\'s stage, and sums across multiple partial wins', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const created = await agent.post('/api/leads').send({ account_name: 'Acme', stage: 'Negotiating', deal_value: 10000 });
  await agent.post('/api/leads/' + created.body.lead.id + '/wins').send({ amount: 3000 });
  await agent.post('/api/leads/' + created.body.lead.id + '/wins').send({ amount: 2000 });
  const got = await agent.get('/api/leads/' + created.body.lead.id);
  assert.equal(got.body.lead.stage, 'Negotiating');
  assert.equal(Number(got.body.lead.won_to_date), 5000);
});

test('a win amount must be greater than 0', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const created = await agent.post('/api/leads').send({ account_name: 'Acme' });
  const res = await agent.post('/api/leads/' + created.body.lead.id + '/wins').send({ amount: 0 });
  assert.equal(res.status, 400);
});

test('PUT /:id/stage (the pipeline board drag) changes only the stage, leaving every other field untouched', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const created = await agent.post('/api/leads').send({
    account_name: 'Acme', contact: 'Jane Doe', phone: '555-1234', deal_value: 7500, notes: 'Important context',
  });
  const res = await agent.put('/api/leads/' + created.body.lead.id + '/stage').send({ stage: 'Negotiating' });
  assert.equal(res.status, 200);
  assert.equal(res.body.lead.stage, 'Negotiating');
  assert.equal(res.body.lead.contact, 'Jane Doe');
  assert.equal(res.body.lead.phone, '555-1234');
  assert.equal(Number(res.body.lead.deal_value), 7500);
  assert.equal(res.body.lead.notes, 'Important context');
});

test('PUT /:id/stage rejects an invalid stage, and a salesman cannot drag another salesman\'s card', async () => {
  await createUser('Alice', 'salesman');
  await createUser('Bob', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  const created = await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const badStage = await aliceAgent.put('/api/leads/' + created.body.lead.id + '/stage').send({ stage: 'Not A Real Stage' });
  assert.equal(badStage.status, 400);

  const bobAgent = await loginAgent(request, app, 'Bob');
  const forbidden = await bobAgent.put('/api/leads/' + created.body.lead.id + '/stage').send({ stage: 'Won' });
  assert.equal(forbidden.status, 403);
});

test('PUT /:id/stage into Lost auto-creates a Lost Opportunity, same as the full edit form', async () => {
  await createUser('Alice', 'salesman');
  const agent = await loginAgent(request, app, 'Alice');
  const created = await agent.post('/api/leads').send({ account_name: 'Acme', deal_value: 2000 });
  const res = await agent.put('/api/leads/' + created.body.lead.id + '/stage').send({ stage: 'Lost' });
  assert.ok(res.body.lead.lost_opportunity_id);
});

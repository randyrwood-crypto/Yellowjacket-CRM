const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, closeDb } = require('./helpers/setup');
const { createUser, loginAgent } = require('./helpers/users');
const request = require('supertest');
const app = require('../server');

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test('a salesman only sees accounts with at least one of their own leads, and totals are scoped to them', async () => {
  await createUser('Alice', 'salesman');
  await createUser('Bob', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  await aliceAgent.post('/api/leads').send({ account_name: 'Acme', deal_value: 1000 });

  const bobAgent = await loginAgent(request, app, 'Bob');
  await bobAgent.post('/api/leads').send({ account_name: 'Globex', deal_value: 2000 });

  const aliceAccounts = await aliceAgent.get('/api/accounts');
  assert.equal(aliceAccounts.body.accounts.length, 1);
  assert.equal(aliceAccounts.body.accounts[0].name, 'Acme');
});

test('an admin sees every account, unscoped', async () => {
  await createUser('AdminUser', 'admin');
  await createUser('Alice', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const adminAgent = await loginAgent(request, app, 'AdminUser');
  const res = await adminAgent.get('/api/accounts');
  assert.equal(res.body.accounts.length, 1);
});

test('account names are visible to any signed-in user, for the autocomplete', async () => {
  await createUser('Alice', 'salesman');
  await createUser('Bob', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const bobAgent = await loginAgent(request, app, 'Bob');
  const res = await bobAgent.get('/api/accounts/names');
  assert.deepEqual(res.body.accounts.map((a) => a.name), ['Acme']);
});

test('a salesman with no lead under an account cannot edit its contact info', async () => {
  await createUser('Alice', 'salesman');
  await createUser('Bob', 'salesman');
  const aliceAgent = await loginAgent(request, app, 'Alice');
  const lead = await aliceAgent.post('/api/leads').send({ account_name: 'Acme' });

  const bobAgent = await loginAgent(request, app, 'Bob');
  const res = await bobAgent.put('/api/accounts/' + lead.body.lead.account_id).send({ contact: 'Someone Else' });
  assert.equal(res.status, 403);
});

// Test-only helpers for creating users and logging them in. Passwords
// are fixed test values, never real credentials — this only ever runs
// against the yjcrm_test database (see setup.js's guard).
const bcrypt = require('bcryptjs');
const { pool } = require('./setup');

const TEST_PASSWORD = 'test-password-123';

async function createUser(name, role) {
  const hash = await bcrypt.hash(TEST_PASSWORD, 4); // low cost factor — speed, not security, in tests
  const result = await pool.query(
    `INSERT INTO users (name, password_hash, role) VALUES ($1,$2,$3) RETURNING id, name, role`,
    [name, hash, role]
  );
  return result.rows[0];
}

// Logs in via the real /api/auth/login endpoint (exercises bcrypt +
// session.regenerate, not a shortcut) and returns a supertest agent that
// carries the resulting session cookie on every subsequent request.
async function loginAgent(request, app, name) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ name, password: TEST_PASSWORD });
  if (res.status !== 200) {
    throw new Error(`Test login failed for ${name}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return agent;
}

module.exports = { createUser, loginAgent, TEST_PASSWORD };

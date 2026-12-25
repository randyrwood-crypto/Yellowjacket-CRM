// Shared test bootstrap. Every test file requires this FIRST, before
// requiring server.js or db/pool.js — it fixes the test environment
// (a dedicated database, never the dev or production one) before any
// module captures process.env.DATABASE_URL at require-time.
//
// The test database itself is created and migrated by `npm run
// pretest` (see package.json / scripts/migrate.js) — this file only
// points at it and provides per-test cleanup, it never creates schema.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://yjcrm:devpass@localhost:5432/yjcrm_test';
}
if (!/yjcrm_test\b/.test(process.env.DATABASE_URL)) {
  // Refuse to run against anything that isn't obviously the test database —
  // a typo'd env var here could otherwise wipe real data (resetDb below
  // truncates every table).
  throw new Error(
    `Refusing to run tests against a non-test DATABASE_URL (${process.env.DATABASE_URL}). ` +
    `Expected it to contain "yjcrm_test".`
  );
}
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-not-for-production-use';
process.env.NODE_ENV = 'test';

const pool = require('../../db/pool');

const TABLES = [
  'lead_wins', 'lead_notes', 'notifications', 'assignments',
  'lost_opportunities', 'leads', 'accounts', 'users', 'session',
];

// Wipes every app table and restarts the id sequences, so each test file
// starts from a known-empty database regardless of what ran before it.
async function resetDb() {
  await pool.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

async function closeDb() {
  await pool.end();
}

module.exports = { resetDb, closeDb, pool };

const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/notifications/count — cheap, unread-only. Polled by the bell
// badge in the rail so it stays current without the user having to open
// the panel.
router.get('/count', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`,
      [req.session.user.id]
    );
    res.json({ count: result.rows[0].n });
  } catch (err) {
    next(err);
  }
});

// GET /api/notifications — the last 50 notifications, newest first, kept
// on file (not deleted) so opening the bell is a history, not a one-time
// reveal. Opening the dropdown is still what marks them read: every
// currently-unread row for this user is stamped read_at = now() in the
// same query — just_read flags exactly those (so the client can still
// bold "new since last open" once, even though by the time this response
// lands their read_at is already set).
router.get('/', async (req, res, next) => {
  try {
    const result = await pool.query(
      `WITH marked AS (
         UPDATE notifications SET read_at = now()
         WHERE user_id = $1 AND read_at IS NULL
         RETURNING id
       )
       SELECT n.id, n.type, n.assignment_id, n.message, n.read_at, n.created_at,
              (n.id IN (SELECT id FROM marked)) AS just_read
       FROM notifications n
       WHERE n.user_id = $1
       ORDER BY n.created_at DESC LIMIT 50`,
      [req.session.user.id]
    );
    res.json({ notifications: result.rows });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

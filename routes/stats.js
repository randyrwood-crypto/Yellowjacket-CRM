const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const STAGE_ORDER = ['New Lead', 'Contacted', 'Quoted', 'Negotiating', 'Won', 'Lost'];

function currentPeriod() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function isAdmin(req) {
  return req.session.user.role === 'admin';
}

// Last `count` periods as 'YYYY-MM' strings, oldest first, ending on the
// current month — the x-axis for the trend chart below.
function recentPeriods(count) {
  const out = [];
  const d = new Date();
  d.setDate(1); // avoid month-length skew when stepping back
  for (let i = count - 1; i >= 0; i--) {
    const p = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push(p.getFullYear() + '-' + String(p.getMonth() + 1).padStart(2, '0'));
  }
  return out;
}

// GET /api/stats/trend?months=6 — admin-only, company-wide pipeline value
// and won total for each of the last N months (default 6, capped at 24).
// Powers the Dashboard's trend chart; a salesman doesn't get this view —
// same admin-only gating as "Performance by Salesman" below, since it's a
// whole-company number, not something scoped to one person's own leads.
router.get('/trend', async (req, res, next) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin_required' });
    const months = Math.min(24, Math.max(2, Number(req.query.months) || 6));
    const periods = recentPeriods(months);

    const pipelineResult = await pool.query(
      `SELECT period, coalesce(sum(deal_value),0)::numeric AS value, count(*)::int AS n
       FROM leads WHERE period = ANY($1::text[]) GROUP BY period`,
      [periods]
    );
    const wonResult = await pool.query(
      `SELECT period, coalesce(sum(amount),0)::numeric AS value
       FROM lead_wins WHERE period = ANY($1::text[]) GROUP BY period`,
      [periods]
    );
    const pipelineByPeriod = Object.fromEntries(pipelineResult.rows.map((r) => [r.period, r]));
    const wonByPeriod = Object.fromEntries(wonResult.rows.map((r) => [r.period, r.value]));

    const trend = periods.map((period) => ({
      period,
      leadCount: (pipelineByPeriod[period] && pipelineByPeriod[period].n) || 0,
      pipelineValue: (pipelineByPeriod[period] && pipelineByPeriod[period].value) || 0,
      wonTotal: wonByPeriod[period] || 0,
    }));

    res.json({ trend });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const params = [currentPeriod()];
    let scope = '';
    if (!isAdmin(req)) {
      params.push(req.session.user.id);
      scope = ` AND salesman_id = $2`;
    }

    // Every stage EXCEPT Won is still driven by deal_value on the lead
    // itself. Won is driven by lead_wins instead, so partial wins logged
    // against a lead that's still sitting in another stage (e.g.
    // Negotiating) still count toward this month's Won total.
    const byStage = await pool.query(
      `SELECT stage, count(*)::int AS n, coalesce(sum(deal_value),0)::numeric AS value
       FROM leads WHERE period = $1${scope} AND stage <> 'Won' GROUP BY stage`,
      params
    );
    const won = await pool.query(
      `SELECT count(DISTINCT lead_id)::int AS n, coalesce(sum(amount),0)::numeric AS value
       FROM lead_wins WHERE period = $1${scope}`,
      params
    );
    const totals = await pool.query(
      `SELECT count(*)::int AS lead_count, coalesce(sum(deal_value),0)::numeric AS pipeline_value
       FROM leads WHERE period = $1${scope}`,
      params
    );
    const overdue = await pool.query(
      `SELECT count(*)::int AS n FROM leads
       WHERE period = $1${scope} AND next_follow_up IS NOT NULL AND next_follow_up < CURRENT_DATE
         AND stage NOT IN ('Won','Lost')`,
      params
    );

    let stageRows = byStage.rows;
    if (won.rows[0].n > 0) {
      stageRows = stageRows.concat([{ stage: 'Won', n: won.rows[0].n, value: won.rows[0].value }]);
    }
    stageRows.sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));

    let bySalesman = [];
    if (isAdmin(req)) {
      // users.id is included so the Dashboard can link each salesman's name
      // straight to their panel on the By Salesman tab.
      const bySalesmanResult = await pool.query(
        `SELECT users.id, users.name, count(leads.*)::int AS n, coalesce(sum(leads.deal_value),0)::numeric AS value
         FROM users LEFT JOIN leads ON leads.salesman_id = users.id AND leads.period = $1
         WHERE users.role = 'salesman'
         GROUP BY users.id, users.name ORDER BY value DESC`,
        [currentPeriod()]
      );
      bySalesman = bySalesmanResult.rows;
    }

    res.json({
      currentPeriod: currentPeriod(),
      totals: totals.rows[0],
      overdueCount: overdue.rows[0].n,
      byStage: stageRows,
      wonTotal: won.rows[0].value,
      bySalesman,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

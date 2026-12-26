const express = require('express');
const PDFDocument = require('pdfkit');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const STAGES = ['New Lead', 'Contacted', 'Quoted', 'Negotiating', 'Won', 'Lost'];

function currentPeriod() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function todayISODate() {
  return new Date().toISOString().slice(0, 10);
}

function isAdmin(req) {
  return req.session.user.role === 'admin';
}

function monthLabelServer(period) {
  if (!period || period === 'all') return 'All periods';
  const parts = period.split('-');
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
  return d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
}

// Finds an account by exact (case-insensitive) name, or creates one. Used
// by both create and edit, so a lead can be attached to an existing
// account by typing its name, or spin up a brand-new account on the spot.
// Race-safe: two people creating "Acme" at the same instant both land on
// the same account row, via the UNIQUE(name) constraint + ON CONFLICT.
async function resolveAccount(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;
  const existing = await pool.query(`SELECT id, name FROM accounts WHERE lower(name) = lower($1)`, [trimmed]);
  if (existing.rows[0]) return existing.rows[0];
  const inserted = await pool.query(
    `INSERT INTO accounts (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id, name`,
    [trimmed]
  );
  if (inserted.rows[0]) return inserted.rows[0];
  const retry = await pool.query(`SELECT id, name FROM accounts WHERE lower(name) = lower($1)`, [trimmed]);
  return retry.rows[0] || null;
}

// Row shape sent to the client. company is read through the joined account
// (the account is the shared record a company's leads are grouped under —
// see db/schema.sql), but contact/phone/email are the LEAD's own columns:
// the same company can have several different people across different
// leads/opportunities, so each lead keeps its own contact rather than
// inheriting the account's. The account also has its own contact/phone/
// email (see routes/accounts.js) used as that company's primary contact on
// the Accounts page.
// won_to_date is the running sum of everything logged in lead_wins for
// this lead so far (any period), independent of the lead's current stage.
const SELECT_COLS = `
  leads.id, leads.lead_code, leads.account_id,
  accounts.name AS company, leads.contact, leads.phone, leads.email,
  leads.site, leads.county, leads.location, leads.service_type, leads.stage,
  leads.deal_value, leads.salesman_id, users.name AS salesman_name,
  leads.last_contact, leads.next_follow_up, leads.notes, leads.period,
  leads.lost_opportunity_id,
  leads.created_at, leads.updated_at,
  COALESCE((SELECT sum(amount) FROM lead_wins WHERE lead_wins.lead_id = leads.id), 0) AS won_to_date
`;
const FROM_JOIN = `
  FROM leads
  JOIN users ON users.id = leads.salesman_id
  LEFT JOIN accounts ON accounts.id = leads.account_id
`;

// Builds the shared WHERE clause for the list + PDF-export endpoints:
// period (defaults to current, "all" for every period) and, for admins
// only, an optional salesman_id filter — salesmen always stay scoped to
// their own records regardless of what's passed.
function buildListFilter(req) {
  const period = req.query.period || currentPeriod();
  const params = [];
  let where = '1=1';
  if (period !== 'all') {
    params.push(period);
    where += ` AND leads.period = $${params.length}`;
  }
  if (!isAdmin(req)) {
    params.push(req.session.user.id);
    where += ` AND leads.salesman_id = $${params.length}`;
  } else if (req.query.salesman_id) {
    params.push(Number(req.query.salesman_id));
    where += ` AND leads.salesman_id = $${params.length}`;
  }
  return { period, params, where };
}

// GET /api/leads?period=2026-09&salesman_id=3
// period defaults to the current period ("all" for every period); salesman_id
// is admin-only — an admin picking a salesman from the Leads page filter.
router.get('/', async (req, res, next) => {
  try {
    const { period, params, where } = buildListFilter(req);
    const result = await pool.query(
      `SELECT ${SELECT_COLS} ${FROM_JOIN} WHERE ${where} ORDER BY leads.created_at DESC`,
      params
    );
    res.json({ leads: result.rows, currentPeriod: currentPeriod() });
  } catch (err) {
    next(err);
  }
});

// GET /api/leads/periods — distinct past periods for the Archive view
router.get('/periods', async (req, res, next) => {
  try {
    const params = [];
    let where = `period <> $1`;
    params.push(currentPeriod());
    if (!isAdmin(req)) {
      params.push(req.session.user.id);
      where += ` AND salesman_id = $${params.length}`;
    }
    const result = await pool.query(
      `SELECT DISTINCT period FROM leads WHERE ${where} ORDER BY period DESC`,
      params
    );
    res.json({ periods: result.rows.map((r) => r.period) });
  } catch (err) {
    next(err);
  }
});

// Wraps a CSV field in quotes and escapes embedded quotes, only when the
// value actually needs it (contains a comma, quote, or newline) — keeps
// the common case readable while staying correct for the rare one.
function csvField(value) {
  const s = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

// GET /api/leads/export/csv — admin-only, same period/salesman filter as
// the Leads page and the PDF export above, but every column (not just the
// PDF's printable subset) — for whoever wants to pivot or chart it in
// Excel/Sheets rather than print it.
router.get('/export/csv', async (req, res, next) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin_required' });
    const { period, params, where } = buildListFilter(req);
    const result = await pool.query(
      `SELECT ${SELECT_COLS} ${FROM_JOIN} WHERE ${where} ORDER BY accounts.name ASC`,
      params
    );

    const columns = [
      ['lead_code', 'Lead ID'], ['company', 'Account'], ['contact', 'Contact'],
      ['phone', 'Phone'], ['email', 'Email'], ['site', 'Site'], ['county', 'County'],
      ['location', 'Location'], ['service_type', 'Service Type(s)'], ['stage', 'Stage'],
      ['deal_value', 'Deal Value'], ['salesman_name', 'Salesman'],
      ['last_contact', 'Last Contact'], ['next_follow_up', 'Next Follow-Up'],
      ['won_to_date', 'Won To Date'], ['notes', 'Notes'], ['created_at', 'Created'],
    ];
    const lines = [columns.map((c) => csvField(c[1])).join(',')];
    result.rows.forEach((l) => {
      lines.push(columns.map(([key]) => {
        let v = l[key];
        if (key === 'service_type' && Array.isArray(v)) v = v.join('; ');
        if ((key === 'created_at') && v) v = new Date(v).toISOString();
        return csvField(v);
      }).join(','));
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="yjcrm-leads-${period}.csv"`);
    res.send(lines.join('\r\n'));
  } catch (err) {
    next(err);
  }
});

// GET /api/leads/export/pdf — admin-only, high-level printable PDF of the
// leads currently in view (same period/salesman filter as the Leads page).
router.get('/export/pdf', async (req, res, next) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin_required' });
    const { period, params, where } = buildListFilter(req);
    const result = await pool.query(
      `SELECT ${SELECT_COLS} ${FROM_JOIN} WHERE ${where} ORDER BY accounts.name ASC`,
      params
    );
    const leads = result.rows;

    const doc = new PDFDocument({ margin: 36, size: 'letter', layout: 'landscape' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="yjcrm-leads-${period}.pdf"`);
    doc.pipe(res);

    const cols = [
      { key: 'lead_code', label: 'Lead ID', width: 55 },
      { key: 'company', label: 'Account', width: 170 },
      { key: 'stage', label: 'Stage', width: 85 },
      { key: 'deal_value', label: 'Deal Value', width: 85 },
      { key: 'salesman_name', label: 'Salesman', width: 110 },
      { key: 'next_follow_up', label: 'Next Follow-Up', width: 95 },
      { key: 'won_to_date', label: 'Won to Date', width: 85 },
    ];
    const startX = doc.page.margins.left;
    const tableWidth = cols.reduce((a, c) => a + c.width, 0);
    const ROW_H = 16;

    function drawHeader() {
      const rowY = doc.y;
      let x = startX;
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#000');
      cols.forEach((c) => {
        doc.text(c.label, x, rowY, { width: c.width - 6, height: 12, ellipsis: true, lineBreak: false });
        x += c.width;
      });
      doc.y = rowY + 14;
      doc.moveTo(startX, doc.y).lineTo(startX + tableWidth, doc.y).strokeColor('#ccc').stroke();
      doc.y += 6;
      doc.font('Helvetica').fillColor('#222');
    }

    doc.font('Helvetica-Bold').fontSize(18).fillColor('#000').text('Yellowjacket Sales CRM');
    doc.font('Helvetica').fontSize(11).fillColor('#555').text(
      'Leads & Accounts — ' + monthLabelServer(period) +
      (req.query.salesman_id ? ' · Filtered by salesman' : '') +
      ' · Generated ' + new Date().toLocaleDateString('en-US')
    );
    doc.moveDown(1);
    doc.fillColor('#000');
    drawHeader();
    
    let totalDealValue = 0;
    let totalWon = 0;
    leads.forEach((l) => {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 30) {
        doc.addPage();
        drawHeader();
      }
      const rowY = doc.y;
      let x = startX;
      const cells = [
        l.lead_code,
        l.company || '',
        l.stage || '',
        '$' + Number(l.deal_value || 0).toLocaleString('en-US'),
        l.salesman_name || '',
        l.next_follow_up ? String(l.next_follow_up).slice(0, 10) : '—',
        '$' + Number(l.won_to_date || 0).toLocaleString('en-US'),
      ];
      cols.forEach((c, i) => {
        doc.fontSize(9).text(String(cells[i]), x, rowY, { width: c.width - 6, height: 12, ellipsis: true, lineBreak: false });
        x += c.width;
      });
      doc.y = rowY + ROW_H;
      totalDealValue += Number(l.deal_value || 0);
      totalWon += Number(l.won_to_date || 0);
    });

    doc.moveDown(0.5);
    doc.moveTo(startX, doc.y).lineTo(startX + tableWidth, doc.y).strokeColor('#ccc').stroke();
    doc.y += 8;
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#000').text(
      leads.length + ' lead(s) · Total Deal Value: $' + totalDealValue.toLocaleString('en-US') +
      ' · Total Won: $' + totalWon.toLocaleString('en-US'),
      startX, doc.y, { width: tableWidth }
    );

    doc.end();
  } catch (err) {
    next(err);
  }
});

async function getLeadOr404(req, res) {
  const result = await pool.query(
    `SELECT ${SELECT_COLS} ${FROM_JOIN} WHERE leads.id = $1`,
    [req.params.id]
  );
  const lead = result.rows[0];
  if (!lead) {
    res.status(404).json({ error: 'not_found' });
    return null;
  }
  return lead;
}

// GET /api/leads/:id
router.get('/:id', async (req, res, next) => {
  try {
    const lead = await getLeadOr404(req, res);
    if (!lead) return;
    if (!isAdmin(req) && lead.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    res.json({ lead });
  } catch (err) {
    next(err);
  }
});

// GET /api/leads/:id/wins — the full history of partial/full win amounts
// logged against this lead, most recent first.
router.get('/:id/wins', async (req, res, next) => {
  try {
    const lead = await getLeadOr404(req, res);
    if (!lead) return;
    if (!isAdmin(req) && lead.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    const result = await pool.query(
      `SELECT id, lead_id, amount, note, salesman_id, period, created_at
       FROM lead_wins WHERE lead_id = $1 ORDER BY created_at DESC`,
      [req.params.id]
    );
    res.json({ wins: result.rows });
  } catch (err) {
    next(err);
  }
});

// POST /api/leads/:id/wins — log a win amount (can be the full deal value
// or just part of it). Does NOT change the lead's stage — a deal can stay
// "Negotiating" while partial wins are logged against it over time. Always
// credited to whichever salesman owns the lead, and to the CURRENT period,
// so it shows up on this month's dashboard regardless of when the lead was
// first created.
router.post('/:id/wins', async (req, res, next) => {
  try {
    const lead = await getLeadOr404(req, res);
    if (!lead) return;
    if (!isAdmin(req) && lead.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    const amount = Number((req.body || {}).amount);
    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'validation', details: ['Enter an amount greater than 0.'] });
    }
    const note = (req.body || {}).note || '';
    const result = await pool.query(
      `INSERT INTO lead_wins (lead_id, amount, note, salesman_id, period)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, lead_id, amount, note, salesman_id, period, created_at`,
      [req.params.id, amount, note, lead.salesman_id, currentPeriod()]
    );
    res.status(201).json({ win: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/leads/:id/wins/:winId — admin only, to correct a mistaken entry.
router.delete('/:id/wins/:winId', async (req, res, next) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin_required' });
    await pool.query(`DELETE FROM lead_wins WHERE id = $1 AND lead_id = $2`, [req.params.winId, req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Keeps a Lost Opportunity record automatically in sync with a lead whose
// stage is "Lost" — created once when a lead first becomes Lost (so no
// manual duplicate data entry is needed), and kept up to date (company,
// contact, service type, salesman, potential loss) for as long as the
// lead stays Lost. If the lead's stage is later changed away from "Lost",
// the Lost Opportunity record itself is left on file as a historical
// record — only the lead's link to it is cleared, so a future return to
// "Lost" logs a fresh record instead of resurrecting a stale one.
async function syncLostOpportunity(lead) {
  const serviceTypeText = Array.isArray(lead.service_type) ? lead.service_type.join(', ') : (lead.service_type || '');
  if (lead.stage !== 'Lost') {
    if (lead.lost_opportunity_id) {
      await pool.query(`UPDATE leads SET lost_opportunity_id = NULL WHERE id = $1`, [lead.id]);
    }
    return;
  }
  if (lead.lost_opportunity_id) {
    await pool.query(
      `UPDATE lost_opportunities SET
        company=$1, contact=$2, service_type=$3, potential_revenue_loss=$4, salesman_id=$5, updated_at=now()
       WHERE id=$6`,
      [lead.company, lead.contact || '', serviceTypeText, Number(lead.deal_value) || 0, lead.salesman_id, lead.lost_opportunity_id]
    );
    return;
  }
  const codeResult = await pool.query(`SELECT nextval('lost_code_seq') AS n`);
  const lostCode = 'LO-' + String(codeResult.rows[0].n).padStart(4, '0');
  const inserted = await pool.query(
    `INSERT INTO lost_opportunities
      (lost_code, company, contact, service_type, reason, potential_revenue_loss, salesman_id, notes, period)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [lostCode, lead.company, lead.contact || '', serviceTypeText, '', Number(lead.deal_value) || 0, lead.salesman_id, '', currentPeriod()]
  );
  await pool.query(`UPDATE leads SET lost_opportunity_id = $1 WHERE id = $2`, [inserted.rows[0].id, lead.id]);
}

function validateBody(body) {
  const errors = [];
  if (!body.account_name || !String(body.account_name).trim()) errors.push('Account name is required.');
  if (body.stage && !STAGES.includes(body.stage)) errors.push('Invalid stage.');
  return errors;
}

// service_type is a TEXT[] in the database (a lead can need more than one
// service) — this accepts an array from the multi-select checkboxes on the
// lead form, but also tolerates a single string (an older client, or a
// manual API call) so neither shape blows up the insert/update below.
function normalizeServiceTypes(v) {
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
  if (v) return [String(v).trim()].filter(Boolean);
  return [];
}

// POST /api/leads — create. Salesmen are always tagged with their own id,
// regardless of what (if anything) is sent for salesman_id — enforced here,
// not just hidden in the UI. account_name matches an existing account
// (case-insensitively) or creates a new one on the spot. last_contact is
// salesman-editable (so a backfilled log can carry its real activity date
// instead of the day it was typed in) — it defaults to today only when
// nothing was sent. `company` is still written too, only as the historical
// snapshot column described in db/schema.sql — the app never reads it
// back. contact/phone/email belong to THIS lead (this opportunity's point
// of contact at the account), not the account itself.
router.post('/', async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = validateBody(body);
    if (errors.length) return res.status(400).json({ error: 'validation', details: errors });

    const account = await resolveAccount(body.account_name);
    if (!account) return res.status(400).json({ error: 'validation', details: ['Account name is required.'] });

    let salesmanId = req.session.user.id;
    if (isAdmin(req) && body.salesman_id) {
      salesmanId = Number(body.salesman_id);
    }

    const codeResult = await pool.query(`SELECT nextval('lead_code_seq') AS n`);
    const leadCode = 'YJ-' + String(codeResult.rows[0].n).padStart(4, '0');

    const result = await pool.query(
      `INSERT INTO leads
        (lead_code, company, account_id, contact, phone, email, site, county, location,
         service_type, stage, deal_value, salesman_id, last_contact, next_follow_up,
         notes, period)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING id`,
      [
        leadCode, account.name, account.id,
        body.contact || '', body.phone || '', body.email || '',
        body.site || '', body.county || '', body.location || '', normalizeServiceTypes(body.service_type),
        body.stage || 'New Lead', Number(body.deal_value) || 0, salesmanId,
        body.last_contact || todayISODate(), body.next_follow_up || null, body.notes || '',
        currentPeriod(),
      ]
    );
    req.params.id = result.rows[0].id;
    let lead = await getLeadOr404(req, res);
    await syncLostOpportunity(lead);
    lead = await getLeadOr404(req, res);
    res.status(201).json({ lead });
  } catch (err) {
    next(err);
  }
});

// PUT /api/leads/:id — update. Salesmen may only edit their own lead, and
// may never change who it's assigned to; admins may edit anything,
// including reassigning the salesman. account_name can move the lead to a
// different (or brand-new) account, same matching rules as create.
// last_contact carries whatever the form sent (it's an editable date, not
// an auto-stamp — see POST above), falling back to the existing value so a
// save never blanks it out.
router.put('/:id', async (req, res, next) => {
  try {
    const existing = await getLeadOr404(req, res);
    if (!existing) return;
    if (!isAdmin(req) && existing.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }

    const body = req.body || {};
    const errors = validateBody(body);
    if (errors.length) return res.status(400).json({ error: 'validation', details: errors });

    const account = await resolveAccount(body.account_name);
    if (!account) return res.status(400).json({ error: 'validation', details: ['Account name is required.'] });

    let salesmanId = existing.salesman_id;
    if (isAdmin(req) && body.salesman_id) {
      salesmanId = Number(body.salesman_id);
    }

    await pool.query(
      `UPDATE leads SET
        company=$1, account_id=$2, contact=$3, phone=$4, email=$5, site=$6, county=$7, location=$8,
        service_type=$9, stage=$10, deal_value=$11, salesman_id=$12,
        last_contact=$13, next_follow_up=$14, notes=$15, updated_at=now()
       WHERE id=$16`,
      [
        account.name, account.id, body.contact || '', body.phone || '', body.email || '',
        body.site || '', body.county || '', body.location || '', normalizeServiceTypes(body.service_type),
        body.stage || 'New Lead', Number(body.deal_value) || 0, salesmanId,
        body.last_contact || existing.last_contact || todayISODate(), body.next_follow_up || null, body.notes || '',
        req.params.id,
      ]
    );
    let lead = await getLeadOr404(req, res);
    await syncLostOpportunity(lead);
    lead = await getLeadOr404(req, res);
    res.json({ lead });
  } catch (err) {
    next(err);
  }
});

// PUT /api/leads/:id/stage — changes ONLY the stage column (plus the
// Lost-Opportunity sync that stage change can trigger), leaving every
// other field exactly as it was. Exists for the pipeline board's
// drag-between-columns interaction: a drag knows the new stage and
// nothing else about the lead, and re-sending the full record (as the
// general-purpose PUT /:id above expects) would risk blanking out
// fields the drag never touched. Same ownership rule as editing a lead.
router.put('/:id/stage', async (req, res, next) => {
  try {
    const existing = await getLeadOr404(req, res);
    if (!existing) return;
    if (!isAdmin(req) && existing.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    const stage = (req.body || {}).stage;
    if (!STAGES.includes(stage)) {
      return res.status(400).json({ error: 'validation', details: ['Invalid stage.'] });
    }
    await pool.query(`UPDATE leads SET stage = $1, updated_at = now() WHERE id = $2`, [stage, req.params.id]);
    let lead = await getLeadOr404(req, res);
    await syncLostOpportunity(lead);
    lead = await getLeadOr404(req, res);
    res.json({ lead });
  } catch (err) {
    next(err);
  }
});

// POST /api/leads/:id/roll — moves this lead into the current month
// instead of leaving it to sit/age into Archive once the calendar month
// advances past the period it was created in. An explicit, optional
// action (nothing forces this) — the lead keeps its own history, it just
// starts counting toward this month's Accounts/Dashboard stats again.
router.post('/:id/roll', async (req, res, next) => {
  try {
    const existing = await getLeadOr404(req, res);
    if (!existing) return;
    if (!isAdmin(req) && existing.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    await pool.query(`UPDATE leads SET period = $1, updated_at = now() WHERE id = $2`, [currentPeriod(), req.params.id]);
    const lead = await getLeadOr404(req, res);
    res.json({ lead });
  } catch (err) {
    next(err);
  }
});

// GET /api/leads/:id/notes — the full dated notes log for this lead, most
// recent first. Separate from the single leads.notes field (that one
// stays as the lead's original note) — see db/schema.sql's lead_notes.
router.get('/:id/notes', async (req, res, next) => {
  try {
    const lead = await getLeadOr404(req, res);
    if (!lead) return;
    if (!isAdmin(req) && lead.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    const result = await pool.query(
      `SELECT lead_notes.id, lead_notes.lead_id, lead_notes.note, lead_notes.salesman_id,
              users.name AS salesman_name, lead_notes.created_at
       FROM lead_notes JOIN users ON users.id = lead_notes.salesman_id
       WHERE lead_id = $1 ORDER BY created_at DESC`,
      [req.params.id]
    );
    res.json({ notes: result.rows });
  } catch (err) {
    next(err);
  }
});

// POST /api/leads/:id/notes — add a dated note to this lead's log.
// Credited to whoever is logged in (admins may add notes on any lead).
router.post('/:id/notes', async (req, res, next) => {
  try {
    const lead = await getLeadOr404(req, res);
    if (!lead) return;
    if (!isAdmin(req) && lead.salesman_id !== req.session.user.id) {
      return res.status(403).json({ error: 'not_your_lead' });
    }
    const note = String((req.body || {}).note || '').trim();
    if (!note) {
      return res.status(400).json({ error: 'validation', details: ['Enter a note.'] });
    }
    const result = await pool.query(
      `INSERT INTO lead_notes (lead_id, salesman_id, note) VALUES ($1,$2,$3)
       RETURNING id, lead_id, note, salesman_id, created_at`,
      [req.params.id, req.session.user.id, note]
    );
    res.status(201).json({ note: { ...result.rows[0], salesman_name: req.session.user.name } });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/leads/:id/notes/:noteId — admin only, to correct a mistaken entry.
router.delete('/:id/notes/:noteId', async (req, res, next) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin_required' });
    await pool.query(`DELETE FROM lead_notes WHERE id = $1 AND lead_id = $2`, [req.params.noteId, req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/leads/:id — admin only.
router.delete('/:id', async (req, res, next) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin_required' });
    await pool.query(`DELETE FROM leads WHERE id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

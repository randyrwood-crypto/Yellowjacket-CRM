(function () {
  'use strict';

  var STAGES = ['New Lead', 'Contacted', 'Quoted', 'Negotiating', 'Won', 'Lost'];
  var STAGE_VAR = {
    'New Lead': '--stage-new', Contacted: '--stage-contacted', Quoted: '--stage-quoted',
    Negotiating: '--stage-negotiating', Won: '--stage-won', Lost: '--stage-lost',
  };
  var SERVICE_TYPES = ['Fishing Tools', 'Rental Tools', 'Wireline', 'Workover', 'Consulting', 'Other'];

  var currentUser = null;
  var currentView = { view: 'login' };
  var tableFilter = { q: '' }; // Accounts search box
  var salesmanFilter = ''; // admin-only, shared across Accounts / Lost Opportunities / Archive
  var leadsFilter = { q: '', stage: '', overdueOnly: false }; // Leads view's own toolbar state
  var leadsViewMode = 'table'; // 'table' | 'board' — the Leads view's display toggle
  var leadsSort = { key: 'next_follow_up', dir: 'asc' };
  var bySalesmanPeriod = ''; // admin-only; '' means "not picked yet" — defaults to the current month on first render
  var loginMode = 'salesman';
  var loginError = '';
  var roster = [];
  var team = [];
  var lostOpps = [];
  var expandedAccounts = {}; // account id -> bool, which accordion rows are open
  var accountLeadsCache = {}; // account id -> leads array, cleared whenever a lead/win changes
  var editingAccount = null; // account object being edited in the modal, or null
  var lastAccountsList = []; // most recently fetched Accounts rows (for the edit modal to read from)
  var lastAccountNames = []; // most recently fetched account name list (for the Add/Edit Lead hint)
  var lastAssignmentsList = []; // most recently fetched Assigned rows (for the edit form to read from)
  var notifications = []; // last 50 notifications (history — kept server-side, not deleted on fetch)
  var notifCount = 0; // badge count, kept current by pollNotifCount()
  var notifPanelOpen = false;
  var notifPollTimer = null;

  var app = document.getElementById('app');
  var toastEl = document.getElementById('toast');
  var toastTimer = null;

  /* ---------------- helpers ---------------- */
  function esc(s) {
    if (s === undefined || s === null) return '';
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // Plain-JS Levenshtein distance, used only for the account-name
  // near-duplicate nudge below — no server round-trip needed since
  // lastAccountNames is already loaded for the datalist.
  function levenshtein(a, b) {
    var m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    var prev = [];
    for (var j = 0; j <= n; j++) prev[j] = j;
    for (var i = 1; i <= m; i++) {
      var row = [i];
      for (j = 1; j <= n; j++) {
        row[j] = a[i - 1] === b[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j - 1], prev[j], row[j - 1]);
      }
      prev = row;
    }
    return prev[n];
  }
  // Strips common corporate suffixes/punctuation so "Acme Oilfield" and
  // "Acme Oilfield Services, LLC" compare on their meaningful part.
  function normalizeAccountName(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/[.,]/g, '')
      .replace(/\b(llc|inc|incorporated|corp|corporation|co|company|ltd|lp|llp)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  // 0..1 similarity score blending edit distance with a substring bonus —
  // the most common near-duplicate is one name being a trimmed/expanded
  // version of the other (e.g. "Services" dropped from an existing name).
  function nameSimilarity(a, b) {
    var na = normalizeAccountName(a), nb = normalizeAccountName(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    var maxLen = Math.max(na.length, nb.length);
    var editSim = 1 - levenshtein(na, nb) / maxLen;
    var substringBonus = (na.indexOf(nb) !== -1 || nb.indexOf(na) !== -1) ? 0.15 : 0;
    return Math.min(1, editSim + substringBonus);
  }
  // Top near-duplicate matches for `query` against already-loaded account
  // names — never the exact (normalized) match, since that's just "this
  // lead/assignment will attach to the existing account" (handled by the
  // separate exact-match hint), only "close, but maybe not the same".
  function similarAccounts(query, accounts) {
    var nq = normalizeAccountName(query);
    if (!nq || nq.length < 3) return [];
    return accounts
      .map(function (a) { return { id: a.id, name: a.name, score: nameSimilarity(query, a.name) }; })
      .filter(function (a) { return normalizeAccountName(a.name) !== nq && a.score >= 0.72; })
      .sort(function (a, b) { return b.score - a.score; })
      .slice(0, 3);
  }
  // Wires the "pick an existing account vs. create a new one" hint under
  // an account-name field (shared by the lead form and the assignment
  // form). Also surfaces a near-duplicate nudge — e.g. typing "Acme
  // Oilfield" when "Acme Oilfield Services" is already on file — with a
  // one-click "Use this" that swaps the field to the existing name.
  // Never blocks typing or submission; it's a nudge, not a gate.
  function wireAccountHint(inputId, hintId, kind) {
    var field = document.getElementById(inputId);
    var hint = document.getElementById(hintId);
    if (!field || !hint) return;
    var itemNoun = kind === 'lead' ? 'lead' : 'assignment';
    function render() {
      var v = field.value.trim();
      if (!v) {
        hint.innerHTML = 'Pick an existing account, or type a new company name to create one.';
        hint.className = 'hint';
        return;
      }
      var match = lastAccountNames.filter(function (a) { return a.name.toLowerCase() === v.toLowerCase(); })[0];
      if (match) {
        hint.innerHTML = 'Matches existing account — this ' + itemNoun + ' will be added under ' + esc(match.name) + '.';
        hint.className = 'hint';
        return;
      }
      var suggestions = similarAccounts(v, lastAccountNames);
      if (suggestions.length) {
        hint.innerHTML = 'New account "' + esc(v) + '" will be created. Did you mean an existing account? ' +
          suggestions.map(function (s) {
            return '<button type="button" class="hint-suggestion" data-use-account="' + esc(s.name) + '">' + esc(s.name) + '</button>';
          }).join(' ');
        hint.className = 'hint new';
        hint.querySelectorAll('[data-use-account]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            field.value = btn.getAttribute('data-use-account');
            render();
          });
        });
      } else {
        hint.textContent = 'New account "' + v + '" will be created.';
        hint.className = 'hint new';
      }
    }
    field.addEventListener('input', render);
  }
  function fmtMoney(n) {
    n = Number(n) || 0;
    return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  }
  // service_type comes back from the API as an array (a lead can need more
  // than one service) — this renders it as a comma-separated list anywhere
  // it's just being displayed, not edited.
  function svcList(v) {
    if (Array.isArray(v)) return v.join(', ');
    return v || '';
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = String(iso).slice(0, 10);
    var p = d.split('-');
    if (p.length !== 3) return d;
    return p[1] + '/' + p[2] + '/' + p[0];
  }
  function todayISO() {
    return new Date().toISOString().slice(0, 10);
  }
  // Mirrors the server's currentPeriod() (routes/leads.js) — only used to
  // offer the current month as an option in the By Salesman period picker,
  // never sent as a value the server trusts on its own.
  function currentPeriodClient() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  function fmtDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var h = d.getHours();
    var ampm = h >= 12 ? 'PM' : 'AM';
    var h12 = h % 12 || 12;
    var m = String(d.getMinutes()).padStart(2, '0');
    return (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear() + ' ' + h12 + ':' + m + ' ' + ampm;
  }
  function isOverdue(l) {
    if (!l.next_follow_up) return false;
    if (l.stage === 'Won' || l.stage === 'Lost') return false;
    return String(l.next_follow_up).slice(0, 10) < todayISO();
  }
  function isAdmin() {
    return !!currentUser && currentUser.role === 'admin';
  }
  function toast(msg, isError) {
    toastEl.textContent = msg;
    toastEl.classList.toggle('error', !!isError);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 3600);
  }
  function monthLabel(period) {
    if (!period) return '';
    var p = period.split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, 1);
    return d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
  }

  /* ---------------- API ---------------- */
  function api(method, url, body) {
    return fetch(url, {
      method: method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || 'request_failed');
          err.code = data.error;
          err.details = data.details;
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  /* ---------------- router ---------------- */
  function route(view, params) {
    currentView = { view: currentUser ? (view || 'dashboard') : 'login' };
    for (var k in (params || {})) if (k !== 'view') currentView[k] = params[k];
    render();
  }

  // Each view builder takes a callback and calls it with the finished HTML
  // once it has what it needs (usually after an API call, but some paths —
  // e.g. a salesman opening the blank "Add Lead" form — resolve with
  // nothing to await and call back immediately/synchronously). Because of
  // that, the placeholder MUST be painted before the builder is invoked,
  // never after — otherwise a synchronous callback's real content gets
  // painted first and then instantly overwritten by the placeholder.
  function render() {
    if (!currentUser) {
      app.innerHTML = renderLoginView();
      wireView();
      return;
    }
    var viewToken = currentView; // guards against a stale response landing after the user has already navigated elsewhere
    app.innerHTML = shellHtml('<div class="empty-state"><h3>Loading…</h3></div>');
    wireView();

    var done = function (html) {
      if (currentView !== viewToken) return; // user moved on — drop this result
      app.innerHTML = shellHtml(html);
      wireView();
    };

switch (currentView.view) {
      case 'dashboard': renderDashboard(done); break;
      case 'leads': renderLeadsView(done); break;
      case 'accounts': renderAccountsView(done); break;
      case 'form': renderFormView(currentView.id, done); break;
      case 'report': renderReportView(currentView.id, done); break;
      case 'archive': renderArchiveView(done); break;
      case 'archiveMonth': renderArchiveMonthView(currentView.period, done); break;
      case 'lostOpps': renderLostOppsView(done); break;
      case 'lostOppReport': renderLostOppReportView(currentView.id, done); break;
      case 'assigned': renderAssignedView(done); break;
      case 'assignedReport': renderAssignmentReportView(currentView.id, done); break;
      case 'bySalesman': renderBySalesmanView(done); break;
      case 'team': renderTeamView(done); break;
      case 'changePassword': renderChangePasswordView(done); break;
      default: renderDashboard(done);
    }
  }

  function shellHtml(mainHtml) {
    return (
      '<div class="shell">' +
      renderRail() +
      '<div class="view">' + mainHtml + '</div>' +
      '</div>'
    );
  }

  /* ---------------- rail / nav ---------------- */
  function renderRail() {
    var items = [
      { id: 'dashboard', label: 'Dashboard' },
      { id: 'leads', label: 'Leads' },
      { id: 'accounts', label: 'Accounts' },
      { id: 'assigned', label: 'Assigned' },
      { id: 'archive', label: 'Archive' },
      { id: 'lostOpps', label: 'Lost Opportunities' },
      { id: 'form', label: 'Add Lead' },
    ];
    if (isAdmin()) items.push({ id: 'bySalesman', label: 'By Salesman' });
    if (isAdmin()) items.push({ id: 'team', label: 'Team' });

    var navHtml = items.map(function (it) {
      var active = currentView.view === it.id ||
        (it.id === 'archive' && currentView.view === 'archiveMonth') ||
        (it.id === 'assigned' && currentView.view === 'assignedReport');
      return '<li><button data-nav="' + it.id + '" class="' + (active ? 'active' : '') + '">' + esc(it.label) + '</button></li>';
    }).join('');

    return (
      '<div class="rail">' +
      '<div class="rail-stripe"></div>' +
      '<div class="brand"><div class="brand-title">Yellowjacket</div><div class="brand-sub">Sales CRM</div></div>' +
      '<ul class="nav">' + navHtml + '</ul>' +
      '<div class="rail-foot">' +
      '<button class="rail-notif-btn" id="notif-bell" type="button">🔔 Notifications' +
      '<span class="notif-badge" id="notif-badge"' + (notifCount > 0 ? '' : ' hidden') + '>' + (notifCount > 99 ? '99+' : notifCount) + '</span>' +
      '</button>' +
      '<div class="rail-badge' + (isAdmin() ? ' admin' : '') + '">' + esc(isAdmin() ? 'Admin Mode' : currentUser.name) + '</div>' +
      '<div style="display:flex;flex-direction:column;gap:8px;align-items:flex-start">' +
      '<button id="change-pw-btn">Change Password</button>' +
      '<button id="logout-btn">Log Out</button>' +
      '</div>' +
      '</div>' +
      '</div>' +
      notifPanelHtml()
    );
  }

  // The notification bell's dropdown. Opening it fetches the current
  // user's last 50 notifications (history, not a one-time reveal — see
  // routes/notifications.js) and marks whatever was unread as read in
  // that same call. just_read marks exactly the ones that transition
  // just now, so they still stand out once, bolded, before fading to
  // normal on the next open.
  function notifPanelHtml() {
    if (!notifPanelOpen) return '';
    var items = notifications.length
      ? notifications.map(function (n) {
          return '<button type="button" class="notif-item' + (n.just_read ? ' notif-unread' : '') + '" data-open-notif="' + (n.assignment_id || '') + '">' +
            esc(n.message) + '<span class="notif-time">' + fmtDateTime(n.created_at) + '</span></button>';
        }).join('')
      : '<div class="notif-empty">No notifications yet.</div>';
    return '<div class="notif-overlay" id="notif-overlay"></div>' +
      '<div class="notif-panel"><div class="notif-panel-head">Notifications</div>' + items + '</div>';
  }

  /* ---------------- login ---------------- */
  function renderLoginView() {
    var html = '<div class="view-login"><div class="login-panel">';
    html += '<h1 class="login-title">Sales CRM Sign In</h1>';
    html += '<p class="login-sub">Sign in to see your pipeline, or as Admin to manage the whole team.</p>';
    html += '<div class="login-tabs">' +
      '<button type="button" class="login-tab' + (loginMode === 'salesman' ? ' active' : '') + '" data-login-mode="salesman">Salesman</button>' +
      '<button type="button" class="login-tab' + (loginMode === 'admin' ? ' active' : '') + '" data-login-mode="admin">Admin</button>' +
      '</div>';
    html += '<form id="login-form">';
    if (loginMode === 'salesman') {
      if (!roster.length) {
        html += '<p class="form-error" style="margin-top:0">No salesmen have been added yet. Ask your admin to add you from the Team page.</p>';
      } else {
        html += '<div class="field"><label>Name</label><select id="login-name">' +
          roster.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + '</option>'; }).join('') +
          '</select></div>';
      }
    } else {
      html += '<div class="field"><label>Admin Name</label><input type="text" id="login-admin-name" autocomplete="username"></div>';
    }
    html += '<div class="field"><label>Password</label><input type="password" id="login-pw" autocomplete="current-password"></div>';
    if (loginError) html += '<p class="form-error">' + esc(loginError) + '</p>';
    if (loginMode === 'admin' || roster.length) {
      html += '<button type="submit" class="btn btn-primary" style="width:100%">Sign In</button>';
    }
    html += '</form></div></div>';
    return html;
  }

  function loadRoster(cb) {
    api('GET', '/api/auth/roster').then(function (data) {
      roster = data.salesmen || [];
      cb && cb();
    }).catch(function () { cb && cb(); });
  }

  /* ---------------- dashboard ---------------- */
  function renderDashboard(done) {
    Promise.all([
      api('GET', '/api/stats'),
      isAdmin() ? api('GET', '/api/stats/trend?months=6').catch(function () { return { trend: [] }; }) : Promise.resolve({ trend: [] }),
      api('GET', '/api/leads').catch(function () { return { leads: [] }; }),
    ]).then(function (results) {
      var stats = results[0];
      var trend = results[1].trend;
      var leads = results[2].leads;
      var html = '<div class="view-head"><div>' +
        '<p class="view-kicker">' + esc(monthLabel(stats.currentPeriod)) + '</p>' +
        '<h1 class="view-title">Dashboard</h1>' +
        '</div></div>';

      html += '<div class="hl-bar">' +
        '<div class="hl-seg"><div class="hl-label">Open Leads</div><div class="hl-value">' + stats.totals.lead_count + '</div></div>' +
        '<div class="hl-seg"><div class="hl-label">Pipeline Value</div><div class="hl-value">' + fmtMoney(stats.totals.pipeline_value) + '</div></div>' +
        '<div class="hl-seg"><div class="hl-label">Won This Month</div><div class="hl-value" style="color:var(--stage-won)">' + fmtMoney(stats.wonTotal) + '</div></div>' +
        '<div class="hl-seg"><div class="hl-label">Overdue Follow-Ups</div><div class="hl-value">' + stats.overdueCount + '</div></div>' +
        '</div>';

      html += followUpsWidgetHtml(leads);

      if (isAdmin() && trend.length) {
        html += '<div class="panel"><h2 class="panel-title">Pipeline Trend — Last 6 Months</h2>' + trendChartHtml(trend) + '</div>';
      }

      html += '<div class="panel"><h2 class="panel-title">Pipeline by Stage</h2>' + barRows(stats.byStage, 'stage') + '</div>';

      if (isAdmin() && stats.bySalesman.length) {
        html += '<div class="panel"><h2 class="panel-title">Performance by Salesman</h2>' + barRows(stats.bySalesman, 'name', { linkKey: 'id' }) + '</div>';
      }

      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }
  
  // `opts.linkKey`, when given, turns each row's label into a button that
  // jumps straight to that salesman's panel on the By Salesman tab (used
  // only for the admin Dashboard's "Performance by Salesman" panel — see
  // the data-goto-salesman handler in wireView).
  function barRows(rows, labelKey, opts) {
    opts = opts || {};
    if (!rows.length) return '<p class="empty-state" style="padding:24px 0">No data yet this month.</p>';
    var max = Math.max.apply(null, rows.map(function (r) { return Number(r.value || r.n || 0); }).concat([1]));
    return '<div class="bar-rows">' + rows.map(function (r) {
      var value = Number(r.value !== undefined ? r.value : r.n);
      var count = r.n !== undefined ? r.n : '';
      var pct = Math.round((Number(r.value || r.n || 0) / max) * 100);
      var color = STAGE_VAR[r[labelKey]] || '--steel';
      var labelHtml = opts.linkKey
        ? '<button type="button" class="bar-row-link" data-goto-salesman="' + esc(r[opts.linkKey]) + '">' + esc(r[labelKey]) + '</button>'
        : esc(r[labelKey]);
      return '<div class="bar-row">' +
        '<div class="bar-row-label"><span class="sq-dot" style="background:var(' + color + ')"></span>' + labelHtml + '</div>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:var(' + color + ')"></div></div>' +
        '<div class="bar-row-value">' + (r.value !== undefined ? fmtMoney(r.value) : count) + (r.n !== undefined && r.value !== undefined ? ' · ' + r.n : '') + '</div>' +
        '</div>';
    }).join('') + '</div>';
  }

  // Dashboard worklist: the next 8 follow-ups due (overdue first, then
  // soonest upcoming), instead of just the overdue *count* stats already
  // shows above — a salesman gets their own list; an admin, viewing every
  // lead unscoped, gets the whole team's (so it's titled and columned
  // differently, same admin/salesman split as "Performance by Salesman").
  function followUpsWidgetHtml(leads) {
    var due = leads
      .filter(function (l) { return l.next_follow_up && l.stage !== 'Won' && l.stage !== 'Lost'; })
      .sort(function (a, b) { return a.next_follow_up < b.next_follow_up ? -1 : a.next_follow_up > b.next_follow_up ? 1 : 0; })
      .slice(0, 8);
    var title = isAdmin() ? 'Follow-Ups Due — Whole Team' : 'My Follow-Ups';
    if (!due.length) {
      return '<div class="panel"><h2 class="panel-title">' + title + '</h2>' +
        '<p class="empty-state" style="padding:16px 0">Nothing due — you\'re caught up.</p></div>';
    }
    return '<div class="panel"><h2 class="panel-title">' + title + '</h2><div class="followup-rows">' +
      due.map(function (l) {
        var od = isOverdue(l);
        return '<button type="button" class="followup-row' + (od ? ' followup-overdue' : '') + '" data-open-report="' + l.id + '">' +
          '<span class="followup-date">' + (od ? '⚠ ' : '') + String(l.next_follow_up).slice(0, 10) + '</span>' +
          '<span class="followup-company">' + esc(l.company || 'Untitled Account') + '</span>' +
          (isAdmin() ? '<span class="followup-salesman">' + esc(l.salesman_name) + '</span>' : '') +
          stageChip(l.stage) +
          '</button>';
      }).join('') + '</div></div>';
  }

  // Pipeline-value / won-total trend line chart (last N months, from
  // GET /api/stats/trend). A self-contained inline SVG + hover layer —
  // no charting library, same approach as the rest of this app. Two
  // series, same unit (dollars) — one axis, direct end-labels instead of
  // a legend (see the dataviz guidance this was built against).
  var trendChartData = [];
  function trendChartHtml(trend) {
    trendChartData = trend;
    if (!trend.length) return '<p class="empty-state" style="padding:24px 0">Not enough history yet.</p>';
    var W = 760, H = 230, padL = 54, padR = 86, padT = 16, padB = 28;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var maxVal = Math.max.apply(null, trend.map(function (t) { return Math.max(t.pipelineValue, t.wonTotal); }).concat([1]));
    // Round the axis top to a clean step (1/2/2.5/5/10 x a power of ten)
    // above the data, rather than the nearest power of 10 outright, which
    // can otherwise leave well over half the chart empty.
    var steps = [1, 2, 2.5, 5, 10];
    var rawStep = maxVal / 4;
    var mag = Math.pow(10, Math.floor(Math.log10(rawStep || 1)));
    var niceStep = steps.map(function (s) { return s * mag; }).find(function (s) { return s >= rawStep; }) || mag * 10;
    var niceMax = niceStep * 4;

    function x(i) { return padL + (trend.length === 1 ? plotW / 2 : (i / (trend.length - 1)) * plotW); }
    function y(v) { return padT + plotH - (Math.min(v, niceMax) / niceMax) * plotH; }

    var gridLines = '';
    var axisLabels = '';
    for (var g = 0; g <= 4; g++) {
      var gy = padT + plotH - (g / 4) * plotH;
      gridLines += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (padL + plotW) + '" y2="' + gy + '" class="trend-grid"/>';
      axisLabels += '<text x="' + (padL - 10) + '" y="' + (gy + 4) + '" class="trend-axis-label" text-anchor="end">' + fmtMoneyCompact(niceStep * g) + '</text>';
    }
    var xLabels = trend.map(function (t, i) {
      return '<text x="' + x(i) + '" y="' + (H - 6) + '" class="trend-axis-label" text-anchor="middle">' + esc(monthLabelShort(t.period)) + '</text>';
    }).join('');

    function seriesPath(key) {
      return trend.map(function (t, i) { return (i === 0 ? 'M' : 'L') + x(i).toFixed(1) + ',' + y(t[key]).toFixed(1); }).join(' ');
    }
    // Both end markers together, not one at a time — when the two series
    // end close together (a common case here: Won starts the month at $0
    // and Pipeline can too), their labels collide if each is placed on
    // its own dot. Past a threshold, nudge the labels apart (one above,
    // one below) while the dots themselves stay at their true values —
    // per the "don't stack colliding end-labels" rule.
    function endMarkers(series) {
      var last = trend[trend.length - 1];
      var cx = x(trend.length - 1);
      var points = series.map(function (s) { return { key: s.key, colorVar: s.colorVar, label: s.label, cy: y(last[s.key]), value: last[s.key] }; });
      var collide = Math.abs(points[0].cy - points[1].cy) < 16;
      if (collide) {
        var midY = (points[0].cy + points[1].cy) / 2;
        points[0].labelY = midY - 8;
        points[1].labelY = midY + 12;
      } else {
        points.forEach(function (p) { p.labelY = p.cy + 4; });
      }
      return points.map(function (p) {
        return '<circle cx="' + cx + '" cy="' + p.cy + '" r="4" fill="var(' + p.colorVar + ')" stroke="var(--card)" stroke-width="2"/>' +
          '<text x="' + (cx + 8) + '" y="' + p.labelY + '" class="trend-end-label" fill="var(' + p.colorVar + ')">' + esc(p.label) + ' ' + fmtMoneyCompact(p.value) + '</text>';
      }).join('');
    }

    var hitCols = trend.map(function (t, i) {
      var cx = x(i);
      return '<rect data-trend-i="' + i + '" x="' + (cx - (plotW / trend.length) / 2) + '" y="' + padT + '" width="' + (plotW / trend.length) + '" height="' + plotH + '" fill="transparent" class="trend-hit"/>';
    }).join('');

    return (
      '<div class="trend-chart-wrap">' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" class="trend-svg" id="trend-svg" preserveAspectRatio="xMidYMid meet">' +
      gridLines + axisLabels + xLabels +
      '<path d="' + seriesPath('pipelineValue') + '" fill="none" stroke="var(--stage-new)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<path d="' + seriesPath('wonTotal') + '" fill="none" stroke="var(--stage-won)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      endMarkers([
        { key: 'pipelineValue', colorVar: '--stage-new', label: 'Pipeline' },
        { key: 'wonTotal', colorVar: '--stage-won', label: 'Won' },
      ]) +
      '<line id="trend-crosshair" x1="0" y1="' + padT + '" x2="0" y2="' + (padT + plotH) + '" class="trend-crosshair" hidden/>' +
      hitCols +
      '</svg>' +
      '<div class="trend-tooltip" id="trend-tooltip" hidden></div>' +
      '</div>'
    );
  }
  // Compact axis/label formatting ($4.2K / $1.1M) — full-precision values
  // still live in the tooltip, per the "round axis, exact tooltip" rule.
  function fmtMoneyCompact(n) {
    n = Number(n) || 0;
    if (Math.abs(n) >= 1000000) return '$' + (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (Math.abs(n) >= 1000) return '$' + (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return '$' + Math.round(n);
  }
  function monthLabelShort(period) {
    var parts = period.split('-');
    var d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
    return d.toLocaleString('en-US', { month: 'short' });
  }
  function wireTrendChart() {
    var svg = document.getElementById('trend-svg');
    var tooltip = document.getElementById('trend-tooltip');
    var crosshair = document.getElementById('trend-crosshair');
    if (!svg || !tooltip) return;
    svg.querySelectorAll('[data-trend-i]').forEach(function (rect) {
      var i = Number(rect.getAttribute('data-trend-i'));
      var t = trendChartData[i];
      if (!t) return;
      function show() {
        var x = rect.getAttribute('x'), w = rect.getAttribute('width');
        var cx = Number(x) + Number(w) / 2;
        crosshair.setAttribute('x1', cx); crosshair.setAttribute('x2', cx);
        crosshair.hidden = false;
        tooltip.hidden = false;
        tooltip.innerHTML = '<div class="trend-tooltip-period">' + esc(monthLabel(t.period)) + '</div>' +
          '<div class="trend-tooltip-row"><span class="trend-tooltip-label"><span class="trend-tooltip-key" style="background:var(--stage-new)"></span>Pipeline Value</span><strong>' + fmtMoney(t.pipelineValue) + '</strong></div>' +
          '<div class="trend-tooltip-row"><span class="trend-tooltip-label"><span class="trend-tooltip-key" style="background:var(--stage-won)"></span>Won Total</span><strong>' + fmtMoney(t.wonTotal) + '</strong></div>' +
          '<div class="trend-tooltip-row trend-tooltip-sub">' + t.leadCount + ' lead' + (t.leadCount === 1 ? '' : 's') + ' created</div>';
        var pct = (cx / 760) * 100;
        tooltip.style.left = 'clamp(0px, ' + pct + '%, calc(100% - 180px))';
      }
      rect.addEventListener('pointerenter', show);
      rect.addEventListener('pointermove', show);
      rect.addEventListener('focus', show);
    });
    svg.addEventListener('pointerleave', function () { tooltip.hidden = true; crosshair.hidden = true; });
  }

  function errorState(err) {
    if (err && err.status === 401) { currentUser = null; render(); return ''; }
    return '<div class="empty-state"><h3>Something went wrong</h3><p>' + esc((err && err.message) || 'Please try again.') + '</p></div>';
  }

  /* ---------------- leads list ---------------- */
  // Admin-only "filter by salesman" <select>, shared markup for Leads,
  // Lost Opportunities, and the Archive month view. Requires `team` to
  // already be loaded (see loadTeamIfAdmin).
  function salesmanFilterHtml(id) {
    if (!isAdmin()) return '';
    var salesmen = team.filter(function (u) { return u.role === 'salesman'; });
    return '<select class="filter-sel" id="' + id + '"><option value="">All salesmen</option>' +
      salesmen.map(function (u) {
        return '<option value="' + u.id + '"' + (String(salesmanFilter) === String(u.id) ? ' selected' : '') + '>' + esc(u.name) + '</option>';
      }).join('') + '</select>';
  }

  // The flat, current-month pipeline view — every lead in one sortable,
  // filterable table (or, toggled, a drag-between-stages board) instead of
  // nested a click deep inside each account on the Accounts page. Same
  // current-period scope as Lost Opportunities (past months are Archive).
  function renderLeadsView(done) {
    var url = '/api/leads' + (salesmanFilter ? '?salesman_id=' + encodeURIComponent(salesmanFilter) : '');
    Promise.all([api('GET', url), new Promise(function (resolve) { loadTeamIfAdmin(resolve); })]).then(function (results) {
      var leads = results[0].leads;
      var overdueCount = leads.filter(isOverdue).length;

      var html = '<div class="view-head"><div><p class="view-kicker">' + leads.length + ' lead' + (leads.length === 1 ? '' : 's') + (overdueCount ? ' · ' + overdueCount + ' overdue' : '') + '</p>' +
        '<h1 class="view-title">Leads</h1>' +
        '<p class="view-sub">This month\'s full pipeline, one lead per row — or drag cards between stages on the board. Last month\'s leads are in Archive.</p></div>' +
        '<div style="display:flex;gap:10px">' +
        '<div class="seg-toggle"><button type="button" class="seg-btn' + (leadsViewMode === 'table' ? ' active' : '') + '" data-leads-mode="table">☰ Table</button>' +
        '<button type="button" class="seg-btn' + (leadsViewMode === 'board' ? ' active' : '') + '" data-leads-mode="board">▦ Board</button></div>' +
        '<button class="btn btn-primary" data-nav="form">+ New Lead</button></div></div>';

      html += '<div class="toolbar">' +
        '<div class="search"><input type="text" id="q-leads-search" placeholder="Search account or contact…" value="' + esc(leadsFilter.q) + '"></div>' +
        '<select class="filter-sel" id="q-leads-stage"><option value="">All stages</option>' +
        STAGES.map(function (s) { return '<option value="' + esc(s) + '"' + (leadsFilter.stage === s ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('') +
        '</select>' +
        '<label class="checkbox-opt"><input type="checkbox" id="q-leads-overdue"' + (leadsFilter.overdueOnly ? ' checked' : '') + '> Overdue only</label>' +
        salesmanFilterHtml('q-leads-salesman') +
        '</div>';

      var rows = leads.filter(function (l) {
        if (leadsFilter.stage && l.stage !== leadsFilter.stage) return false;
        if (leadsFilter.overdueOnly && !isOverdue(l)) return false;
        if (!leadsFilter.q) return true;
        var hay = [l.company, l.contact].join(' ').toLowerCase();
        return hay.indexOf(leadsFilter.q.toLowerCase()) !== -1;
      });

      if (!leads.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>No leads yet this month</h3><button class="btn btn-primary" data-nav="form">+ New Lead</button></div></div>';
        return done(html);
      }
      if (!rows.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>No matches</h3><p>Try clearing a filter.</p></div></div>';
        return done(html);
      }

      html += leadsViewMode === 'board' ? leadsBoardHtml(rows) : leadsTableHtml(rows);
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }

  var LEADS_SORT_COLS = {
    company: function (l) { return (l.company || '').toLowerCase(); },
    stage: function (l) { return STAGES.indexOf(l.stage); },
    deal_value: function (l) { return Number(l.deal_value) || 0; },
    next_follow_up: function (l) { return l.next_follow_up || '9999-99-99'; }, // unset sorts last, ascending
    salesman_name: function (l) { return (l.salesman_name || '').toLowerCase(); },
  };
  function sortedLeads(rows) {
    var keyFn = LEADS_SORT_COLS[leadsSort.key] || LEADS_SORT_COLS.next_follow_up;
    var sorted = rows.slice().sort(function (a, b) {
      var av = keyFn(a), bv = keyFn(b);
      return av < bv ? -1 : av > bv ? 1 : 0;
    });
    if (leadsSort.dir === 'desc') sorted.reverse();
    return sorted;
  }
  function sortHeader(label, key) {
    var active = leadsSort.key === key;
    var arrow = active ? (leadsSort.dir === 'asc' ? ' ↑' : ' ↓') : '';
    return '<th><button type="button" class="th-sort-btn" data-leads-sort="' + key + '">' + esc(label) + arrow + '</button></th>';
  }
  function leadsTableHtml(rows) {
    var sorted = sortedLeads(rows);
    return '<div class="table-wrap"><table><thead><tr>' +
      sortHeader('Account', 'company') + sortHeader('Stage', 'stage') + sortHeader('Deal Value', 'deal_value') +
      (isAdmin() ? sortHeader('Salesman', 'salesman_name') : '') + sortHeader('Next Follow-Up', 'next_follow_up') +
      '<th></th></tr></thead><tbody>' +
      sorted.map(function (l) {
        var od = isOverdue(l);
        return '<tr' + (od ? ' class="row-overdue"' : '') + ' data-open-report="' + l.id + '" style="cursor:pointer">' +
          '<td><div class="cell-company">' + esc(l.company || 'Untitled Account') + '</div><div class="cell-sub">' + esc(l.lead_code) + '</div></td>' +
          '<td>' + stageChip(l.stage) + '</td>' +
          '<td class="money">' + fmtMoney(l.deal_value) + '</td>' +
          (isAdmin() ? '<td>' + esc(l.salesman_name) + '</td>' : '') +
          '<td class="nowrap"' + (od ? ' style="color:var(--overdue);font-weight:700"' : '') + '>' + (l.next_follow_up ? String(l.next_follow_up).slice(0, 10) : '—') + (od ? ' ⚠' : '') + '</td>' +
          '<td class="row-actions"><button class="icon-btn" title="Open" data-open-report="' + l.id + '">⊙</button></td>' +
          '</tr>';
      }).join('') + '</tbody></table></div>';
  }
  function leadsBoardHtml(rows) {
    return '<div class="board">' + STAGES.map(function (stage) {
      var cards = rows.filter(function (l) { return l.stage === stage; });
      var colValue = cards.reduce(function (a, l) { return a + Number(l.deal_value || 0); }, 0);
      var colorVar = STAGE_VAR[stage] || '--steel';
      return '<div class="board-col" data-stage-col="' + esc(stage) + '">' +
        '<div class="board-col-head" style="border-top-color:var(' + colorVar + ')">' +
        '<span>' + esc(stage) + '</span><span class="board-col-count">' + cards.length + '</span></div>' +
        '<div class="board-col-total">' + fmtMoney(colValue) + '</div>' +
        '<div class="board-col-body">' +
        (cards.length ? cards.map(function (l) {
          var od = isOverdue(l);
          return '<div class="board-card' + (od ? ' board-card-overdue' : '') + '" draggable="true" data-card-id="' + l.id + '" data-open-report="' + l.id + '">' +
            '<div class="board-card-name">' + esc(l.company || 'Untitled Account') + '</div>' +
            '<div class="board-card-value">' + fmtMoney(l.deal_value) + '</div>' +
            (isAdmin() ? '<div class="board-card-sub">' + esc(l.salesman_name) + '</div>' : '') +
            (l.next_follow_up ? '<div class="board-card-sub' + (od ? ' board-card-overdue-text' : '') + '">' + (od ? '⚠ ' : '') + String(l.next_follow_up).slice(0, 10) + '</div>' : '') +
            '</div>';
        }).join('') : '<div class="board-col-empty">No leads</div>') +
        '</div></div>';
    }).join('') + '</div>';
  }
  // Drag-and-drop between board columns — plain HTML5 DnD, no library.
  // Moving a card PUTs only the new stage (routes/leads.js' /:id/stage),
  // never the full record, so nothing else on the lead is touched.
  function wireLeadsBoard() {
    var board = document.querySelector('.board');
    if (!board) return;
    var draggedId = null;
    board.querySelectorAll('.board-card').forEach(function (card) {
      card.addEventListener('dragstart', function (e) {
        draggedId = card.getAttribute('data-card-id');
        e.dataTransfer.effectAllowed = 'move';
        card.classList.add('dragging');
      });
      card.addEventListener('dragend', function () { card.classList.remove('dragging'); });
    });
    board.querySelectorAll('.board-col').forEach(function (col) {
      col.addEventListener('dragover', function (e) { e.preventDefault(); col.classList.add('board-col-dragover'); });
      col.addEventListener('dragleave', function () { col.classList.remove('board-col-dragover'); });
      col.addEventListener('drop', function (e) {
        e.preventDefault();
        col.classList.remove('board-col-dragover');
        var newStage = col.getAttribute('data-stage-col');
        if (!draggedId || !newStage) return;
        api('PUT', '/api/leads/' + draggedId + '/stage', { stage: newStage }).then(function () {
          toast('Moved to ' + newStage + '.');
          route('leads', {});
        }).catch(function (err) {
          toast((err && err.details && err.details[0]) || 'Could not move this lead.', true);
        });
      });
    });
  }

  // Accounts is the consolidated, cross-time view: one row per company, with
  // rolled-up totals, that expands to show every lead under it. (Archive is
  // still where past months are browsed one month at a time — see
  // renderArchiveMonthView, unchanged.)
  function renderAccountsView(done) {
    var viewToken = currentView;
    var url = '/api/accounts' + (salesmanFilter ? '?salesman_id=' + encodeURIComponent(salesmanFilter) : '');
    Promise.all([api('GET', url), new Promise(function (resolve) { loadTeamIfAdmin(resolve); })]).then(function (results) {
      var accts = results[0].accounts;
      lastAccountsList = accts;
      var totalLeads = accts.reduce(function (a, x) { return a + Number(x.lead_count || 0); }, 0);
      var totalPipeline = accts.reduce(function (a, x) { return a + Number(x.pipeline_value || 0); }, 0);
      var totalWon = accts.reduce(function (a, x) { return a + Number(x.won_to_date || 0); }, 0);

      var html = '<div class="view-head"><div><p class="view-kicker">' + accts.length + ' account' + (accts.length === 1 ? '' : 's') + ' · ' + totalLeads + ' lead' + (totalLeads === 1 ? '' : 's') + '</p>' +
        '<h1 class="view-title">Accounts</h1>' +
        '<p class="view-sub">Every company ' + (isAdmin() ? 'your team works' : 'you work') + ' with, in one place. Open an account to see its leads and everything won from it — leads for the same company are grouped here automatically.</p></div>' +
        (isAdmin() ? '<button class="btn btn-ghost" id="btn-export-csv">⬇ Export CSV</button><button class="btn btn-ghost" id="btn-export-pdf">⎙ Export PDF</button>' : '') +
        '<button class="btn btn-primary" data-nav="form">+ New Lead</button></div></div>';

      html += '<div class="hl-bar">' +
        '<div class="hl-seg"><div class="hl-label">Accounts</div><div class="hl-value">' + accts.length + '</div></div>' +
        '<div class="hl-seg"><div class="hl-label">Pipeline Value</div><div class="hl-value">' + fmtMoney(totalPipeline) + '</div></div>' +
        '<div class="hl-seg"><div class="hl-label">Won To Date</div><div class="hl-value" style="color:var(--stage-won)">' + fmtMoney(totalWon) + '</div></div>' +
        '</div>';

      html += '<div class="toolbar">' +
        '<div class="search"><input type="text" id="q-search" placeholder="Search account or contact…" value="' + esc(tableFilter.q) + '"></div>' +
        salesmanFilterHtml('q-salesman') +
        '</div>';

      var rows = accts.filter(function (a) {
        if (!tableFilter.q) return true;
        var hay = [a.name, a.contact].join(' ').toLowerCase();
        return hay.indexOf(tableFilter.q.toLowerCase()) !== -1;
      });

      if (!accts.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>No accounts yet</h3><p>Add your first lead to start building the pipeline — an account is created automatically.</p><button class="btn btn-primary" data-nav="form">+ New Lead</button></div></div>';
        html += accountEditModalHtml();
        return done(html);
      }
      if (!rows.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>No matches</h3><p>Try clearing the search.</p></div></div>';
        html += accountEditModalHtml();
        return done(html);
      }

      html += '<div class="table-wrap"><table class="acct-table"><thead><tr><th></th><th>Account</th><th>Primary Contact</th><th>Leads</th><th>Pipeline Value</th><th>Won To Date</th><th></th></tr></thead><tbody>';
      rows.forEach(function (a) {
        var isOpen = !!expandedAccounts[a.id];
        html += '<tr class="acct-row' + (isOpen ? ' expanded' : '') + '" data-toggle-acct="' + a.id + '">' +
          '<td style="width:24px"><span class="acct-chevron"></span></td>' +
          '<td><div class="acct-name">' + esc(a.name) + '</div></td>' +
          '<td>' + esc(a.contact || '—') + '<div class="acct-contact">' + esc(a.phone || '') + '</div></td>' +
          '<td>' + a.lead_count + '</td>' +
          '<td class="money">' + fmtMoney(a.pipeline_value) + '</td>' +
          '<td class="money" style="color:var(--stage-won)">' + fmtMoney(a.won_to_date) + '</td>' +
          '<td style="text-align:right"><button class="icon-btn" title="Edit account" data-edit-acct="' + a.id + '">✎</button></td>' +
          '</tr>';
        if (isOpen) {
          html += '<tr><td colspan="7" style="padding:0"><div class="acct-sub-wrap" id="acct-sub-' + a.id + '">' +
            '<div class="empty-state" style="padding:20px 0"><p style="margin:0">Loading…</p></div></div></td></tr>';
        }
      });
      html += '</tbody></table></div>';

      html += accountEditModalHtml();
      done(html);

      // Fill in each expanded account's lead sub-table after the shell has
      // painted, so opening many accounts at once never blocks the list.
      rows.forEach(function (a) {
        if (expandedAccounts[a.id]) loadAccountLeads(a.id, viewToken);
      });
    }).catch(function (err) { done(errorState(err)); });
  }

  function loadAccountLeads(accountId, viewToken) {
    if (accountLeadsCache[accountId]) {
      paintAccountSubRows(accountId, accountLeadsCache[accountId]);
      return;
    }
    api('GET', '/api/accounts/' + accountId + '/leads').then(function (data) {
      accountLeadsCache[accountId] = data.leads;
      if (currentView !== viewToken) return;
      paintAccountSubRows(accountId, data.leads);
    }).catch(function () {
      if (currentView !== viewToken) return;
      var el = document.getElementById('acct-sub-' + accountId);
      if (el) el.innerHTML = '<div class="empty-state" style="padding:20px 0"><p style="margin:0">Could not load leads.</p></div>';
    });
  }

  function paintAccountSubRows(accountId, rows) {
    var el = document.getElementById('acct-sub-' + accountId);
    if (!el) return;
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state" style="padding:20px 0"><p style="margin:0">No leads under this account yet.</p></div>';
      return;
    }
    el.innerHTML = '<table><thead><tr><th>Lead ID</th><th>Contact</th><th>Site / Lease</th><th>Service Type</th><th>Stage</th><th>Deal Value</th><th>Salesman</th><th>Next Follow-Up</th><th>Won To Date</th><th></th></tr></thead><tbody>' +
      rows.map(function (l) {
        var od = isOverdue(l);
        return '<tr>' +
          '<td class="nowrap">' + esc(l.lead_code) + '</td>' +
          '<td>' + esc(l.contact || '—') + '<div class="cell-sub">' + esc(l.phone || '') + '</div></td>' +
          '<td>' + esc(l.site || '—') + '<div class="cell-sub">' + esc(l.county || '') + '</div></td>' +
          '<td>' + esc(svcList(l.service_type) || '—') + '</td>' +
          '<td>' + stageChip(l.stage) + '</td>' +
          '<td class="money">' + fmtMoney(l.deal_value) + '</td>' +
          '<td>' + esc(l.salesman_name || '—') + '</td>' +
          '<td class="nowrap" style="' + (od ? 'color:var(--overdue);font-weight:700' : '') + '">' + (l.next_follow_up ? fmtDate(l.next_follow_up) : '—') + (od ? ' ⚠' : '') + '</td>' +
          '<td class="money" style="color:var(--stage-won)">' + fmtMoney(l.won_to_date) + '</td>' +
          '<td style="text-align:right"><button class="icon-btn" title="View" data-open-report="' + l.id + '">⊙</button></td>' +
          '</tr>';
      }).join('') + '</tbody></table>';
    el.querySelectorAll('[data-open-report]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        route('report', { id: btn.getAttribute('data-open-report') });
      });
    });
  }

  // Modal for editing an account's PRIMARY contact info (name is fixed —
  // see routes/accounts.js for why). This is the company's main/default
  // contact shown on the Accounts page; it's separate from each lead's own
  // Contact/Phone/Email, since the same company often has different people
  // tied to different opportunities. Uses the .modal-overlay/.modal-panel
  // classes.
  function accountEditModalHtml() {
    if (!editingAccount) return '';
    var a = editingAccount;
    return '<div class="modal-overlay" id="acct-modal-overlay">' +
      '<div class="modal-panel">' +
      '<h2 class="panel-title" style="margin-bottom:4px">' + esc(a.name) + '</h2>' +
      '<p class="view-sub" style="margin:0 0 16px">Update this account’s primary contact info. Each lead under this account can also have its own contact — edit a lead to set that.</p>' +
      '<form id="acct-edit-form">' +
      fieldHtml('acct-contact', 'Primary Contact', a.contact) +
      fieldHtml('acct-phone', 'Phone', a.phone) +
      fieldHtml('acct-email', 'Email', a.email) +
      '<div id="acct-edit-error"></div>' +
      '<div class="form-actions" style="margin-top:var(--sp-4);padding-top:var(--sp-4)">' +
      '<button type="submit" class="btn btn-primary">Save</button>' +
      '<button type="button" class="btn btn-ghost" id="acct-edit-cancel">Cancel</button>' +
      '</div></form></div></div>';
  }

  function stageChip(stage) {
    var v = STAGE_VAR[stage] || '--steel';
    return '<span class="chip" style="color:var(' + v + ');border-color:var(' + v + ');background:color-mix(in srgb, var(' + v + ') 14%, transparent)"><span class="dot" style="background:var(' + v + ')"></span>' + esc(stage) + '</span>';
  }

  /* ---------------- add / edit lead form ---------------- */
  function renderFormView(editId, done) {
    function build(editing) {
      if (editId && !editing) {
        return done('<div class="empty-state"><h3>Not available</h3><p>That lead could not be found, or isn\'t assigned to you.</p><button class="btn btn-ghost" data-nav="accounts">Back to Accounts</button></div>');
      }
      Promise.all([
        new Promise(function (resolve) { loadTeamIfAdmin(resolve); }),
        api('GET', '/api/accounts/names').catch(function () { return { accounts: [] }; }),
      ]).then(function (results) {
        lastAccountNames = results[1].accounts || [];
        var f = editing || { stage: 'New Lead' };
        var html = '<div class="view-head"><div><p class="view-kicker">' + (editing ? 'Edit lead' : 'New lead') + '</p>' +
          '<h1 class="view-title">' + (editing ? 'Edit Lead' : 'Add A New Lead') + '</h1>' +
          '<p class="view-sub">' + (editing ? 'Update this lead and save — it updates everyone’s shared list immediately.' : 'Type an existing account name to attach this lead to it, or a new name to create that account on the spot.') + '</p></div></div>';

        html += '<div class="form-wrap panel"><form id="lead-form">';
        if (editing) html += '<input type="hidden" id="f-id" value="' + editing.id + '">';
        html += '<div class="field"><label>Account Name <span class="req">*</span></label>' +
          '<input type="text" id="f-account" list="account-list" value="' + esc(f.company || '') + '" placeholder="Start typing a company name…" autocomplete="off">' +
          '<datalist id="account-list">' + lastAccountNames.map(function (a) { return '<option value="' + esc(a.name) + '">'; }).join('') + '</datalist>' +
          '<div class="hint" id="account-hint">Pick an existing account, or type a new company name to create one.</div></div>';
        html += '<div class="field-row">' + fieldHtml('contact', 'Contact Name', f.contact) + fieldHtml('phone', 'Phone', f.phone) + '</div>';
        html += fieldHtml('email', 'Email', f.email);
        html += '<div class="field-row">' + fieldHtml('site', 'Lease / Well / Site Name', f.site) + fieldHtml('county', 'County / Basin', f.county) + '</div>';
        html += fieldHtml('location', 'Location / Address', f.location);
        html += checkboxGroupHtml('service_type', 'Service Type(s) Needed', f.service_type, SERVICE_TYPES);
        html += selectHtml('stage', 'Pipeline Stage', f.stage, STAGES);
        if (isAdmin()) {
          html += '<div class="field-row">' + fieldHtml('deal_value', 'Est. Deal Value ($)', f.deal_value, false, 'number') +
            selectHtml('salesman_id', 'Salesman', String(f.salesman_id || currentUser.id), null, team.filter(function(u){return u.role==='salesman';}).map(function (u) { return { value: u.id, label: u.name }; })) + '</div>';
        } else {
          html += '<div class="field-row">' + fieldHtml('deal_value', 'Est. Deal Value ($)', f.deal_value, false, 'number') +
            '<div class="field"><label>Salesman</label><input type="text" value="' + esc(editing ? editing.salesman_name : currentUser.name) + '" disabled></div></div>';
        }
        html += '<div class="field-row">' + fieldHtml('next_follow_up', 'Next Follow-Up', f.next_follow_up ? String(f.next_follow_up).slice(0,10) : '', false, 'date') +
          fieldHtml('last_contact', 'Last Contact', f.last_contact ? String(f.last_contact).slice(0,10) : todayISO(), false, 'date') + '</div>';
        html += '<div class="hint" style="margin:-10px 0 var(--sp-4)">Defaults to today — change this if you\'re backfilling a past activity.</div>';
        html += '<div class="field"><label>Notes</label><textarea id="f-notes">' + esc(f.notes || '') + '</textarea></div>';
        html += '<div id="form-error"></div>';
        html += '<div class="form-actions"><button type="submit" class="btn btn-primary">' + (editing ? 'Save Changes' : '✓ Save Lead') + '</button>' +
          '<button type="button" class="btn btn-ghost" data-nav="' + (editing ? 'accounts' : 'dashboard') + '">Cancel</button></div>';
        html += '</form></div>';
        done(html);
      });
    }
    if (editId) {
      api('GET', '/api/leads/' + editId).then(function (data) { build(data.lead); }).catch(function () { build(null); });
    } else {
      build(null);
    }
  }
  function fieldHtml(key, label, val, required, type) {
    type = type || 'text';
    var reqStar = required ? ' <span class="req">*</span>' : '';
    return '<div class="field"><label>' + esc(label) + reqStar + '</label><input type="' + type + '" id="f-' + key + '" value="' + esc(val === undefined || val === null ? '' : val) + '"></div>';
  }
  function selectHtml(key, label, val, options, objectOptions) {
    var opts;
    if (objectOptions) {
      opts = objectOptions.map(function (o) { return '<option value="' + o.value + '"' + (String(val) === String(o.value) ? ' selected' : '') + '>' + esc(o.label) + '</option>'; }).join('');
    } else {
      opts = options.map(function (o) { return '<option value="' + esc(o) + '"' + (val === o ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('');
    }
    return '<div class="field"><label>' + esc(label) + '</label><select id="f-' + key + '">' + (objectOptions ? '' : '<option value="">— Select —</option>') + opts + '</select></div>';
  }
  // A group of checkboxes standing in for a multi-select — `selected` can
  // be an array (the normal case, since service_type is stored as one) or
  // a single string (editing a record saved before this existed). Each
  // checkbox is tagged data-group="<key>" so checkedValues() can collect
  // them back into an array on submit without needing individual ids.
  function checkboxGroupHtml(key, label, selected, options) {
    var selectedArr = Array.isArray(selected) ? selected : (selected ? [selected] : []);
    var opts = options.map(function (o, i) {
      var checked = selectedArr.indexOf(o) !== -1 ? ' checked' : '';
      return '<label class="checkbox-opt"><input type="checkbox" data-group="' + key + '" id="f-' + key + '-' + i + '" value="' + esc(o) + '"' + checked + '> ' + esc(o) + '</label>';
    }).join('');
    return '<div class="field"><label>' + esc(label) + '</label><div class="checkbox-group">' + opts + '</div></div>';
  }
  function checkedValues(key) {
    return Array.prototype.slice.call(document.querySelectorAll('[data-group="' + key + '"]:checked')).map(function (el) { return el.value; });
  }
  function val(id) { var el = document.getElementById(id); return el ? el.value.trim() : ''; }

  function loadTeamIfAdmin(cb) {
    if (!isAdmin()) return cb();
    api('GET', '/api/team').then(function (data) { team = data.users; cb(); }).catch(cb);
  }

  function submitLeadForm(e) {
    e.preventDefault();
    var idEl = document.getElementById('f-id');
    var accountName = val('f-account');
    var errEl = document.getElementById('form-error');
    if (!accountName) {
      errEl.innerHTML = '<p class="form-error">Account Name is required.</p>';
      return;
    }
    var body = {
      account_name: accountName,
      contact: val('f-contact'), phone: val('f-phone'), email: val('f-email'),
      site: val('f-site'), county: val('f-county'), location: val('f-location'),
      service_type: checkedValues('service_type'), stage: val('f-stage') || 'New Lead',
      deal_value: Number(val('f-deal_value')) || 0,
      next_follow_up: val('f-next_follow_up') || null,
      last_contact: val('f-last_contact') || null,
      notes: val('f-notes'),
    };
    if (isAdmin()) body.salesman_id = val('f-salesman_id');

    var req = idEl ? api('PUT', '/api/leads/' + idEl.value, body) : api('POST', '/api/leads', body);
    req.then(function (data) {
      toast(idEl ? 'Lead updated.' : 'Lead saved.');
      accountLeadsCache = {}; // the lead's account (and possibly a brand-new account) just changed
      route('report', { id: data.lead.id });
    }).catch(function (err) {
      errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || 'Could not save — please try again.') + '</p>';
    });
  }

  /* ---------------- report ---------------- */
  var currentReportLeadId = null;

  function renderReportView(id, done) {
    currentReportLeadId = id;
    Promise.all([api('GET', '/api/leads/' + id), api('GET', '/api/leads/' + id + '/wins'), api('GET', '/api/leads/' + id + '/notes')]).then(function (results) {
      var l = results[0].lead;
      var wins = results[1].wins;
      var leadNotes = results[2].notes;
      var canEdit = isAdmin() || l.salesman_id === currentUser.id;
      var od = isOverdue(l);
      var isPastPeriod = l.period !== currentPeriodClient();
      var html = '<div class="report-toolbar">' +
        '<button class="btn btn-ghost" data-nav="accounts">← Back to Accounts</button>' +
        '<div style="display:flex;gap:10px">' +
        (canEdit && isPastPeriod ? '<button class="btn btn-ghost" id="btn-roll-lead" data-roll-lead="' + l.id + '">↻ Roll to Current Month</button>' : '') +
        (canEdit ? '<button class="btn btn-ghost" data-nav="form" data-edit-id="' + l.id + '">Edit</button>' : '') +
        (isAdmin() ? '<button class="btn btn-ghost" data-delete-lead="' + l.id + '" data-after="accounts">Delete</button>' : '') +
        '<button class="btn btn-primary" id="btn-print">⎙ Print</button>' +
        '</div></div>';
      html += '<div class="report">' +
        '<div class="report-head"><div><div class="report-kicker">Account Profile</div><div class="report-id">' + esc(l.lead_code) + '</div></div></div>' +
        '<h1 class="report-title">' + esc(l.company || 'Untitled Account') + '</h1>' +
        '<div class="report-status-row">' + stageChip(l.stage) + '<span class="report-value">' + fmtMoney(l.deal_value) + ' deal value</span>' +
        '<span class="chip" style="color:var(--stage-won);border-color:var(--stage-won)">' + fmtMoney(l.won_to_date) + ' won to date</span>' +
        (od ? '<span class="chip" style="color:var(--overdue);border-color:var(--overdue)">Follow-up overdue</span>' : '') +
        (isPastPeriod ? '<span class="chip">Archived · ' + esc(monthLabel(l.period)) + '</span>' : '') + '</div>' +
        '<div class="report-grid">' +
        rg('Contact', l.contact) + rg('Phone', l.phone) + rg('Email', l.email) + rg('Salesman', l.salesman_name) +
        rg('Lease / Well / Site', l.site) + rg('County / Basin', l.county) + rg('Location / Address', l.location) + rg('Service Type', svcList(l.service_type)) +
        rg('Last Contact', l.last_contact ? fmtDate(l.last_contact) : '') + rg('Next Follow-Up', l.next_follow_up ? fmtDate(l.next_follow_up) : '') +
        '</div>' +
        '<div class="rg-item"><label>Notes</label><div class="report-notes">' + (l.notes ? esc(l.notes) : '<span class="empty">No notes on file.</span>') + '</div></div>';

      if (l.stage === 'Lost' && l.lost_opportunity_id) {
        html += '<div class="rg-item"><label>Lost Opportunity</label><div class="report-notes">This lead’s stage is Lost — it’s automatically recorded on the Lost Opportunities tab. ' +
          '<button class="btn btn-ghost btn-sm" data-open-lost-report="' + l.lost_opportunity_id + '">View Lost Opportunity Record</button></div></div>';
      }

      if (canEdit) {
        html += '<div class="rg-item"><label>Add A Note</label>' +
          '<form id="note-form" style="display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap">' +
          '<div class="field" style="flex:1 1 320px"><label>Note</label><textarea id="f-note-text" style="min-height:60px"></textarea></div>' +
          '<div class="field" style="flex:0"><button type="submit" class="btn btn-primary">+ Add Note</button></div>' +
          '</form><div id="note-form-error"></div></div>';
      }
      html += '<div class="rg-item"><label>Additional Notes</label>';
      if (!leadNotes.length) {
        html += '<div class="report-notes"><span class="empty">No additional notes yet.</span></div>';
      } else {
        html += '<div class="table-wrap"><table><thead><tr><th>Date</th><th>By</th><th>Note</th>' + (isAdmin() ? '<th></th>' : '') + '</tr></thead><tbody>' +
          leadNotes.map(function (n) {
            return '<tr><td>' + esc(fmtDateTime(n.created_at)) + '</td><td>' + esc(n.salesman_name) + '</td><td>' + esc(n.note) + '</td>' +
              (isAdmin() ? '<td style="text-align:right"><button class="icon-btn" title="Delete" data-delete-note="' + n.id + '">✕</button></td>' : '') +
              '</tr>';
          }).join('') + '</tbody></table></div>';
      }
      html += '</div>';

      if (canEdit) {
        html += '<div class="rg-item"><label>Log A Win</label>' +
          '<form id="win-form" style="display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap">' +
          '<div class="field"><label>Amount ($)</label><input type="number" id="f-win-amount" min="0" step="0.01"></div>' +
          '<div class="field"><label>Note (optional)</label><input type="text" id="f-win-note" placeholder="e.g. First phase deposit"></div>' +
          '<div class="field" style="flex:0"><button type="submit" class="btn btn-primary">+ Log Win</button></div>' +
          '</form><div id="win-form-error"></div></div>';
      }

      html += '<div class="rg-item"><label>Win History</label>';
      if (!wins.length) {
        html += '<div class="report-notes"><span class="empty">No wins logged yet.</span></div>';
      } else {
        html += '<div class="table-wrap"><table><thead><tr><th>Date</th><th>Amount</th><th>Note</th>' + (isAdmin() ? '<th></th>' : '') + '</tr></thead><tbody>' +
          wins.map(function (w) {
            return '<tr><td>' + esc(fmtDate(w.created_at)) + '</td><td class="money">' + fmtMoney(w.amount) + '</td><td>' + esc(w.note || '—') + '</td>' +
              (isAdmin() ? '<td style="text-align:right"><button class="icon-btn" title="Delete" data-delete-win="' + w.id + '">✕</button></td>' : '') +
              '</tr>';
          }).join('') + '</tbody></table></div>';
      }
      html += '</div></div>';
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }
  function rg(label, value) {
    return '<div class="rg-item"><label>' + esc(label) + '</label><div>' + (value ? esc(value) : '<span class="empty">—</span>') + '</div></div>';
  }
  function submitWinForm(e) {
    e.preventDefault();
    var amount = Number(val('f-win-amount'));
    var errEl = document.getElementById('win-form-error');
    if (!amount || amount <= 0) {
      errEl.innerHTML = '<p class="form-error">Enter an amount greater than 0.</p>';
      return;
    }
    api('POST', '/api/leads/' + currentReportLeadId + '/wins', { amount: amount, note: val('f-win-note') }).then(function () {
      toast('Win logged.');
      accountLeadsCache = {};
      route('report', { id: currentReportLeadId });
    }).catch(function (err) {
      errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || 'Could not save.') + '</p>';
    });
  }

  function submitNoteForm(e) {
    e.preventDefault();
    var note = val('f-note-text');
    var errEl = document.getElementById('note-form-error');
    if (!note) {
      errEl.innerHTML = '<p class="form-error">Enter a note.</p>';
      return;
    }
    api('POST', '/api/leads/' + currentReportLeadId + '/notes', { note: note }).then(function () {
      toast('Note added.');
      route('report', { id: currentReportLeadId });
    }).catch(function (err) {
      errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || 'Could not save.') + '</p>';
    });
  }
  function rollLeadToCurrentMonth(id) {
    api('POST', '/api/leads/' + id + '/roll').then(function () {
      toast('Lead rolled to the current month.');
      accountLeadsCache = {};
      route(currentView.view, currentView); // refresh wherever this was clicked from (report, or an archive month list)
    }).catch(function () { toast('Could not roll this lead over.', true); });
  }

  /* ---------------- archive ---------------- */
  function renderArchiveView(done) {
    Promise.all([
      api('GET', '/api/leads/periods'),
      api('GET', '/api/lost-opportunities/periods'),
    ]).then(function (results) {
      var periods = Array.from(new Set(results[0].periods.concat(results[1].periods))).sort().reverse();
      var html = '<div class="view-head"><div><h1 class="view-title">Archive</h1><p class="view-sub">Past months’ accounts and lost opportunities, kept for reference.</p></div></div>';
      if (!periods.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>Nothing archived yet</h3><p>Past months will show up here once a new month begins.</p></div></div>';
        return done(html);
      }
      html += '<div class="table-wrap"><table><thead><tr><th>Month</th><th></th></tr></thead><tbody>' +
        periods.map(function (p) { return '<tr><td>' + esc(monthLabel(p)) + '</td><td style="text-align:right"><button class="btn btn-ghost btn-sm" data-open-archive="' + esc(p) + '">Open</button></td></tr>'; }).join('') +
        '</tbody></table></div>';
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }
  function renderArchiveMonthView(period, done) {
    var sfx = salesmanFilter ? '&salesman_id=' + encodeURIComponent(salesmanFilter) : '';
    Promise.all([
      api('GET', '/api/leads?period=' + encodeURIComponent(period) + sfx),
      api('GET', '/api/lost-opportunities?period=' + encodeURIComponent(period) + sfx),
      new Promise(function (resolve) { loadTeamIfAdmin(resolve); }),
    ]).then(function (results) {
      var leads = results[0].leads;
      var lost = results[1].lostOpportunities;
      var html = '<div class="view-head"><div><p class="view-kicker">Archived · ' + esc(monthLabel(period)) + '</p><h1 class="view-title">' + esc(monthLabel(period)) + '</h1></div>' +
        '<button class="btn btn-ghost" data-nav="archive">← Back to Archive</button></div>';

      if (isAdmin()) {
        html += '<div class="toolbar">' + salesmanFilterHtml('q-salesman-archive') + '</div>';
      }

      html += '<h2 class="panel-title" style="margin:24px 0 8px">Accounts</h2>';
      if (!leads.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>No accounts</h3></div></div>';
      } else {
        html += '<div class="table-wrap"><table><thead><tr><th>Lead ID</th><th>Company</th><th>Stage</th><th>Deal Value</th><th>Salesman</th><th></th></tr></thead><tbody>' +
          leads.map(function (l) {
            var canRoll = isAdmin() || l.salesman_id === currentUser.id;
            return '<tr><td>' + esc(l.lead_code) + '</td><td>' + esc(l.company) + '</td><td>' + stageChip(l.stage) + '</td><td class="money">' + fmtMoney(l.deal_value) + '</td><td>' + esc(l.salesman_name) + '</td>' +
              '<td style="text-align:right"><div class="row-actions">' +
              (canRoll ? '<button class="btn btn-ghost btn-sm" title="Move to current month" data-roll-lead="' + l.id + '">↻ Roll Over</button>' : '') +
              '<button class="icon-btn" title="View" data-open-report="' + l.id + '">⊙</button>' +
              '</div></td></tr>';
          }).join('') + '</tbody></table></div>';
      }

      html += '<h2 class="panel-title" style="margin:24px 0 8px">Lost Opportunities</h2>';
      if (!lost.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>None logged</h3></div></div>';
      } else {
        html += '<div class="table-wrap"><table><thead><tr><th>ID</th><th>Company</th><th>Reason</th><th>Potential Loss</th><th>Salesman</th><th></th></tr></thead><tbody>' +
          lost.map(function (o) {
            return '<tr><td>' + esc(o.lost_code) + '</td><td>' + esc(o.company) + '</td><td>' + esc(o.reason || '—') + '</td><td class="money">' + fmtMoney(o.potential_revenue_loss) + '</td><td>' + esc(o.salesman_name) + '</td>' +
              '<td style="text-align:right"><button class="icon-btn" title="View" data-open-lost-report="' + o.id + '">⊙</button></td></tr>';
          }).join('') + '</tbody></table></div>';
      }
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }

  /* ---------------- by salesman (admin, monthly) ---------------- */
  // One panel per salesman for a chosen month: their accounts/leads with
  // totals, plus a lost-opportunities count, so an admin can see everyone's
  // month side by side instead of filtering Accounts/Archive one person at
  // a time. Reuses the same /api/leads and /api/lost-opportunities period
  // endpoints Archive already uses — grouping by salesman happens here on
  // the client, no new backend route needed.
  function renderBySalesmanView(done) {
    if (!bySalesmanPeriod) bySalesmanPeriod = currentPeriodClient();
    var period = bySalesmanPeriod;
    Promise.all([
      api('GET', '/api/leads?period=' + encodeURIComponent(period)),
      api('GET', '/api/lost-opportunities?period=' + encodeURIComponent(period)),
      api('GET', '/api/leads/periods'),
      new Promise(function (resolve) { loadTeamIfAdmin(resolve); }),
    ]).then(function (results) {
      var leads = results[0].leads;
      var lost = results[1].lostOpportunities;
      var pastPeriods = results[2].periods; // backend excludes the current period from this list
      var periodOptions = Array.from(new Set([currentPeriodClient()].concat(pastPeriods))).sort().reverse();
      var salesmen = team.filter(function (u) { return u.role === 'salesman'; })
        .slice().sort(function (a, b) { return a.name.localeCompare(b.name); });

      var html = '<div class="view-head"><div><p class="view-kicker">' + esc(monthLabel(period)) + '</p>' +
        '<h1 class="view-title">By Salesman</h1>' +
        '<p class="view-sub">Every salesman’s accounts and activity for the month, side by side.</p></div>' +
        '<div class="field" style="margin:0;min-width:210px"><select id="bs-period" class="filter-sel" style="width:100%">' +
        periodOptions.map(function (p) { return '<option value="' + esc(p) + '"' + (p === period ? ' selected' : '') + '>' + esc(monthLabel(p)) + '</option>'; }).join('') +
        '</select></div></div>';

      if (!salesmen.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>No salesmen on the team yet</h3><p>Add salesmen from the Team page to see them here.</p></div></div>';
        return done(html);
      }

      html += salesmen.map(function (s) {
        var theirLeads = leads.filter(function (l) { return l.salesman_id === s.id; });
        var theirLost = lost.filter(function (o) { return o.salesman_id === s.id; });
        var pipelineValue = theirLeads.reduce(function (a, l) { return a + Number(l.deal_value || 0); }, 0);
        var wonValue = theirLeads.reduce(function (a, l) { return a + Number(l.won_to_date || 0); }, 0);
        var lostValue = theirLost.reduce(function (a, o) { return a + Number(o.potential_revenue_loss || 0); }, 0);

        var body;
        if (!theirLeads.length) {
          body = '<div class="empty-state" style="padding:18px 0"><p style="margin:0">No accounts logged this month.</p></div>';
        } else {
          body = '<div class="table-wrap"><table><thead><tr><th>Account</th><th>Contact</th><th>Stage</th><th>Deal Value</th><th>Next Follow-Up</th><th>Won To Date</th><th></th></tr></thead><tbody>' +
            theirLeads.map(function (l) {
              var od = isOverdue(l);
              return '<tr>' +
                '<td><div class="cell-company">' + esc(l.company) + '</div></td>' +
                '<td>' + esc(l.contact || '—') + '</td>' +
                '<td>' + stageChip(l.stage) + '</td>' +
                '<td class="money">' + fmtMoney(l.deal_value) + '</td>' +
                '<td class="nowrap" style="' + (od ? 'color:var(--overdue);font-weight:700' : '') + '">' + (l.next_follow_up ? fmtDate(l.next_follow_up) : '—') + (od ? ' ⚠' : '') + '</td>' +
                '<td class="money" style="color:var(--stage-won)">' + fmtMoney(l.won_to_date) + '</td>' +
                '<td style="text-align:right"><button class="icon-btn" title="View" data-open-report="' + l.id + '">⊙</button></td>' +
                '</tr>';
            }).join('') + '</tbody></table></div>';
        }

        var isHighlighted = currentView.highlightSalesmanId !== undefined && String(currentView.highlightSalesmanId) === String(s.id);
        return '<div class="panel' + (isHighlighted ? ' panel-highlight' : '') + '" id="bs-panel-' + s.id + '" style="margin-bottom:var(--sp-5)">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:var(--sp-4)"><h2 class="panel-title" style="margin:0">' + esc(s.name) + '</h2></div>' +
          '<div class="hl-bar" style="margin-bottom:var(--sp-4)">' +
          '<div class="hl-seg"><div class="hl-label">Accounts</div><div class="hl-value">' + theirLeads.length + '</div></div>' +
          '<div class="hl-seg"><div class="hl-label">Pipeline Value</div><div class="hl-value">' + fmtMoney(pipelineValue) + '</div></div>' +
          '<div class="hl-seg"><div class="hl-label">Won This Month</div><div class="hl-value" style="color:var(--stage-won)">' + fmtMoney(wonValue) + '</div></div>' +
          '<div class="hl-seg"><div class="hl-label">Lost Opportunities</div><div class="hl-value" style="color:var(--overdue)">' + theirLost.length + (lostValue ? ' · ' + fmtMoney(lostValue) : '') + '</div></div>' +
          '</div>' + body + '</div>';
      }).join('');

      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }

  /* ---------------- lost opportunities ---------------- */
  function renderLostOppsView(done) {
    var url = '/api/lost-opportunities' + (salesmanFilter ? '?salesman_id=' + encodeURIComponent(salesmanFilter) : '');
    Promise.all([api('GET', url), new Promise(function (resolve) { loadTeamIfAdmin(resolve); })]).then(function (results) {
      var data = results[0];
      var rows = data.lostOpportunities;
      lostOpps = rows;
      var totalLoss = rows.reduce(function (a, o) { return a + Number(o.potential_revenue_loss || 0); }, 0);
      var html = '<div class="view-head"><div><p class="view-kicker">' + rows.length + ' record' + (rows.length === 1 ? '' : 's') + ' · ' + fmtMoney(totalLoss) + ' potential revenue lost</p>' +
        '<h1 class="view-title">Lost Opportunities</h1><p class="view-sub">A running log of business that didn’t close. This list is the current month — last month is in Archive.</p></div>' +
        '<button class="btn btn-primary" id="btn-add-lost">+ Log Lost Opportunity</button></div>';
      if (isAdmin()) {
        html += '<div class="toolbar">' + salesmanFilterHtml('q-salesman') + '</div>';
      }
      html += '<div id="lost-form-slot"></div>';
      if (!rows.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>Nothing logged yet</h3></div></div>';
        return done(html);
      }
      html += '<div class="table-wrap"><table><thead><tr><th>ID</th><th>Company</th><th>Contact</th><th>Service Type</th><th>Reason</th><th>Potential Loss</th><th>Salesman</th><th></th></tr></thead><tbody>' +
        rows.map(function (o) {
          return '<tr><td>' + esc(o.lost_code) + '</td><td>' + esc(o.company) + '</td><td>' + esc(o.contact || '—') + '</td><td>' + esc(o.service_type || '—') + '</td><td>' + esc(o.reason || '—') + '</td>' +
            '<td class="money">' + fmtMoney(o.potential_revenue_loss) + '</td><td>' + esc(o.salesman_name) + '</td>' +
            '<td><div class="row-actions">' +
            '<button class="icon-btn" title="View" data-open-lost-report="' + o.id + '">⊙</button>' +
            '<button class="icon-btn" title="Edit" data-edit-lost="' + o.id + '">✎</button>' +
            (isAdmin() ? '<button class="icon-btn" title="Delete" data-delete-lost="' + o.id + '">✕</button>' : '') +
            '</div></td></tr>';
        }).join('') + '</tbody></table></div>';
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }
  function renderLostOppReportView(id, done) {
    api('GET', '/api/lost-opportunities/' + id).then(function (data) {
      var o = data.lostOpportunity;
      var html = '<div class="report-toolbar">' +
        '<button class="btn btn-ghost" data-nav="lostOpps">← Back to Lost Opportunities</button>' +
        '<div style="display:flex;gap:10px">' +
        (isAdmin() ? '<button class="btn btn-ghost" data-delete-lost="' + o.id + '" data-after="lostOpps">Delete</button>' : '') +
        '</div></div>';
      html += '<div class="report">' +
        '<div class="report-head"><div><div class="report-kicker">Lost Opportunity</div><div class="report-id">' + esc(o.lost_code) + '</div></div></div>' +
        '<h1 class="report-title">' + esc(o.company || 'Untitled') + '</h1>' +
        '<div class="report-status-row"><span class="report-value">' + fmtMoney(o.potential_revenue_loss) + ' potential loss</span></div>' +
        '<div class="report-grid">' +
        rg('Contact', o.contact) + rg('Service Type', o.service_type) + rg('Reason Lost', o.reason) + rg('Salesman', o.salesman_name) +
        '</div>' +
        '<div class="rg-item"><label>Notes</label><div class="report-notes">' + (o.notes ? esc(o.notes) : '<span class="empty">No notes on file.</span>') + '</div></div>' +
        '</div>';
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }
  function lostOppFormHtml(editing) {
    var f = editing || {};
    var idField = editing ? '<input type="hidden" id="f-lo-id" value="' + editing.id + '">' : '';
    var salesmanField;
    if (isAdmin()) {
      salesmanField = selectHtml('lo-salesman_id', 'Salesman', String(f.salesman_id || currentUser.id), null, team.filter(function (u) { return u.role === 'salesman'; }).map(function (u) { return { value: u.id, label: u.name }; }));
    } else {
      salesmanField = '<div class="field"><label>Salesman</label><input type="text" value="' + esc(editing ? editing.salesman_name : currentUser.name) + '" disabled></div>';
    }
    return '<div class="panel form-wrap"><form id="lost-form">' + idField +
      fieldHtml('lo-company', 'Company', f.company, true) +
      '<div class="field-row">' + fieldHtml('lo-contact', 'Contact', f.contact) + selectHtml('lo-service', 'Service Type', f.service_type || '', SERVICE_TYPES) + '</div>' +
      '<div class="field-row">' + fieldHtml('lo-reason', 'Reason Lost', f.reason) + fieldHtml('lo-loss', 'Potential Revenue Loss ($)', f.potential_revenue_loss, false, 'number') + '</div>' +
      '<div class="field-row">' + salesmanField + '</div>' +
      '<div class="field"><label>Notes</label><textarea id="f-lo-notes">' + esc(f.notes || '') + '</textarea></div>' +
      '<div id="lost-form-error"></div>' +
      '<div class="form-actions"><button type="submit" class="btn btn-primary">' + (editing ? 'Save Changes' : 'Save') + '</button><button type="button" class="btn btn-ghost" id="lost-form-cancel">Cancel</button></div>' +
      '</form></div>';
  }
  function openLostForm(editing) {
    loadTeamIfAdmin(function () {
      document.getElementById('lost-form-slot').innerHTML = lostOppFormHtml(editing);
      document.getElementById('lost-form').addEventListener('submit', submitLostOppForm);
      document.getElementById('lost-form-cancel').addEventListener('click', function () { document.getElementById('lost-form-slot').innerHTML = ''; });
    });
  }
  function submitLostOppForm(e) {
    e.preventDefault();
    var idEl = document.getElementById('f-lo-id');
    var company = val('f-lo-company');
    var errEl = document.getElementById('lost-form-error');
    if (!company) { errEl.innerHTML = '<p class="form-error">Company is required.</p>'; return; }
    var body = {
      company: company, contact: val('f-lo-contact'), service_type: val('f-lo-service'),
      reason: val('f-lo-reason'), potential_revenue_loss: Number(val('f-lo-loss')) || 0, notes: val('f-lo-notes'),
    };
    if (isAdmin()) body.salesman_id = val('f-lo-salesman_id');
    var req = idEl ? api('PUT', '/api/lost-opportunities/' + idEl.value, body) : api('POST', '/api/lost-opportunities', body);
    req.then(function () {
      toast(idEl ? 'Lost opportunity updated.' : 'Lost opportunity logged.');
      route('lostOpps');
    }).catch(function (err) {
      errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || 'Could not save.') + '</p>';
    });
  }

  /* ---------------- assigned (target accounts) ---------------- */
  function assignmentStatusChip(status) {
    var isResponded = status === 'responded';
    var v = isResponded ? '--stage-won' : '--stage-negotiating';
    return '<span class="chip" style="color:var(' + v + ');border-color:var(' + v + ');background:color-mix(in srgb, var(' + v + ') 14%, transparent)">' +
      (isResponded ? 'Responded' : 'Open') + '</span>';
  }

  function renderAssignedView(done) {
    var url = '/api/assignments' + (isAdmin() && salesmanFilter ? '?salesman_id=' + encodeURIComponent(salesmanFilter) : '');
    Promise.all([api('GET', url), new Promise(function (resolve) { loadTeamIfAdmin(resolve); })]).then(function (results) {
      var rows = results[0].assignments;
      lastAssignmentsList = rows;
      var openCount = rows.filter(function (a) { return a.status === 'open'; }).length;

      var html = '<div class="view-head"><div><p class="view-kicker">' + rows.length + ' assignment' + (rows.length === 1 ? '' : 's') + ' · ' + openCount + ' awaiting response</p>' +
        '<h1 class="view-title">Assigned</h1>' +
        '<p class="view-sub">' + (isAdmin() ?
          'Send a salesman after a specific target account, with what you know about it so far.' :
          'Target accounts your admin has asked you to work — open one to respond and let them know where things stand.') +
        '</p></div>' +
        (isAdmin() ? '<button class="btn btn-primary" id="btn-add-assignment">+ New Assignment</button>' : '') +
        '</div>';

      if (isAdmin()) {
        html += '<div class="toolbar">' + salesmanFilterHtml('q-salesman') + '</div>';
      }
      html += '<div id="assignment-form-slot"></div>';

      if (!rows.length) {
        html += '<div class="table-wrap"><div class="empty-state"><h3>' + (isAdmin() ? 'No assignments yet' : 'Nothing assigned to you yet') + '</h3>' +
          '<p>' + (isAdmin() ? 'Send a salesman after a target account to get started.' : 'Check back here once your admin sends you a target account.') + '</p>' +
          (isAdmin() ? '<button class="btn btn-primary" id="btn-add-assignment-2">+ New Assignment</button>' : '') +
          '</div></div>';
        return done(html);
      }

      html += '<div class="table-wrap"><table><thead><tr><th>Target Account</th>' +
        (isAdmin() ? '<th>Salesman</th>' : '') +
        '<th>Target Date</th><th>Status</th><th></th></tr></thead><tbody>' +
        rows.map(function (a) {
          return '<tr>' +
            '<td><div class="cell-company">' + esc(a.account_name) + '</div></td>' +
            (isAdmin() ? '<td>' + esc(a.salesman_name) + '</td>' : '') +
            '<td class="nowrap">' + (a.target_date ? fmtDate(a.target_date) : '—') + '</td>' +
            '<td>' + assignmentStatusChip(a.status) + '</td>' +
            '<td><div class="row-actions">' +
            '<button class="icon-btn" title="View" data-open-assignment="' + a.id + '">⊙</button>' +
            (isAdmin() ? '<button class="icon-btn" title="Edit" data-edit-assignment="' + a.id + '">✎</button>' : '') +
            (isAdmin() ? '<button class="icon-btn" title="Delete" data-delete-assignment="' + a.id + '">✕</button>' : '') +
            '</div></td>' +
            '</tr>';
        }).join('') + '</tbody></table></div>';

      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }

  function renderAssignmentReportView(id, done) {
    api('GET', '/api/assignments/' + id).then(function (data) {
      var a = data.assignment;
      var html = '<div class="report-toolbar">' +
        '<button class="btn btn-ghost" data-nav="assigned">← Back to Assigned</button>' +
        (isAdmin() ? '<button class="btn btn-ghost" data-delete-assignment="' + a.id + '" data-after="assigned">Delete</button>' : '') +
        '</div>';
      html += '<div class="report">' +
        '<div class="report-head"><div><div class="report-kicker">Target Account Assignment</div><div class="report-id">' + esc(a.assignment_code) + '</div></div></div>' +
        '<h1 class="report-title">' + esc(a.account_name) + '</h1>' +
        '<div class="report-status-row">' + assignmentStatusChip(a.status) + '</div>' +
        '<div class="report-grid">' +
        rg('Assigned To', a.salesman_name) + rg('Assigned By', a.assigned_by_name) +
        rg('Target Date', a.target_date ? fmtDate(a.target_date) : '') + rg('Sent', fmtDateTime(a.created_at)) +
        '</div>' +
        '<div class="rg-item"><label>Potential Contacts &amp; Information</label><div class="report-notes">' +
        (a.contact_info ? esc(a.contact_info) : '<span class="empty">None on file.</span>') + '</div></div>' +
        '<div class="rg-item" style="margin-top:var(--sp-4)"><label>Notes From Admin</label><div class="report-notes">' +
        (a.notes ? esc(a.notes) : '<span class="empty">No notes.</span>') + '</div></div>';

      html += '<div class="rg-item" style="margin-top:var(--sp-5)"><label>' + (a.response_text ? 'Response' : 'Respond') + '</label>';
      if (a.response_text) {
        html += '<div class="report-notes">' + esc(a.response_text) + '</div>' +
          (a.responded_at ? '<div class="cell-sub" style="margin-top:6px">Responded ' + fmtDateTime(a.responded_at) + '</div>' : '');
      }
      html += '<form id="assignment-respond-form" style="margin-top:12px">' +
        '<textarea id="f-as-response" placeholder="Let your admin know where things stand…">' + esc(a.response_text || '') + '</textarea>' +
        '<div id="assignment-respond-error"></div>' +
        '<div class="form-actions"><button type="submit" class="btn btn-primary">' + (a.response_text ? 'Update Response' : 'Send Response') + '</button></div>' +
        '</form></div>';

      html += '</div>';
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }

  // Manually built (not the shared selectHtml helper) so a brand-new
  // assignment starts on a blank "— Select a salesman —" placeholder
  // instead of silently defaulting to whoever sorts first — the admin has
  // to actively pick who this target account goes to.
  function salesmanSelectHtml(id, label, selectedId) {
    var salesmen = team.filter(function (u) { return u.role === 'salesman'; });
    var opts = salesmen.map(function (u) {
      return '<option value="' + u.id + '"' + (String(selectedId) === String(u.id) ? ' selected' : '') + '>' + esc(u.name) + '</option>';
    }).join('');
    return '<div class="field"><label>' + esc(label) + ' <span class="req">*</span></label>' +
      '<select id="f-' + id + '"><option value="">— Select a salesman —</option>' + opts + '</select></div>';
  }

  function assignmentFormHtml(editing) {
    var f = editing || {};
    var idField = editing ? '<input type="hidden" id="f-as-id" value="' + editing.id + '">' : '';
    return '<div class="panel form-wrap"><form id="assignment-form">' + idField +
      '<div class="field"><label>Target Account Name <span class="req">*</span></label>' +
      '<input type="text" id="f-as-account" list="as-account-list" value="' + esc(f.account_name || '') + '" placeholder="Start typing a company name…" autocomplete="off">' +
      '<datalist id="as-account-list">' + lastAccountNames.map(function (a) { return '<option value="' + esc(a.name) + '">'; }).join('') + '</datalist>' +
              '<div class="hint" id="as-account-hint">Pick an existing account, or type a new company name to create one.</div></div>' +
      '<div class="field-row">' +
      salesmanSelectHtml('as-salesman', 'Assign To Salesman', f.salesman_id) +
      fieldHtml('as-date', 'Target Date', f.target_date ? String(f.target_date).slice(0, 10) : '', false, 'date') +
      '</div>' +
      '<div class="field"><label>Potential Contacts &amp; Information</label><textarea id="f-as-contact">' + esc(f.contact_info || '') + '</textarea></div>' +
      '<div class="field"><label>Notes — What’s Needed</label><textarea id="f-as-notes">' + esc(f.notes || '') + '</textarea></div>' +
      '<div id="assignment-form-error"></div>' +
      '<div class="form-actions"><button type="submit" class="btn btn-primary">' + (editing ? 'Save Changes' : 'Assign') + '</button>' +
      '<button type="button" class="btn btn-ghost" id="assignment-form-cancel">Cancel</button></div>' +
      '</form></div>';
  }

  function openAssignmentForm(editing) {
    Promise.all([
      new Promise(function (resolve) { loadTeamIfAdmin(resolve); }),
      api('GET', '/api/accounts/names').catch(function () { return { accounts: [] }; }),
    ]).then(function (results) {
      lastAccountNames = results[1].accounts || [];
      var slot = document.getElementById('assignment-form-slot');
      if (!slot) return;
      slot.innerHTML = assignmentFormHtml(editing);
      document.getElementById('assignment-form').addEventListener('submit', submitAssignmentForm);
      document.getElementById('assignment-form-cancel').addEventListener('click', function () { slot.innerHTML = ''; });
      wireAccountHint('f-as-account', 'as-account-hint', 'assignment');
    });
  }

  function submitAssignmentForm(e) {
    e.preventDefault();
    var idEl = document.getElementById('f-as-id');
    var errEl = document.getElementById('assignment-form-error');
    var accountName = val('f-as-account');
    var salesmanId = val('f-as-salesman');
    if (!accountName) { errEl.innerHTML = '<p class="form-error">Target Account Name is required.</p>'; return; }
    if (!salesmanId) { errEl.innerHTML = '<p class="form-error">Select which salesman to send this assignment to.</p>'; return; }
    var body = {
      account_name: accountName, salesman_id: salesmanId,
      target_date: val('f-as-date') || null,
      contact_info: val('f-as-contact'), notes: val('f-as-notes'),
    };
    var req = idEl ? api('PUT', '/api/assignments/' + idEl.value, body) : api('POST', '/api/assignments', body);
    req.then(function () {
      toast(idEl ? 'Assignment updated.' : 'Assignment sent.');
      route('assigned');
    }).catch(function (err) {
      errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || 'Could not save.') + '</p>';
    });
  }

  /* ---------------- change password (self-service) ---------------- */
  function renderChangePasswordView(done) {
    var html = '<div class="view-head"><div><h1 class="view-title">Change Password</h1><p class="view-sub">Update the password you sign in with.</p></div></div>';
    html += '<div class="panel form-wrap"><form id="change-pw-form">' +
      fieldHtml('cp-current', 'Current Password', '', true, 'password') +
      fieldHtml('cp-new', 'New Password', '', true, 'password') +
      fieldHtml('cp-confirm', 'Confirm New Password', '', true, 'password') +
      '<div id="change-pw-error"></div>' +
      '<div class="form-actions"><button type="submit" class="btn btn-primary">Update Password</button>' +
      '<button type="button" class="btn btn-ghost" data-nav="dashboard">Cancel</button></div>' +
      '</form></div>';
    done(html);
  }
  function submitChangePasswordForm(e) {
    e.preventDefault();
    var current = val('f-cp-current');
    var next = val('f-cp-new');
    var confirm = val('f-cp-confirm');
    var errEl = document.getElementById('change-pw-error');
    if (!current || !next || !confirm) {
      errEl.innerHTML = '<p class="form-error">All fields are required.</p>';
      return;
    }
    if (next.length < 8) {
      errEl.innerHTML = '<p class="form-error">New password must be at least 8 characters.</p>';
      return;
    }
    if (next !== confirm) {
      errEl.innerHTML = '<p class="form-error">New passwords do not match.</p>';
      return;
    }
    api('PUT', '/api/auth/password', { currentPassword: current, newPassword: next }).then(function () {
      toast('Password updated.');
      route('dashboard');
    }).catch(function (err) {
      errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || (err.code === 'wrong_password' ? 'Current password is incorrect.' : 'Could not update password.')) + '</p>';
    });
  }

  /* ---------------- team (admin) ---------------- */
  function renderTeamView(done) {
    api('GET', '/api/team').then(function (data) {
      team = data.users;
      var html = '<div class="view-head"><div><h1 class="view-title">Team</h1><p class="view-sub">Add salesmen, reset passwords, and manage admin access.</p></div></div>';

      html += '<div class="panel"><h2 class="panel-title">Add Team Member</h2><form id="add-user-form">' +
        '<div class="field-row">' + fieldHtml('nu-name', 'Full Name', '', true) + fieldHtml('nu-pass', 'Temporary Password', '', true, 'password') + '</div>' +
        '<div class="field"><label>Role</label><select id="f-nu-role"><option value="salesman">Salesman</option><option value="admin">Admin</option></select></div>' +
        '<div id="add-user-error"></div>' +
        '<div class="form-actions"><button type="submit" class="btn btn-primary">Add</button></div>' +
        '</form></div>';

      html += '<div class="table-wrap"><table><thead><tr><th>Name</th><th>Role</th><th></th></tr></thead><tbody>' +
        team.map(function (u) {
          return '<tr><td>' + esc(u.name) + '</td><td>' + esc(u.role) + '</td>' +
            '<td><div class="row-actions">' +
            '<button class="btn btn-ghost btn-sm" data-reset-pw="' + u.id + '">Reset Password</button>' +
            (u.id !== currentUser.id ? '<button class="btn btn-ghost btn-sm" data-remove-user="' + u.id + '">Remove</button>' : '') +
            '</div></td></tr>';
        }).join('') + '</tbody></table></div>';
      done(html);
    }).catch(function (err) { done(errorState(err)); });
  }

  /* ---------------- wiring ---------------- */
  var deleteArmed = null;

  function wireView() {
    wireTrendChart();
    document.querySelectorAll('[data-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var view = btn.getAttribute('data-nav');
        var editId = btn.getAttribute('data-edit-id');
        route(view, editId ? { id: editId } : {});
      });
    });
    document.querySelectorAll('[data-open-report]').forEach(function (el) {
      el.addEventListener('click', function () { route('report', { id: el.getAttribute('data-open-report') }); });
    });
    document.querySelectorAll('[data-open-archive]').forEach(function (el) {
      el.addEventListener('click', function () { route('archiveMonth', { period: el.getAttribute('data-open-archive') }); });
    });
    document.querySelectorAll('[data-open-lost-report]').forEach(function (el) {
      el.addEventListener('click', function () { route('lostOppReport', { id: el.getAttribute('data-open-lost-report') }); });
    });
    document.querySelectorAll('[data-open-assignment]').forEach(function (el) {
      el.addEventListener('click', function () { route('assignedReport', { id: el.getAttribute('data-open-assignment') }); });
    });

    var notifBell = document.getElementById('notif-bell');
    if (notifBell) notifBell.addEventListener('click', function () {
      api('GET', '/api/notifications').then(function (data) {
        notifications = data.notifications || [];
        notifCount = 0;
        notifPanelOpen = true;
        render();
      }).catch(function () { toast('Could not load notifications.', true); });
    });
    var notifOverlay = document.getElementById('notif-overlay');
    if (notifOverlay) notifOverlay.addEventListener('click', function () { notifPanelOpen = false; render(); });
    document.querySelectorAll('[data-open-notif]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        notifPanelOpen = false;
        var assignmentId = btn.getAttribute('data-open-notif');
        if (assignmentId) route('assignedReport', { id: assignmentId });
        else render();
      });
    });

    var logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) logoutBtn.addEventListener('click', function () {
      api('POST', '/api/auth/logout').then(function () {
        currentUser = null; loginMode = 'salesman'; loginError = '';
        stopNotifPolling();
        loadRoster(function () { render(); });
      });
    });

    var changePwBtn = document.getElementById('change-pw-btn');
    if (changePwBtn) changePwBtn.addEventListener('click', function () { route('changePassword'); });
    var changePwForm = document.getElementById('change-pw-form');
    if (changePwForm) changePwForm.addEventListener('submit', submitChangePasswordForm);

    var loginForm = document.getElementById('login-form');
    if (loginForm) loginForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var nameEl = loginMode === 'admin' ? document.getElementById('login-admin-name') : document.getElementById('login-name');
      var name = nameEl ? nameEl.value.trim() : '';
      var pw = document.getElementById('login-pw').value;
      doLogin(name, pw);
    });
    document.querySelectorAll('[data-login-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () { loginMode = btn.getAttribute('data-login-mode'); loginError = ''; render(); });
    });

    var leadForm = document.getElementById('lead-form');
    if (leadForm) leadForm.addEventListener('submit', submitLeadForm);

    var winForm = document.getElementById('win-form');
    if (winForm) winForm.addEventListener('submit', submitWinForm);
    document.querySelectorAll('[data-delete-win]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-delete-win');
        var key = 'win-' + id;
        if (deleteArmed !== key) {
          deleteArmed = key;
          btn.textContent = '✕';
          btn.title = 'Confirm delete?';
          setTimeout(function () { if (deleteArmed === key) deleteArmed = null; }, 4000);
          return;
        }
        deleteArmed = null;
        api('DELETE', '/api/leads/' + currentReportLeadId + '/wins/' + id).then(function () {
          toast('Win removed.');
          accountLeadsCache = {};
          route('report', { id: currentReportLeadId });
        }).catch(function () { toast('Could not delete.', true); });
      });
    });

    var noteForm = document.getElementById('note-form');
    if (noteForm) noteForm.addEventListener('submit', submitNoteForm);
    document.querySelectorAll('[data-delete-note]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-delete-note');
        var key = 'note-' + id;
        if (deleteArmed !== key) {
          deleteArmed = key;
          btn.textContent = '✕';
          btn.title = 'Confirm delete?';
          setTimeout(function () { if (deleteArmed === key) deleteArmed = null; }, 4000);
          return;
        }
        deleteArmed = null;
        api('DELETE', '/api/leads/' + currentReportLeadId + '/notes/' + id).then(function () {
          toast('Note removed.');
          route('report', { id: currentReportLeadId });
        }).catch(function () { toast('Could not delete.', true); });
      });
    });
    document.querySelectorAll('[data-roll-lead]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        rollLeadToCurrentMonth(btn.getAttribute('data-roll-lead'));
      });
    });

    var printBtn = document.getElementById('btn-print');
    if (printBtn) printBtn.addEventListener('click', function () { window.print(); });

    var exportPdfBtn = document.getElementById('btn-export-pdf');
    if (exportPdfBtn) exportPdfBtn.addEventListener('click', function () {
      var qs = [];
      if (salesmanFilter) qs.push('salesman_id=' + encodeURIComponent(salesmanFilter));
      window.open('/api/leads/export/pdf' + (qs.length ? '?' + qs.join('&') : ''), '_blank');
    });

    var exportCsvBtn = document.getElementById('btn-export-csv');
    if (exportCsvBtn) exportCsvBtn.addEventListener('click', function () {
      var qs = [];
      if (salesmanFilter) qs.push('salesman_id=' + encodeURIComponent(salesmanFilter));
      window.open('/api/leads/export/csv' + (qs.length ? '?' + qs.join('&') : ''));
    });

    document.querySelectorAll('[data-toggle-acct]').forEach(function (row) {
      row.addEventListener('click', function () {
        var id = row.getAttribute('data-toggle-acct');
        expandedAccounts[id] = !expandedAccounts[id];
        render();
      });
    });
    document.querySelectorAll('[data-edit-acct]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var id = btn.getAttribute('data-edit-acct');
        var acct = null;
        for (var i = 0; i < lastAccountsList.length; i++) {
          if (String(lastAccountsList[i].id) === String(id)) { acct = lastAccountsList[i]; break; }
        }
        if (!acct) return;
        editingAccount = { id: acct.id, name: acct.name, contact: acct.contact, phone: acct.phone, email: acct.email };
        render();
      });
    });
    var acctOverlay = document.getElementById('acct-modal-overlay');
    if (acctOverlay) acctOverlay.addEventListener('click', function (e) {
      if (e.target === acctOverlay) { editingAccount = null; render(); }
    });
    var acctEditCancel = document.getElementById('acct-edit-cancel');
    if (acctEditCancel) acctEditCancel.addEventListener('click', function () { editingAccount = null; render(); });
    var acctEditForm = document.getElementById('acct-edit-form');
    if (acctEditForm) acctEditForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var errEl = document.getElementById('acct-edit-error');
      api('PUT', '/api/accounts/' + editingAccount.id, {
        contact: val('f-acct-contact'), phone: val('f-acct-phone'), email: val('f-acct-email'),
      }).then(function () {
        toast('Account updated.');
        editingAccount = null;
        render();
      }).catch(function (err) {
        errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || (err.code === 'not_yours' ? 'You can only edit accounts you have a lead under.' : 'Could not save.')) + '</p>';
      });
    });

    wireAccountHint('f-account', 'account-hint', 'lead');

    var addLostBtn = document.getElementById('btn-add-lost');
    if (addLostBtn) addLostBtn.addEventListener('click', function () { openLostForm(null); });

    document.querySelectorAll('[data-edit-lost]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-edit-lost');
        var record = null;
        for (var i = 0; i < lostOpps.length; i++) { if (String(lostOpps[i].id) === String(id)) { record = lostOpps[i]; break; } }
        openLostForm(record);
      });
    });

    document.querySelectorAll('[data-delete-lead]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-delete-lead');
        var key = 'lead-' + id;
        if (deleteArmed !== key) {
          deleteArmed = key;
          btn.textContent = '✕ Confirm?';
          setTimeout(function () { if (deleteArmed === key) deleteArmed = null; }, 4000);
          return;
        }
        deleteArmed = null;
        api('DELETE', '/api/leads/' + id).then(function () {
          toast('Lead deleted.');
          accountLeadsCache = {};
          var after = btn.getAttribute('data-after');
          route(after || 'accounts');
        }).catch(function () { toast('Could not delete.', true); });
      });
    });
    document.querySelectorAll('[data-delete-lost]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-delete-lost');
        var key = 'lost-' + id;
        if (deleteArmed !== key) {
          deleteArmed = key;
          btn.textContent = '✕';
          btn.title = 'Confirm delete?';
          setTimeout(function () { if (deleteArmed === key) deleteArmed = null; }, 4000);
          return;
        }
        deleteArmed = null;
        api('DELETE', '/api/lost-opportunities/' + id).then(function () { toast('Removed.'); route('lostOpps'); }).catch(function () { toast('Could not delete.', true); });
      });
    });

    var addAssignmentBtn = document.getElementById('btn-add-assignment');
    if (addAssignmentBtn) addAssignmentBtn.addEventListener('click', function () { openAssignmentForm(null); });
    var addAssignmentBtn2 = document.getElementById('btn-add-assignment-2');
    if (addAssignmentBtn2) addAssignmentBtn2.addEventListener('click', function () { openAssignmentForm(null); });
    document.querySelectorAll('[data-edit-assignment]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-edit-assignment');
        var record = null;
        for (var i = 0; i < lastAssignmentsList.length; i++) {
          if (String(lastAssignmentsList[i].id) === String(id)) { record = lastAssignmentsList[i]; break; }
        }
        openAssignmentForm(record);
      });
    });
    document.querySelectorAll('[data-delete-assignment]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-delete-assignment');
        var key = 'assignment-' + id;
        if (deleteArmed !== key) {
          deleteArmed = key;
          btn.textContent = '✕';
          btn.title = 'Confirm delete?';
          setTimeout(function () { if (deleteArmed === key) deleteArmed = null; }, 4000);
          return;
        }
        deleteArmed = null;
        api('DELETE', '/api/assignments/' + id).then(function () {
          toast('Assignment removed.');
          var after = btn.getAttribute('data-after');
          route(after || 'assigned');
        }).catch(function () { toast('Could not delete.', true); });
      });
    });
    var respondForm = document.getElementById('assignment-respond-form');
    if (respondForm) respondForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var errEl = document.getElementById('assignment-respond-error');
      var text = val('f-as-response');
      if (!text) { errEl.innerHTML = '<p class="form-error">Enter a response before sending.</p>'; return; }
      var assignmentId = currentView.id;
      api('POST', '/api/assignments/' + assignmentId + '/respond', { response_text: text }).then(function () {
        toast('Response sent.');
        route('assignedReport', { id: assignmentId });
      }).catch(function (err) {
        errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || 'Could not send.') + '</p>';
      });
    });

    var addUserForm = document.getElementById('add-user-form');
    if (addUserForm) addUserForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var errEl = document.getElementById('add-user-error');
      api('POST', '/api/team', { name: val('f-nu-name'), password: val('f-nu-pass'), role: val('f-nu-role') }).then(function () {
        toast('Team member added.');
        route('team');
      }).catch(function (err) {
        errEl.innerHTML = '<p class="form-error">' + esc((err.details && err.details[0]) || (err.code === 'name_taken' ? 'That name is already in use.' : 'Could not add.')) + '</p>';
      });
    });
    document.querySelectorAll('[data-reset-pw]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-reset-pw');
        var pw = window.prompt('New temporary password for this person (min 8 characters):');
        if (!pw) return;
        api('PUT', '/api/team/' + id + '/password', { password: pw }).then(function () { toast('Password reset.'); }).catch(function () { toast('Could not reset password (min 8 characters).', true); });
      });
    });
    document.querySelectorAll('[data-remove-user]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-remove-user');
        var key = 'user-' + id;
        if (deleteArmed !== key) {
          deleteArmed = key;
          btn.textContent = 'Confirm?';
          setTimeout(function () { if (deleteArmed === key) deleteArmed = null; }, 4000);
          return;
        }
        deleteArmed = null;
        api('DELETE', '/api/team/' + id).then(function () { toast('Removed.'); route('team'); }).catch(function (err) {
          toast(err.message || 'Could not remove — they may have records on file.', true);
        });
      });
    });

    var qs = document.getElementById('q-search');
    if (qs) qs.addEventListener('input', function () { tableFilter.q = qs.value; route('accounts'); });
    var qSalesman = document.getElementById('q-salesman');
    if (qSalesman) qSalesman.addEventListener('change', function () { salesmanFilter = qSalesman.value; render(); });
    var qSalesmanArchive = document.getElementById('q-salesman-archive');
    if (qSalesmanArchive) qSalesmanArchive.addEventListener('change', function () { salesmanFilter = qSalesmanArchive.value; render(); });
    var bsPeriod = document.getElementById('bs-period');
    if (bsPeriod) bsPeriod.addEventListener('change', function () { bySalesmanPeriod = bsPeriod.value; render(); });

    var qLeadsSearch = document.getElementById('q-leads-search');
    if (qLeadsSearch) qLeadsSearch.addEventListener('input', function () { leadsFilter.q = qLeadsSearch.value; route('leads'); });
    var qLeadsStage = document.getElementById('q-leads-stage');
    if (qLeadsStage) qLeadsStage.addEventListener('change', function () { leadsFilter.stage = qLeadsStage.value; route('leads'); });
    var qLeadsOverdue = document.getElementById('q-leads-overdue');
    if (qLeadsOverdue) qLeadsOverdue.addEventListener('change', function () { leadsFilter.overdueOnly = qLeadsOverdue.checked; route('leads'); });
    var qLeadsSalesman = document.getElementById('q-leads-salesman');
    if (qLeadsSalesman) qLeadsSalesman.addEventListener('change', function () { salesmanFilter = qLeadsSalesman.value; render(); });
    document.querySelectorAll('[data-leads-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () { leadsViewMode = btn.getAttribute('data-leads-mode'); route('leads'); });
    });
    document.querySelectorAll('[data-leads-sort]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.getAttribute('data-leads-sort');
        if (leadsSort.key === key) leadsSort.dir = leadsSort.dir === 'asc' ? 'desc' : 'asc';
        else { leadsSort.key = key; leadsSort.dir = 'asc'; }
        route('leads');
      });
    });
    wireLeadsBoard();

    // Dashboard "Performance by Salesman" names (admin only) — jump to that
    // salesman's panel on the By Salesman tab. Dashboard stats are always
    // the current month, so force that month here too, otherwise an admin
    // who'd previously switched By Salesman to a past month would land on
    // the wrong month with nothing to highlight.
    document.querySelectorAll('[data-goto-salesman]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        bySalesmanPeriod = currentPeriodClient();
        route('bySalesman', { highlightSalesmanId: btn.getAttribute('data-goto-salesman') });
      });
    });
    // Land on that salesman's panel once the By Salesman view has painted.
    if (currentView.view === 'bySalesman' && currentView.highlightSalesmanId) {
      var hlPanel = document.getElementById('bs-panel-' + currentView.highlightSalesmanId);
      if (hlPanel) hlPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function doLogin(name, password) {
    if (!name) { loginError = 'Select your name.'; render(); return; }
    api('POST', '/api/auth/login', { name: name, password: password }).then(function (data) {
      currentUser = data.user;
      loginError = '';
      startNotifPolling();
      route('dashboard');
    }).catch(function () {
      loginError = 'Incorrect name or password.';
      render();
    });
  }

  /* ---------------- notifications (badge polling) ---------------- */
  // Non-destructive — only the bell click (see wireView) actually fetches
  // and clears notifications. This just keeps the badge count current
  // while the CRM is open, without disturbing whatever the user is doing.
  function pollNotifCount() {
    if (!currentUser) return;
    api('GET', '/api/notifications/count').then(function (data) {
      notifCount = data.count || 0;
      var badge = document.getElementById('notif-badge');
      if (badge) {
        badge.textContent = notifCount > 99 ? '99+' : String(notifCount);
        badge.hidden = notifCount === 0;
      }
    }).catch(function () {});
  }
  function startNotifPolling() {
    pollNotifCount();
    if (notifPollTimer) return;
    notifPollTimer = setInterval(pollNotifCount, 25000);
  }
  function stopNotifPolling() {
    if (notifPollTimer) { clearInterval(notifPollTimer); notifPollTimer = null; }
    notifCount = 0;
    notifications = [];
    notifPanelOpen = false;
  }

  /* ---------------- boot ---------------- */
  function boot() {
    api('GET', '/api/auth/me').then(function (data) {
      currentUser = data.user;
      if (currentUser) {
        startNotifPolling();
        route('dashboard');
      } else {
        loadRoster(function () { render(); });
      }
    }).catch(function () { loadRoster(function () { render(); }); });
  }

  boot();
})();

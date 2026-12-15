/**
 * DLTA Dialer API (multi-user).
 *
 * A standalone Google Apps Script web app. It is the only thing the dialer
 * talks to: logins, reading leads, claiming, saving and assigning.
 *
 * Deploy: Deploy > New deployment > Web app
 *   Execute as: Me
 *   Who has access: Anyone
 *
 * First time only: run setup() once from the editor (it adds the 4 ownership
 * columns after the existing ones and creates the "agents" tab).
 */

var SHEET_ID = '1MlrW2RAdykKJFBbiIeNBlCwct7oepW_mrybhS3U1Wqw';
var LEAD_TABS = ['dlta-leads-formatted', 'remine-leads'];
var AGENTS_TAB = 'agents';
var OWNER_COLS = ['assigned_to', 'assigned_at', 'last_called_by', 'last_called_at'];
var AGENT_HEADERS = ['agent_id', 'display_name', 'pin_hash', 'role', 'active'];
var SEED_AGENTS = [
  [1, 'George', '', 'admin', true],
  [2, 'Tom', '', 'agent', true],
  [3, 'Yaser', '', 'agent', true],
  [4, 'Guero', '', 'admin', true]
];
// Fields the dialer is allowed to write. Anything else in "updates" is ignored.
var WRITABLE = ['notes', 'call_status', 'lead_status', 'follow_up_date', 'next_action',
  'best_phone_number', 'text_sent', 'text_sent_timestamp'];
var APPT_TAB = 'appointments';
var APPT_HEADERS = ['appt_id', 'agent', 'sheet', 'lead_row', 'lead_id', 'lead_name', 'type', 'title',
  'start', 'end', 'notes', 'created_at'];
// Missed follow-ups go back to the pool after this many days with no call.
var FOLLOWUP_GRACE_DAYS = 3;
// Claimed but never called: back to the pool after this many days.
var CLAIM_IDLE_DAYS = 7;
// ───── Drip: claim a lead and this sequence runs on its own ─────
var DRIP_COLS = ['drip_start', 'drip_step', 'drip_next', 'drip_status'];
// day = days after the claim. text steps wait in the agent's send queue;
// call steps put the lead in Due; mail steps add it to the postcard list.
var DRIP_STEPS = [
  { day: 0, ch: 'text', msg: 'intro' },
  { day: 2, ch: 'call' },
  { day: 4, ch: 'text', msg: 'guide' },
  { day: 7, ch: 'mail' },
  { day: 10, ch: 'text', msg: 'calls' },
  { day: 14, ch: 'call' },
  { day: 21, ch: 'text', msg: 'options' },
  { day: 30, ch: 'mail' },
  { day: 45, ch: 'text', msg: 'checkin' }
];
// Short, one bubble each, each asks for a reply. Wording rotates so texts are not identical.
var DRIP_TEXTS = {
  intro: [
    "Hi, it's {agent} with Delta Realty. Wanted to make sure you knew about the filing on {address}. You have options. Quick call?",
    'Hi, {agent} here. Our office works to prevent foreclosures in the community. Wanted to make sure you knew about {address}. Can I help?',
    "Hi, it's {agent}, a local agent in Oak Lawn. You have more options on {address} than you might think. Open to a call?",
    '{agent} with Delta Realty. Whether you keep {address} or sell on your terms, I can help. Quick call?',
    'Hi, {agent} here. Can I send you a free equity snapshot on {address}? No pressure.'
  ],
  guide: [
    "{agent} with Delta Realty. Here is a 1 page guide on what the filing means for {address}. Any questions? Rather I didn't text? Just say so. {image}",
    "Quick guide on your timeline and options for {address}. Want me to walk you through it? If you'd rather I stop texting, just say so. {agent} {image}"
  ],
  calls: [
    '{agent} again. Want to keep {address}? I can connect you with a foreclosure attorney. Selling? I can help there too. Not interested? Just say the word.'
  ],
  options: [
    "Checking in on {address}. Want me to run your equity numbers? If you'd prefer I stop texting, let me know. {agent}, Delta Realty"
  ],
  checkin: [
    'Hi, {agent}. Should I keep checking in about {address}, or close out your file?',
    'Last note from me on {address}. Save this number if anything changes. {agent}, Delta Realty'
  ]
};
var DRIP_IMAGES = {
  LP: 'https://app.dltaleads.com/assets/sms/lis_pendens_infographic.png',
  NOS: 'https://app.dltaleads.com/assets/sms/lis_pendens_vs_notice_of_sale.png'
};
// Statuses that end the drip.
var DRIP_STOP = ['appointment', 'notinterested', 'dnc', 'listed', 'referred'];
var MAILERS_TAB = 'mailers';
var MAILER_HEADERS = ['added_at', 'agent', 'sheet', 'lead_row', 'lead_id', 'owner_name', 'address_street',
  'address_city', 'address_state', 'address_zip', 'drip_step', 'mailed'];
// ───── EspoCRM call log ─────
// Every dialer save queues a job; processEspoQueue (5 minute trigger) sends it
// to Espo as a Call or a Note on the matching Lead. Leads themselves belong to
// the n8n "DLTA Sheet → EspoCRM" workflow: this code never creates or edits one.
// Config lives only in Script Properties: ESPO_URL, ESPO_API_KEY, ESPO_SYNC_ON ("1").
var ESPO_COLS = ['espo_lead_id'];
var ESPO_QUEUE_TAB = 'espo_queue';
var ESPO_QUEUE_HEADERS = ['queued_at', 'sheet', 'lead_row', 'lead_id', 'payload_json', 'attempts', 'last_error'];
var ESPO_MAX_ATTEMPTS = 12;          // 12 runs, 5 minutes apart: about an hour
var ESPO_NOT_FOUND_HOURS = 24;       // give up waiting for n8n to create the Lead after this
var ESPO_RUN_BUDGET_MS = 4 * 60 * 1000;
// Dispositions where the agent actually reached someone (Call status Held).
var ESPO_HELD = ['callback', 'appointment', 'notinterested', 'listed', 'referred'];
var ESPO_LABELS = {
  called: 'Called', 'new': 'Called', callback: 'Callback', appointment: 'Appt Set',
  notinterested: 'Not Interested', dnc: 'DNC', listed: 'Listed', referred: 'Referred',
  'door knock': 'Door Knock', 'mail sent': 'Mail Sent', 'letter sent': 'Letter Sent', text: 'Text Sent'
};
// ───── Daily inventory: the fixed set of leads an agent works today, in route order ─────
// One set per agent per day, from one lead tab. Declaring again replaces today's set.
var DI_TAB = 'daily_inventory';
var DI_HEADERS = ['di_date', 'agent', 'sheet', 'position', 'lead_row', 'lead_id', 'address', 'routed',
  'leg_meters', 'leg_seconds', 'total_meters', 'total_seconds', 'start', 'created_at'];
// Google Directions takes up to 25 stops between start and end; stay under it.
var DI_MAX_LEADS = 23;
var TOKEN_HOURS = 12;
var MAX_BAD_PINS = 5;
var LOCKOUT_SECONDS = 15 * 60;

// ───────────────────────── one-time setup ─────────────────────────

function setup() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  LEAD_TABS.forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) return;
    var lastCol = sh.getLastColumn();
    var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
    var col = lastCol;
    OWNER_COLS.concat(DRIP_COLS, ESPO_COLS).forEach(function (h) {
      if (headers.indexOf(h) === -1) {
        col++;
        sh.getRange(1, col).setValue(h);
      }
    });
  });
  if (!ss.getSheetByName(AGENTS_TAB)) {
    var a = ss.insertSheet(AGENTS_TAB);
    a.appendRow(AGENT_HEADERS);
    SEED_AGENTS.forEach(function (r) { a.appendRow(r); });
  }
  // Leads claimed before the drip existed get their drip started now.
  LEAD_TABS.forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var values = sh.getDataRange().getValues();
    var col = {};
    values[0].map(String).forEach(function (h, i) { col[h] = i + 1; });
    if (!col.drip_status || !col.assigned_to) return;
    for (var i = 1; i < values.length; i++) {
      var st = String(values[i][col.lead_status - 1] || '').toLowerCase();
      if (String(values[i][col.assigned_to - 1] || '').trim() && !String(values[i][col.drip_status - 1] || '') &&
          DRIP_STOP.indexOf(st) === -1) dripStart_(sh, i + 1, col);
    }
  });
  if (!ss.getSheetByName(MAILERS_TAB)) {
    ss.insertSheet(MAILERS_TAB).appendRow(MAILER_HEADERS);
  }
  // Agents get an espo_user_id column (the Espo User id, filled in by hand).
  var ag = ss.getSheetByName(AGENTS_TAB);
  var agLast = Math.max(ag.getLastColumn(), AGENT_HEADERS.length);
  var agHeaders = ag.getRange(1, 1, 1, agLast).getValues()[0].map(String);
  if (agHeaders.indexOf('espo_user_id') === -1) ag.getRange(1, agLast + 1).setValue('espo_user_id');
  if (!ss.getSheetByName(ESPO_QUEUE_TAB)) {
    ss.insertSheet(ESPO_QUEUE_TAB).appendRow(ESPO_QUEUE_HEADERS);
  }
  if (!ss.getSheetByName(APPT_TAB)) {
    ss.insertSheet(APPT_TAB).appendRow(APPT_HEADERS);
  }
  if (!ss.getSheetByName(DI_TAB)) {
    ss.insertSheet(DI_TAB).appendRow(DI_HEADERS);
  }
  // Daily sweep that returns missed follow-ups to the pool (6am).
  var hasSweep = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'sweepOverdue';
  });
  if (!hasSweep) ScriptApp.newTrigger('sweepOverdue').timeBased().everyDays(1).atHour(6).create();
  // CRM call log, every 5 minutes. Does nothing until ESPO_SYNC_ON is "1".
  var hasEspo = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'processEspoQueue';
  });
  if (!hasEspo) ScriptApp.newTrigger('processEspoQueue').timeBased().everyMinutes(5).create();
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('TOKEN_SECRET')) {
    props.setProperty('TOKEN_SECRET', Utilities.getUuid() + Utilities.getUuid());
  }
  return 'setup done';
}

// Admin helper: run from the editor to let someone pick a new PIN on next login.
function resetPin(displayName) {
  var a = agentsSheet_();
  var rows = a.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][1]).trim().toLowerCase() === String(displayName).trim().toLowerCase()) {
      a.getRange(i + 1, 3).setValue('');
      return 'PIN cleared for ' + rows[i][1];
    }
  }
  return 'not found';
}

// ───────────────────────── web entry points ─────────────────────────

function doGet() {
  return json_({ ok: true, service: 'dlta-dialer-api' });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, code: 400, error: 'bad_json' });
  }
  try {
    return json_(route_(req));
  } catch (err) {
    return json_({ ok: false, code: 500, error: String(err && err.message || err) });
  }
}

function route_(req) {
  var action = req.action;
  if (action === 'agents') return listAgents_();
  if (action === 'login') return login_(req);

  var user = verifyToken_(req.token);
  if (!user) return { ok: false, code: 401, error: 'login_required' };

  if (action === 'leads') return readLeads_(user, req);
  if (action === 'claim') return withLock_(function () { return claim_(user, req); });
  if (action === 'save') return withLock_(function () { return save_(user, req); });
  if (action === 'dripQueue') return withLock_(function () { return dripQueue_(user, req); });
  if (action === 'dripSent') return withLock_(function () { return dripMark_(user, req, true); });
  if (action === 'dripSkip') return withLock_(function () { return dripMark_(user, req, false); });
  if (action === 'appts') return listAppts_(user);
  if (action === 'addAppt') return withLock_(function () { return addAppt_(user, req); });
  if (action === 'deleteAppt') return withLock_(function () { return deleteAppt_(user, req); });
  if (action === 'dailyInventory') return dailyInventory_(user, req);
  if (action === 'setDailyInventory') return setDailyInventory_(user, req);
  if (action === 'clearDailyInventory') return withLock_(function () { return clearDailyInventory_(user, req); });
  if (action === 'espoStatus') {
    if (user.r !== 'admin') return { ok: false, code: 403, error: 'admin_only' };
    return espoStatus_();
  }
  if (action === 'assign') {
    if (user.r !== 'admin') return { ok: false, code: 403, error: 'admin_only' };
    return withLock_(function () { return assign_(req); });
  }
  return { ok: false, code: 400, error: 'unknown_action' };
}

// ───────────────────────── auth ─────────────────────────

function agentsSheet_() {
  return SpreadsheetApp.openById(SHEET_ID).getSheetByName(AGENTS_TAB);
}

function isActive_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

function listAgents_() {
  var rows = agentsSheet_().getDataRange().getValues();
  var names = [];
  for (var i = 1; i < rows.length; i++) {
    if (isActive_(rows[i][4]) && String(rows[i][1]).trim()) names.push(String(rows[i][1]).trim());
  }
  return { ok: true, agents: names };
}

function login_(req) {
  var name = String(req.name || '').trim();
  var pin = String(req.pin || '').trim();
  if (!/^\d{4}$/.test(pin)) return { ok: false, code: 400, error: 'pin_must_be_4_digits' };

  var cache = CacheService.getScriptCache();
  var failKey = 'fail_' + name.toLowerCase();
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= MAX_BAD_PINS) return { ok: false, code: 429, error: 'locked_try_later' };

  var a = agentsSheet_();
  var rows = a.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][1]).trim().toLowerCase() !== name.toLowerCase()) continue;
    if (!isActive_(rows[i][4])) break;
    var stored = String(rows[i][2] || '').trim();
    var role = String(rows[i][3] || 'agent').trim().toLowerCase() === 'admin' ? 'admin' : 'agent';
    var display = String(rows[i][1]).trim();
    var firstTime = false;
    if (!stored) {
      // First login: the PIN they type becomes their PIN.
      var salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
      a.getRange(i + 1, 3).setValue(salt + ':' + sha256Hex_(salt + pin));
      firstTime = true;
    } else {
      var parts = stored.split(':');
      if (parts.length !== 2 || sha256Hex_(parts[0] + pin) !== parts[1]) {
        cache.put(failKey, String(fails + 1), LOCKOUT_SECONDS);
        return { ok: false, code: 401, error: 'wrong_pin' };
      }
    }
    cache.remove(failKey);
    return { ok: true, token: makeToken_(display, role), name: display, role: role, firstTime: firstTime };
  }
  cache.put(failKey, String(fails + 1), LOCKOUT_SECONDS);
  return { ok: false, code: 401, error: 'wrong_pin' };
}

function secret_() {
  var s = PropertiesService.getScriptProperties().getProperty('TOKEN_SECRET');
  if (!s) throw new Error('Run setup() first');
  return s;
}

function makeToken_(name, role) {
  var payload = Utilities.base64EncodeWebSafe(JSON.stringify({
    n: name, r: role, e: Date.now() + TOKEN_HOURS * 3600 * 1000
  }));
  return payload + '.' + sign_(payload);
}

function verifyToken_(token) {
  if (!token || String(token).indexOf('.') === -1) return null;
  var parts = String(token).split('.');
  if (parts.length !== 2 || sign_(parts[0]) !== parts[1]) return null;
  var p;
  try {
    p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString());
  } catch (err) { return null; }
  if (!p || !p.n || Date.now() > p.e) return null;
  return p;
}

function sign_(s) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, secret_()));
}

function sha256Hex_(s) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

// ───────────────────────── leads ─────────────────────────

function leadSheet_(name) {
  if (LEAD_TABS.indexOf(name) === -1) throw new Error('unknown_sheet');
  var sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(name);
  if (!sh) throw new Error('missing_sheet');
  return sh;
}

function readLeads_(user, req) {
  var sh = leadSheet_(req.sheet);
  var values = sh.getDataRange().getDisplayValues();
  if (!values.length) return { ok: true, headers: [], rows: [] };
  var headers = values[0];
  var ownerIdx = headers.indexOf('assigned_to');
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var owner = ownerIdx === -1 ? '' : String(values[i][ownerIdx] || '').trim();
    // Agents see their own leads and the open pool. Never someone else's.
    if (user.r !== 'admin' && owner && owner !== user.n) continue;
    out.push({ n: i + 1, v: values[i] });
  }
  return { ok: true, headers: headers, rows: out };
}

// Reads one row and checks it is still the lead the client thinks it is.
function getRow_(sh, req) {
  var row = Number(req.row);
  if (!row || row < 2 || row > sh.getLastRow()) return { err: { ok: false, code: 404, error: 'no_such_row' } };
  var lastCol = sh.getLastColumn();
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  var vals = sh.getRange(row, 1, 1, lastCol).getValues()[0];
  var idIdx = headers.indexOf('lead_id');
  if (req.lead_id && idIdx !== -1 && String(vals[idIdx]) !== String(req.lead_id)) {
    return { err: { ok: false, code: 409, error: 'row_moved_reload' } };
  }
  var col = {};
  headers.forEach(function (h, i) { col[h] = i + 1; });
  OWNER_COLS.forEach(function (h) {
    if (!col[h]) throw new Error('Run setup() first: missing column ' + h);
  });
  return { row: row, headers: headers, vals: vals, col: col, owner: String(vals[col.assigned_to - 1] || '').trim() };
}

function claim_(user, req) {
  var sh = leadSheet_(req.sheet);
  var r = getRow_(sh, req);
  if (r.err) return r.err;
  if (r.owner && r.owner !== user.n) return { ok: false, code: 409, error: 'already_owned', owner: r.owner };
  if (!r.owner) {
    sh.getRange(r.row, r.col.assigned_to).setValue(user.n);
    sh.getRange(r.row, r.col.assigned_at).setValue(new Date().toISOString());
    dripStart_(sh, r.row, r.col);
  }
  return { ok: true, assigned_to: user.n };
}

function save_(user, req) {
  var sh = leadSheet_(req.sheet);
  var r = getRow_(sh, req);
  if (r.err) return r.err;
  if (r.owner && r.owner !== user.n && user.r !== 'admin') {
    return { ok: false, code: 403, error: 'owned_by_someone_else', owner: r.owner };
  }
  var now = new Date().toISOString();
  var owner = r.owner;
  if (!owner) {
    // Working a pool lead claims it, so nobody else can step on it.
    owner = user.n;
    sh.getRange(r.row, r.col.assigned_to).setValue(owner);
    sh.getRange(r.row, r.col.assigned_at).setValue(now);
    dripStart_(sh, r.row, r.col);
  }
  var updates = req.updates || {};
  Object.keys(updates).forEach(function (k) {
    if (WRITABLE.indexOf(k) !== -1 && r.col[k]) sh.getRange(r.row, r.col[k]).setValue(updates[k]);
  });
  var st = String(updates.lead_status || '').toLowerCase();
  if (st && DRIP_STOP.indexOf(st) !== -1) dripStop_(sh, r.row, r.col);
  sh.getRange(r.row, r.col.last_called_by).setValue(user.n);
  sh.getRange(r.row, r.col.last_called_at).setValue(now);
  // The Sheet write is done. Queue the CRM log; never let it fail the save.
  try { espoEnqueue_(user, req, r, updates, now); } catch (err) { console.log('espo enqueue skipped: ' + err); }
  return { ok: true, assigned_to: owner };
}

function assign_(req) {
  var sh = leadSheet_(req.sheet);
  var r = getRow_(sh, req);
  if (r.err) return r.err;
  var to = String(req.to || '').trim();
  if (to && listAgents_().agents.indexOf(to) === -1) return { ok: false, code: 400, error: 'unknown_agent' };
  sh.getRange(r.row, r.col.assigned_to).setValue(to);
  sh.getRange(r.row, r.col.assigned_at).setValue(to ? new Date().toISOString() : '');
  if (to && to !== r.owner) dripStart_(sh, r.row, r.col);
  if (!to) dripStop_(sh, r.row, r.col);
  return { ok: true, assigned_to: to };
}

// ───────────────────────── drip ─────────────────────────

function isoDay_(d) {
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function addDays_(d, n) { var x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; }

// col is 1-based (getRow_ style). Silently does nothing until setup() adds the drip columns.
function dripStart_(sh, row, col) {
  if (!col.drip_status) return;
  var now = new Date();
  sh.getRange(row, col.drip_start).setValue(now.toISOString());
  sh.getRange(row, col.drip_step).setValue(0);
  sh.getRange(row, col.drip_next).setValue(isoDay_(now));
  sh.getRange(row, col.drip_status).setValue('active');
}
function dripStop_(sh, row, col) {
  if (!col.drip_status) return;
  if (String(sh.getRange(row, col.drip_status).getValues()[0][0]) === 'active') {
    sh.getRange(row, col.drip_status).setValue('stopped');
  }
}

function fill_(tpl, v) {
  return tpl.replace(/\{(\w+)\}/g, function (m, k) { return v[k] !== undefined ? v[k] : ''; }).replace(/\s+/g, ' ').trim();
}

// Moves a lead past call and mail steps that are due, so only text steps wait.
// vals/c are 0-based (getValues row + header index map). Returns the current step or null.
function dripCatchUp_(sh, row, vals, c, agent, sheetName, today) {
  var guard = 0;
  while (guard++ < DRIP_STEPS.length) {
    var stepIdx = Number(vals[c.drip_step]);
    var step = DRIP_STEPS[stepIdx];
    var next = toDate_(vals[c.drip_next]);
    if (!step) { sh.getRange(row, c.drip_status + 1).setValue('done'); vals[c.drip_status] = 'done'; return null; }
    if (!next || next > today) return null;
    if (step.ch === 'text') return step;
    if (step.ch === 'call') {
      var fu = isoDay_(next);
      var cur = c.follow_up_date !== undefined ? toDate_(vals[c.follow_up_date]) : null;
      // Never push back a sooner follow-up the agent already set.
      if (c.follow_up_date !== undefined && (!cur || cur > next || cur < today)) {
        sh.getRange(row, c.follow_up_date + 1).setValue(fu); vals[c.follow_up_date] = fu;
      }
      dripNote_(sh, row, vals, c, 'drip', 'Drip: call day ' + fu);
    } else if (step.ch === 'mail') {
      var m = SpreadsheetApp.openById(SHEET_ID).getSheetByName(MAILERS_TAB);
      if (m) m.appendRow([new Date().toISOString(), agent, sheetName, row, vals[c.lead_id] || '', vals[c.owner_name] || '',
        vals[c.address_street] || vals[c.address_full] || '', vals[c.address_city] || '', vals[c.address_state] || '',
        vals[c.address_zip] || '', stepIdx, '']);
      dripNote_(sh, row, vals, c, 'drip', 'Drip: added to postcard list');
    }
    dripAdvance_(sh, row, vals, c, stepIdx);
  }
  return null;
}

function dripAdvance_(sh, row, vals, c, stepIdx) {
  var nextIdx = stepIdx + 1;
  sh.getRange(row, c.drip_step + 1).setValue(nextIdx);
  vals[c.drip_step] = nextIdx;
  if (nextIdx >= DRIP_STEPS.length) {
    sh.getRange(row, c.drip_status + 1).setValue('done');
    vals[c.drip_status] = 'done';
    return;
  }
  var start = toDate_(vals[c.drip_start]) || new Date();
  var due = addDays_(start, DRIP_STEPS[nextIdx].day);
  var today = addDays_(new Date(), 0);
  if (due < today) due = today;
  sh.getRange(row, c.drip_next + 1).setValue(isoDay_(due));
  vals[c.drip_next] = isoDay_(due);
}

function dripNote_(sh, row, vals, c, type, text) {
  if (c.notes === undefined) return;
  var entry = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'M/d/yyyy') + '|' + type + '|' + text;
  var notes = String(vals[c.notes] || '');
  notes = notes ? notes + '|||' + entry : entry;
  sh.getRange(row, c.notes + 1).setValue(notes);
  vals[c.notes] = notes;
}

function bestPhone_(vals, c) {
  var p = String(vals[c.best_phone_number] || '').replace(/\D/g, '');
  if (p.length >= 10) return p;
  for (var j = 1; j <= 5; j++) {
    p = String(vals[c['phone_' + j]] || '').replace(/\.0$/, '').replace(/\D/g, '');
    if (p.length >= 10) return p;
  }
  return '';
}

// The agent's texts due today (admin can pass agent to see someone else's).
function dripQueue_(user, req) {
  var agent = user.r === 'admin' && req.agent ? String(req.agent) : user.n;
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var today = addDays_(new Date(), 0);
  var items = [];
  LEAD_TABS.forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var values = sh.getDataRange().getValues();
    var c = {};
    values[0].map(String).forEach(function (h, i) { c[h] = i; });
    if (c.drip_status === undefined) return;
    for (var i = 1; i < values.length; i++) {
      var v = values[i];
      if (String(v[c.assigned_to] || '').trim() !== agent) continue;
      if (String(v[c.drip_status]) !== 'active') continue;
      var step = dripCatchUp_(sh, i + 1, v, c, agent, name, today);
      if (!step) continue;
      var phone = bestPhone_(v, c);
      if (!phone) continue;
      var variants = DRIP_TEXTS[step.msg] || [''];
      var type = String(v[c.lead_type] || '').toUpperCase() === 'NOS' ? 'NOS' : 'LP';
      var text = fill_(variants[(i + Number(v[c.drip_step])) % variants.length], {
        agent: agent, address: String(v[c.address_street] || v[c.address_full] || 'your property'),
        image: DRIP_IMAGES[type]
      });
      items.push({ sheet: name, row: i + 1, lead_id: v[c.lead_id] || '', name: v[c.owner_name] || '',
        address: v[c.address_street] || v[c.address_full] || '', phone: phone, step: Number(v[c.drip_step]),
        msg: step.msg, text: text });
    }
  });
  return { ok: true, agent: agent, items: items };
}

// Marks a queued text as sent (or skipped) and moves the lead to its next step.
function dripMark_(user, req, sent) {
  var sh = leadSheet_(req.sheet);
  var r = getRow_(sh, req);
  if (r.err) return r.err;
  if (r.owner !== user.n && user.r !== 'admin') return { ok: false, code: 403, error: 'owned_by_someone_else', owner: r.owner };
  if (!r.col.drip_status) return { ok: false, code: 400, error: 'run_setup' };
  var c = {};
  Object.keys(r.col).forEach(function (k) { c[k] = r.col[k] - 1; });
  var vals = r.vals;
  if (String(vals[c.drip_status]) !== 'active' || Number(vals[c.drip_step]) !== Number(req.step)) {
    return { ok: false, code: 409, error: 'step_already_handled' };
  }
  var now = new Date().toISOString();
  if (sent) {
    if (c.text_sent !== undefined) sh.getRange(r.row, c.text_sent + 1).setValue('TRUE');
    if (c.text_sent_timestamp !== undefined) sh.getRange(r.row, c.text_sent_timestamp + 1).setValue(now.slice(0, 10));
    dripNote_(sh, r.row, vals, c, 'text', 'Drip text sent: ' + String(req.text || '').slice(0, 300));
  } else {
    dripNote_(sh, r.row, vals, c, 'drip', 'Drip text skipped');
  }
  dripAdvance_(sh, r.row, vals, c, Number(vals[c.drip_step]));
  return { ok: true, next: vals[c.drip_next] || '', status: vals[c.drip_status] };
}

// ───────────────────────── appointments ─────────────────────────

function apptSheet_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName(APPT_TAB);
  if (!sh) { sh = ss.insertSheet(APPT_TAB); sh.appendRow(APPT_HEADERS); }
  return sh;
}

function listAppts_(user) {
  var rows = apptSheet_().getDataRange().getValues();
  var out = [];
  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    if (!r[0]) continue;
    if (user.r !== 'admin' && String(r[1]) !== user.n) continue;
    var o = {};
    APPT_HEADERS.forEach(function (h, j) {
      var v = r[j];
      o[h] = v instanceof Date ? v.toISOString() : v;
    });
    out.push(o);
  }
  return { ok: true, appts: out };
}

function addAppt_(user, req) {
  var a = req.appt || {};
  if (!a.start || !a.title) return { ok: false, code: 400, error: 'start_and_title_required' };
  var id = Utilities.getUuid();
  apptSheet_().appendRow([id, user.n, a.sheet || '', a.lead_row || '', a.lead_id || '', a.lead_name || '',
    a.type || 'appointment', a.title, a.start, a.end || '', a.notes || '', new Date().toISOString()]);
  return { ok: true, appt_id: id };
}

function deleteAppt_(user, req) {
  var sh = apptSheet_();
  var rows = sh.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) !== String(req.appt_id)) continue;
    if (user.r !== 'admin' && String(rows[i][1]) !== user.n) return { ok: false, code: 403, error: 'not_yours' };
    sh.deleteRow(i + 1);
    return { ok: true };
  }
  return { ok: false, code: 404, error: 'not_found' };
}

// ───────────────────────── daily inventory ─────────────────────────

function diSheet_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName(DI_TAB);
  if (!sh) { sh = ss.insertSheet(DI_TAB); sh.appendRow(DI_HEADERS); }
  return sh;
}

// Whose inventory: your own, or (admin) the agent named in req.agent.
function diAgent_(user, req) {
  if (user.r !== 'admin' || !req.agent) return { name: user.n };
  var name = String(req.agent).trim();
  if (listAgents_().agents.indexOf(name) === -1) return { err: { ok: false, code: 400, error: 'unknown_agent' } };
  return { name: name };
}

// The Sheet turns "2026-12-15" into a Date; compare as yyyy-mm-dd either way.
function diDay_(v) {
  var d = toDate_(v);
  return d ? isoDay_(d) : '';
}

// Today's rows for one agent, as { i: 0-based row index, v: values }.
function diRows_(sh, agent, day) {
  var rows = sh.getDataRange().getValues();
  var out = [];
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][1]).trim() === agent && diDay_(rows[i][0]) === day) out.push({ i: i, v: rows[i] });
  }
  return out;
}

function dailyInventory_(user, req) {
  var who = diAgent_(user, req);
  if (who.err) return who.err;
  var day = isoDay_(new Date());
  var rows = diRows_(diSheet_(), who.name, day);
  rows.sort(function (a, b) { return Number(a.v[3]) - Number(b.v[3]); });
  var items = rows.map(function (r) {
    return { position: Number(r.v[3]), row: Number(r.v[4]), lead_id: String(r.v[5]), address: String(r.v[6]),
      routed: r.v[7] === true || String(r.v[7]).toUpperCase() === 'TRUE',
      leg_meters: Number(r.v[8]) || 0, leg_seconds: Number(r.v[9]) || 0 };
  });
  var first = rows.length ? rows[0].v : null;
  return { ok: true, agent: who.name, date: day, sheet: first ? String(first[2]) : '', start: first ? String(first[12]) : '',
    total_meters: first ? Number(first[10]) || 0 : 0, total_seconds: first ? Number(first[11]) || 0 : 0, items: items };
}

// Declares today's set: { sheet, leads: [{ row, lead_id }], start: 'address' (optional), agent (admin) }.
// With a start address the stops are put in driving order (round trip from start).
// The route is a bonus: if Maps fails the set is still saved, in the order given.
function setDailyInventory_(user, req) {
  var who = diAgent_(user, req);
  if (who.err) return who.err;
  var sh = leadSheet_(req.sheet);
  var asked = Array.isArray(req.leads) ? req.leads : [];
  var seen = {}, picks = [];
  asked.forEach(function (x) {
    var row = Number(x && x.row);
    if (row && !seen[row]) { seen[row] = true; picks.push({ row: row, lead_id: String(x.lead_id || '') }); }
  });
  if (!picks.length) return { ok: false, code: 400, error: 'no_leads' };
  if (picks.length > DI_MAX_LEADS) return { ok: false, code: 400, error: 'too_many_leads', max: DI_MAX_LEADS };

  var values = sh.getDataRange().getValues();
  var c = {};
  values[0].map(String).forEach(function (h, i) { c[h] = i; });
  for (var k = 0; k < picks.length; k++) {
    var p = picks[k];
    var v = p.row >= 2 && p.row <= values.length ? values[p.row - 1] : null;
    if (!v) return { ok: false, code: 404, error: 'no_such_row', row: p.row };
    if (p.lead_id && c.lead_id !== undefined && String(v[c.lead_id]) !== p.lead_id) {
      return { ok: false, code: 409, error: 'row_moved_reload', row: p.row };
    }
    var owner = c.assigned_to === undefined ? '' : String(v[c.assigned_to] || '').trim();
    if (owner && owner !== who.name) return { ok: false, code: 403, error: 'owned_by_someone_else', owner: owner, row: p.row };
    p.lead_id = c.lead_id === undefined ? p.lead_id : String(v[c.lead_id] || '');
    var street = String(v[c.address_street] || v[c.address_full] || '').trim();
    p.address = street ? [street, v[c.address_city], [v[c.address_state], v[c.address_zip]].join(' ')]
      .map(function (s) { return String(s || '').trim(); }).filter(String).join(', ') : '';
  }

  var start = String(req.start || '').trim();
  var withAddr = picks.filter(function (p) { return p.address; });
  var noAddr = picks.filter(function (p) { return !p.address; });
  var ordered = picks, route = 'not_requested', routeError = '', total = { m: 0, s: 0 };
  if (start && withAddr.length) {
    try {
      var r = diRoute_(start, withAddr.map(function (p) { return p.address; }));
      ordered = r.order.map(function (j, n) {
        var p = withAddr[j];
        p.routed = true; p.leg_m = r.legs[n].m; p.leg_s = r.legs[n].s;
        return p;
      }).concat(noAddr);
      total = r.total;
      route = 'ok';
    } catch (err) {
      route = 'failed';
      routeError = String(err && err.message || err).slice(0, 200);
    }
  }

  var now = new Date();
  var day = isoDay_(now);
  var saved = withLock_(function () {
    var di = diSheet_();
    var old = diRows_(di, who.name, day);
    for (var j = old.length - 1; j >= 0; j--) di.deleteRow(old[j].i + 1);
    ordered.forEach(function (p, n) {
      di.appendRow([day, who.name, req.sheet, n + 1, p.row, p.lead_id, p.address, !!p.routed,
        p.leg_m || '', p.leg_s || '', total.m || '', total.s || '', start, now.toISOString()]);
    });
    return { ok: true };
  });
  if (!saved.ok) return saved;
  var out = dailyInventory_(user, req);
  out.route = route;
  if (routeError) out.route_error = routeError;
  return out;
}

// Asks Google for a round trip from start through every address, stops reordered for the shortest drive.
// Returns { order: [index into addresses], legs: [{ m, s }] one per stop, total: { m, s } incl. the drive back }.
function diRoute_(start, addresses) {
  var f = Maps.newDirectionFinder()
    .setOrigin(start)
    .setDestination(start)
    .setMode(Maps.DirectionFinder.Mode.DRIVING)
    .setOptimizeWaypoints(true);
  addresses.forEach(function (a) { f.addWaypoint(a); });
  var d = f.getDirections();
  if (!d || d.status !== 'OK' || !d.routes || !d.routes.length) throw new Error('directions ' + ((d && d.status) || 'no_response'));
  var route = d.routes[0];
  var order = route.waypoint_order || addresses.map(function (a, i) { return i; });
  var legs = route.legs || [];
  var check = order.slice().sort(function (a, b) { return a - b; });
  if (check.length !== addresses.length || check.some(function (x, i) { return x !== i; }) || legs.length < addresses.length) {
    throw new Error('directions bad_route');
  }
  var total = { m: 0, s: 0 };
  var out = legs.map(function (l) {
    var m = Number(l && l.distance && l.distance.value) || 0, s = Number(l && l.duration && l.duration.value) || 0;
    total.m += m; total.s += s;
    return { m: m, s: s };
  });
  return { order: order, legs: out.slice(0, addresses.length), total: total };
}

function clearDailyInventory_(user, req) {
  var who = diAgent_(user, req);
  if (who.err) return who.err;
  var di = diSheet_();
  var old = diRows_(di, who.name, isoDay_(new Date()));
  for (var j = old.length - 1; j >= 0; j--) di.deleteRow(old[j].i + 1);
  return { ok: true, removed: old.length };
}

// ───────────────────────── EspoCRM call log ─────────────────────────

// Returns { url, key } when Espo sync is configured and switched on, else null.
function espoConfig_() {
  var p = PropertiesService.getScriptProperties();
  if (String(p.getProperty('ESPO_SYNC_ON') || '').trim() !== '1') return null;
  var url = String(p.getProperty('ESPO_URL') || '').trim().replace(/\/+$/, '');
  var key = String(p.getProperty('ESPO_API_KEY') || '').trim();
  if (!url || !key) return null;
  return { url: url, key: key };
}

// Last history entry ("date|type|text") added by this save, or ''.
function newNoteText_(oldNotes, newNotes) {
  newNotes = String(newNotes || '');
  if (!newNotes || newNotes === String(oldNotes || '')) return '';
  var parts = newNotes.split('|||');
  var last = parts[parts.length - 1].split('|');
  return (last.length >= 3 ? last.slice(2).join('|') : last.join('|')).trim();
}

// Called from save_() after the Sheet write. Sheet only, no network.
function espoEnqueue_(user, req, r, updates, now) {
  if (!espoConfig_()) return;
  var touch;
  var cs = String(updates.call_status || '').toLowerCase().trim();
  if (String(updates.text_sent || '').toUpperCase() === 'TRUE') touch = 'text';
  else if (cs === 'door knock') touch = 'door';
  else if (cs === 'mail sent' || cs === 'letter sent') touch = 'mail';
  else if (cs || updates.notes !== undefined) touch = 'call';
  else return; // follow-up date only: not an activity
  var disposition = touch === 'text' ? 'text'
    : (touch === 'call' ? String(updates.lead_status || cs || 'called').toLowerCase() : cs);
  var oldNotes = r.col.notes ? r.vals[r.col.notes - 1] : '';
  var phone = String(req.dialed || updates.best_phone_number ||
    (r.col.best_phone_number ? r.vals[r.col.best_phone_number - 1] : '') || '').replace(/\D/g, '');
  var leadId = r.col.lead_id ? String(r.vals[r.col.lead_id - 1] || '').trim() : String(req.lead_id || '');
  if (!leadId) return;
  var q = SpreadsheetApp.openById(SHEET_ID).getSheetByName(ESPO_QUEUE_TAB);
  if (!q) return; // setup() not run yet
  var job = {
    job_id: Utilities.getUuid(), lead_id: leadId, agent: user.n, disposition: disposition,
    note: newNoteText_(oldNotes, updates.notes), touch: touch, phone: phone, ts: now
  };
  q.appendRow([now, req.sheet, r.row, leadId, JSON.stringify(job), 0, '']);
}

function espoFetch_(cfg, method, path, body) {
  var opts = {
    method: method, muteHttpExceptions: true, contentType: 'application/json',
    headers: { 'X-Api-Key': cfg.key, Accept: 'application/json' }
  };
  if (body) opts.payload = JSON.stringify(body);
  var res = UrlFetchApp.fetch(cfg.url + '/api/v1/' + path, opts);
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code < 200 || code >= 300) throw new Error('espo ' + method + ' ' + path.split('?')[0] + ' ' + code + ': ' + String(text || '').slice(0, 200));
  return text ? JSON.parse(text) : {};
}

// Finds the Espo Lead id by the Sheet lead_id (Espo field cLeadId). Read only.
function espoFindLead_(cfg, leadId) {
  var q = [
    ['where[0][type]', 'equals'], ['where[0][attribute]', 'cLeadId'],
    ['where[0][value]', leadId], ['select', 'id,cLeadId'], ['maxSize', '5']
  ].map(function (kv) { return encodeURIComponent(kv[0]) + '=' + encodeURIComponent(kv[1]); }).join('&');
  var res = espoFetch_(cfg, 'get', 'Lead?' + q);
  var list = (res && res.list) || [];
  for (var i = 0; i < list.length; i++) {
    if (String(list[i].cLeadId).trim() === String(leadId).trim() && list[i].id) return String(list[i].id);
  }
  return '';
}

function espoDate_(d) {
  return d.toISOString().slice(0, 19).replace('T', ' '); // Espo stores UTC "YYYY-MM-DD HH:MM:SS"
}

// Sends one job. Returns the Espo record it made.
function espoSend_(cfg, job, espoLeadId, espoUserId) {
  var label = ESPO_LABELS[job.disposition] || job.disposition || 'Called';
  var name = label + ' - ' + job.agent;
  var lines = [];
  if (job.note) lines.push(job.note);
  if (job.phone) lines.push((job.touch === 'text' ? 'Texted ' : 'Dialed ') + job.phone);
  var text = lines.join('\n');
  if (job.touch === 'door' || job.touch === 'mail') {
    return espoFetch_(cfg, 'post', 'Note', {
      type: 'Post', parentType: 'Lead', parentId: espoLeadId, post: name + (text ? '\n' + text : '')
    });
  }
  var start = new Date(job.ts);
  if (isNaN(start.getTime())) start = new Date();
  var call = {
    name: name, direction: 'Outbound',
    status: ESPO_HELD.indexOf(job.disposition) !== -1 ? 'Held' : 'Not Held',
    dateStart: espoDate_(start), dateEnd: espoDate_(new Date(start.getTime() + 60000)),
    description: text, parentType: 'Lead', parentId: espoLeadId
  };
  if (espoUserId) call.assignedUserId = espoUserId;
  return espoFetch_(cfg, 'post', 'Call', call);
}

function espoUserIds_() {
  var rows = agentsSheet_().getDataRange().getValues();
  var idx = rows.length ? rows[0].map(String).indexOf('espo_user_id') : -1;
  var out = {};
  if (idx === -1) return out;
  for (var i = 1; i < rows.length; i++) {
    var id = String(rows[i][idx] || '').trim();
    if (id) out[String(rows[i][1]).trim()] = id;
  }
  return out;
}

// Reads espo_lead_id for a lead, checking the row still holds that lead_id.
function espoLeadCell_(ss, sheetName, row, leadId) {
  if (LEAD_TABS.indexOf(sheetName) === -1) return null;
  var sh = ss.getSheetByName(sheetName);
  if (!sh) return null;
  var headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  var idCol = headers.indexOf('lead_id') + 1, espoCol = headers.indexOf('espo_lead_id') + 1;
  if (!idCol || !espoCol) return null;
  row = Number(row);
  if (!(row >= 2 && row <= sh.getLastRow() &&
        String(sh.getRange(row, idCol).getValues()[0][0]).trim() === String(leadId).trim())) {
    var ids = sh.getRange(1, idCol, sh.getLastRow(), 1).getValues();
    row = 0;
    for (var i = 1; i < ids.length; i++) if (String(ids[i][0]).trim() === String(leadId).trim()) { row = i + 1; break; }
    if (!row) return null;
  }
  return { sh: sh, row: row, col: espoCol, value: String(sh.getRange(row, espoCol).getValues()[0][0] || '').trim() };
}

// Trigger target (Apps Script triggers cannot call names ending in "_").
function processEspoQueue() { return processEspoQueue_(); }

// Works the queue. Network calls happen outside the script lock so agent saves
// never wait on Espo; queue rows are only changed under the lock.
function processEspoQueue_() {
  var cfg = espoConfig_();
  if (!cfg) return { ok: true, skipped: 'espo_off' };
  var cache = CacheService.getScriptCache();
  if (cache.get('espo_running')) return { ok: true, skipped: 'already_running' };
  cache.put('espo_running', '1', 360);
  try {
    var ss = SpreadsheetApp.openById(SHEET_ID);
    var q = ss.getSheetByName(ESPO_QUEUE_TAB);
    if (!q || q.getLastRow() < 2) return { ok: true, sent: 0 };
    var rows = q.getDataRange().getValues();
    var users = espoUserIds_();
    var known = {}; // lead_id -> Espo Lead id, for this run
    var results = []; // { job_id, done, error, notFoundGiveUp }
    var started = Date.now();
    for (var i = 1; i < rows.length; i++) {
      if (Date.now() - started > ESPO_RUN_BUDGET_MS) break;
      if (Number(rows[i][5] || 0) >= ESPO_MAX_ATTEMPTS) continue;
      var job;
      try { job = JSON.parse(rows[i][4]); } catch (e) { continue; }
      if (!job || !job.job_id) continue;
      // Already sent on an earlier run whose queue cleanup did not finish: just delete it.
      if (cache.get('espo_sent_' + job.job_id)) { results.push({ job_id: job.job_id, done: true }); continue; }
      try {
        var lid = String(job.lead_id).trim();
        var espoId = known[lid];
        if (!espoId) {
          var cell = espoLeadCell_(ss, rows[i][1], rows[i][2], lid);
          espoId = cell && cell.value;
          if (!espoId) {
            espoId = espoFindLead_(cfg, lid);
            if (espoId && cell) results.push({ save: cell, value: espoId });
          }
        }
        if (!espoId) {
          var age = Date.now() - new Date(rows[i][0]).getTime();
          results.push({ job_id: job.job_id, waiting: true, giveUp: age > ESPO_NOT_FOUND_HOURS * 3600000 });
          continue;
        }
        known[lid] = espoId;
        espoSend_(cfg, job, espoId, users[job.agent] || '');
        cache.put('espo_sent_' + job.job_id, '1', 21600);
        results.push({ job_id: job.job_id, done: true });
      } catch (err) {
        results.push({ job_id: job.job_id, error: String(err && err.message || err).slice(0, 300) });
      }
    }
    var sent = 0;
    withLock_(function () {
      results.forEach(function (x) { if (x.save) x.save.sh.getRange(x.save.row, x.save.col).setValue(x.value); });
      var cur = q.getDataRange().getValues();
      var byId = {};
      results.forEach(function (x) { if (x.job_id) byId[x.job_id] = x; });
      for (var j = cur.length - 1; j >= 1; j--) {
        var id;
        try { id = JSON.parse(cur[j][4]).job_id; } catch (e) { continue; }
        var x = byId[id];
        if (!x) continue;
        if (x.done) { q.deleteRow(j + 1); sent++; continue; }
        if (x.waiting) {
          q.getRange(j + 1, 7).setValue(x.giveUp ? 'Lead not in Espo after ' + ESPO_NOT_FOUND_HOURS + 'h' : 'Lead not in Espo yet');
          if (x.giveUp) q.getRange(j + 1, 6).setValue(ESPO_MAX_ATTEMPTS);
          continue;
        }
        q.getRange(j + 1, 6).setValue(Number(cur[j][5] || 0) + 1);
        q.getRange(j + 1, 7).setValue(x.error);
      }
      return { ok: true };
    });
    return { ok: true, sent: sent };
  } finally {
    cache.remove('espo_running');
  }
}

// Admin: queue length and the 5 most recent errors.
function espoStatus_() {
  var q = SpreadsheetApp.openById(SHEET_ID).getSheetByName(ESPO_QUEUE_TAB);
  var rows = q ? q.getDataRange().getValues() : [];
  var waiting = 0, failed = 0, errors = [];
  for (var i = 1; i < rows.length; i++) {
    if (!rows[i][4]) continue;
    if (Number(rows[i][5] || 0) >= ESPO_MAX_ATTEMPTS) failed++; else waiting++;
    if (rows[i][6]) errors.push({ queued_at: rows[i][0] instanceof Date ? rows[i][0].toISOString() : String(rows[i][0]),
      lead_id: String(rows[i][3]), attempts: Number(rows[i][5] || 0), error: String(rows[i][6]) });
  }
  errors.sort(function (a, b) { return a.queued_at < b.queued_at ? 1 : a.queued_at > b.queued_at ? -1 : 0; });
  return { ok: true, enabled: !!espoConfig_(), waiting: waiting, failed: failed, errors: errors.slice(0, 5) };
}

// ───────────────────────── missed follow-up sweep ─────────────────────────

function toDate_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  var s = String(v || '').trim();
  if (!s) return null;
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return new Date(+m[1], m[2] - 1, +m[3]);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return new Date(+m[3], m[1] - 1, +m[2]);
  var d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// Runs daily from the trigger setup() installs. Safe to run by hand too.
// Returns leads to the pool when the owner let them go cold, and logs why.
function sweepOverdue(nowOverride) {
  var now = nowOverride ? new Date(nowOverride) : new Date();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  var dueCutoff = new Date(today.getTime() - FOLLOWUP_GRACE_DAYS * 86400000);
  var idleCutoff = new Date(now.getTime() - CLAIM_IDLE_DAYS * 86400000);
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var returned = [];
  LEAD_TABS.forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var values = sh.getDataRange().getValues();
    var h = values[0].map(String);
    var c = {};
    h.forEach(function (x, i) { c[x] = i; });
    if (c.assigned_to === undefined) return;
    for (var i = 1; i < values.length; i++) {
      var row = values[i];
      var owner = String(row[c.assigned_to] || '').trim();
      if (!owner) continue;
      var status = String(row[c.lead_status] || '').toLowerCase();
      if (status === 'listed' || status === 'dnc') continue;
      var fu = toDate_(row[c.follow_up_date]);
      var lastCall = toDate_(row[c.last_called_at]);
      var claimed = toDate_(row[c.assigned_at]);
      var reason = '';
      if (fu && fu < dueCutoff && (!lastCall || lastCall < fu)) {
        reason = 'follow-up missed (was due ' + Utilities.formatDate(fu, Session.getScriptTimeZone(), 'M/d/yyyy') + ')';
      } else if (!lastCall && claimed && claimed < idleCutoff) {
        reason = 'claimed ' + CLAIM_IDLE_DAYS + '+ days with no call';
      }
      if (!reason) continue;
      var r = i + 1;
      sh.getRange(r, c.assigned_to + 1).setValue('');
      sh.getRange(r, c.assigned_at + 1).setValue('');
      if (c.drip_status !== undefined) sh.getRange(r, c.drip_status + 1).setValue('stopped');
      if (c.notes !== undefined) {
        var entry = Utilities.formatDate(now, Session.getScriptTimeZone(), 'M/d/yyyy') +
          '|returned|Back to pool from ' + owner + ': ' + reason;
        var notes = String(row[c.notes] || '');
        sh.getRange(r, c.notes + 1).setValue(notes ? notes + '|||' + entry : entry);
      }
      returned.push(owner + ': ' + (row[c.owner_name] || row[c.lead_id] || ('row ' + r)) + ' (' + reason + ')');
    }
  });
  // Move drip leads past call and mail days even if the agent has not opened the app.
  var today0 = addDays_(now, 0);
  LEAD_TABS.forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var values = sh.getDataRange().getValues();
    var c = {};
    values[0].map(String).forEach(function (x, i) { c[x] = i; });
    if (c.drip_status === undefined) return;
    for (var i = 1; i < values.length; i++) {
      var owner = String(values[i][c.assigned_to] || '').trim();
      if (owner && String(values[i][c.drip_status]) === 'active') dripCatchUp_(sh, i + 1, values[i], c, owner, name, today0);
    }
  });
  console.log('sweepOverdue returned ' + returned.length + ' lead(s)' + (returned.length ? ':\n' + returned.join('\n') : ''));
  return returned;
}

// ───────────────────────── helpers ─────────────────────────

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, code: 503, error: 'busy_try_again' };
  try { return fn(); } finally { lock.releaseLock(); }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

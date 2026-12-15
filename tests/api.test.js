// Tests for apps-script/Code.gs against an in-memory fake of Google Sheets.
// Run: node tests/api.test.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const assert = require('assert');

function makeEnv() {
  const tabs = {};
  function makeSheet(name, rows) {
    const data = rows.map(r => r.slice());
    const sheet = {
      name, data,
      getLastRow: () => data.length,
      getLastColumn: () => Math.max(0, ...data.map(r => r.length)),
      getDataRange: () => ({
        getValues: () => data.map(r => { const w = sheet.getLastColumn(); const c = r.slice(); while (c.length < w) c.push(''); return c; }),
        getDisplayValues: () => data.map(r => { const w = sheet.getLastColumn(); const c = r.map(String); while (c.length < w) c.push(''); return c; })
      }),
      getRange: (row, col, nr = 1, nc = 1) => ({
        getValues: () => {
          const out = [];
          for (let i = 0; i < nr; i++) { const rr = []; for (let j = 0; j < nc; j++) { const v = (data[row - 1 + i] || [])[col - 1 + j]; rr.push(v === undefined ? '' : v); } out.push(rr); }
          return out;
        },
        setValue: v => { while (data.length < row) data.push([]); const r = data[row - 1]; while (r.length < col) r.push(''); r[col - 1] = v; }
      }),
      appendRow: r => data.push(r.slice()),
      deleteRow: r => data.splice(r - 1, 1)
    };
    tabs[name] = sheet;
    return sheet;
  }
  const ss = { getSheetByName: n => tabs[n] || null, insertSheet: n => makeSheet(n, []) };
  const props = {}; const cache = {}; const triggers = [];
  // Fake UrlFetchApp: records every request; env.espo decides the reply.
  const fetches = [];
  const espo = { handler: () => ({ code: 200, body: '{}' }) };
  // Fake Maps directions: records each request; env.maps.handler decides the reply.
  const directions = [];
  const maps = { handler: req => ({ status: 'OK', routes: [{ waypoint_order: req.waypoints.map((w, i) => i),
    legs: req.waypoints.concat([req.destination]).map(() => ({ distance: { value: 1000 }, duration: { value: 60 } })) }] }) };
  const Maps = {
    DirectionFinder: { Mode: { DRIVING: 'driving' } },
    newDirectionFinder: () => {
      const req = { waypoints: [] };
      const f = {
        setOrigin: o => { req.origin = o; return f; },
        setDestination: d => { req.destination = d; return f; },
        setMode: m => { req.mode = m; return f; },
        setOptimizeWaypoints: b => { req.optimize = b; return f; },
        addWaypoint: w => { req.waypoints.push(w); return f; },
        getDirections: () => { directions.push(req); const r = maps.handler(req); if (r.throws) throw new Error(r.throws); return r; }
      };
      return f;
    }
  };
  const toSigned = buf => Array.from(buf).map(b => (b > 127 ? b - 256 : b));
  const ctx = {
    SpreadsheetApp: { openById: () => ss },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    CacheService: { getScriptCache: () => ({ get: k => cache[k] || null, put: (k, v) => { cache[k] = v; }, remove: k => { delete cache[k]; } }) },
    ScriptApp: { getProjectTriggers: () => triggers, newTrigger: fn => {
      const t = { create: () => triggers.push({ getHandlerFunction: () => fn }) };
      return { timeBased: () => ({ everyDays: () => ({ atHour: () => t }), everyMinutes: () => t }) };
    } },
    UrlFetchApp: { fetch: (url, opts) => {
      const req = { url, method: String(opts.method || 'get').toUpperCase(), headers: opts.headers || {}, body: opts.payload ? JSON.parse(opts.payload) : null };
      fetches.push(req);
      const r = espo.handler(req);
      if (r.throws) throw new Error(r.throws);
      return { getResponseCode: () => r.code, getContentText: () => r.body };
    } },
    Maps,
    Session: { getScriptTimeZone: () => 'America/Chicago' },
    console: { log: () => {} },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ s, setMimeType() { return this; } }) },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, s) => toSigned(crypto.createHash('sha256').update(s, 'utf8').digest()),
      computeHmacSha256Signature: (s, k) => toSigned(crypto.createHmac('sha256', k).update(s).digest()),
      base64EncodeWebSafe: x => Buffer.from(typeof x === 'string' ? Buffer.from(x, 'utf8') : x.map(b => b & 0xff)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      base64DecodeWebSafe: s => Array.from(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
      formatDate: (d, tz, f) => (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear(),
      newBlob: bytes => ({ getDataAsString: () => Buffer.from(bytes).toString('utf8') })
    },
    Date, JSON, Math, String, Number, Object
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8'), ctx);

  // 45-column header like the live tab, plus two leads.
  const headers = ['lead_id', 'date', 'owner_name'];
  while (headers.length < 45) headers.push('col' + headers.length);
  headers[3] = 'address_street'; headers[12] = 'phone_1'; headers[27] = 'best_phone_number';
  headers[28] = 'text_sent'; headers[29] = 'text_sent_timestamp'; headers[30] = 'lead_type';
  headers[20] = 'notes'; headers[21] = 'call_status'; headers[22] = 'follow_up_date'; headers[26] = 'lead_status';
  const lead = id => { const r = headers.map(() => ''); r[0] = id; r[2] = 'Owner ' + id; r[3] = id + ' Main St'; r[12] = '708555' + String(1000 + id.length); return r; };
  makeSheet('dlta-leads-formatted', [headers, lead('L1'), lead('L2'), lead('L3')]);
  const call = req => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(req) } }).s);
  return { ctx, tabs, call, cache, triggers, props, fetches, espo, directions, maps };
}

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

const env = makeEnv();
const { ctx, tabs, call } = env;
const S = 'dlta-leads-formatted';

test('setup adds 4 columns after column 45 and an agents tab', () => {
  ctx.setup();
  const h = tabs[S].data[0];
  assert.strictEqual(h.length, 54);
  assert.deepStrictEqual(h.slice(45), ['assigned_to', 'assigned_at', 'last_called_by', 'last_called_at',
    'drip_start', 'drip_step', 'drip_next', 'drip_status', 'espo_lead_id']);
  assert.strictEqual(h[0], 'lead_id');
  assert.strictEqual(tabs.agents.data.length, 5);
  ctx.setup(); // idempotent
  assert.strictEqual(tabs[S].data[0].length, 54);
});

test('a 45-column runner append still lands cleanly (pool)', () => {
  const r = tabs[S].data[1].slice(0, 45); r[0] = 'L4';
  tabs[S].appendRow(r);
});

test('agents list shows active names only', () => {
  tabs.agents.appendRow([5, 'Gone', '', 'agent', false]);
  assert.deepStrictEqual(call({ action: 'agents' }).agents, ['George', 'Tom', 'Yaser', 'Guero']);
});

test('no token returns 401', () => {
  assert.strictEqual(call({ action: 'leads', sheet: S }).code, 401);
  assert.strictEqual(call({ action: 'leads', sheet: S, token: 'abc.def' }).code, 401);
});

let tom, yaser, george;
test('first login sets the PIN, second login checks it', () => {
  const r = call({ action: 'login', name: 'Tom', pin: '1234' });
  assert.ok(r.ok && r.firstTime && r.role === 'agent');
  tom = r.token;
  assert.ok(!/1234/.test(String(tabs.agents.data[2][2])), 'PIN not stored in plain text');
  assert.strictEqual(call({ action: 'login', name: 'Tom', pin: '9999' }).code, 401);
  const again = call({ action: 'login', name: 'Tom', pin: '1234' });
  assert.ok(again.ok && !again.firstTime);
  yaser = call({ action: 'login', name: 'Yaser', pin: '5555' }).token;
  george = call({ action: 'login', name: 'George', pin: '7777' }).token;
});

test('5 bad PINs locks the name', () => {
  for (let i = 0; i < 5; i++) call({ action: 'login', name: 'Yaser', pin: '0000' });
  assert.strictEqual(call({ action: 'login', name: 'Yaser', pin: '5555' }).code, 429);
  delete env.cache['fail_yaser'];
});

test('tampered token is rejected', () => {
  const [p, s] = tom.split('.');
  const forged = Buffer.from(JSON.stringify({ n: 'George', r: 'admin', e: Date.now() + 1e7 })).toString('base64');
  assert.strictEqual(call({ action: 'leads', sheet: S, token: forged + '.' + s }).code, 401);
  assert.strictEqual(call({ action: 'leads', sheet: S, token: p }).code, 401);
});

test('Tom claims L1; Yaser gets 409 on claim and 403 on save', () => {
  assert.ok(call({ action: 'claim', sheet: S, row: 2, lead_id: 'L1', token: tom }).ok);
  const c = call({ action: 'claim', sheet: S, row: 2, lead_id: 'L1', token: yaser });
  assert.strictEqual(c.code, 409); assert.strictEqual(c.owner, 'Tom');
  const s = call({ action: 'save', sheet: S, row: 2, lead_id: 'L1', token: yaser, updates: { notes: 'mine now' } });
  assert.strictEqual(s.code, 403);
  assert.strictEqual(tabs[S].data[1][20], '', 'Yaser note was not written');
});

test('Yaser never receives Tom lead; Tom sees his plus pool', () => {
  const y = call({ action: 'leads', sheet: S, token: yaser });
  assert.ok(!y.rows.some(r => r.v[0] === 'L1'));
  assert.deepStrictEqual(y.rows.map(r => r.v[0]), ['L2', 'L3', 'L4']);
  const t = call({ action: 'leads', sheet: S, token: tom });
  assert.ok(t.rows.some(r => r.v[0] === 'L1'));
  assert.strictEqual(call({ action: 'leads', sheet: S, token: george }).rows.length, 4);
});

test('saving a pool lead auto-claims it and stamps who called', () => {
  const r = call({ action: 'save', sheet: S, row: 3, lead_id: 'L2', token: yaser, updates: { notes: 'left vm', call_status: 'called', owner_name: 'HACK' } });
  assert.ok(r.ok); assert.strictEqual(r.assigned_to, 'Yaser');
  const row = tabs[S].data[2];
  assert.strictEqual(row[45], 'Yaser'); assert.strictEqual(row[47], 'Yaser');
  assert.strictEqual(row[20], 'left vm');
  assert.strictEqual(row[2], 'Owner L2', 'non-whitelisted field ignored');
});

test('wrong lead_id for the row returns row_moved_reload', () => {
  assert.strictEqual(call({ action: 'save', sheet: S, row: 3, lead_id: 'L1', token: yaser, updates: {} }).error, 'row_moved_reload');
});

test('assign is admin only; George reassigns L1 from Tom to Yaser', () => {
  assert.strictEqual(call({ action: 'assign', sheet: S, row: 2, lead_id: 'L1', to: 'Yaser', token: tom }).code, 403);
  assert.ok(call({ action: 'assign', sheet: S, row: 2, lead_id: 'L1', to: 'Yaser', token: george }).ok);
  assert.ok(!call({ action: 'leads', sheet: S, token: tom }).rows.some(r => r.v[0] === 'L1'));
  assert.ok(call({ action: 'leads', sheet: S, token: yaser }).rows.some(r => r.v[0] === 'L1'));
  assert.strictEqual(call({ action: 'assign', sheet: S, row: 2, lead_id: 'L1', to: 'Nobody Real', token: george }).error, 'unknown_agent');
  assert.ok(call({ action: 'assign', sheet: S, row: 2, lead_id: 'L1', to: '', token: george }).ok);
  assert.strictEqual(tabs[S].data[1][45], '');
});

test('unknown tab is refused', () => {
  assert.strictEqual(call({ action: 'leads', sheet: 'agents', token: george }).ok, false);
});

test('resetPin lets an agent pick a new PIN', () => {
  ctx.resetPin('Tom');
  const r = call({ action: 'login', name: 'Tom', pin: '4321' });
  assert.ok(r.ok && r.firstTime);
});

test('setup creates appointments tab, one daily sweep trigger and one CRM queue trigger', () => {
  assert.ok(tabs.appointments);
  ctx.setup();
  const names = env.triggers.map(t => t.getHandlerFunction()).sort();
  assert.deepStrictEqual(names, ['processEspoQueue', 'sweepOverdue']);
  assert.strictEqual(typeof ctx.processEspoQueue, 'function', 'trigger target exists');
});

test('appointments: add, list own only, delete own only', () => {
  const tom2 = call({ action: 'login', name: 'Tom', pin: '4321' }).token;
  assert.strictEqual(call({ action: 'addAppt', token: tom2, appt: { title: 'x' } }).error, 'start_and_title_required');
  const a = call({ action: 'addAppt', token: tom2, appt: { title: 'Listing appt', start: '2026-11-24T15:00', type: 'appointment', lead_row: 2 } });
  assert.ok(a.ok);
  call({ action: 'addAppt', token: yaser, appt: { title: 'Y appt', start: '2026-11-25T10:00' } });
  assert.deepStrictEqual(call({ action: 'appts', token: tom2 }).appts.map(x => x.title), ['Listing appt']);
  assert.strictEqual(call({ action: 'appts', token: george }).appts.length, 2);
  assert.strictEqual(call({ action: 'deleteAppt', token: yaser, appt_id: a.appt_id }).code, 403);
  assert.ok(call({ action: 'deleteAppt', token: tom2, appt_id: a.appt_id }).ok);
  assert.strictEqual(call({ action: 'appts', token: tom2 }).appts.length, 0);
});

test('sweep returns missed follow-ups and idle claims to the pool, keeps the rest', () => {
  const d = tabs[S].data;
  const set = (row, fu, lastCall, owner, claimed, status) => {
    d[row][22] = fu; d[row][46] = claimed; d[row][48] = lastCall; d[row][45] = owner; d[row][26] = status || 'called';
  };
  const now = '2026-11-20T12:00:00';
  set(1, '2026-11-10', '2026-11-09T10:00:00Z', 'Tom', '2026-11-01'); // missed by 10 days -> return
  set(2, '2026-11-19', '2026-11-18T10:00:00Z', 'Yaser', '2026-11-01'); // 1 day late, in grace -> keep
  set(3, '', '', 'Tom', '2026-11-05T10:00:00Z'); // claimed 15 days, never called -> return
  d.push(d[1].slice()); d[5][0] = 'L5'; set(5, '11/1/2026', '', 'Yaser', '2026-11-01', 'listed'); // listed -> keep
  const out = ctx.sweepOverdue(now);
  assert.strictEqual(out.length, 2);
  assert.strictEqual(d[1][45], ''); assert.ok(/Back to pool from Tom: follow-up missed/.test(d[1][20]));
  assert.strictEqual(d[2][45], 'Yaser');
  assert.strictEqual(d[3][45], ''); assert.ok(/no call/.test(d[3][20]));
  assert.strictEqual(d[5][45], 'Yaser');
  assert.strictEqual(ctx.sweepOverdue(now).length, 0, 'second run changes nothing');
});

test('setup starts the drip on leads claimed before the drip existed', () => {
  const e = makeEnv(); e.ctx.setup();
  const d = e.tabs[S].data;
  d[1][45] = 'Tom'; d[2][45] = 'Tom'; d[2][26] = 'listed';
  e.ctx.setup();
  assert.strictEqual(d[1][52], 'active'); assert.strictEqual(d[2][52] || '', '', 'listed lead not started');
  assert.strictEqual(d[3][52] || '', '', 'pool lead not started');
});

test('drip: claim starts it, text queued with agent name and address', () => {
  const e = makeEnv(); e.ctx.setup();
  const t = e.call({ action: 'login', name: 'Tom', pin: '1111' }).token;
  const y = e.call({ action: 'login', name: 'Yaser', pin: '2222' }).token;
  assert.ok(e.call({ action: 'claim', sheet: S, row: 2, lead_id: 'L1', token: t }).ok);
  const row = e.tabs[S].data[1];
  assert.strictEqual(row[52], 'active'); assert.strictEqual(row[50], 0);
  const q = e.call({ action: 'dripQueue', token: t });
  assert.strictEqual(q.items.length, 1);
  assert.ok(/Tom/.test(q.items[0].text) && /L1 Main St/.test(q.items[0].text), q.items[0].text);
  assert.ok(q.items[0].text.length <= 160, 'one bubble: ' + q.items[0].text.length);
  assert.strictEqual(e.call({ action: 'dripQueue', token: y }).items.length, 0, 'Yaser does not see Tom queue');
  assert.strictEqual(e.call({ action: 'dripSent', token: y, sheet: S, row: 2, lead_id: 'L1', step: 0 }).code, 403);
  const m = e.call({ action: 'dripSent', token: t, sheet: S, row: 2, lead_id: 'L1', step: 0, text: q.items[0].text });
  assert.ok(m.ok); assert.strictEqual(row[50], 1); assert.strictEqual(row[28], 'TRUE');
  assert.ok(/Drip text sent/.test(row[20]));
  assert.strictEqual(e.call({ action: 'dripSent', token: t, sheet: S, row: 2, lead_id: 'L1', step: 0 }).error, 'step_already_handled');
  assert.strictEqual(e.call({ action: 'dripQueue', token: t }).items.length, 0, 'next step is in the future');
  global.__dripEnv = { e, t, row };
});

test('drip: overdue call and mail steps run on their own; text steps wait', () => {
  const { e, t, row } = global.__dripEnv;
  const ago = new Date(); ago.setDate(ago.getDate() - 10);
  row[49] = ago.toISOString(); row[51] = '2000-01-01';
  const q = e.call({ action: 'dripQueue', token: t });
  assert.strictEqual(q.items.length, 1); assert.strictEqual(q.items[0].msg, 'guide');
  assert.ok(/lis_pendens_infographic/.test(q.items[0].text));
  assert.ok(row[22], 'call step set a follow-up date');
  assert.ok(e.call({ action: 'dripSkip', token: t, sheet: S, row: 2, lead_id: 'L1', step: 2 }).ok);
  const q2 = e.call({ action: 'dripQueue', token: t });
  assert.strictEqual(q2.items[0].msg, 'calls');
  assert.strictEqual(e.tabs.mailers.data.length, 2, 'mail step added one postcard row');
  assert.strictEqual(e.tabs.mailers.data[1][6], 'L1 Main St');
});

test('drip: a stop status ends it; sweep moves call days without the app open', () => {
  const { e, t, row } = global.__dripEnv;
  e.call({ action: 'save', token: t, sheet: S, row: 2, lead_id: 'L1', updates: { lead_status: 'appointment' } });
  assert.strictEqual(row[52], 'stopped');
  assert.strictEqual(e.call({ action: 'dripQueue', token: t }).items.length, 0);
  e.call({ action: 'claim', sheet: S, row: 3, lead_id: 'L2', token: t });
  const r2 = e.tabs[S].data[2];
  const ago = new Date(); ago.setDate(ago.getDate() - 3);
  r2[48] = ago.toISOString(); r2[50] = 1; r2[51] = '2000-01-01'; r2[49] = ago.toISOString();
  e.ctx.sweepOverdue();
  assert.strictEqual(r2[50], 2, 'call step advanced by the daily run');
  assert.ok(r2[22], 'follow-up date set for the call day');
});

// ───────────────────────── EspoCRM call log ─────────────────────────

const ESPO_ID = 'espo-lead-fake-1';
const ESPO_USER = 'espo-user-fake-tom';
function espoEnv(opts = {}) {
  const e = makeEnv(); e.ctx.setup();
  if (opts.on !== false) {
    e.props.ESPO_URL = 'https://crm.example.test';
    e.props.ESPO_API_KEY = 'test-key-not-real';
    e.props.ESPO_SYNC_ON = '1';
  }
  const ag = e.tabs.agents.data;
  ag[2][ag[0].indexOf('espo_user_id')] = ESPO_USER; // Tom
  e.token = e.call({ action: 'login', name: 'Tom', pin: '1111' }).token;
  e.admin = e.call({ action: 'login', name: 'George', pin: '2222' }).token;
  // Default Espo: L1 exists, everything else not yet.
  e.espo.handler = req => {
    if (req.method === 'GET' && /\/api\/v1\/Lead\?/.test(req.url)) {
      const v = decodeURIComponent(/where%5B0%5D%5Bvalue%5D=([^&]*)/.exec(req.url)[1]);
      return { code: 200, body: JSON.stringify({ total: v === 'L1' ? 1 : 0, list: v === 'L1' ? [{ id: ESPO_ID, cLeadId: 'L1' }] : [] }) };
    }
    if (req.method === 'POST') return { code: 200, body: JSON.stringify({ id: 'new-' + e.fetches.length }) };
    return { code: 404, body: '' };
  };
  e.col = n => e.tabs[S].data[0].indexOf(n);
  e.queue = () => e.tabs.espo_queue.data.slice(1);
  e.saveCall = (row, id, updates, extra) => e.call(Object.assign({ action: 'save', sheet: S, row, lead_id: id, token: e.token, updates }, extra || {}));
  return e;
}
const noLeadWrites = e => e.fetches.forEach(f =>
  assert.ok(!(/\/Lead(\/|\?|$)/.test(f.url.split('/api/v1')[1]) && f.method !== 'GET'), 'never writes a Lead: ' + f.method + ' ' + f.url));

test('setup adds espo_user_id to agents and an espo_queue tab', () => {
  const e = espoEnv();
  assert.ok(e.tabs.agents.data[0].includes('espo_user_id'));
  assert.strictEqual(JSON.stringify(e.tabs.espo_queue.data[0]), JSON.stringify(['queued_at', 'sheet', 'lead_row', 'lead_id', 'payload_json', 'attempts', 'last_error']));
  e.ctx.setup();
  assert.strictEqual(e.tabs.agents.data[0].filter(h => h === 'espo_user_id').length, 1, 'idempotent');
});

test('espo: save queues a job and makes no network call', () => {
  const e = espoEnv();
  const r = e.saveCall(2, 'L1', { notes: '11/30/2026|callback|Wants a call Tuesday', call_status: 'callback', lead_status: 'callback' }, { dialed: '7085551002' });
  assert.ok(r.ok);
  assert.strictEqual(e.fetches.length, 0, 'no fetch inside save');
  assert.strictEqual(e.queue().length, 1);
  const job = JSON.parse(e.queue()[0][4]);
  assert.deepStrictEqual([job.lead_id, job.agent, job.disposition, job.note, job.touch, job.phone],
    ['L1', 'Tom', 'callback', 'Wants a call Tuesday', 'call', '7085551002']);
  assert.ok(job.ts);
  e.saveCall(2, 'L1', { follow_up_date: '2026-12-09' });
  assert.strictEqual(e.queue().length, 1, 'a follow-up date change alone is not an activity');
});

test('espo: a found Lead gets a Call', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { notes: '11/30/2026|callback|Wants a call Tuesday', call_status: 'callback', lead_status: 'callback' }, { dialed: '7085551002' });
  e.ctx.processEspoQueue();
  const get = e.fetches[0];
  assert.strictEqual(get.method, 'GET');
  assert.ok(get.url.startsWith('https://crm.example.test/api/v1/Lead?'));
  assert.ok(get.url.includes('where%5B0%5D%5Battribute%5D=cLeadId') && get.url.includes('where%5B0%5D%5Bvalue%5D=L1'));
  assert.strictEqual(get.headers['X-Api-Key'], 'test-key-not-real');
  const post = e.fetches[1];
  assert.strictEqual(post.method, 'POST'); assert.ok(post.url.endsWith('/api/v1/Call'));
  assert.strictEqual(post.body.name, 'Callback - Tom');
  assert.strictEqual(post.body.status, 'Held'); assert.strictEqual(post.body.direction, 'Outbound');
  assert.strictEqual(post.body.parentType, 'Lead'); assert.strictEqual(post.body.parentId, ESPO_ID);
  assert.strictEqual(post.body.assignedUserId, ESPO_USER);
  assert.ok(/Wants a call Tuesday/.test(post.body.description) && /7085551002/.test(post.body.description));
  assert.ok(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(post.body.dateStart));
  assert.strictEqual(e.queue().length, 0, 'job deleted on success');
  assert.strictEqual(e.tabs[S].data[1][e.col('espo_lead_id')], ESPO_ID, 'Espo id saved on the lead');
  noLeadWrites(e);
});

test('espo: a plain called save is Not Held', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called', notes: '11/30/2026|called|left vm' });
  e.ctx.processEspoQueue();
  const post = e.fetches.find(f => f.method === 'POST');
  assert.strictEqual(post.body.status, 'Not Held'); assert.strictEqual(post.body.name, 'Called - Tom');
});

test('espo: a second save reuses espo_lead_id with no second search', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
  e.ctx.processEspoQueue();
  e.saveCall(2, 'L1', { call_status: 'callback', lead_status: 'callback' });
  e.ctx.processEspoQueue();
  assert.strictEqual(e.fetches.filter(f => f.method === 'GET').length, 1, 'one search total');
  assert.strictEqual(e.fetches.filter(f => f.method === 'POST' && f.url.endsWith('/Call')).length, 2);
  assert.strictEqual(e.queue().length, 0);
});

test('espo: two jobs for one lead in the same run search once', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
  e.saveCall(2, 'L1', { call_status: 'callback', lead_status: 'callback' });
  e.ctx.processEspoQueue();
  assert.strictEqual(e.fetches.filter(f => f.method === 'GET').length, 1);
  assert.strictEqual(e.queue().length, 0);
});

test('espo: a Lead not found yet keeps the job and makes no create call', () => {
  const e = espoEnv();
  e.saveCall(3, 'L2', { call_status: 'called', lead_status: 'called' });
  e.ctx.processEspoQueue();
  e.ctx.processEspoQueue();
  assert.ok(e.fetches.every(f => f.method === 'GET'), 'only searches');
  assert.strictEqual(e.queue().length, 1);
  assert.strictEqual(e.queue()[0][5], 0, 'waiting for n8n does not use up attempts');
  assert.ok(/not in Espo yet/.test(e.queue()[0][6]));
  assert.strictEqual(e.tabs[S].data[2][e.col('espo_lead_id')] || '', '');
  noLeadWrites(e);
});

test('espo: a Lead still missing after 24 hours stops retrying but keeps the row', () => {
  const e = espoEnv();
  e.saveCall(3, 'L2', { call_status: 'called', lead_status: 'called' });
  e.tabs.espo_queue.data[1][0] = new Date(Date.now() - 25 * 3600000).toISOString();
  e.ctx.processEspoQueue();
  assert.strictEqual(e.queue()[0][5], 12);
  const n = e.fetches.length;
  e.ctx.processEspoQueue();
  assert.strictEqual(e.fetches.length, n, 'no more tries');
  assert.strictEqual(e.queue().length, 1);
});

test('espo: Espo returning 500 keeps the job while the Sheet save still returns ok', () => {
  const e = espoEnv();
  e.espo.handler = () => ({ code: 500, body: 'Internal Server Error' });
  const r = e.saveCall(2, 'L1', { notes: '11/30/2026|called|no answer', call_status: 'called', lead_status: 'called' });
  assert.ok(r.ok);
  assert.strictEqual(e.tabs[S].data[1][20], '11/30/2026|called|no answer', 'Sheet written');
  e.ctx.processEspoQueue();
  assert.strictEqual(e.queue().length, 1);
  assert.strictEqual(e.queue()[0][5], 1);
  assert.ok(/500/.test(e.queue()[0][6]));
  assert.ok(!/test-key-not-real/.test(e.queue()[0][6]), 'key never stored in the error');
  for (let i = 0; i < 15; i++) e.ctx.processEspoQueue();
  assert.strictEqual(e.queue()[0][5], 12, 'stops at 12 attempts');
  assert.strictEqual(e.queue().length, 1, 'row kept');
  assert.strictEqual(e.fetches.length, 12);
});

test('espo: Espo unreachable (fetch throws) is a failed attempt, save unaffected', () => {
  const e = espoEnv();
  e.espo.handler = () => ({ throws: 'Address unavailable' });
  assert.ok(e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' }).ok);
  e.ctx.processEspoQueue();
  assert.strictEqual(e.queue()[0][5], 1); assert.ok(/Address unavailable/.test(e.queue()[0][6]));
});

test('espo: a door knock makes a Note, mail makes a Note, a text makes a Call', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { notes: '11/30/2026|door knock|door knock logged', call_status: 'door knock' });
  e.saveCall(2, 'L1', { notes: 'x|||11/30/2026|mail sent|mail sent logged', call_status: 'mail sent' });
  e.saveCall(2, 'L1', { text_sent: 'TRUE', text_sent_timestamp: '2026-11-30' });
  e.ctx.processEspoQueue();
  const posts = e.fetches.filter(f => f.method === 'POST');
  assert.deepStrictEqual(posts.map(p => p.url.split('/api/v1/')[1]), ['Note', 'Note', 'Call']);
  assert.strictEqual(posts[0].body.type, 'Post');
  assert.strictEqual(posts[0].body.parentType, 'Lead'); assert.strictEqual(posts[0].body.parentId, ESPO_ID);
  assert.ok(/^Door Knock - Tom/.test(posts[0].body.post) && /door knock logged/.test(posts[0].body.post));
  assert.ok(/^Mail Sent - Tom/.test(posts[1].body.post));
  assert.strictEqual(posts[2].body.name, 'Text Sent - Tom'); assert.strictEqual(posts[2].body.status, 'Not Held');
  assert.strictEqual(e.queue().length, 0);
  noLeadWrites(e);
});

test('espo: with ESPO_SYNC_ON off or properties missing, no fetch happens', () => {
  const off = espoEnv({ on: false });
  off.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
  off.ctx.processEspoQueue();
  assert.strictEqual(off.fetches.length, 0); assert.strictEqual(off.queue().length, 0);
  for (const missing of ['ESPO_SYNC_ON', 'ESPO_URL', 'ESPO_API_KEY']) {
    const e = espoEnv();
    e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
    if (missing === 'ESPO_SYNC_ON') e.props.ESPO_SYNC_ON = '0'; else delete e.props[missing];
    assert.ok(e.saveCall(2, 'L1', { call_status: 'callback', lead_status: 'callback' }).ok);
    assert.strictEqual(e.queue().length, 1, 'nothing new queued while off: ' + missing);
    e.ctx.processEspoQueue();
    assert.strictEqual(e.fetches.length, 0, 'no fetch with ' + missing + ' off');
  }
});

test('espo: a job already sent on a run that could not clean up is not sent twice', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
  const job = JSON.parse(e.queue()[0][4]);
  e.cache['espo_sent_' + job.job_id] = '1';
  e.ctx.processEspoQueue();
  assert.strictEqual(e.fetches.length, 0); assert.strictEqual(e.queue().length, 0);
});

test('espo: a sheet row that moved still gets its espo_lead_id', () => {
  const e = espoEnv();
  e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
  const d = e.tabs[S].data; const moved = d.splice(1, 1)[0]; d.push(moved); // L1 now on the last row
  e.ctx.processEspoQueue();
  assert.strictEqual(d[d.length - 1][e.col('espo_lead_id')], ESPO_ID);
  assert.strictEqual(d[1][e.col('espo_lead_id')] || '', '', 'other lead untouched');
});

test('espoStatus is admin only and reports queue length and recent errors', () => {
  const e = espoEnv();
  assert.strictEqual(e.call({ action: 'espoStatus', token: e.token }).code, 403);
  e.espo.handler = () => ({ code: 500, body: 'down' });
  for (let i = 0; i < 7; i++) e.saveCall(2, 'L1', { call_status: 'called', lead_status: 'called' });
  e.ctx.processEspoQueue();
  const s = e.call({ action: 'espoStatus', token: e.admin });
  assert.ok(s.ok && s.enabled);
  assert.strictEqual(s.waiting, 7); assert.strictEqual(s.failed, 0);
  assert.strictEqual(s.errors.length, 5);
  assert.ok(/500/.test(s.errors[0].error));
  e.props.ESPO_SYNC_ON = '';
  assert.strictEqual(e.call({ action: 'espoStatus', token: e.admin }).enabled, false);
});

test('espo: no code path ever POSTs or PUTs to /Lead', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8');
  const calls = src.match(/espoFetch_\(cfg, '\w+', '[^']*/g);
  assert.ok(calls.length >= 3);
  calls.forEach(c => {
    const [, method, p] = /espoFetch_\(cfg, '(\w+)', '([^']*)/.exec(c);
    if (/^Lead\b/.test(p)) assert.strictEqual(method, 'get', 'Lead is read only: ' + c);
  });
  assert.ok(!/UrlFetchApp\.fetch/.test(src.replace(/function espoFetch_[\s\S]*?\n}\n/, '')), 'all requests go through espoFetch_');
});

test('texts: every drip text and canned template is short and has no em dash', () => {
  const vm = require('vm');
  const gs = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8');
  const box = {}; vm.createContext(box);
  vm.runInContext(gs.slice(gs.indexOf('var DRIP_TEXTS'), gs.indexOf('var DRIP_IMAGES')), box);
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  vm.runInContext(html.slice(html.indexOf('var TEMPLATES = ['), html.indexOf('var DOT = {')), box);
  const addr = '12345 S Westmoreland Ave Apt 2, Oak Lawn';
  let longest = '';
  const check = (txt) => {
    assert.ok(!/\u2014|--/.test(txt), 'em dash or double hyphen: ' + txt);
    assert.ok(txt.length < 200, 'too long (' + txt.length + '): ' + txt);
    if (txt.length > longest.length) longest = txt;
  };
  Object.keys(box.DRIP_TEXTS).forEach(k => box.DRIP_TEXTS[k].forEach(v =>
    check(v.replace('{agent}', 'Yaser Abdallah').replace('{address}', addr).replace(' {image}', ''))));
  box.TEMPLATES.forEach(c => c.messages.forEach(m =>
    check(m.body.replace('{agent_name}', 'Yaser Abdallah').replace('{company_name}', 'Delta Realty Corp').replace('{address}', addr))));
  assert.ok(box.DRIP_TEXTS.intro.every(v => !/Reply STOP|just say so|say the word|stop texting/i.test(v)), 'first drip text is a plain heads up');
  ['guide', 'calls', 'options'].forEach(k => box.DRIP_TEXTS[k].forEach(v =>
    assert.ok(/just say so|say the word|stop texting/i.test(v), 'follow up drip text carries a soft opt out: ' + v)));
  console.log('    longest (' + longest.length + '): ' + longest);
});

// ───────────────────────── daily inventory ─────────────────────────

function diEnv() {
  const e = makeEnv(); e.ctx.setup();
  const d = e.tabs[S].data;
  // City, state and zip columns so stops get full addresses.
  d[0][5] = 'address_city'; d[0][6] = 'address_state'; d[0][7] = 'address_zip';
  for (let i = 1; i < d.length; i++) { d[i][5] = 'Oak Lawn'; d[i][6] = 'IL'; d[i][7] = '60453'; }
  // L5..L30: extra pool leads (L1..L3 come from makeEnv).
  for (let n = 5; n <= 30; n++) { const r = d[1].slice(); r[0] = 'L' + n; r[3] = n + ' Main St'; d.push(r); }
  e.tom = e.call({ action: 'login', name: 'Tom', pin: '1111' }).token;
  e.yaser = e.call({ action: 'login', name: 'Yaser', pin: '2222' }).token;
  e.george = e.call({ action: 'login', name: 'George', pin: '3333' }).token;
  e.di = () => e.tabs.daily_inventory.data.slice(1);
  e.pick = (...rows) => rows.map(r => ({ row: r, lead_id: d[r - 1][0] }));
  e.set = (token, rows, extra) => e.call(Object.assign({ action: 'setDailyInventory', token, sheet: S, leads: e.pick(...rows) }, extra || {}));
  return e;
}
const todayIso = () => { const t = new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };

test('daily inventory: setup adds the daily_inventory tab once', () => {
  const e = diEnv();
  assert.strictEqual(e.tabs.daily_inventory.data[0].join(','), 'di_date,agent,sheet,position,lead_row,lead_id,address,routed,leg_meters,leg_seconds,total_meters,total_seconds,start,created_at');
  e.ctx.setup();
  assert.strictEqual(e.tabs.daily_inventory.data.length, 1);
});

test('daily inventory: no start address keeps the order given and never calls Maps', () => {
  const e = diEnv();
  const r = e.set(e.tom, [4, 2, 3]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.route, 'not_requested');
  assert.strictEqual(e.directions.length, 0);
  assert.deepStrictEqual(r.items.map(x => x.lead_id), ['L3', 'L1', 'L2']);
  assert.deepStrictEqual(r.items.map(x => x.position), [1, 2, 3]);
  assert.strictEqual(r.items[0].address, 'L3 Main St, Oak Lawn, IL 60453');
  assert.strictEqual(r.sheet, S); assert.strictEqual(r.date, todayIso());
  const g = e.call({ action: 'dailyInventory', token: e.tom });
  assert.deepStrictEqual(g.items.map(x => x.row), [4, 2, 3]);
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.yaser }).items.length, 0, 'Yaser has no inventory');
  assert.strictEqual(e.tabs[S].data[1][45] || '', '', 'declaring does not claim pool leads');
});

test('daily inventory: a start address routes a round trip in Maps order with drive times', () => {
  const e = diEnv();
  e.tabs[S].data[3][3] = ''; // L3 has no street: kept, but last and unrouted
  e.maps.handler = req => ({ status: 'OK', routes: [{ waypoint_order: [2, 0, 1],
    legs: [{ distance: { value: 3000 }, duration: { value: 300 } }, { distance: { value: 2000 }, duration: { value: 200 } },
      { distance: { value: 1000 }, duration: { value: 100 } }, { distance: { value: 4000 }, duration: { value: 400 } }] }] });
  const r = e.set(e.tom, [2, 4, 5, 6], { start: '9600 S Cicero Ave, Oak Lawn, IL' });
  assert.strictEqual(r.route, 'ok', JSON.stringify(r));
  assert.strictEqual(e.directions.length, 1);
  const q = e.directions[0];
  assert.strictEqual(q.origin, '9600 S Cicero Ave, Oak Lawn, IL');
  assert.strictEqual(q.destination, q.origin, 'round trip');
  assert.strictEqual(q.optimize, true); assert.strictEqual(q.mode, 'driving');
  assert.deepStrictEqual(q.waypoints, ['L1 Main St, Oak Lawn, IL 60453', '5 Main St, Oak Lawn, IL 60453', '6 Main St, Oak Lawn, IL 60453']);
  assert.deepStrictEqual(r.items.map(x => x.lead_id), ['L6', 'L1', 'L5', 'L3']);
  assert.deepStrictEqual(r.items.map(x => x.routed), [true, true, true, false]);
  assert.deepStrictEqual(r.items.map(x => x.leg_meters), [3000, 2000, 1000, 0]);
  assert.strictEqual(r.total_meters, 10000, 'includes the drive back');
  assert.strictEqual(r.total_seconds, 1000);
  assert.strictEqual(r.start, '9600 S Cicero Ave, Oak Lawn, IL');
});

test('daily inventory: Maps failing still saves the set in the order given', () => {
  for (const handler of [() => ({ throws: 'Service invoked too many times' }), () => ({ status: 'ZERO_RESULTS', routes: [] }),
    req => ({ status: 'OK', routes: [{ waypoint_order: [0, 0], legs: [] }] })]) {
    const e = diEnv();
    e.maps.handler = handler;
    const r = e.set(e.tom, [3, 2], { start: 'Somewhere' });
    assert.ok(r.ok); assert.strictEqual(r.route, 'failed');
    assert.ok(r.route_error, 'error reported');
    assert.deepStrictEqual(r.items.map(x => x.lead_id), ['L2', 'L1']);
    assert.ok(r.items.every(x => !x.routed));
  }
});

test('daily inventory: declaring again replaces today only, for that agent only', () => {
  const e = diEnv();
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
  e.tabs.daily_inventory.appendRow([yesterday, 'Tom', S, 1, 9, 'L9', 'old', false, '', '', '', '', '', '']);
  e.set(e.yaser, [7]);
  e.set(e.tom, [2, 3]);
  e.set(e.tom, [4]);
  assert.deepStrictEqual(e.call({ action: 'dailyInventory', token: e.tom }).items.map(x => x.lead_id), ['L3']);
  assert.deepStrictEqual(e.call({ action: 'dailyInventory', token: e.yaser }).items.map(x => x.lead_id), ['L7']);
  assert.strictEqual(e.di().length, 3, "yesterday's row kept as history");
});

test('daily inventory: a date the Sheet stored as a Date still reads as today', () => {
  const e = diEnv();
  e.set(e.tom, [2, 3]);
  e.tabs.daily_inventory.data.slice(1).forEach(r => { r[0] = new Date(); });
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.tom }).items.length, 2);
});

test('daily inventory: someone else\'s lead, a moved row, empty or too many are refused and write nothing', () => {
  const e = diEnv();
  e.call({ action: 'claim', token: e.yaser, sheet: S, row: 3, lead_id: 'L2' });
  const other = e.set(e.tom, [2, 3]);
  assert.strictEqual(other.code, 403); assert.strictEqual(other.owner, 'Yaser');
  const moved = e.call({ action: 'setDailyInventory', token: e.tom, sheet: S, leads: [{ row: 2, lead_id: 'L2' }] });
  assert.strictEqual(moved.error, 'row_moved_reload');
  assert.strictEqual(e.call({ action: 'setDailyInventory', token: e.tom, sheet: S, leads: [] }).error, 'no_leads');
  assert.strictEqual(e.call({ action: 'setDailyInventory', token: e.tom, sheet: S, leads: [{ row: 999 }] }).error, 'no_such_row');
  const many = e.set(e.tom, [2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26]);
  assert.strictEqual(many.error, 'too_many_leads'); assert.strictEqual(many.max, 23);
  assert.strictEqual(e.di().length, 0);
  const own = e.set(e.yaser, [3, 2]);
  assert.ok(own.ok, 'own leads and pool leads are fine');
  const dup = e.call({ action: 'setDailyInventory', token: e.tom, sheet: S, leads: e.pick(2, 2, 4) });
  assert.deepStrictEqual(dup.items.map(x => x.lead_id), ['L1', 'L3'], 'duplicates dropped');
  assert.strictEqual(e.call({ action: 'setDailyInventory', token: e.tom, sheet: 'agents', leads: e.pick(2) }).ok, false);
});

test('daily inventory: admins set and read for an agent; agents only see their own', () => {
  const e = diEnv();
  assert.ok(e.set(e.george, [2, 4], { agent: 'Tom' }).ok);
  assert.deepStrictEqual(e.call({ action: 'dailyInventory', token: e.tom }).items.map(x => x.lead_id), ['L1', 'L3']);
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.george, agent: 'Tom' }).items.length, 2);
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.yaser, agent: 'Tom' }).items.length, 0, 'agent param ignored for agents');
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.george, agent: 'Nobody' }).error, 'unknown_agent');
  e.call({ action: 'claim', token: e.yaser, sheet: S, row: 5, lead_id: 'L5' });
  assert.strictEqual(e.set(e.george, [5], { agent: 'Tom' }).code, 403, "admin cannot put Yaser's lead in Tom's day");
});

test('daily inventory: clear removes today\'s set only', () => {
  const e = diEnv();
  e.set(e.tom, [2, 3]); e.set(e.yaser, [4]);
  const r = e.call({ action: 'clearDailyInventory', token: e.tom });
  assert.ok(r.ok); assert.strictEqual(r.removed, 2);
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.tom }).items.length, 0);
  assert.strictEqual(e.call({ action: 'dailyInventory', token: e.yaser }).items.length, 1);
});

test('daily inventory: no new use of the word session in Code.gs', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8');
  const block = src.slice(src.indexOf('// ───────────────────────── daily inventory'), src.indexOf('// ───────────────────────── EspoCRM call log ─────────────────────────\n\n// Returns'));
  assert.ok(block.length > 1000);
  assert.ok(!/session/i.test(block));
});

console.log('\n' + passed + ' tests passed');

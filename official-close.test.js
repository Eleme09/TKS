'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { officialOrTracked, validateOfficialClose, reconcileOfficialClose } = require('./official-close');

const now = Date.parse('2026-12-19T13:30:00-05:00');
const body = { periodStart: '2026-12-01', officialTokens: 1977, expectedTracked: 1900, evidence: 'Reporte oficial de diciembre', confirm: true };
const row = { username: 'fixture_model', period_start: body.periodStart, period_end: '2026-12-15', official_tokens: 1977 };

test('total oficial sustituye al estimado: +77, no duplicación; Stripchat separado', () => {
  assert.equal(officialOrTracked(1977, 1900) + 500, 2477);
  assert.equal(officialOrTracked(1977, 1900) - 1900, 77);
  assert.equal(officialOrTracked(undefined, 1900), 1900);
  assert.equal(officialOrTracked(0, 1900), 0);
  assert.equal(officialOrTracked(1800, 1900), 1800);
});

test('para el período 1–15 de diciembre usa 23:30 y exige confirmación y evidencia', () => {
  const good = validateOfficialClose(body, now);
  assert.equal(good.period.endDate, '2026-12-15');
  assert.equal(new Date(good.period.end + 1).toISOString(), '2026-12-16T04:30:00.000Z');
  for (const invalid of [
    { periodStart: '2026-12-16' }, { periodStart: '2026-12-02' },
    { officialTokens: -1 }, { officialTokens: 1.5 }, { officialTokens: '1977' },
    { officialTokens: 2147483648 }, { expectedTracked: NaN }, { evidence: '' },
    { confirm: false },
  ]) assert.ok(validateOfficialClose({ ...body, ...invalid }, now).error);
});

function fixture(initial) {
  let stored = initial;
  let writes = 0;
  return {
    get stored() { return stored; },
    get writes() { return writes; },
    ports: {
      record: row, expectedTracked: 1900,
      readOfficial: async () => stored,
      readTracked: async () => 1900,
      insertOfficial: async o => {
        if (stored) return false;
        writes++;
        stored = o;
        return true;
      }
    }
  };
}

test('guarda una vez y conserva el estimado para auditoría', async () => {
  const f = fixture();
  assert.deepEqual(await reconcileOfficialClose(f.ports), { status: 200, already: false });
  assert.equal(f.stored.tracked_tokens, 1900);
  assert.deepEqual(await reconcileOfficialClose(f.ports), { status: 200, already: true });
  assert.equal(f.writes, 1);
});

test('estimar tarde, repetir con otra cifra o competir por un cierre no altera el oficial', async () => {
  const f = fixture();
  assert.equal((await reconcileOfficialClose({ ...f.ports, expectedTracked: 1901 })).status, 409);
  assert.equal(f.writes, 0);
  const result = await Promise.all([
    reconcileOfficialClose(f.ports),
    reconcileOfficialClose({ ...f.ports, record: { ...row, official_tokens: 2000 } }),
  ]);
  assert.deepEqual(result.map(x => x.status).sort(), [200, 409]);
  assert.equal(f.writes, 1);
});

test('HTTP: turno tarde, registro oficial, desprendibles y permisos', { timeout: 15000 }, async t => {
  const http = require('node:http');
  const { once } = require('node:events');
  const { spawn } = require('node:child_process');
  const { getQuincenaHistory, hashPassword } = require('./chaturbate-lib');
  const period = getQuincenaHistory(6, Date.now())[1];
  const hash = hashPassword('Fixture-Only-391');
  const model = { username: 'fixture_model', role: 'modelo', password_hash: hash, session_version: 1 };
  const at = new Date(period.start + 60000).toISOString();
  let official;
  const fake = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://fixture');
    const table = u.pathname.split('/').at(-1);
    const eq = (field, value) => u.searchParams.get(field) === 'eq.' + value;
    let out = [];
    if (table === 'cb_admins' && eq('username', 'fixture_admin')) {
      out = [{ username: 'fixture_admin', role: 'administrador', password_hash: hash, session_version: 1 }];
    }
    if (table === 'cb_models') out = [model];
    if (table === 'cb_attendance_schedule') out = [{ username: model.username }];
    const inRange = field => u.searchParams.getAll(field).every(v =>
      (!v.startsWith('gte.') || at >= v.slice(4)) && (!v.startsWith('lte.') || at <= v.slice(4)));
    if (table === 'cb_balance_ticks' && inRange('sampled_at')) {
      out = [{ username: model.username, tokens: 1900, sampled_at: at }];
    }
    if (table === 'cb_stripchat_earnings' && (eq('period_start', period.startDate) || u.searchParams.get('period_start')?.startsWith('gte.'))) {
      out = [{ username: model.username, period_start: period.startDate, period_end: period.endDate, tokens: 500 }];
    }
    if (table === 'cb_chaturbate_official_closes') {
      if (req.headers.apikey !== 'fixture-service') {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const input = JSON.parse(Buffer.concat(chunks));
        if (!official) { official = input; out = [official]; }
      } else if (official && (eq('period_start', period.startDate) || u.searchParams.get('period_start')?.startsWith('gte.'))) out = [official];
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  t.after(() => { fake.closeAllConnections(); fake.close(); });
  const app = spawn(process.execPath, ['-e', `
    const { Server } = require('node:net');
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    const localFetch = global.fetch;
    global.fetch = (url, ...args) => String(url).startsWith('http://127.0.0.1:')
      ? localFetch(url, ...args) : Promise.resolve(Response.json({ rates: { COP: 4000 } }));
    require('./server');
  `], {
    cwd: __dirname,
    env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', SOLO_UI: '1',
      SUPABASE_URL: 'http://127.0.0.1:' + fake.address().port, SUPABASE_ANON_KEY: 'fixture',
      SESSION_SECRET: 'fixture-session', TKS_OFFICIAL_CLOSES_ENABLED: '1', SUPABASE_SERVICE_KEY: 'fixture-service' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => app.kill());
  let logs = '';
  app.stderr.on('data', x => { logs += x; });
  const port = await new Promise((resolve, reject) => {
    app.once('message', resolve);
    app.once('exit', code => reject(Error('Servidor terminó ' + code + ': ' + logs)));
  });
  const httpCall = async (route, cookie, data) => {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method: data ? 'POST' : 'GET',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const login = name => httpCall('/api/login', null, { username: name, password: 'Fixture-Only-391' });
  const admin = (await login('fixture_admin')).cookie;
  const performer = (await login('fixture_model')).cookie;
  assert.ok(admin && performer);
  const base = '/api/chaturbate-official-close';
  const get = base + '?periodStart=' + period.startDate;
  const input = { ...body, username: model.username, periodStart: period.startDate };
  assert.equal((await httpCall(get, performer)).status, 403);
  assert.equal((await httpCall(base, performer, input)).status, 403);
  assert.equal((await httpCall(get, admin)).body.models[0].officialTokens, null);
  const payslips = '/api/payslips?username=' + model.username;
  assert.equal((await httpCall(payslips, performer)).body.periods[1].totalTokens, 2400);
  assert.equal((await httpCall(base, admin, input)).status, 200);
  assert.equal((await httpCall(base, admin, input)).body.already, true);
  assert.equal((await httpCall(base, admin, { ...input, officialTokens: 2099 })).status, 409);
  assert.equal((await httpCall(get, admin)).body.models[0].difference, 77);
  const report = (await httpCall(payslips, admin)).body;
  assert.equal(report.periods[1].totalTokens, 2477);
  assert.equal(report.studio[1].totalTokens, 2477);
});

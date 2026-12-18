'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { createHmac } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const path = require('node:path');
const { hashPassword } = require('../chaturbate-lib');
const { hashSecret, verifySecret } = require('./lib');
const { makeAdminPasswordChange } = require('./admin-password');

const newPassword = 'New-Only-Tienda-2026';
const oldStorePassword = 'Old-Only-Tienda-2026';
const change = {
  username: 'owner', adminPassword: 'TKS-Test-Password',
  newPassword, confirmPassword: newPassword,
};

test('valida datos, limita intentos y no reporta conflictos o errores como éxito', async () => {
  let time = 100;
  let writes = 0;
  let fail = false;
  const rotate = makeAdminPasswordChange({
    now: () => time,
    findAdmin: async () => ({ id: 7, password_hash: hashSecret(oldStorePassword) }),
    replaceHash: async () => { writes++; if (fail) throw Error('base caída'); return false; },
  });
  const handler = (actor, body) => rotate(actor, body, password => password === change.adminPassword);
  assert.equal((await handler('actor', { ...change, confirmPassword: 'diferente' })).status, 400);
  assert.equal((await handler('actor', { ...change, newPassword: change.adminPassword, confirmPassword: change.adminPassword })).status, 400);
  assert.equal((await handler('actor', change)).status, 409);
  fail = true;
  assert.equal((await handler('actor', change)).status, 503);
  for (let i = 0; i < 6; i++) {
    assert.equal((await handler('actor', { ...change, adminPassword: 'incorrecta' })).status, 403);
  }
  assert.equal((await handler('actor', change)).status, 429);
  time += 15 * 60 * 1000;
  assert.equal((await handler('actor', change)).status, 503);
  assert.equal(writes, 3);
});

test('perfil de TKS cambia la clave de Tienda y revoca solo sus sesiones', { timeout: 20000 }, async (t) => {
  const cbHash = hashPassword('TKS-Test-Password');
  const admins = ['administrador', 'ceo'].map(role => ({
    username: role, password_hash: cbHash, role, session_version: 1,
  }));
  const tiendas = [
    { id: 7, username: 'owner', password_hash: hashSecret(oldStorePassword) },
    { id: 8, username: 'otro', password_hash: hashSecret('Clave-Otro') },
  ];
  const audit = [];
  const writes = [];
  const fake = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const table = url.pathname.split('/').at(-1);
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const data = body.length ? JSON.parse(Buffer.concat(body)) : null;
    const equals = (field, value) => url.searchParams.get(field) === 'eq.' + value;
    let result = [];
    if (table === 'cb_admins') result = admins.filter(row => equals('username', row.username));
    if (table === 'tf_personas') result = ['Samantha', 'Jazbleidy', 'Maryuri', 'Tatiana', 'Angie', 'Camilo'].map(nombre => ({ nombre }));
    if (table === 'tf_admins' && req.method === 'GET') result = tiendas.filter(row => equals('username', row.username));
    if (table === 'tf_admins' && req.method === 'PATCH') {
      const row = tiendas.find(row => equals('id', row.id) && equals('password_hash', row.password_hash));
      if (row) { row.password_hash = data.password_hash; writes.push(row.id); }
      result = row ? [{ id: row.id }] : [];
    }
    if (table === 'cb_audit_log') audit.push(data);
    if (String(req.headers.accept).includes('object+json')) result = result[0] || null;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result));
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  t.after(() => { fake.closeAllConnections(); fake.close(); });
  const sb = 'http://127.0.0.1:' + fake.address().port;
  const app = spawn(process.execPath, ['-e', `
    const { Server } = require('node:net');
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    require('./server');
  `], {
    cwd: path.join(__dirname, '..'),
    env: {
      PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', SOLO_UI: '1',
      SUPABASE_URL: sb, SUPABASE_ANON_KEY: 'fixture', SESSION_SECRET: 'fixture-tks-session',
      TIENDA_HOST: 'tienda.test', TIENDA_SUPABASE_URL: sb,
      TIENDA_SUPABASE_SERVICE_ROLE_KEY: 'fixture', TIENDA_SESSION_SECRET: 'fixture-tienda-session',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  // Use the port already allocated by the OS; the app's log displays configured PORT (0).
  t.after(() => app.kill());
  let stderr = '';
  app.stderr.on('data', chunk => { stderr += chunk; });
  const port = await new Promise((resolve, reject) => {
    app.once('message', resolve);
    app.once('exit', code => reject(Error('TKS terminó: ' + code + '\n' + stderr)));
  });
  const request = (route, { cookie, shop, data } = {}) => new Promise((resolve, reject) => {
    const headers = { host: shop ? 'tienda.test' : 'crm.test' };
    const raw = data === undefined ? null : JSON.stringify(data);
    if (cookie) headers.cookie = cookie;
    if (raw) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
    const req = http.request({ hostname: '127.0.0.1', port, path: route, headers, method: raw ? 'POST' : 'GET' }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', part => { body += part; });
      res.on('end', () => resolve({
        status: res.statusCode, body, cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
      }));
    });
    req.on('error', reject);
    req.end(raw);
  });
  const route = '/api/me/tienda/change-password';
  assert.match((await request('/')).body, /id="tiendaPasswordCard"/);
  const tksLogin = username => request('/api/login', { data: { username, password: 'TKS-Test-Password' } });
  const cookie = (await tksLogin('administrador')).cookie;
  const ceo = (await tksLogin('ceo')).cookie;
  assert.ok(cookie && ceo);
  const shopLogin = (username, password) => request('/api/admin/login', { shop: true, data: { username, password } });
  const legacyCookie = u => {
    const payload = Buffer.from(JSON.stringify({ u, exp: Date.now() + 60000 })).toString('base64url');
    const signature = createHmac('sha256', 'fixture-tienda-session').update(payload).digest('base64url');
    return 'tf_admin=' + payload + '.' + signature;
  };
  const old = (await shopLogin('owner', oldStorePassword)).cookie;
  const other = (await shopLogin('otro', 'Clave-Otro')).cookie;
  assert.ok(old && other);
  assert.equal((await request('/api/admin/personas', { cookie: old, shop: true })).status, 200);
  assert.equal((await request('/api/admin/personas', { cookie: legacyCookie('owner'), shop: true })).status, 200);
  assert.equal((await request(route, { data: change })).status, 401);
  assert.equal((await request(route, { cookie: ceo, data: change })).status, 403);
  assert.equal((await request(route, { cookie, data: { ...change, adminPassword: 'incorrecta' } })).status, 403);
  assert.equal((await request(route, { cookie, data: change })).status, 200);
  assert.deepEqual(writes, [7]);
  assert.equal(admins[0].password_hash, cbHash);
  assert.ok(verifySecret(newPassword, tiendas[0].password_hash));
  assert.equal((await request('/api/admin/personas', { cookie: old, shop: true })).status, 401);
  assert.equal((await request('/api/admin/personas', { cookie: legacyCookie('owner'), shop: true })).status, 401);
  assert.equal((await request('/api/admin/personas', { cookie: legacyCookie('otro'), shop: true })).status, 200);
  assert.equal((await request('/api/admin/personas', { cookie: other, shop: true })).status, 200);
  assert.equal((await shopLogin('owner', oldStorePassword)).status, 401);
  assert.equal((await shopLogin('owner', newPassword)).status, 200);
  assert.equal((await request('/api/me', { cookie })).status, 200);
  assert.equal(audit.filter(row => row.action === 'change_tienda_admin_password').length, 1);
  assert.ok(!JSON.stringify(audit).includes(newPassword));
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync, rmdirSync, cpSync, readFileSync, readdirSync, existsSync, symlinkSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../config.js';
import { createLogger } from '../../../core/log.js';
import { createApp } from '../../../core/app.js';
import { openDatabases } from '../../../core/db/index.js';
import { loadModules } from '../../../core/modules.js';
import { main } from '../../../core/setup/index.js';
import { contentDisposition } from '../index.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MODULE = join(REPO, 'modules', 'files');
const B = 'test-boundary-7MA4YWxk';
let root, app, db, port, filesDir;
const cap = { write: () => true };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-files-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  cpSync(join(REPO, 'modules', 'auth'), join(root, 'modules', 'auth'), { recursive: true });
  cpSync(join(REPO, 'modules', 'admin'), join(root, 'modules', 'admin'), { recursive: true });
  cpSync(MODULE, join(root, 'modules', 'files'), { recursive: true, filter: (src) => !/[\\/]test([\\/]|$)/.test(src) });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  // The module imports ../../core/errors.js: link the real core so the module and the app share one HttpError class.
  symlinkSync(join(REPO, 'core'), join(root, 'core'), 'junction');
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0);
  const config = loadConfig({ root, env: { ...env, TRUST_PROXY: '1' } });
  const log = createLogger({ console: Boolean(process.env.TEST_LOG) });
  db = await openDatabases(config, log);
  app = createApp({ config, log, db, passwordOptions: { log2N: 10 }, loginLimitOptions: { ipMax: 1000, loginFree: 1000 } });
  const modules = await loadModules(app, { dir: config.dirs.modules, coreVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version });
  assert.ok(modules.loaded.includes('files'), `files not loaded: ${JSON.stringify(modules.skipped)}`);
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
  filesDir = join(root, 'data', 'files');
  for (const [login, role] of [['alice', 'user'], ['bob', 'user'], ['carol', 'user']]) {
    await db.sqlite.run('INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, ?, ?)', [login, await app.hashPassword('long-enough-1'), role, Date.now()]);
  }
});

after(async () => {
  await app.close({ grace: 100 });
  rmdirSync(join(root, 'core')); // removes only the link, never the real core
  rmSync(root, { recursive: true, force: true });
  assert.ok(existsSync(join(REPO, 'core', 'app.js')), 'the real core is untouched');
});

// --- helpers ---------------------------------------------------------------------------------------------------
function request(path, { method = 'GET', cookie, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(cookie ? { Cookie: cookie } : {}), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => { const raw = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers, raw, text: raw.toString('utf8') }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const flashCookie = (r) => (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('flash='))?.split(';')[0];
/** Follows a redirect with its flash cookie and returns the page; the toast text is in its HTML. */
const follow = async (r, cookie) => {
  const f = flashCookie(r);
  assert.ok(f, 'the redirect sets a flash cookie');
  return request(r.headers.location, { cookie: `${cookie}; ${f}` });
};
const toast = (page, type, text) => assert.match(page.text, new RegExp(`class="toast ${type}"[^]*?${text}`));
const json = (r) => JSON.parse(r.text);
const jsonCall = (path, { method = 'GET', cookie, data } = {}) => request(path, {
  method, cookie, ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
});

const login = async (name, pass = name === 'admin' ? 'admin-pass-1' : 'long-enough-1') => {
  const body = new URLSearchParams({ login: name, password: pass }).toString();
  const r = await request('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, body });
  const cookie = (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))?.split(';')[0];
  assert.ok(cookie, `login ${name}`);
  return cookie;
};

/** Multipart body with one file part (and optional extra parts). */
function multipart(parts) {
  const out = [];
  for (const p of parts) {
    out.push(Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="${p.name ?? 'file'}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}\r\n${p.type ? `Content-Type: ${p.type}\r\n` : ''}\r\n`));
    out.push(Buffer.isBuffer(p.body) ? p.body : Buffer.from(p.body ?? ''));
    out.push(Buffer.from('\r\n'));
  }
  out.push(Buffer.from(`--${B}--\r\n`));
  return Buffer.concat(out);
}
const upload = (cookie, parts, path = '/api/files') => {
  const body = multipart(Array.isArray(parts) ? parts : [parts]);
  return request(path, { method: 'POST', cookie, headers: { 'Content-Type': `multipart/form-data; boundary=${B}`, 'Content-Length': body.length }, body });
};
const put = async (cookie, name, content, type = 'text/plain') => {
  const r = await upload(cookie, { filename: name, type, body: content });
  assert.equal(r.status, 201, r.text);
  return json(r).file;
};
const setting = (value) => db.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('files.max_size', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [value, Date.now()]);
const stored = () => readdirSync(filesDir);
const rows = () => db.sqlite.all('SELECT id FROM files');
const uid = async (name) => (await db.sqlite.get('SELECT id FROM users WHERE login = ?', [name])).id;

// --- tests ---------------------------------------------------------------------------------------------------
test('upload and download: bytes, headers, generated id on disk, no temporary files', async () => {
  const alice = await login('alice');
  const content = randomBytes(3 * 1024 * 1024 + 123); // several chunks
  const file = await put(alice, 'big.bin', content, 'application/octet-stream');
  assert.match(file.id, /^[0-9a-f]{32}$/);
  assert.equal(file.name, 'big.bin');
  assert.equal(file.size, content.length);
  assert.ok(stored().includes(file.id));
  assert.equal(stored().filter((n) => n.startsWith('.tmp-')).length, 0);
  assert.equal(createHash('sha256').update(readFileSync(join(filesDir, file.id))).digest('hex'), createHash('sha256').update(content).digest('hex'));

  const r = await request(`/files/${file.id}`, { cookie: alice });
  assert.equal(r.status, 200);
  assert.ok(r.raw.equals(content));
  assert.equal(r.headers['content-type'], 'application/octet-stream');
  assert.equal(r.headers['content-length'], String(content.length));
  assert.match(r.headers['content-disposition'], /^attachment; filename="big\.bin"/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(r.headers['content-security-policy'], /sandbox/);
  assert.match(r.headers['cache-control'], /no-store/);

  const head = await request(`/files/${file.id}`, { method: 'HEAD', cookie: alice });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(content.length));
  assert.equal(head.raw.length, 0);
});

test('a dangerous content type is served as an attachment, never rendered', async () => {
  const alice = await login('alice');
  const file = await put(alice, 'page.html', '<script>alert(1)</script>', 'text/html');
  const r = await request(`/files/${file.id}`, { cookie: alice });
  assert.equal(r.headers['content-type'], 'text/html');
  assert.match(r.headers['content-disposition'], /^attachment/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(r.headers['content-security-policy'], /default-src 'none'; sandbox/);
});

test('contentDisposition: ASCII fallback and an encoded real name', () => {
  assert.equal(contentDisposition('a.txt'), `attachment; filename="a.txt"; filename*=UTF-8''a.txt`);
  const d = contentDisposition('файл "x";%.txt');
  assert.ok(!/[^\x20-\x7e]/.test(d), 'the header is plain ASCII');
  const m = /^attachment; filename="([^"]*)"; filename\*=UTF-8''(.*)$/.exec(d);
  assert.ok(m, 'a quote in the name cannot end the fallback early');
  assert.ok(!/[";\\%]/.test(m[1]));
  assert.equal(decodeURIComponent(m[2]), 'файл "x";%.txt');
});

test('guests are refused; ids that are not 32 hex digits are 404', async () => {
  assert.equal((await jsonCall('/api/files')).status, 401);
  assert.equal((await upload(undefined, { filename: 'a', body: 'x' })).status, 401);
  const page = await request('/files');
  assert.equal(page.status, 302);
  assert.equal(page.headers.location, '/login?next=%2Ffiles');
  const alice = await login('alice');
  for (const id of ['..%2f..%2fdata%2fdb.sqlite', '12345', 'G'.repeat(32), '%00', 'a'.repeat(31), 'A'.repeat(32)]) {
    assert.equal((await request(`/files/${id}`, { cookie: alice })).status, 404, id);
  }
  assert.equal((await jsonCall(`/api/files/${'0'.repeat(32)}`, { cookie: alice })).status, 404);
});

test('privacy: another user sees neither the file nor its metadata; the owner list is private', async () => {
  const alice = await login('alice');
  const bob = await login('bob');
  const file = await put(alice, 'secret.txt', 'for alice only');
  assert.equal((await request(`/files/${file.id}`, { cookie: bob })).status, 404);
  assert.equal((await jsonCall(`/api/files/${file.id}`, { cookie: bob })).status, 404);
  assert.equal((await jsonCall(`/api/files/${file.id}`, { method: 'DELETE', cookie: bob })).status, 404);
  assert.equal((await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: bob, data: { login: 'bob' } })).status, 404);
  const list = json(await jsonCall('/api/files', { cookie: bob }));
  assert.ok(!list.files.some((f) => f.id === file.id));
  assert.ok(json(await jsonCall('/api/files', { cookie: alice })).files.some((f) => f.id === file.id));
  assert.ok(stored().includes(file.id));
});

test('sharing: the recipient can download but cannot delete or reshare; unsharing closes access', async () => {
  const alice = await login('alice');
  const bob = await login('bob');
  const carol = await login('carol');
  const file = await put(alice, 'shared.txt', 'hello bob');

  assert.equal((await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: alice, data: { login: 'nobody' } })).status, 404);
  assert.equal((await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: alice, data: { login: 'alice' } })).status, 400);
  assert.equal((await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: alice, data: {} })).status, 404);
  const ok = await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: alice, data: { login: 'BOB' } }); // the login is case-insensitive
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: alice, data: { login: 'bob' } })).status, 200, 'repeating is harmless');

  const got = await request(`/files/${file.id}`, { cookie: bob });
  assert.equal(got.status, 200);
  assert.equal(got.text, 'hello bob');
  assert.ok(json(await jsonCall('/api/files', { cookie: bob })).files.some((f) => f.id === file.id), 'visible in the list');
  const meta = json(await jsonCall(`/api/files/${file.id}`, { cookie: bob }));
  assert.equal(meta.shares, undefined, 'a recipient does not see who else has access');

  assert.equal((await jsonCall(`/api/files/${file.id}`, { method: 'DELETE', cookie: bob })).status, 403);
  assert.equal((await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: bob, data: { login: 'carol' } })).status, 403);
  assert.equal((await request(`/files/${file.id}`, { cookie: carol })).status, 404);

  const ownerMeta = json(await jsonCall(`/api/files/${file.id}`, { cookie: alice }));
  assert.deepEqual(ownerMeta.shares.map((s) => s.login), ['bob']);
  assert.equal((await jsonCall(`/api/files/${file.id}/shares/${await uid('bob')}`, { method: 'DELETE', cookie: alice })).status, 200);
  assert.equal((await request(`/files/${file.id}`, { cookie: bob })).status, 404);
});

test('an admin can see, download, share and delete any file', async () => {
  const admin = await login('admin');
  const alice = await login('alice');
  const file = await put(alice, 'for-admin.txt', 'x');
  assert.equal((await request(`/files/${file.id}`, { cookie: admin })).status, 200);
  assert.equal(json(await jsonCall(`/api/files/${file.id}`, { cookie: admin })).shares.length, 0);
  assert.ok(!json(await jsonCall('/api/files', { cookie: admin })).files.some((f) => f.id === file.id), 'the default list is the admin\'s own');
  assert.ok(json(await jsonCall('/api/files?all=1', { cookie: admin })).files.some((f) => f.id === file.id));
  assert.ok(!json(await jsonCall('/api/files?all=1', { cookie: alice })).files.some((f) => f.owner.login === 'bob'), 'all=1 means nothing for a regular user');
  assert.equal((await jsonCall(`/api/files/${file.id}`, { method: 'DELETE', cookie: admin })).status, 200);
  assert.ok(!stored().includes(file.id));
});

test('delete removes the row, the shares and the bytes', async () => {
  const alice = await login('alice');
  const file = await put(alice, 'gone.txt', 'bye');
  await jsonCall(`/api/files/${file.id}/shares`, { method: 'PUT', cookie: alice, data: { login: 'bob' } });
  assert.equal((await jsonCall(`/api/files/${file.id}`, { method: 'DELETE', cookie: alice })).status, 200);
  assert.ok(!stored().includes(file.id));
  assert.equal((await db.sqlite.get('SELECT COUNT(*) AS n FROM file_shares WHERE file_id = ?', [file.id])).n, 0);
  assert.equal((await db.sqlite.get('SELECT COUNT(*) AS n FROM files WHERE id = ?', [file.id])).n, 0);
  assert.equal((await request(`/files/${file.id}`, { cookie: alice })).status, 404);
  const log = await db.sqlite.all("SELECT action FROM audit_log WHERE target = ? ORDER BY id", [file.id]);
  assert.deepEqual(log.map((l) => l.action), ['files.upload', 'files.share', 'files.delete']);
});

test('the size limit: refused by Content-Length and by counting, nothing is left behind', async () => {
  const alice = await login('alice');
  await setting('1000');
  try {
    const before = { files: stored().length, rows: (await rows()).length };
    // Declared size far over the limit: refused before reading.
    const body = multipart([{ filename: 'huge.bin', body: Buffer.alloc(5 * 1024 * 1024, 1) }]);
    const declared = await request('/api/files', { method: 'POST', cookie: alice, headers: { 'Content-Type': `multipart/form-data; boundary=${B}`, 'Content-Length': body.length }, body: body.subarray(0, 10) }).catch((e) => e);
    assert.ok(declared.status === 413 || declared.code === 'ECONNRESET' || declared.code === 'EPIPE', String(declared.status ?? declared.code));
    // Slightly over the limit: counted while streaming.
    const r = await upload(alice, { filename: 'over.bin', body: Buffer.alloc(1500, 2) });
    assert.equal(r.status, 413);
    assert.equal(json(r).error.code, 'too_large');
    assert.equal(stored().length, before.files, 'no leftover file');
    assert.equal((await rows()).length, before.rows, 'no row');
    // At the limit is fine.
    assert.equal((await upload(alice, { filename: 'edge.bin', body: Buffer.alloc(1000, 3) })).status, 201);
  } finally {
    await setting('52428800');
  }
});

test('request problems: no file, two files, wrong type, bad multipart', async () => {
  const alice = await login('alice');
  const count = stored().length;
  const none = await upload(alice, { name: 'x', body: 'just a field' });
  assert.equal(none.status, 400);
  assert.equal(json(none).error.code, 'no_file');
  const two = await upload(alice, [{ filename: 'a', body: '1' }, { filename: 'b', body: '2' }]);
  assert.equal(two.status, 400);
  assert.equal(json(two).error.code, 'too_many_files');
  const text = await request('/api/files', { method: 'POST', cookie: alice, headers: { 'Content-Type': 'text/plain' }, body: 'hello' });
  assert.equal(text.status, 415);
  const bad = await request('/api/files', { method: 'POST', cookie: alice, headers: { 'Content-Type': `multipart/form-data; boundary=${B}` }, body: `--${B}\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\nnever finished` });
  assert.equal(bad.status, 400);
  const gz = await request('/api/files', { method: 'POST', cookie: alice, headers: { 'Content-Type': `multipart/form-data; boundary=${B}`, 'Content-Encoding': 'gzip' }, body: multipart([{ filename: 'a', body: '1' }]) });
  assert.equal(gz.status, 415);
  assert.equal(stored().length, count, 'nothing stored');
});

test('CSRF applies: a cross-site upload is rejected', async () => {
  const alice = await login('alice');
  const body = multipart([{ filename: 'a', body: '1' }]);
  const r = await request('/api/files', { method: 'POST', cookie: alice, headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': `multipart/form-data; boundary=${B}`, 'Content-Length': body.length }, body });
  assert.equal(r.status, 403);
});

test('a client that disconnects mid-upload leaves no file behind', async () => {
  const alice = await login('alice');
  const count = stored().length;
  const rowCount = (await rows()).length;
  await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const head = Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\n\r\n`);
      const total = 1_000_000;
      socket.write([
        'POST /api/files HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Sec-Fetch-Site: same-origin', `Cookie: ${alice}`,
        `Content-Type: multipart/form-data; boundary=${B}`, `Content-Length: ${total}`, '', '',
      ].join('\r\n'));
      socket.write(head);
      socket.write(Buffer.alloc(100_000, 5), () => setTimeout(() => { socket.destroy(); resolve(); }, 50));
    });
    socket.on('error', reject);
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(stored().length, count);
  assert.equal((await rows()).length, rowCount);
});

test('the web page: upload form, list with escaping, messages, share and delete forms', async () => {
  const alice = await login('alice');
  const bob = await login('bob');
  const evil = '<img src=x onerror=alert(1)>.txt';
  const r = await upload(alice, { filename: evil, body: 'ui' }, '/files');
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/files');

  const page = await follow(r, alice);
  assert.equal(page.status, 200);
  toast(page, 'ok', 'File uploaded');
  assert.ok(page.text.includes('&lt;img src=x onerror=alert(1)&gt;.txt'), 'the name is escaped');
  assert.ok(!page.text.includes('<img src=x'));
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.text, /enctype="multipart\/form-data"/);
  const id = (await db.sqlite.get("SELECT id FROM files WHERE name LIKE '%onerror%' ORDER BY created_at DESC")).id;
  assert.match(page.text, new RegExp(`/files/${id}/delete`));

  for (const old of ['/files?msg=uploaded', '/files?msg=bogus']) {
    assert.doesNotMatch((await request(old, { cookie: alice })).text, /class="toast/, 'an old ?msg= URL shows nothing');
  }

  const form = (path, cookie, fields) => request(path, { method: 'POST', cookie, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const expectFlash = async (r, cookie, type, text) => { assert.equal(r.headers.location, '/files'); toast(await follow(r, cookie), type, text); };
  await expectFlash(await form(`/files/${id}/share`, alice, { login: 'bob' }), alice, 'ok', 'Access granted');
  await expectFlash(await form(`/files/${id}/share`, alice, { login: 'ghost' }), alice, 'error', 'No user with this login');
  const bobPage = await request('/files', { cookie: bob });
  assert.ok(bobPage.text.includes('&lt;img src=x'), 'the recipient sees the file');
  assert.ok(!bobPage.text.includes(`/files/${id}/delete`), 'but gets no delete button');
  await expectFlash(await form(`/files/${id}/delete`, bob, {}), bob, 'error', 'You cannot do this');
  await expectFlash(await form(`/files/${id}/unshare`, alice, { user_id: String(await uid('bob')) }), alice, 'ok', 'Access removed');
  await expectFlash(await form(`/files/${id}/delete`, alice, {}), alice, 'ok', 'File deleted');
  assert.ok(!stored().includes(id));

  const empty = await upload(alice, { filename: '', type: 'application/octet-stream', body: '' }, '/files');
  assert.equal(empty.headers.location, '/files');
  toast(await follow(empty, alice), 'error', 'Choose a file first');
});

test('the page is localized', async () => {
  const alice = await login('alice');
  const r = await request('/files', { cookie: alice, headers: { Cookie: `${alice}; lang=ru` } });
  assert.equal(r.status, 200);
  assert.match(r.text, /Загрузить/);
});

test('a missing data file gives 404 and the list still works', async () => {
  const alice = await login('alice');
  const file = await put(alice, 'vanish.txt', 'x');
  rmSync(join(filesDir, file.id));
  assert.equal((await request(`/files/${file.id}`, { cookie: alice })).status, 404);
  assert.equal((await jsonCall('/api/files', { cookie: alice })).status, 200);
  assert.equal((await jsonCall(`/api/files/${file.id}`, { method: 'DELETE', cookie: alice })).status, 200, 'the row can still be removed');
  assert.ok(!existsSync(join(filesDir, file.id)));
});

test('stale temporary files are removed at start-up, fresh ones are kept', async () => {
  const { createStore } = await import('../lib/store.js');
  const { writeFileSync, utimesSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'nbs-store-'));
  try {
    writeFileSync(join(dir, '.tmp-old'), 'x');
    utimesSync(join(dir, '.tmp-old'), new Date(Date.now() - 2 * 3_600_000), new Date(Date.now() - 2 * 3_600_000));
    writeFileSync(join(dir, '.tmp-new'), 'x');
    writeFileSync(join(dir, 'a'.repeat(32)), 'x');
    await createStore(dir).init();
    assert.deepEqual(readdirSync(dir).sort(), ['.tmp-new', 'a'.repeat(32)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the listing is paged and newest first', async () => {
  const carol = await login('carol');
  for (let i = 0; i < 3; i++) await put(carol, `n${i}.txt`, String(i));
  const list = json(await jsonCall('/api/files', { cookie: carol }));
  assert.deepEqual(list.files.map((f) => f.name), ['n2.txt', 'n1.txt', 'n0.txt']);
  assert.equal(list.page, 1);
  assert.equal(list.hasNext, false);
  assert.equal(list.files[0].owner.login, 'carol');
});

const quotaSetting = (value) => db.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('files.user_quota', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [value, Date.now()]);

test('the per-user quota: refused when full or when the declared size would not fit; other users are unaffected', async () => {
  const dave = await login('carol');
  const used = (await db.sqlite.get('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE owner_id = ?', [await uid('carol')])).n;
  await quotaSetting(String(used + 100));
  try {
    assert.equal((await upload(dave, { filename: 'fits.bin', body: Buffer.alloc(80) })).status, 201);
    const r = await upload(dave, { filename: 'nope.bin', body: Buffer.alloc(80) });
    assert.equal(r.status, 413);
    assert.equal(json(r).error.code, 'quota');
    assert.equal((await upload(await login('bob'), { filename: 'bobs.bin', body: Buffer.alloc(80) })).status, 201);
    await quotaSetting('0'); // unlimited
    assert.equal((await upload(dave, { filename: 'again.bin', body: Buffer.alloc(80) })).status, 201);
  } finally {
    await db.sqlite.run("DELETE FROM settings WHERE key = 'files.user_quota'");
  }
});

test('a large refused upload still delivers the status to the client (no connection reset)', async () => {
  const alice = await login('alice');
  await setting('1000');
  try {
    const big = multipart([{ filename: 'big.bin', body: Buffer.alloc(6 * 1024 * 1024, 1) }]);
    const api = await request('/api/files', { method: 'POST', cookie: alice, headers: { 'Content-Type': 'multipart/form-data; boundary=' + B, 'Content-Length': big.length }, body: big });
    assert.equal(api.status, 413);
    const ui = await request('/files', { method: 'POST', cookie: alice, headers: { 'Content-Type': 'multipart/form-data; boundary=' + B, 'Content-Length': big.length }, body: big });
    assert.equal(ui.headers.location, '/files');
    toast(await follow(ui, alice), 'error', 'too large');
  } finally {
    await setting('52428800');
  }
});

test('a blocked user is locked out; a deleted owner leaves a file only an admin can reach', async () => {
  const admin = await login('admin');
  const bob = await login('bob');
  const file = await put(bob, 'orphan.txt', 'x');
  await db.sqlite.run('UPDATE users SET blocked = 1 WHERE login = ?', ['bob']);
  assert.equal((await request(`/files/${file.id}`, { cookie: bob })).status, 302, 'a blocked user is sent to the login page');
  assert.equal((await jsonCall('/api/files', { cookie: bob })).status, 401);
  await db.sqlite.run('DELETE FROM users WHERE login = ?', ['bob']);
  assert.equal((await request(`/files/${file.id}`, { cookie: admin })).status, 200);
  assert.equal(json(await jsonCall(`/api/files/${file.id}`, { cookie: admin })).file.owner.login, null);
  assert.equal((await jsonCall(`/api/files/${file.id}`, { method: 'DELETE', cookie: admin })).status, 200);
});

test('unsharing someone who had no access writes no audit entry', async () => {
  const alice = await login('alice');
  const file = await put(alice, 'noaudit.txt', 'x');
  const before = (await db.sqlite.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'files.unshare'")).n;
  assert.equal((await jsonCall(`/api/files/${file.id}/shares/${await uid('carol')}`, { method: 'DELETE', cookie: alice })).status, 200);
  assert.equal((await db.sqlite.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'files.unshare'")).n, before);
});

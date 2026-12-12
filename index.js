// The files module: upload (one file per request), download, list, delete, sharing with chosen users.
// Bytes live in data/files/<generated id>; the original name is metadata only. Access: the owner and admins
// manage a file (delete, share); users it is shared with can only download it. Everything else looks like 404.
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from '../../core/errors.js';
import { boundaryOf, parseMultipart, MultipartError } from './lib/multipart.js';
import { createStore, isId, newId } from './lib/store.js';
import { maxSize, userQuota, usedBytes, insertFile, getFile, listFiles, sharesOf, deleteFile, findUser, addShare, removeShare, HARD_MAX_SIZE } from './lib/model.js';

const PAGE = 50;
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000; // the core default (30 s) would cut off a large upload on a slow link
const MAX_PARALLEL_UPLOADS = 3; // per user
const BODY_OVERHEAD = 2 * 1024 * 1024;
const DRAIN_LIMIT = 32 * 1024 * 1024; // how much of a refused upload we read and discard so the client can see the answer
const DRAIN_MS = 15_000; // multipart framing and form fields on top of the file itself

// Refusals: code -> HTTP status. The codes are also the ?msg= values of the web page (files.msg.<code> in the dictionaries).
const STATUS = {
  not_found: 404, forbidden: 403, no_file: 400, too_large: 413, bad_request: 400, too_many_files: 400,
  user_not_found: 404, self_share: 400, too_many_shares: 400, not_multipart: 415, quota: 413, busy: 429,
};
const TEXT = {
  not_found: 'File not found', forbidden: 'Forbidden', no_file: 'No file in the request', too_large: 'The file is too large',
  bad_request: 'Invalid request', too_many_files: 'Only one file per request is allowed', user_not_found: 'User not found',
  self_share: 'The owner already has access', too_many_shares: 'Too many users', not_multipart: 'multipart/form-data is required',
  quota: 'The storage quota is exceeded', busy: 'Too many uploads in progress',
};
const OK_CODES = ['uploaded', 'deleted', 'shared', 'unshared'];
const MESSAGES = new Set([...Object.keys(STATUS), ...OK_CODES]);

class Refusal extends Error {
  constructor(code) { super(TEXT[code]); this.code = code; this.status = STATUS[code]; }
}
const toHttp = (err) => (err instanceof Refusal ? new HttpError(err.status, err.message, { code: err.code }) : err);

const pageNumber = (q) => { const n = Number(q); return Number.isSafeInteger(n) && n >= 1 && n <= 100000 ? n : 1; };
const fmtDate = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);

/** Content-Disposition: attachment with an ASCII fallback and the real name in filename* (RFC 6266 / 5987). */
export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Reads and discards the rest of a refused request body (up to a cap and a time limit). Without this a client that is
 * still sending gets a connection reset instead of our answer when the server closes the socket.
 */
async function drain(req) {
  if (req.readableEnded || req.destroyed) return;
  let seen = 0;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, DRAIN_MS); });
  const read = (async () => {
    try {
      for await (const chunk of req) if ((seen += chunk.length) > DRAIN_LIMIT) return;
    } catch { /* the client went away: nothing to drain */ }
  })();
  await Promise.race([read, timeout]);
  clearTimeout(timer);
}

export default async function register(app) {
  const { db, router, log } = app;
  const sqlite = db.sqlite;
  const store = createStore(join(app.config.dirs.data, 'files'));
  await store.init();
  // Uploads can take longer than the global request timeout. This also relaxes the timeout for every other
  // route (Node has no per-request setting); the header timeout, which stops slowloris, is unchanged.
  const server = app.server;
  if (server && server.requestTimeout < UPLOAD_TIMEOUT_MS) server.requestTimeout = UPLOAD_TIMEOUT_MS;

  const uploading = new Map(); // userId -> uploads in progress

  // --- operations (throw Refusal) ----------------------------------------------------------------------------

  /** Receives one uploaded file from the request stream and records it. Limits parallel uploads per user. */
  async function receiveUpload(req, user) {
    const n = uploading.get(user.id) ?? 0;
    if (n >= MAX_PARALLEL_UPLOADS) { await drain(req); throw new Refusal('busy'); }
    uploading.set(user.id, n + 1);
    try {
      return await receiveOne(req, user);
    } catch (err) {
      if (err instanceof Refusal) await drain(req);
      throw err;
    } finally {
      const left = (uploading.get(user.id) ?? 1) - 1;
      if (left > 0) uploading.set(user.id, left); else uploading.delete(user.id);
    }
  }

  async function receiveOne(req, user) {
    const boundary = boundaryOf(req.headers['content-type']);
    const encoding = String(req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    if (!boundary || encoding !== 'identity') throw new Refusal('not_multipart');
    const limit = await maxSize(sqlite);
    const length = req.headers['content-length'];
    if (length !== undefined && !/^\d{1,15}$/.test(length)) throw new Refusal('bad_request');
    if (length !== undefined && Number(length) > limit + BODY_OVERHEAD) throw new Refusal('too_large');

    const quota = await userQuota(sqlite);
    const used = quota > 0 ? await usedBytes(sqlite, user.id) : 0;
    if (quota > 0 && (used >= quota || (length !== undefined && used + Number(length) > quota + BODY_OVERHEAD))) throw new Refusal('quota');

    const id = newId();
    let parsed;
    try {
      parsed = await parseMultipart(req, { boundary, maxFileSize: limit, onFile: async () => store.createSink(id) });
    } catch (err) {
      await store.discard(id).catch(() => {});
      if (err instanceof MultipartError) {
        throw new Refusal(err.code === 'too_large' || err.code === 'field_too_large' ? 'too_large' : err.code === 'too_many_files' ? 'too_many_files' : 'bad_request');
      }
      throw err;
    }
    if (!parsed.file) throw new Refusal('no_file');
    if (quota > 0 && (await usedBytes(sqlite, user.id)) + parsed.file.size > quota) { // parallel uploads or a missing Content-Length
      await store.discard(id).catch(() => {});
      throw new Refusal('quota');
    }

    const file = { id, owner_id: user.id, name: parsed.file.filename, size: parsed.file.size, mime: parsed.file.contentType, created_at: Date.now() };
    // The row first, then the final name: a crash in between leaves a row without bytes (answered with 404),
    // never bytes without a row.
    await insertFile(sqlite, file).catch(async (err) => { await store.discard(id).catch(() => {}); throw err; });
    try {
      await store.commit(id);
    } catch (err) {
      await deleteFile(sqlite, id).catch(() => {});
      await store.discard(id).catch(() => {});
      throw err;
    }
    await app.audit({ userId: user.id, action: 'files.upload', target: id, details: { name: file.name, size: file.size }, req });
    return file;
  }

  /** The file and whether the user manages it. Files the user cannot see are reported as not found. */
  async function access(user, id) {
    if (!isId(id)) throw new Refusal('not_found');
    const file = await getFile(sqlite, id, user.id);
    if (!file) throw new Refusal('not_found');
    const manage = file.owner_id === user.id || user.role === 'admin';
    if (!manage && !file.shared) throw new Refusal('not_found');
    return { file, manage };
  }
  async function manageAccess(user, id) {
    const { file, manage } = await access(user, id);
    if (!manage) throw new Refusal('forbidden');
    return file;
  }

  async function removeFile(req) {
    const file = await manageAccess(req.user, req.params.id);
    await deleteFile(sqlite, file.id);
    await store.remove(file.id).catch((err) => log.error(`files: could not delete the data of ${file.id}`, err));
    await app.audit({ userId: req.user.id, action: 'files.delete', target: file.id, details: { name: file.name }, req });
  }

  async function shareFile(req, login) {
    const file = await manageAccess(req.user, req.params.id);
    const name = typeof login === 'string' ? login.trim() : '';
    const target = name && name.length <= 64 ? await findUser(sqlite, name) : undefined;
    if (!target) throw new Refusal('user_not_found');
    if (target.id === file.owner_id) throw new Refusal('self_share');
    const result = await addShare(sqlite, file.id, target.id);
    if (result !== 'ok') throw new Refusal(result);
    await app.audit({ userId: req.user.id, action: 'files.share', target: file.id, details: { login: target.login }, req });
  }

  async function unshareFile(req, userId) {
    const file = await manageAccess(req.user, req.params.id);
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Refusal('bad_request');
    if (!(await removeShare(sqlite, file.id, id))) return;
    await app.audit({ userId: req.user.id, action: 'files.unshare', target: file.id, details: { userId: id }, req });
  }

  const publicFile = (f, ownerLogin) => ({
    id: f.id, name: f.name, size: f.size, type: f.mime, created: new Date(f.created_at).toISOString(),
    owner: { id: f.owner_id, login: ownerLogin ?? null },
  });

  // --- JSON API (/api/files) -------------------------------------------------------------------------------------
  const api = { private: true };
  const guard = (fn) => async (req, res) => { try { await fn(req, res); } catch (err) { throw toHttp(err); } };

  router.post('/api/files', guard(async (req, res) => {
    const file = await receiveUpload(req, req.user);
    res.json({ file: publicFile(file, req.user.login) }, 201);
  }), { ...api, bodyLimit: HARD_MAX_SIZE + BODY_OVERHEAD });

  router.get('/api/files', guard(async (req, res) => {
    const page = pageNumber(req.query.page);
    const rows = await listFiles(sqlite, { userId: req.user.id, all: req.user.role === 'admin' && req.query.all === '1', limit: PAGE + 1, offset: (page - 1) * PAGE });
    res.json({ files: rows.slice(0, PAGE).map((r) => publicFile(r, r.owner_login)), page, hasNext: rows.length > PAGE });
  }), api);

  router.get('/api/files/:id', guard(async (req, res) => {
    const { file, manage } = await access(req.user, req.params.id);
    const owner = await sqlite.get('SELECT login FROM users WHERE id = ?', [file.owner_id]);
    const body = { file: publicFile(file, owner?.login) };
    if (manage) body.shares = (await sharesOf(sqlite, [file.id])).get(file.id);
    res.json(body);
  }), api);

  router.delete('/api/files/:id', guard(async (req, res) => { await removeFile(req); res.json({ ok: true }); }), api);

  router.put('/api/files/:id/shares', guard(async (req, res) => { await shareFile(req, req.body?.login); res.json({ ok: true }); }), api);

  router.delete('/api/files/:id/shares/:userId', guard(async (req, res) => { await unshareFile(req, req.params.userId); res.json({ ok: true }); }), api);

  // --- download and the web page (/files) --------------------------------------------------------------
  const ui = { private: true, lang: false };

  router.get('/files/:id', guard(async (req, res) => {
    const { file } = await access(req.user, req.params.id);
    let opened;
    try {
      opened = await store.open(file.id);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      log.error(`files: the data of ${file.id} is missing on disk`);
      throw new Refusal('not_found');
    }
    res.writeHead(200, {
      'Content-Type': file.mime,
      'Content-Length': opened.size,
      'Content-Disposition': contentDisposition(file.name),
      // The file is untrusted content: it is never rendered by the browser, and if it were it could do nothing.
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    if (req.method === 'HEAD') { opened.stream.destroy(); res.end(); return; }
    try {
      await pipeline(opened.stream, res);
    } catch (err) {
      if (err?.code !== 'ERR_STREAM_PREMATURE_CLOSE') log.warn(`files: sending ${file.id} failed: ${err?.message}`);
    }
  }), ui);

  /** A form action: runs fn, then redirects back to the page with a result code (a refusal gives its own code). */
  const form = (okCode, fn) => async (req, res) => {
    let code = okCode;
    try {
      await fn(req);
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      code = err.code;
      res.setHeader('Connection', 'close'); // an upload may have been refused while the browser is still sending
    }
    res.redirect(`/files?msg=${code}`, 303);
  };

  router.post('/files', form('uploaded', (req) => receiveUpload(req, req.user)), { ...ui, bodyLimit: HARD_MAX_SIZE + BODY_OVERHEAD });
  router.post('/files/:id/delete', form('deleted', removeFile), ui);
  router.post('/files/:id/share', form('shared', (req) => shareFile(req, req.body?.login)), ui);
  router.post('/files/:id/unshare', form('unshared', (req) => unshareFile(req, req.body?.user_id)), ui);

  router.get('/files', async (req, res) => {
    const page = pageNumber(req.query.page);
    const isAdmin = req.user.role === 'admin';
    const all = isAdmin && req.query.all === '1';
    const rows = await listFiles(sqlite, { userId: req.user.id, all, limit: PAGE + 1, offset: (page - 1) * PAGE });
    const shown = rows.slice(0, PAGE);
    const shares = await sharesOf(sqlite, shown.filter((f) => f.owner_id === req.user.id || isAdmin).map((f) => f.id));
    const files = shown.map((f) => {
      const manage = f.owner_id === req.user.id || isAdmin;
      const list = shares.get(f.id) ?? [];
      return { id: f.id, name: f.name, size: fmtSize(f.size), created: fmtDate(f.created_at), owner: f.owner_login ?? '', manage, shares: list.map((s) => ({ ...s, fileId: f.id })) };
    });
    const code = MESSAGES.has(req.query.msg) ? req.query.msg : null;
    return app.render(req, res, 'files/index', {
      title: app.t(req.lang, 'files.title'),
      files, page, prev: page - 1, next: page + 1, hasPrev: page > 1, hasNext: rows.length > PAGE,
      isAdmin, all, maxSize: fmtSize(await maxSize(sqlite)),
      message: code ? app.t(req.lang, `files.msg.${code}`) : '',
      messageOk: code !== null && OK_CODES.includes(code),
      messageBad: code !== null && !OK_CODES.includes(code),
    });
  }, ui);
}

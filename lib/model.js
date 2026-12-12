// Files metadata in SQLite: files and file_shares. All functions take the db.sqlite object.

export const DEFAULT_MAX_SIZE = 50 * 1024 * 1024; // used when the setting files.max_size is absent
export const HARD_MAX_SIZE = 1024 * 1024 * 1024; // the setting cannot raise the limit above this
export const MAX_SHARES = 100;
export const DEFAULT_QUOTA = 1024 * 1024 * 1024; // per user, bytes; the setting files.user_quota overrides it, 0 = unlimited

/** The per-user storage quota in bytes (0 = unlimited). */
export async function userQuota(sqlite) {
  const row = await sqlite.get("SELECT value FROM settings WHERE key = 'files.user_quota'");
  if (row === undefined) return DEFAULT_QUOTA;
  const n = Number(row.value);
  return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_QUOTA;
}

/** Bytes stored by a user. */
export async function usedBytes(sqlite, userId) {
  return (await sqlite.get('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE owner_id = ?', [userId])).n;
}

/** The upload size limit in bytes: the files.max_size setting, bounded, or the default. */
export async function maxSize(sqlite) {
  const row = await sqlite.get("SELECT value FROM settings WHERE key = 'files.max_size'");
  const n = Number(row?.value);
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, HARD_MAX_SIZE) : DEFAULT_MAX_SIZE;
}

export const insertFile = (sqlite, f) => sqlite.run(
  'INSERT INTO files (id, owner_id, name, size, mime, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  [f.id, f.owner_id, f.name, f.size, f.mime, f.created_at],
);

/** The file with a flag: is it shared with this user. Undefined if there is no such file. */
export const getFile = (sqlite, id, userId) => sqlite.get(
  `SELECT f.id, f.owner_id, f.name, f.size, f.mime, f.created_at,
          EXISTS (SELECT 1 FROM file_shares s WHERE s.file_id = f.id AND s.user_id = ?) AS shared
     FROM files f WHERE f.id = ?`,
  [userId, id],
);

/** Files visible to a user (own and shared with them), or all files (all = true, for admins). */
export function listFiles(sqlite, { userId, all, limit, offset }) {
  const where = all ? '' : 'WHERE f.owner_id = ? OR EXISTS (SELECT 1 FROM file_shares s WHERE s.file_id = f.id AND s.user_id = ?)';
  const params = all ? [] : [userId, userId];
  return sqlite.all(
    `SELECT f.id, f.owner_id, f.name, f.size, f.mime, f.created_at, u.login AS owner_login
       FROM files f LEFT JOIN users u ON u.id = f.owner_id
       ${where}
      ORDER BY f.created_at DESC, f.id LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
}

/** Shares of the given files: Map(fileId -> [{ userId, login }]). */
export async function sharesOf(sqlite, ids) {
  const map = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return map;
  const rows = await sqlite.all(
    `SELECT s.file_id, s.user_id, u.login FROM file_shares s JOIN users u ON u.id = s.user_id
      WHERE s.file_id IN (${ids.map(() => '?').join(', ')}) ORDER BY u.login`,
    ids,
  );
  for (const r of rows) map.get(r.file_id).push({ userId: r.user_id, login: r.login });
  return map;
}

export const deleteFile = (sqlite, id) => sqlite.run('DELETE FROM files WHERE id = ?', [id]); // shares go with it (ON DELETE CASCADE)

export const findUser = (sqlite, login) => sqlite.get('SELECT id, login FROM users WHERE login = ?', [login]);

/** Grants read access. Returns 'ok', 'too_many_shares' (the check and the insert are one transaction). */
export const addShare = (sqlite, fileId, userId) => sqlite.tx(async (tx) => {
  const have = await tx.get('SELECT 1 AS yes FROM file_shares WHERE file_id = ? AND user_id = ?', [fileId, userId]);
  if (have) return 'ok';
  const { n } = await tx.get('SELECT COUNT(*) AS n FROM file_shares WHERE file_id = ?', [fileId]);
  if (n >= MAX_SHARES) return 'too_many_shares';
  await tx.run('INSERT INTO file_shares (file_id, user_id, created_at) VALUES (?, ?, ?)', [fileId, userId, Date.now()]);
  return 'ok';
});

/** Withdraws access; returns true if there was something to withdraw. */
export const removeShare = async (sqlite, fileId, userId) => (await sqlite.run('DELETE FROM file_shares WHERE file_id = ? AND user_id = ?', [fileId, userId])).changes > 0;

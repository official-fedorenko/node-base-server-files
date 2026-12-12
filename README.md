# files

Upload, download, list, delete and share files. A module for node-base-server (requires the `auth` module, SQLite).

- One file per upload request, streamed to disk (`data/files/<generated id>`); the original name is metadata only.
- The owner and admins manage a file (delete, share). Users a file is shared with can only download it. Everything else looks like 404.
- Files are always sent as attachments with `Content-Security-Policy: sandbox`; they are never rendered by the browser.

## Pages and API

| Route | What |
|---|---|
| `GET /files` | web page: upload, list, share, delete (admins: `?all=1` lists everyone's files) |
| `GET /files/:id` | download (`HEAD` works too) |
| `POST /api/files` | upload, `multipart/form-data`, field `file`; answers 201 with the file metadata |
| `GET /api/files` | list: own files and files shared with the user (`?page=`, admins `?all=1`) |
| `GET /api/files/:id` | metadata; `shares` only for the owner and admins |
| `DELETE /api/files/:id` | delete |
| `PUT /api/files/:id/shares` | share with a user, body `{"login": "..."}` |
| `DELETE /api/files/:id/shares/:userId` | stop sharing |

API requests need the session cookie and a same-origin `Origin` (the core CSRF rule); tokens for other clients are a separate future module.

## Settings (table `settings`)

| Key | Default | Meaning |
|---|---|---|
| `files.max_size` | 52428800 (50 MB) | maximum size of one file, bytes (hard ceiling 1 GiB) |
| `files.user_quota` | 1073741824 (1 GiB) | storage per user, bytes; `0` = unlimited |

Up to 3 uploads per user can run at the same time.

## Things to know

- **Request timeout.** The core cuts a request that takes longer than 30 s. The module raises `requestTimeout` of the whole server to 10 minutes so large uploads can finish. This also lets slow request bodies on other routes hold a connection for longer (the header timeout is unchanged). A per-route timeout in the core would be the proper fix. Until then run behind a reverse proxy that limits slow clients.
- **Deleted users.** Deleting a user does not delete their files; an admin can still see and remove them (`?all=1`).
- **Backups.** `node setup.js backup` copies only the SQLite database; copy `data/files/` separately.
- **Crash leftovers.** Uploads are written to `.tmp-<id>` and removed on failure; stale ones are deleted at start-up. A row without bytes (crash between steps, or a manually removed file) answers 404 and can be deleted.
- No Range requests, no resumable uploads, no virus scanning in this version.

## Tests

From the template root: `node --disable-warning=ExperimentalWarning --test modules/files/test/` (the tests use the template's core).

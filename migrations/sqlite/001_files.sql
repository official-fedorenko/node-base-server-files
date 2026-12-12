-- Files metadata. The bytes live in data/files/<id>; the original name is only a label.
-- owner_id has no foreign key to users: deleting a user leaves the files (an admin can still see and remove them).
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_files_owner ON files (owner_id, created_at);
CREATE INDEX idx_files_created ON files (created_at);

-- Read access granted by the owner (or an admin) to a chosen user.
CREATE TABLE file_shares (
  file_id TEXT NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, user_id)
);
CREATE INDEX idx_file_shares_user ON file_shares (user_id);

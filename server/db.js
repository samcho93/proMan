// SQLite 저장소 (Node 22.13+ 내장 node:sqlite 사용 → 별도 네이티브 모듈 설치 불필요)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.resolve(process.env.PROMAN_DATA || path.join(ROOT, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'proman.db'));

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS projects (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  cohort_year      INTEGER NOT NULL,
  cohort_term      INTEGER NOT NULL,
  name             TEXT NOT NULL,
  url              TEXT NOT NULL,
  url_type         TEXT NOT NULL,
  owner            TEXT,
  repo             TEXT,
  pages_url        TEXT,
  field            TEXT NOT NULL,
  summary          TEXT NOT NULL,
  pw_hash          TEXT NOT NULL,
  title            TEXT,
  repo_desc        TEXT,
  language         TEXT,
  topics           TEXT,
  stars            INTEGER DEFAULT 0,
  readme           TEXT,
  readme_path      TEXT,
  readme_branch    TEXT,
  tree_text        TEXT,
  page_text        TEXT,
  fetch_error      TEXT,
  fetched_at       TEXT,
  ai_oneliner      TEXT,
  analysis         TEXT,
  analysis_status  TEXT NOT NULL DEFAULT 'none',
  analysis_error   TEXT,
  analyzed_at      TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`);

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

export function getSetting(key, def = null) {
  const row = getStmt.get(key);
  return row ? row.value : def;
}
export function setSetting(key, value) {
  setStmt.run(key, value == null ? null : String(value));
}

export function now() {
  return new Date().toISOString();
}

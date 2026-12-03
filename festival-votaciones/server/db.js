'use strict';
// Base de datos SQLite. Todo el voto se guarda aquí, con integridad referencial
// y restricciones UNIQUE que impiden evaluaciones duplicadas (RF-29).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const SCHEMA_VERSION = 5;

const SCHEMA_V1 = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','jurado')),
  password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  min_age INTEGER,
  max_age INTEGER,
  level TEXT NOT NULL DEFAULT 'todos' CHECK (level IN ('todos','amateur','profesional')),
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE jury_categories (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, category_id)
);

-- Solo datos artísticos: la app de votación NO guarda información médica (RNF-02).
CREATE TABLE participants (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  artistic_name TEXT,
  song TEXT NOT NULL,
  artist TEXT,
  category_id INTEGER REFERENCES categories(id),
  status TEXT NOT NULL DEFAULT 'aprobado' CHECK (status IN ('pendiente','en_correccion','aprobado','rechazado')),
  turn INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE criteria (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  max_points REAL NOT NULL CHECK (max_points > 0),
  position INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE rounds (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  status TEXT NOT NULL DEFAULT 'preparada' CHECK (status IN ('preparada','abierta','cerrada')),
  opened_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE evaluations (
  id INTEGER PRIMARY KEY,
  round_id INTEGER NOT NULL REFERENCES rounds(id),
  juror_id INTEGER NOT NULL REFERENCES users(id),
  participant_id INTEGER NOT NULL REFERENCES participants(id),
  total REAL NOT NULL,
  total_max REAL NOT NULL,
  comments TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (round_id, juror_id, participant_id)
);

CREATE TABLE evaluation_scores (
  evaluation_id INTEGER NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  criterion_id INTEGER NOT NULL REFERENCES criteria(id),
  points REAL NOT NULL CHECK (points >= 0),
  PRIMARY KEY (evaluation_id, criterion_id)
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  user_id INTEGER,
  username TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  detail TEXT
);

CREATE INDEX idx_eval_round ON evaluations(round_id);
CREATE INDEX idx_eval_part ON evaluations(participant_id);
CREATE INDEX idx_part_cat ON participants(category_id);
CREATE INDEX idx_audit_ts ON audit_log(ts);
`;

// ---------- contraseñas (scrypt, con sal aleatoria) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

const DEFAULT_SETTINGS = {
  consolidation: 'promedio',     // 'promedio' | 'suma'   (PENDIENTE de aprobación por la organización)
  tie_break: 'criterios',        // 'ninguno' | 'criterios'(PENDIENTE de aprobación por la organización)
  festival_name: 'Festival Voces de Esperanza'
};

// Rúbrica de EJEMPLO del documento de requerimientos (sección 6): NO está aprobada.
const EXAMPLE_RUBRIC = [
  ['Afinación', 30], ['Técnica vocal', 25], ['Interpretación', 20], ['Ritmo y tiempo', 15], ['Presencia escénica', 10]
];

function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');   // un voto confirmado sobrevive a un corte de luz
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  const v = db.pragma('user_version', { simple: true });
  if (v < 1) {
    db.transaction(() => {
      db.exec(SCHEMA_V1);
      const ins = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
      for (const [k, val] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, val);
      const c = db.prepare('INSERT INTO criteria(name,max_points,position) VALUES (?,?,?)');
      EXAMPLE_RUBRIC.forEach(([n, m], i) => c.run(n, m, i));
      db.pragma('user_version = 1');
    })();
  }
  if (db.pragma('user_version', { simple: true }) < 2) {
    // SQLite no permite cambiar CHECK directamente. Reconstruir conservando IDs.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE categories_v2 (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            min_age INTEGER,
            max_age INTEGER,
            level TEXT NOT NULL DEFAULT 'todos' CHECK (level IN ('todos','amateur','principiante','intermedio','profesional')),
            active INTEGER NOT NULL DEFAULT 1
          );
          INSERT INTO categories_v2 (id,name,min_age,max_age,level,active)
            SELECT id,name,min_age,max_age,level,active FROM categories;
          DROP TABLE categories;
          ALTER TABLE categories_v2 RENAME TO categories;
        `);
        const violations = db.pragma('foreign_key_check');
        if (violations.length) throw new Error('Migración cancelada: referencias inválidas');
        db.pragma('user_version = 2');
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  if (db.pragma('user_version', { simple: true }) < 3) {
    db.transaction(() => {
      db.exec('ALTER TABLE participants ADD COLUMN musical_genre TEXT; ALTER TABLE participants ADD COLUMN modality TEXT;');
      db.pragma('user_version = 3');
    })();
  }
  if (db.pragma('user_version', { simple: true }) < 4) {
    db.transaction(() => {
      db.exec(`ALTER TABLE criteria ADD COLUMN weight REAL;
        ALTER TABLE rounds ADD COLUMN score_scale INTEGER NOT NULL DEFAULT 100;
        CREATE TABLE round_criteria (
          round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
          criterion_id INTEGER NOT NULL REFERENCES criteria(id),
          PRIMARY KEY(round_id,criterion_id)
        );
        INSERT INTO round_criteria SELECT r.id,c.id FROM rounds r CROSS JOIN criteria c WHERE c.active=1;
        UPDATE criteria SET active=0 WHERE active=1;`);
      const ins=db.prepare('INSERT INTO criteria(name,max_points,position,weight) VALUES (?,10,?,?)');
      EXAMPLE_RUBRIC.forEach(([name,weight],i)=>ins.run(name,i,weight));
      db.pragma('user_version = 4');
    })();
  }
  if (db.pragma('user_version', { simple: true }) < 5) {
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE users_v5 (
          id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','jurado','abogado')),
          password_hash TEXT NOT NULL, must_change INTEGER NOT NULL DEFAULT 0,
          active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );
        INSERT INTO users_v5 SELECT id,username,name,role,password_hash,must_change,active,created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_v5 RENAME TO users;`);
        if (db.pragma('foreign_key_check').length) throw new Error('Migración de usuarios: referencias inválidas.');
        db.pragma('user_version = 5');
      })();
    } finally { db.pragma('foreign_keys = ON'); }
  }
}

function getSettings(db) {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key,value FROM settings').all()) out[r.key] = r.value;
  return out;
}

function audit(db, user, action, entity, entityId, detail) {
  db.prepare('INSERT INTO audit_log(user_id,username,action,entity,entity_id,detail) VALUES (?,?,?,?,?,?)')
    .run(user ? user.id : null, user ? user.username : null, action, entity || null,
      entityId == null ? null : String(entityId), detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)));
}

function ensureAdmin(db, password) {
  const exists = db.prepare("SELECT 1 FROM users WHERE role='admin' LIMIT 1").get();
  if (exists) return null;
  let generated = null;
  if (!password) { generated = crypto.randomBytes(6).toString('base64url'); password = generated; }
  db.prepare("INSERT INTO users(username,name,role,password_hash,must_change) VALUES ('admin','Administrador','admin',?,?)")
    .run(hashPassword(password), generated ? 1 : 0);
  audit(db, null, 'crear_admin', 'users', 'admin');
  return generated;
}

// Copia consistente de la base (segura aunque la app esté en uso).
async function backupTo(db, dir, keep = 30) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const dest = path.join(dir, `festival-${stamp}.db`);
  await db.backup(dest);
  const files = fs.readdirSync(dir).filter(f => /^festival-.*\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) {
    try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignorar */ }
  }
  return dest;
}

module.exports = { openDatabase, hashPassword, verifyPassword, getSettings, audit, ensureAdmin, backupTo, DEFAULT_SETTINGS };

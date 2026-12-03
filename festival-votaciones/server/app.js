'use strict';
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const ExcelJS = require('exceljs');
const nodemailer = require('nodemailer');
const { hashPassword, verifyPassword, getSettings, audit, backupTo } = require('./db');
const { consolidate, scoreEvaluation } = require('./scoring');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = m => new HttpError(400, m);
const forbidden = m => new HttpError(403, m || 'No tiene permiso para esta acción.');
const conflict = m => new HttpError(409, m);

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

function createApp({ db, dataDir, port, backupDir }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // ---------- sesiones ----------
  db.exec('CREATE TABLE IF NOT EXISTS recovery_codes (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL)');
  const sessions = new Map(); // token -> {userId, exp}
  const SESSION_MS = 12 * 60 * 60 * 1000;
  const parseCookies = h => Object.fromEntries(String(h || '').split(';').map(s => s.trim().split('=')).filter(a => a[0]).map(([k, ...v]) => [k, v.join('=')]));
  const failures = new Map(); // ip|user -> {n, until}

  app.use('/api', (req, res, next) => {
    // Defensa CSRF: toda petición que modifica datos debe llevar este encabezado propio.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('x-requested-with') !== 'festival') {
      return res.status(403).json({ error: 'Petición no permitida.' });
    }
    const sid = parseCookies(req.headers.cookie).sid;
    const s = sid && sessions.get(sid);
    if (s && s.exp > Date.now()) {
      const u = db.prepare('SELECT id,username,name,role,must_change,active FROM users WHERE id=?').get(s.userId);
      if (u && u.active) { req.user = u; req.sid = sid; s.exp = Date.now() + SESSION_MS; }
      else sessions.delete(sid);
    }
    if (req.user?.must_change && !['/me','/password','/logout','/login','/branding','/ping'].includes(req.path)) return res.status(403).json({error:'Cambie su contraseña temporal primero.'});
    next();
  });
  const needUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Debe iniciar sesión.' });
  const needAdmin = (req, res, next) => !req.user ? res.status(401).json({ error: 'Debe iniciar sesión.' }) : req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Solo el administrador puede hacer esto.' });
  const needJuror = (req, res, next) => !req.user ? res.status(401).json({ error: 'Debe iniciar sesión.' }) : req.user.role === 'jurado' ? next() : res.status(403).json({ error: 'Solo los jurados pueden evaluar.' });

  const api = express.Router();
  app.use('/api', api);

  const revoke = (id, except) => { for (const [key, session] of sessions) if (session.userId === Number(id) && key !== except) sessions.delete(key); };
  const recoveryAttempts = new Map();
  const emailAttempts = new Map();
  db.exec('CREATE TABLE IF NOT EXISTS email_recovery (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)');
  // SMTP credentials are server-only environment variables, never settings or API data.
  const mailConfig = () => {
    const { FESTIVAL_SMTP_USER:user, FESTIVAL_SMTP_PASSWORD:pass, FESTIVAL_RECOVERY_EMAIL:recipient }=process.env;
    return user && pass && recipient ? {user,pass,recipient} : null;
  };
  api.get('/recovery-status', needAdmin, (req,res)=>res.json({configured:!!mailConfig()}));
  api.post('/recover-email/request', async (req,res)=>{
    const config=mailConfig();
    if (!config) throw new HttpError(503,'La recuperación por correo no está configurada en el equipo principal.');
    const key=req.ip, now=Date.now();
    const u=db.prepare("SELECT id FROM users WHERE username=? AND role='admin' AND active=1").get(String(req.body?.username||'').trim());
    const accountKey=u?'admin:'+u.id:null;
    if ((emailAttempts.get(key)||0)>now || (accountKey && (emailAttempts.get(accountKey)||0)>now)) throw new HttpError(429,'Espere un minuto antes de solicitar otro código.');
    emailAttempts.set(key,now+60000);
    if (u) {
      emailAttempts.set(accountKey,now+60000);
      const code=crypto.randomInt(0,100000000).toString().padStart(8,'0');
      db.prepare('INSERT INTO email_recovery(user_id,code_hash,expires,attempts) VALUES (?,?,?,0) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash,expires=excluded.expires,attempts=0').run(u.id,hashPassword(code),now+600000);
      try {
        const transport=nodemailer.createTransport({host:'smtp.gmail.com',port:465,secure:true,auth:{user:config.user,pass:config.pass},connectionTimeout:10000,socketTimeout:15000});
        await transport.sendMail({from:config.user,to:config.recipient,subject:'Festival: código de recuperación',text:'Su código de recuperación es '+code+'. Vence en 10 minutos. Si no lo solicitó, ignore este mensaje.'});
        audit(db,null,'solicitar_recuperacion_correo','users',u.id);
      } catch {
        db.prepare('DELETE FROM email_recovery WHERE user_id=?').run(u.id);
        // Keep the response generic, including delivery failures, to avoid exposing accounts.
        audit(db,null,'fallo_envio_recuperacion','users',u.id);
      }
    }
    res.json({ok:true,message:'Si la cuenta está autorizada, recibirá un código por correo.'});
  });
  api.post('/recover-email/confirm',(req,res)=>{
    const {username,code,next}=req.body||{};
    if(typeof next!=='string'||next.length<8||next.length>256) throw bad('La contraseña debe tener entre 8 y 256 caracteres.');
    const u=db.prepare("SELECT u.id,r.code_hash,r.expires,r.attempts FROM users u JOIN email_recovery r ON r.user_id=u.id WHERE u.username=? AND u.role='admin' AND u.active=1").get(String(username||'').trim());
    if(!u||u.expires<=Date.now()||u.attempts>=5) throw bad('Código inválido o vencido.');
    db.prepare('UPDATE email_recovery SET attempts=attempts+1 WHERE user_id=?').run(u.id);
    if(typeof code!=='string'||!/^\d{8}$/.test(code)||!verifyPassword(code,u.code_hash)) throw bad('Código inválido o vencido.');
    db.transaction(()=>{
      db.prepare('UPDATE users SET password_hash=?,must_change=0 WHERE id=?').run(hashPassword(next),u.id);
      db.prepare('DELETE FROM email_recovery WHERE user_id=?').run(u.id);
      db.prepare('DELETE FROM recovery_codes WHERE user_id=?').run(u.id);
      audit(db,null,'recuperar_por_correo','users',u.id);
    })();
    revoke(u.id);res.json({ok:true});
  });
  const needObserver=(req,res,next)=>!req.user?res.status(401).json({error:'Debe iniciar sesión.'}):['admin','abogado'].includes(req.user.role)?next():res.status(403).json({error:'Acceso restringido.'});
  api.get('/lawyers',needAdmin,(req,res)=>res.json(db.prepare("SELECT id,username,name,active,created_at FROM users WHERE role='abogado' ORDER BY name").all()));
  api.post('/lawyers',needAdmin,(req,res)=>{
    const {username,name,password}=req.body||{};
    if(typeof username!=='string'||! /^[A-Za-z0-9._-]{3,30}$/.test(username)||typeof name!=='string'||!name.trim()||name.length>200||typeof password!=='string'||password.length<8||password.length>256) throw bad('Complete nombre, usuario válido y contraseña temporal de 8 a 256 caracteres.');
    let id;
    try{id=db.prepare("INSERT INTO users(username,name,role,password_hash,must_change) VALUES (?,?,'abogado',?,1)").run(username,name.trim(),hashPassword(password)).lastInsertRowid;}
    catch(e){if(/UNIQUE/.test(e.message))throw conflict('Ese usuario ya existe.');throw e;}
    audit(db,req.user,'crear_abogado','users',id,{username,name});res.json({id});
  });
  api.put('/lawyers/:id',needAdmin,(req,res)=>{
    const {name,active}=req.body||{};
    if(typeof name!=='string'||!name.trim()||name.length>200||typeof active!=='boolean')throw bad('Nombre y estado obligatorios.');
    const result=db.prepare("UPDATE users SET name=?,active=? WHERE id=? AND role='abogado'").run(name.trim(),active?1:0,req.params.id);
    if(!result.changes)throw new HttpError(404,'Abogado no encontrado.');
    if(!active)revoke(req.params.id);
    audit(db,req.user,'editar_abogado','users',req.params.id,{name,active});res.json({ok:true});
  });
  api.post('/lawyers/:id/reset-password',needAdmin,(req,res)=>{
    const {password}=req.body||{};
    if(typeof password!=='string'||password.length<8||password.length>256)throw bad('Contraseña temporal de 8 a 256 caracteres.');
    if(!db.prepare("UPDATE users SET password_hash=?,must_change=1 WHERE id=? AND role='abogado'").run(hashPassword(password),req.params.id).changes)throw new HttpError(404,'Abogado no encontrado.');
    revoke(req.params.id);audit(db,req.user,'restablecer_contrasena','users',req.params.id);res.json({ok:true});
  });
  api.get('/branding', (req, res) => {
    const s = getSettings(db);
    res.json({ festival_name: s.festival_name, event_image: s.event_image || '/voces-esperanza.jpg', event_color: s.event_color || '#6949bb' });
  });
  api.post('/recovery-code', needAdmin, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!verifyPassword(String(req.body?.current || ''), u.password_hash)) throw bad('Contraseña actual incorrecta.');
    const code = crypto.randomBytes(24).toString('base64url');
    db.prepare('INSERT INTO recovery_codes(user_id,code_hash) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash').run(u.id, hashPassword(code));
    audit(db, req.user, 'generar_codigo_recuperacion', 'users', u.id);
    res.json({ code });
  });
  api.post('/recover', (req, res) => {
    const key = req.ip; const now = Date.now();
    let a = recoveryAttempts.get(key);
    if (!a || a.until <= now) { a = { count: 0, until: now + 60000 }; recoveryAttempts.set(key,a); }
    if (++a.count > 5) return res.status(429).json({error:'Demasiados intentos. Espere un minuto.'});
    const {username, code, next} = req.body || {};
    if (typeof next !== 'string' || next.length < 8 || next.length > 256) throw bad('La nueva contraseña debe tener entre 8 y 256 caracteres.');
    const u = db.prepare("SELECT u.id,r.code_hash FROM users u JOIN recovery_codes r ON r.user_id=u.id WHERE u.username=? AND u.role='admin' AND u.active=1").get(String(username || '').trim());
    if (!u || typeof code !== 'string' || code.length > 128 || !verifyPassword(code,u.code_hash)) throw bad('Usuario o código de recuperación incorrectos.');
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash=?,must_change=0 WHERE id=?').run(hashPassword(next),u.id);
      db.prepare('DELETE FROM recovery_codes WHERE user_id=?').run(u.id);
      db.prepare('DELETE FROM email_recovery WHERE user_id=?').run(u.id);
      audit(db,null,'recuperar_contrasena','users',u.id);
    })();
    revoke(u.id); recoveryAttempts.delete(key); res.json({ok:true});
  });
  api.put('/branding', needAdmin, (req,res) => {
    const b = req.body || {};
    const color = String(b.event_color || '');
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw bad('Color inválido.');
    const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    db.transaction(() => {
      if (b.event_image !== undefined) {
        const v = b.event_image;
        if (v !== '') {
          const m = typeof v === 'string' && v.match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/);
          if (!m || v.length > 1400000) throw bad('Imagen PNG o JPG de máximo 1 MB.');
          const bytes = Buffer.from(m[2],'base64');
          if (m[1] === 'png' ? bytes.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' : bytes.subarray(0,3).toString('hex') !== 'ffd8ff') throw bad('Imagen inválida.');
        }
        up.run('event_image',v);
      }
      up.run('event_color',color); audit(db,req.user,'personalizar_evento','settings',null);
    })();
    res.json(getSettings(db));
  });

  api.get('/ping', (req, res) => res.json({ ok: true, app: 'festival-votaciones' }));

  // ---------- autenticación ----------
  api.post('/login', (req, res) => {
    const username = String((req.body || {}).username || '').trim();
    const password = String((req.body || {}).password || '');
    const key = `${req.ip}|${username.toLowerCase()}`;
    const f = failures.get(key);
    if (f && f.until > Date.now()) {
      return res.status(429).json({ error: `Demasiados intentos. Espere ${Math.ceil((f.until - Date.now()) / 1000)} s.` });
    }
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(username);
    if (!u || !u.active || !verifyPassword(password, u.password_hash)) {
      const n = (f ? f.n : 0) + 1;
      failures.set(key, { n, until: n >= 5 ? Date.now() + 60000 : 0 });
      audit(db, null, 'login_fallido', 'users', username);
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }
    failures.delete(key);
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, { userId: u.id, exp: Date.now() + SESSION_MS });
    res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`);
    audit(db, u, 'login', 'users', u.id);
    res.json({ id: u.id, username: u.username, name: u.name, role: u.role, must_change: !!u.must_change });
  });

  api.post('/logout', (req, res) => {
    if (req.sid) sessions.delete(req.sid);
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    res.json({ ok: true });
  });

  api.get('/me', needUser, (req, res) => {
    const { id, username, name, role, must_change } = req.user;
    res.json({ id, username, name, role, must_change: !!must_change, settings: getSettings(db) });
  });

  api.post('/password', needUser, (req, res) => {
    const { current, next } = req.body || {};
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!verifyPassword(String(current || ''), u.password_hash)) throw bad('La contraseña actual no es correcta.');
    if (String(next || '').length < 8) throw bad('La nueva contraseña debe tener al menos 8 caracteres.');
    if (next === current) throw bad('La nueva contraseña debe ser distinta de la actual.');
    db.prepare('UPDATE users SET password_hash=?, must_change=0 WHERE id=?').run(hashPassword(next), u.id);
    db.prepare('DELETE FROM email_recovery WHERE user_id=?').run(u.id);
    revoke(u.id, req.sid);
    audit(db, req.user, 'cambiar_contrasena', 'users', u.id);
    res.json({ ok: true });
  });

  // ---------- datos de referencia (cualquier usuario) ----------
  api.get('/categories', needUser, (req, res) => {
    res.json(db.prepare('SELECT * FROM categories ORDER BY name').all());
  });
  const criteriaForRound = id => db.prepare('SELECT c.id,c.name,c.max_points,c.position,c.weight FROM criteria c JOIN round_criteria rc ON rc.criterion_id=c.id WHERE rc.round_id=? ORDER BY c.position,c.id').all(id);
  api.get('/criteria', needUser, (req, res) => {
    if (req.query.round) return res.json(criteriaForRound(Number(req.query.round)));
    res.json(db.prepare('SELECT id,name,max_points,position,weight FROM criteria WHERE active=1 ORDER BY position,id').all());
  });
  api.get('/rounds', needUser, (req, res) => {
    res.json(db.prepare('SELECT * FROM rounds ORDER BY id').all());
  });

  // ---------- administración: información / panel ----------
  api.get('/admin/info', needAdmin, (req, res) => {
    res.json({ addresses: lanAddresses(), port, dataDir });
  });

  api.get('/admin/dashboard', needObserver, (req, res) => {
    const one = (sql, ...p) => db.prepare(sql).get(...p).n;
    res.json({
      participants: one("SELECT COUNT(*) n FROM participants"),
      approved: one("SELECT COUNT(*) n FROM participants WHERE status='aprobado'"),
      jurors: one("SELECT COUNT(*) n FROM users WHERE role='jurado' AND active=1"),
      categories: one("SELECT COUNT(*) n FROM categories WHERE active=1"),
      evaluations: one("SELECT COUNT(*) n FROM evaluations"),
      rounds: db.prepare('SELECT * FROM rounds ORDER BY id').all()
    });
  });

  // ---------- categorías ----------
  function categoryInput(b) {
    const name = String(b.name || '').trim();
    if (!name) throw bad('El nombre de la categoría es obligatorio.');
    const num = v => (v === '' || v == null ? null : Number(v));
    const min_age = num(b.min_age), max_age = num(b.max_age);
    for (const [l, v] of [['edad mínima', min_age], ['edad máxima', max_age]]) {
      if (v != null && (!Number.isInteger(v) || v < 0 || v > 120)) throw bad(`La ${l} no es válida.`);
    }
    if (min_age != null && max_age != null && min_age > max_age) throw bad('La edad mínima no puede ser mayor que la máxima.');
    const level = b.level || 'todos';
    if (!['todos','amateur','profesional'].includes(level)) throw bad('Seleccione Amateur o Profesional (o Todos para eventos sin distinción).');
    return { name, min_age, max_age, level, active: b.active === false || b.active === 0 ? 0 : 1 };
  }
  api.post('/categories/festival-defaults', needAdmin, (req,res) => {
    const groups = [['Infantil',0,12],['Juvenil',13,17],['Adulto',18,64],['Adulto mayor',65,null]];
    const insert = db.prepare('INSERT INTO categories(name,min_age,max_age,level) VALUES (?,?,?,?) ON CONFLICT(name) DO NOTHING');
    let created=0;
    db.transaction(() => {
      for (const [name,min,max] of groups) for (const [label,level] of [['Amateur','amateur'],['Profesional','profesional']]) created += insert.run(`${name} - ${label}`,min,max,level).changes;
      audit(db,req.user,'crear_categorias_festival','categories',null,{created});
    })();
    res.json({created});
  });
  api.post('/categories', needAdmin, (req, res) => {
    const c = categoryInput(req.body || {});
    try {
      const r = db.prepare('INSERT INTO categories(name,min_age,max_age,level,active) VALUES (@name,@min_age,@max_age,@level,@active)').run(c);
      audit(db, req.user, 'crear', 'categories', r.lastInsertRowid, c);
      res.json({ id: r.lastInsertRowid });
    } catch (e) { if (/UNIQUE/.test(e.message)) throw conflict('Ya existe una categoría con ese nombre.'); throw e; }
  });
  api.put('/categories/:id', needAdmin, (req, res) => {
    const c = categoryInput(req.body || {});
    try {
      const r = db.prepare('UPDATE categories SET name=@name,min_age=@min_age,max_age=@max_age,level=@level,active=@active WHERE id=@id').run({ ...c, id: req.params.id });
      if (!r.changes) throw new HttpError(404, 'Categoría no encontrada.');
      audit(db, req.user, 'editar', 'categories', req.params.id, c);
      res.json({ ok: true });
    } catch (e) { if (/UNIQUE/.test(e.message)) throw conflict('Ya existe una categoría con ese nombre.'); throw e; }
  });
  api.delete('/categories/:id', needAdmin, (req, res) => {
    const n = db.prepare('SELECT COUNT(*) n FROM participants WHERE category_id=?').get(req.params.id).n;
    if (n) throw conflict('La categoría tiene participantes. Desactívela en lugar de eliminarla.');
    db.prepare('DELETE FROM categories WHERE id=?').run(req.params.id);
    audit(db, req.user, 'eliminar', 'categories', req.params.id);
    res.json({ ok: true });
  });

  // ---------- participantes ----------
  const STATUSES = ['pendiente', 'en_correccion', 'aprobado', 'rechazado'];
  function nextCode() {
    const rows = db.prepare("SELECT code FROM participants WHERE code LIKE 'FC-%'").all();
    let max = 0;
    for (const r of rows) { const m = /^FC-(\d+)$/.exec(r.code); if (m) max = Math.max(max, Number(m[1])); }
    return 'FC-' + String(max + 1).padStart(4, '0');
  }
  function participantInput(b) {
    const full_name = String(b.full_name || '').trim();
    const song = String(b.song || '').trim();
    if (!full_name) throw bad('El nombre del participante es obligatorio.');
    const musical_genre = String(b.musical_genre || '').trim() || null;
    if (musical_genre && musical_genre.length > 100) throw bad('Género musical demasiado largo.');
    const modality = String(b.modality || '').trim() || null;
    if (modality && !['capela','instrumento'].includes(modality)) throw bad('Modalidad no válida.');
    const status = b.status || 'aprobado';
    if (!STATUSES.includes(status)) throw bad('Estado no válido.');
    let category_id = b.category_id === '' || b.category_id == null ? null : Number(b.category_id);
    if (category_id != null && !db.prepare('SELECT 1 FROM categories WHERE id=?').get(category_id)) throw bad('La categoría no existe.');
    const turn = b.turn === '' || b.turn == null ? null : Number(b.turn);
    if (turn != null && !Number.isInteger(turn)) throw bad('El turno debe ser un número entero.');
    return {
      code: String(b.code || '').trim() || null, full_name, artistic_name: String(b.artistic_name || '').trim() || null,
      song, musical_genre, modality, artist: String(b.artist || '').trim() || null, category_id, status, turn
    };
  }
  api.get('/participants', needObserver, (req, res) => {
    res.json(db.prepare(`SELECT p.*, c.name AS category_name,
      (SELECT COUNT(*) FROM evaluations e WHERE e.participant_id=p.id) AS evaluations
      FROM participants p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.code`).all());
  });
  api.post('/participants', needAdmin, (req, res) => {
    const p = participantInput(req.body || {});
    p.code = p.code || nextCode();
    try {
      const r = db.prepare(`INSERT INTO participants(code,full_name,artistic_name,song,artist,category_id,status,turn,musical_genre,modality)
        VALUES (@code,@full_name,@artistic_name,@song,@artist,@category_id,@status,@turn,@musical_genre,@modality)`).run(p);
      audit(db, req.user, 'crear', 'participants', r.lastInsertRowid, p);
      res.json({ id: r.lastInsertRowid, code: p.code });
    } catch (e) { if (/UNIQUE/.test(e.message)) throw conflict('Ya existe un participante con ese código.'); throw e; }
  });
  api.put('/participants/:id', needAdmin, (req, res) => {
    const p = participantInput(req.body || {});
    const cur = db.prepare('SELECT * FROM participants WHERE id=?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'Participante no encontrado.');
    p.code = p.code || cur.code;
    if (req.body.artistic_name === undefined) p.artistic_name = cur.artistic_name;
    if (req.body.musical_genre === undefined) p.musical_genre = cur.musical_genre;
    if (req.body.modality === undefined) p.modality = cur.modality;
    try {
      db.prepare(`UPDATE participants SET code=@code,full_name=@full_name,artistic_name=@artistic_name,song=@song,artist=@artist,
        category_id=@category_id,status=@status,turn=@turn,musical_genre=@musical_genre,modality=@modality WHERE id=@id`).run({ ...p, id: cur.id });
    } catch (e) { if (/UNIQUE/.test(e.message)) throw conflict('Ya existe un participante con ese código.'); throw e; }
    audit(db, req.user, 'editar', 'participants', cur.id, { antes: cur, despues: p });
    res.json({ ok: true });
  });
  api.delete('/participants/:id', needAdmin, (req, res) => {
    const n = db.prepare('SELECT COUNT(*) n FROM evaluations WHERE participant_id=?').get(req.params.id).n;
    if (n) throw conflict('El participante ya tiene evaluaciones. No se puede eliminar; cambie su estado a «rechazado» si no debe competir.');
    db.prepare('DELETE FROM participants WHERE id=?').run(req.params.id);
    audit(db, req.user, 'eliminar', 'participants', req.params.id);
    res.json({ ok: true });
  });
  api.post('/participants/import', needAdmin, (req, res) => {
    const rows = Array.isArray((req.body || {}).rows) ? req.body.rows : [];
    if (!rows.length) throw bad('No hay filas para importar.');
    const cats = new Map(db.prepare('SELECT id,name FROM categories').all().map(c => [c.name.toLowerCase(), c.id]));
    const result = { created: 0, updated: 0, errors: [] };
    const tx = db.transaction(() => {
      rows.forEach((r, i) => {
        try {
          const catName = String(r.category || '').trim().toLowerCase();
          if (catName && !cats.has(catName)) throw new Error(`categoría «${r.category}» no existe`);
          const p = participantInput({ ...r, category_id: catName ? cats.get(catName) : null, status: String(r.status || 'aprobado').trim().toLowerCase().replace(/ó/g, 'o').replace(/\s+/g, '_') });
          const ex = p.code ? db.prepare('SELECT id,artistic_name,musical_genre,modality FROM participants WHERE code=?').get(p.code) : null;
          if (ex) {
            for (const field of ['artistic_name','musical_genre','modality']) if (r[field] === undefined) p[field] = ex[field];
            db.prepare(`UPDATE participants SET full_name=@full_name,artistic_name=@artistic_name,song=@song,artist=@artist,category_id=@category_id,status=@status,turn=@turn,musical_genre=@musical_genre,modality=@modality WHERE id=@id`).run({ ...p, id: ex.id });
            result.updated++;
          } else {
            p.code = p.code || nextCode();
            db.prepare(`INSERT INTO participants(code,full_name,artistic_name,song,artist,category_id,status,turn,musical_genre,modality)
              VALUES (@code,@full_name,@artistic_name,@song,@artist,@category_id,@status,@turn,@musical_genre,@modality)`).run(p);
            result.created++;
          }
        } catch (e) { result.errors.push({ row: i + 1, error: e.message }); }
      });
    });
    tx();
    audit(db, req.user, 'importar', 'participants', null, { creados: result.created, actualizados: result.updated, errores: result.errors.length });
    res.json(result);
  });

  // ---------- jurados ----------
  const jurorList = () => {
    const js = db.prepare("SELECT id,username,name,active,created_at FROM users WHERE role='jurado' ORDER BY name").all();
    const jc = db.prepare('SELECT category_id FROM jury_categories WHERE user_id=?');
    return js.map(j => ({ ...j, category_ids: jc.all(j.id).map(r => r.category_id) }));
  };
  function setJurorCategories(userId, ids) {
    db.prepare('DELETE FROM jury_categories WHERE user_id=?').run(userId);
    const ins = db.prepare('INSERT OR IGNORE INTO jury_categories(user_id,category_id) VALUES (?,?)');
    for (const id of Array.isArray(ids) ? ids : []) {
      if (!db.prepare('SELECT 1 FROM categories WHERE id=?').get(id)) throw bad('Categoría no válida.');
      ins.run(userId, id);
    }
  }
  api.get('/jurors', needObserver, (req, res) => res.json(jurorList()));
  api.post('/jurors', needAdmin, (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim(), name = String(b.name || '').trim(), password = String(b.password || '');
    if (!username || !/^[A-Za-z0-9._-]{3,30}$/.test(username)) throw bad('El usuario debe tener de 3 a 30 caracteres (letras, números, punto, guion).');
    if (!name) throw bad('El nombre es obligatorio.');
    if (password.length < 8) throw bad('La contraseña temporal debe tener al menos 8 caracteres.');
    const tx = db.transaction(() => {
      let r;
      try { r = db.prepare("INSERT INTO users(username,name,role,password_hash,must_change) VALUES (?,?, 'jurado', ?, 1)").run(username, name, hashPassword(password)); }
      catch (e) { if (/UNIQUE/.test(e.message)) throw conflict('Ese nombre de usuario ya existe.'); throw e; }
      setJurorCategories(r.lastInsertRowid, b.category_ids);
      audit(db, req.user, 'crear', 'users', r.lastInsertRowid, { username, name, categorias: b.category_ids });
      return r.lastInsertRowid;
    });
    res.json({ id: tx() });
  });
  api.put('/jurors/:id', needAdmin, (req, res) => {
    const b = req.body || {};
    const j = db.prepare("SELECT * FROM users WHERE id=? AND role='jurado'").get(req.params.id);
    if (!j) throw new HttpError(404, 'Jurado no encontrado.');
    const name = String(b.name || '').trim();
    if (!name) throw bad('El nombre es obligatorio.');
    db.transaction(() => {
      db.prepare('UPDATE users SET name=?, active=? WHERE id=?').run(name, b.active === false ? 0 : 1, j.id);
      setJurorCategories(j.id, b.category_ids);
      audit(db, req.user, 'editar', 'users', j.id, { name, activo: b.active !== false, categorias: b.category_ids });
    })();
    res.json({ ok: true });
  });
  api.post('/jurors/:id/reset-password', needAdmin, (req, res) => {
    const password = String((req.body || {}).password || '');
    if (password.length < 8) throw bad('La contraseña temporal debe tener al menos 8 caracteres.');
    const r = db.prepare("UPDATE users SET password_hash=?, must_change=1 WHERE id=? AND role='jurado'").run(hashPassword(password), req.params.id);
    if (!r.changes) throw new HttpError(404, 'Jurado no encontrado.');
    revoke(req.params.id);
    audit(db, req.user, 'restablecer_contrasena', 'users', req.params.id);
    res.json({ ok: true });
  });

  // ---------- rúbrica ----------
  api.put('/criteria', needAdmin, (req, res) => {
    const list = Array.isArray((req.body || {}).criteria) ? req.body.criteria : [];
    if (!list.length) throw bad('La rúbrica necesita al menos un criterio.');
    if (db.prepare("SELECT COUNT(*) n FROM rounds WHERE status='abierta'").get().n) throw conflict('Cierre las rondas abiertas antes de modificar la rúbrica para futuras rondas.');
    const clean = list.map((c, i) => {
      const name = String(c.name || '').trim(); const max = Number(c.weight);
      if (!name) throw bad(`El criterio ${i + 1} no tiene nombre.`);
      if (!Number.isFinite(max) || max <= 0 || max > 100) throw bad(`El máximo de «${name}» no es válido.`);
      return { name, max };
    });
    if (Math.abs(clean.reduce((a,c)=>a+c.max,0)-100)>1e-8) throw bad('Las ponderaciones deben sumar 100%.');
    db.transaction(() => {
      db.prepare('UPDATE criteria SET active=0 WHERE active=1').run();
      const ins = db.prepare('INSERT INTO criteria(name,max_points,position,weight) VALUES (?,10,?,?)');
      clean.forEach((c, i) => ins.run(c.name, i, c.max));
      audit(db, req.user, 'configurar_rubrica', 'criteria', null, clean);
    })();
    res.json({ ok: true });
  });

  // ---------- rondas ----------
  api.post('/rounds', needAdmin, (req, res) => {
    const name = String((req.body || {}).name || '').trim();
    if (!name) throw bad('El nombre de la ronda es obligatorio.');
    try {
      const r = db.transaction(() => {
        const created=db.prepare('INSERT INTO rounds(name,score_scale) VALUES (?,10)').run(name);
        db.prepare('INSERT INTO round_criteria SELECT ?,id FROM criteria WHERE active=1').run(created.lastInsertRowid);
        return created;
      })();
      audit(db, req.user, 'crear', 'rounds', r.lastInsertRowid, { name });
      res.json({ id: r.lastInsertRowid });
    } catch (e) { if (/UNIQUE/.test(e.message)) throw conflict('Ya existe una ronda con ese nombre.'); throw e; }
  });
  const getRound = id => { const r = db.prepare('SELECT * FROM rounds WHERE id=?').get(id); if (!r) throw new HttpError(404, 'Ronda no encontrada.'); return r; };
  api.post('/rounds/:id/open', needAdmin, (req, res) => {
    const r = getRound(req.params.id);
    if (r.status !== 'preparada') throw conflict('Solo se puede abrir una ronda preparada. Para una ronda cerrada use «reabrir» con motivo.');
    db.prepare("UPDATE rounds SET status='abierta', opened_at=datetime('now','localtime') WHERE id=?").run(r.id);
    audit(db, req.user, 'abrir_ronda', 'rounds', r.id, { name: r.name });
    res.json({ ok: true });
  });
  api.post('/rounds/:id/close', needAdmin, (req, res) => {
    const r = getRound(req.params.id);
    if (r.status !== 'abierta') throw conflict('La ronda no está abierta.');
    db.prepare("UPDATE rounds SET status='cerrada', closed_at=datetime('now','localtime') WHERE id=?").run(r.id);
    audit(db, req.user, 'cerrar_ronda', 'rounds', r.id, { name: r.name });
    res.json({ ok: true });
  });
  api.post('/rounds/:id/reopen', needAdmin, (req, res) => {
    const r = getRound(req.params.id);
    const reason = String((req.body || {}).reason || '').trim();
    if (r.status !== 'cerrada') throw conflict('La ronda no está cerrada.');
    if (reason.length < 5) throw bad('Indique el motivo de la reapertura (procedimiento excepcional, queda en auditoría).');
    db.prepare("UPDATE rounds SET status='abierta', closed_at=NULL WHERE id=?").run(r.id);
    audit(db, req.user, 'reabrir_ronda', 'rounds', r.id, { name: r.name, motivo: reason });
    res.json({ ok: true });
  });
  api.delete('/rounds/:id', needAdmin, (req, res) => {
    const r = getRound(req.params.id);
    const n = db.prepare('SELECT COUNT(*) n FROM evaluations WHERE round_id=?').get(r.id).n;
    if (n) throw conflict('La ronda tiene evaluaciones registradas y no se puede eliminar.');
    db.prepare('DELETE FROM rounds WHERE id=?').run(r.id);
    audit(db, req.user, 'eliminar', 'rounds', r.id, { name: r.name });
    res.json({ ok: true });
  });

  // ---------- jurado: evaluar ----------
  api.get('/jury/participants', needJuror, (req, res) => {
    const roundId = Number(req.query.round);
    const round = getRound(roundId);
    const rows = db.prepare(`
      SELECT p.id, p.code, p.full_name AS display_name, p.song, p.artist, p.turn, p.musical_genre, p.modality,
             p.category_id, c.name AS category_name,
             e.total AS my_total, e.total_max AS my_total_max, e.updated_at AS my_updated_at
      FROM participants p
      JOIN categories c ON c.id = p.category_id AND c.active = 1
      JOIN jury_categories jc ON jc.category_id = p.category_id AND jc.user_id = ?
      LEFT JOIN evaluations e ON e.participant_id = p.id AND e.juror_id = ? AND e.round_id = ?
      WHERE p.status = 'aprobado'
      ORDER BY COALESCE(p.turn, 999999), p.code`).all(req.user.id, req.user.id, round.id);
    res.json({ round, participants: rows });
  });
  api.get('/jury/evaluation', needJuror, (req, res) => {
    const e = db.prepare('SELECT * FROM evaluations WHERE round_id=? AND juror_id=? AND participant_id=?')
      .get(req.query.round, req.user.id, req.query.participant);
    if (!e) return res.json(null);
    const scores = {};
    for (const s of db.prepare('SELECT criterion_id, points FROM evaluation_scores WHERE evaluation_id=?').all(e.id)) scores[s.criterion_id] = s.points;
    res.json({ total: e.total, total_max: e.total_max, comments: e.comments, scores, updated_at: e.updated_at });
  });
  api.put('/jury/evaluation', needJuror, (req, res) => {
    const b = req.body || {};
    const round = getRound(b.round_id);
    if (round.status !== 'abierta') throw conflict('La ronda no está abierta: ya no se pueden registrar ni modificar calificaciones.');
    const part = db.prepare(`SELECT p.* FROM participants p JOIN jury_categories jc ON jc.category_id=p.category_id AND jc.user_id=?
      WHERE p.id=? AND p.status='aprobado'`).get(req.user.id, b.participant_id);
    if (!part) throw forbidden('Ese participante no está disponible para usted.');
    const criteria = criteriaForRound(round.id);
    let sc;
    try { sc = scoreEvaluation(criteria, b.scores); } catch (e) { throw bad(e.message); }
    const comments = String(b.comments || '').trim().slice(0, 1000) || null;
    const result = db.transaction(() => {
      const ex = db.prepare('SELECT * FROM evaluations WHERE round_id=? AND juror_id=? AND participant_id=?').get(round.id, req.user.id, part.id);
      let id, action;
      if (ex) {
        db.prepare("UPDATE evaluations SET total=?, total_max=?, comments=?, updated_at=datetime('now','localtime') WHERE id=?").run(sc.total, sc.totalMax, comments, ex.id);
        db.prepare('DELETE FROM evaluation_scores WHERE evaluation_id=?').run(ex.id);
        id = ex.id; action = 'modificar_evaluacion';
      } else {
        id = db.prepare('INSERT INTO evaluations(round_id,juror_id,participant_id,total,total_max,comments) VALUES (?,?,?,?,?,?)')
          .run(round.id, req.user.id, part.id, sc.total, sc.totalMax, comments).lastInsertRowid;
        action = 'registrar_evaluacion';
      }
      const ins = db.prepare('INSERT INTO evaluation_scores(evaluation_id,criterion_id,points) VALUES (?,?,?)');
      for (const [cid, pts] of Object.entries(sc.scores)) ins.run(id, cid, pts);
      audit(db, req.user, action, 'evaluations', id, { ronda: round.name, participante: part.code, total: sc.total, anterior: ex ? ex.total : null });
      return { id, total: sc.total, total_max: sc.totalMax, modified: !!ex };
    })();
    res.json(result);
  });

  // ---------- resultados / monitoreo ----------
  function loadResults(roundId) {
    const round = getRound(roundId);
    const settings = getSettings(db);
    const criteria = criteriaForRound(round.id);
    const participants = db.prepare(`SELECT p.id,p.code,p.full_name AS display_name,p.full_name,p.song,p.artist,p.category_id,c.name AS category_name
      FROM participants p LEFT JOIN categories c ON c.id=p.category_id WHERE p.status='aprobado' ORDER BY p.code`).all();
    const evRows = db.prepare('SELECT id,participant_id,juror_id,total FROM evaluations WHERE round_id=?').all(round.id);
    const sc = db.prepare('SELECT evaluation_id,criterion_id,points FROM evaluation_scores WHERE evaluation_id IN (SELECT id FROM evaluations WHERE round_id=?)').all(round.id);
    const byEval = new Map();
    for (const s of sc) { if (!byEval.has(s.evaluation_id)) byEval.set(s.evaluation_id, {}); byEval.get(s.evaluation_id)[s.criterion_id] = s.points; }
    const evals = evRows.map(e => ({ ...e, scores: byEval.get(e.id) || {} }));
    const expected = {};
    for (const r of db.prepare(`SELECT jc.category_id, COUNT(*) n FROM jury_categories jc JOIN users u ON u.id=jc.user_id AND u.active=1 GROUP BY jc.category_id`).all()) expected[r.category_id] = r.n;
    const rows = consolidate(participants, evals, criteria, { consolidation: round.score_scale === 10 ? 'promedio' : settings.consolidation, tie_break: settings.tie_break, expected });
    return { round, settings: {...settings, consolidation: round.score_scale === 10 ? 'promedio' : settings.consolidation}, criteria, rows };
  }
  api.get('/results', needObserver, (req, res) => res.json(loadResults(Number(req.query.round))));

  api.get('/progress', needObserver, (req, res) => {
    const round = getRound(Number(req.query.round));
    const jurors = db.prepare("SELECT id,name FROM users WHERE role='jurado' AND active=1 ORDER BY name").all();
    const out = jurors.map(j => {
      const assigned = db.prepare(`SELECT COUNT(*) n FROM participants p JOIN jury_categories jc ON jc.category_id=p.category_id AND jc.user_id=? WHERE p.status='aprobado'`).get(j.id).n;
      const done = db.prepare('SELECT COUNT(*) n FROM evaluations WHERE round_id=? AND juror_id=?').get(round.id, j.id).n;
      return { juror_id: j.id, name: j.name, assigned, done };
    });
    res.json({ round, jurors: out });
  });

  api.get('/results/export', needAdmin, async (req, res) => {
    const { round, criteria, rows, settings } = loadResults(Number(req.query.round));
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Festival Votaciones';
    const ws = wb.addWorksheet('Clasificación');
    ws.addRow([settings.festival_name]).font = { bold: true, size: 14 };
    ws.addRow([`Ronda: ${round.name} (${round.status})   ·   Fórmula: ${settings.consolidation}   ·   Generado: ${new Date().toLocaleString('es-CR')}`]);
    ws.addRow([]);
    const head = ['Categoría', 'Posición', 'Código', 'Participante', 'Canción', 'Evaluaciones', 'Esperadas', `Puntaje final (${round.score_scale === 10 ? '/10' : 'escala histórica'})`, ...criteria.map(c => `${c.name} (prom./${c.max_points})`), 'Empate'];
    const hr = ws.addRow(head); hr.font = { bold: true };
    hr.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9E2F5' } }; });
    const sorted = [...rows].sort((a, b) => (a.category_name || '').localeCompare(b.category_name || '') || (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.code.localeCompare(b.code));
    for (const r of sorted) {
      ws.addRow([r.category_name || '(sin categoría)', r.rank, r.code, r.display_name, r.song, r.evaluations, r.expected, r.final,
        ...criteria.map(c => r.criteria[c.id] == null ? null : Math.round(r.criteria[c.id] * 100) / 100), r.tied ? 'EMPATE' : '']);
    }
    ws.columns.forEach((c, i) => { c.width = [22, 10, 10, 28, 28, 13, 11, 14][i] || 18; });

    const wd = wb.addWorksheet('Detalle por jurado');
    wd.addRow(['Código', 'Participante', 'Categoría', 'Jurado', ...criteria.map(c => c.name), 'Total', 'Comentario', 'Última modificación']).font = { bold: true };
    const det = db.prepare(`SELECT e.id,e.total,e.comments,e.updated_at,p.code,p.full_name dn,c.name cat,u.name juror
      FROM evaluations e JOIN participants p ON p.id=e.participant_id LEFT JOIN categories c ON c.id=p.category_id JOIN users u ON u.id=e.juror_id
      WHERE e.round_id=? ORDER BY c.name,p.code,u.name`).all(round.id);
    const scs = db.prepare('SELECT criterion_id,points FROM evaluation_scores WHERE evaluation_id=?');
    for (const d of det) {
      const m = Object.fromEntries(scs.all(d.id).map(s => [s.criterion_id, s.points]));
      wd.addRow([d.code, d.dn, d.cat, d.juror, ...criteria.map(c => m[c.id] ?? null), d.total, d.comments, d.updated_at]);
    }
    wd.columns.forEach(c => { c.width = 18; });

    audit(db, req.user, 'exportar_resultados', 'rounds', round.id);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="resultados-${round.name.replace(/[^\w-]+/g, '_')}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  });

  // ---------- ajustes, auditoría, respaldo ----------
  api.get('/settings', needAdmin, (req, res) => res.json(getSettings(db)));
  api.put('/settings', needAdmin, (req, res) => {
    const b = req.body || {};
    if (db.prepare('SELECT COUNT(*) n FROM evaluations').get().n && (b.consolidation || b.tie_break)) {
      const cur = getSettings(db);
      if ((b.consolidation && b.consolidation !== cur.consolidation) || (b.tie_break && b.tie_break !== cur.tie_break)) {
        // Se permite, pero queda registrado: la fórmula puede cambiar al aprobarse oficialmente.
        audit(db, req.user, 'cambio_formula_con_evaluaciones', 'settings', null, { antes: cur, despues: b });
      }
    }
    const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    db.transaction(() => {
      if (b.consolidation) { if (!['promedio', 'suma'].includes(b.consolidation)) throw bad('Fórmula no válida.'); up.run('consolidation', b.consolidation); }
      if (b.tie_break) { if (!['ninguno', 'criterios'].includes(b.tie_break)) throw bad('Desempate no válido.'); up.run('tie_break', b.tie_break); }
      if (b.festival_name != null) up.run('festival_name', String(b.festival_name).trim().slice(0, 200) || 'Festival');
      audit(db, req.user, 'ajustes', 'settings', null, b);
    })();
    res.json(getSettings(db));
  });
  api.get('/audit', needObserver, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    res.json(db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit).map(r=>req.user.role==='abogado'?{...r,detail:null}:r));
  });
  api.get('/observer/evaluations', needObserver, (req,res)=>{
    const round=getRound(Number(req.query.round));
    const rows=db.prepare(`SELECT e.id,e.total,e.total_max,e.updated_at,p.code,p.full_name participant,u.name juror FROM evaluations e JOIN participants p ON p.id=e.participant_id JOIN users u ON u.id=e.juror_id WHERE e.round_id=? ORDER BY e.updated_at DESC`).all(round.id);
    const scores=db.prepare('SELECT criterion_id,points FROM evaluation_scores WHERE evaluation_id=?');
    res.json({round,criteria:criteriaForRound(round.id),rows:rows.map(e=>({...e,scores:Object.fromEntries(scores.all(e.id).map(s=>[s.criterion_id,s.points]))}))});
  });
  api.post('/backup', needAdmin, async (req, res) => {
    const file = await backupTo(db, backupDir);
    audit(db, req.user, 'respaldo_manual', 'db', null, { archivo: file });
    res.json({ file });
  });

  api.use((req, res) => res.status(404).json({ error: 'No encontrado.' }));

  // ---------- estáticos ----------
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // ---------- errores ----------
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Datos mal formados.' });
    console.error(err);
    res.status(500).json({ error: 'Error interno. Intente de nuevo.' });
  });
  return app;
}

module.exports = { createApp, lanAddresses };

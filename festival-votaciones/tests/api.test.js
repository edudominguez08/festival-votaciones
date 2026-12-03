'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../server/index');
const { consolidate, scoreEvaluation } = require('../server/scoring');

let srv, base;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'festival-test-'));

function client() {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'festival', ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.arrayBuffer() };
  };
  return { get: u => call('GET', u), post: (u, b) => call('POST', u, b || {}), put: (u, b) => call('PUT', u, b), del: u => call('DELETE', u) };
}

test.before(async () => {
  srv = await start({ dataDir: dir, port: 0, host: '127.0.0.1', adminPassword: 'Admin-1234', backupEveryMin: 0 });
  base = `http://127.0.0.1:${srv.port}`;
});
test.after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('scoring: valida rangos y calcula el ejemplo del documento (81/100)', () => {
  const crit = [{ id: 1, name: 'A', max_points: 30 }, { id: 2, name: 'B', max_points: 25 }, { id: 3, name: 'C', max_points: 20 }, { id: 4, name: 'D', max_points: 15 }, { id: 5, name: 'E', max_points: 10 }];
  const r = scoreEvaluation(crit, { 1: 24, 2: 20, 3: 17, 4: 12, 5: 8 });
  assert.equal(r.total, 81); assert.equal(r.totalMax, 100);
  assert.throws(() => scoreEvaluation(crit, { 1: 31, 2: 0, 3: 0, 4: 0, 5: 0 }), /entre 0 y 30/);
  assert.throws(() => scoreEvaluation(crit, { 1: -1, 2: 0, 3: 0, 4: 0, 5: 0 }), /entre 0 y 30/);
  assert.throws(() => scoreEvaluation(crit, { 1: 10 }), /Falta/);
  assert.throws(() => scoreEvaluation(crit, { 1: 'abc', 2: 0, 3: 0, 4: 0, 5: 0 }), /número/);
  assert.throws(() => scoreEvaluation(crit, { 1: 10.3, 2: 0, 3: 0, 4: 0, 5: 0 }), /medios puntos/);
});

test('scoring: promedio/suma, clasificación y desempate por criterios', () => {
  const crit = [{ id: 1, name: 'A', max_points: 50 }, { id: 2, name: 'B', max_points: 50 }];
  const ps = [1, 2, 3].map(i => ({ id: i, code: 'P' + i, category_id: 1 }));
  const ev = [
    { participant_id: 1, juror_id: 1, total: 80, scores: { 1: 40, 2: 40 } }, { participant_id: 1, juror_id: 2, total: 90, scores: { 1: 45, 2: 45 } },
    { participant_id: 2, juror_id: 1, total: 85, scores: { 1: 35, 2: 50 } }, { participant_id: 2, juror_id: 2, total: 85, scores: { 1: 35, 2: 50 } },
    { participant_id: 3, juror_id: 1, total: 50, scores: { 1: 25, 2: 25 } }
  ];
  let r = consolidate(ps, ev, crit, { consolidation: 'promedio', tie_break: 'ninguno', expected: { 1: 2 } });
  const by = Object.fromEntries(r.map(x => [x.id, x]));
  assert.equal(by[1].final, 85); assert.equal(by[2].final, 85);
  assert.equal(by[1].rank, 1); assert.equal(by[2].rank, 1); assert.ok(by[1].tied && by[2].tied);
  assert.equal(by[3].complete, false); assert.equal(by[1].complete, true);
  r = consolidate(ps, ev, crit, { consolidation: 'promedio', tie_break: 'criterios', expected: { 1: 2 } });
  const by2 = Object.fromEntries(r.map(x => [x.id, x]));
  assert.equal(by2[1].rank, 1); assert.equal(by2[2].rank, 2); assert.ok(!by2[1].tied);  // gana quien tiene mayor 1.er criterio (42.5 vs 35)
  r = consolidate(ps, ev, crit, { consolidation: 'suma', tie_break: 'ninguno', expected: {} });
  assert.equal(Object.fromEntries(r.map(x => [x.id, x]))[1].final, 170);
});

test('seguridad: exige sesión, rol y cabecera anti-CSRF', async () => {
  const anon = client();
  assert.equal((await anon.get('/api/me')).status, 401);
  assert.equal((await anon.get('/api/participants')).status, 401);
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
  assert.equal((await anon.post('/api/login', { username: 'admin', password: 'mala' })).status, 401);
});

test('flujo completo: admin prepara, jurados votan, resultados y cierre', async () => {
  const admin = client();
  assert.equal((await admin.post('/api/login', { username: 'admin', password: 'Admin-1234' })).status, 200);

  const cat1 = (await admin.post('/api/categories', { name: 'Adultos amateur', min_age: 18, level: 'amateur' })).body.id;
  const cat2 = (await admin.post('/api/categories', { name: 'Niños', max_age: 12 })).body.id;
  assert.equal((await admin.post('/api/categories', { name: 'adultos AMATEUR' })).status, 409);
  assert.equal((await admin.post('/api/categories', { name: 'X', min_age: 30, max_age: 10 })).status, 400);

  const mk = async (full_name, category_id, status = 'aprobado') =>
    (await admin.post('/api/participants', { full_name, song: 'Canción de ' + full_name, category_id, status })).body;
  const pA = await mk('Ana', cat1), pB = await mk('Beto', cat1), pC = await mk('Carla', cat2), pD = await mk('Diego', cat1, 'pendiente');
  assert.match(pA.code, /^FC-\d{4}$/); assert.notEqual(pA.code, pB.code);

  const j1 = (await admin.post('/api/jurors', { username: 'jurado1', name: 'Jurado Uno', password: 'temporal123', category_ids: [cat1] })).body.id;
  const j2 = (await admin.post('/api/jurors', { username: 'jurado2', name: 'Jurado Dos', password: 'temporal123', category_ids: [cat1, cat2] })).body.id;
  assert.equal((await admin.post('/api/jurors', { username: 'jurado1', name: 'Dup', password: 'temporal123' })).status, 409);
  assert.equal((await admin.post('/api/jurors', { username: 'jurado9', name: 'Corta', password: '123' })).status, 400);

  const roundId = (await admin.post('/api/rounds', { name: 'Final' })).body.id;
  const crit = (await admin.get('/api/criteria')).body;
  assert.equal(crit.length, 5);
  const full = (n) => Object.fromEntries(crit.map(c => [c.id, Math.min(c.max_points, n)]));

  // Jurado 1
  const a = client();
  const login = await a.post('/api/login', { username: 'jurado1', password: 'temporal123' });
  assert.equal(login.body.must_change, true);
  assert.equal((await a.get('/api/participants')).status, 403);          // no es admin
  assert.equal((await a.post('/api/categories', { name: 'Hack' })).status, 403);
  assert.equal((await a.post('/api/password', { current: 'temporal123', next: 'MiClave-2026' })).status, 200);

  // Ronda aún no abierta
  let r = await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: full(5) });
  assert.equal(r.status, 409);
  assert.equal((await admin.post(`/api/rounds/${roundId}/open`)).status, 200);

  // Solo ve aprobados de sus categorías, sin datos médicos
  const list = (await a.get(`/api/jury/participants?round=${roundId}`)).body.participants;
  assert.deepEqual(list.map(p => p.code).sort(), [pA.code, pB.code].sort());
  assert.ok(!JSON.stringify(list).match(/diagn|epicris|medic/i));
  // No puede evaluar a quien no está asignado / pendiente
  assert.equal((await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pC.id, scores: full(5) })).status, 403);
  assert.equal((await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pD.id, scores: full(5) })).status, 403);

  // Rango inválido
  const over = full(5); over[crit[0].id] = 99;
  assert.equal((await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: over })).status, 400);

  // Evaluar: la segunda vez actualiza, no duplica (RF-29)
  const s1 = Object.fromEntries(crit.map((c, i) => [c.id, [9, 8, 10, 9, 10][i]]));
  r = await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: s1, comments: 'Bien' });
  assert.equal(r.body.total, 9.05);
  r = await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: full(30) });
  assert.equal(r.body.modified, true);
  assert.equal(srv.db.prepare('SELECT COUNT(*) n FROM evaluations').get().n, 1);
  assert.throws(() => srv.db.prepare('INSERT INTO evaluations(round_id,juror_id,participant_id,total,total_max) VALUES (?,?,?,?,?)').run(roundId, j1, pA.id, 1, 100), /UNIQUE/);
  assert.equal((await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: s1 })).body.total, 9.05);
  assert.equal((await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pB.id, scores: full(7) })).status, 200);

  // Jurado 2
  const b = client(); await b.post('/api/login', { username: 'jurado2', password: 'temporal123' });
  assert.equal((await b.post('/api/password', { current: 'temporal123', next: 'MiClave2-2026' })).status, 200);
  assert.equal((await b.get(`/api/jury/participants?round=${roundId}`)).body.participants.length, 3);
  const s2 = Object.fromEntries(crit.map((c, i) => [c.id, [10, 9, 9, 9, 9][i]]));
  await b.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: s2 });           // 91
  await b.put('/api/jury/evaluation', { round_id: roundId, participant_id: pC.id, scores: full(5) });

  // Resultados: Ana = promedio (81 + 91)/2 = 86
  const res = (await admin.get(`/api/results?round=${roundId}`)).body;
  const ana = res.rows.find(x => x.id === pA.id);
  assert.equal(ana.final, 9.18); assert.equal(ana.rank, 1); assert.equal(ana.complete, true);
  const beto = res.rows.find(x => x.id === pB.id);
  assert.equal(beto.complete, false);                                 // falta el jurado 2
  assert.ok(res.rows.every(x => x.id !== pD.id));                     // pendiente no aparece
  const prog = (await admin.get(`/api/progress?round=${roundId}`)).body.jurors;
  assert.deepEqual(prog.map(p => [p.name, p.done, p.assigned]), [["Jurado Dos", 2, 3], ["Jurado Uno", 2, 2]]);

  // Rúbrica bloqueada con evaluaciones
  assert.equal((await admin.put('/api/criteria', { criteria: [{ name: 'Solo', max_points: 10 }] })).status, 409);
  // No se puede borrar participante evaluado
  assert.equal((await admin.del(`/api/participants/${pA.id}`)).status, 409);

  // Exportación Excel
  const x = await admin.get(`/api/results/export?round=${roundId}`);
  assert.equal(x.status, 200); assert.ok(Buffer.from(x.body).slice(0, 2).toString() === 'PK');

  // Cierre: ya no se puede votar ni modificar (RF-35)
  assert.equal((await admin.post(`/api/rounds/${roundId}/close`)).status, 200);
  assert.equal((await a.put('/api/jury/evaluation', { round_id: roundId, participant_id: pA.id, scores: full(1) })).status, 409);
  assert.equal((await admin.post(`/api/rounds/${roundId}/reopen`, { reason: '' })).status, 400);
  assert.equal((await admin.post(`/api/rounds/${roundId}/reopen`, { reason: 'Error de captura confirmado por acta' })).status, 200);

  // Auditoría
  const audit = (await admin.get('/api/audit')).body.map(x => x.action);
  for (const act of ['registrar_evaluacion', 'modificar_evaluacion', 'cerrar_ronda', 'reabrir_ronda', 'abrir_ronda']) assert.ok(audit.includes(act), act);

  // Jurado desactivado pierde acceso
  await admin.put(`/api/jurors/${j2}`, { name: 'Jurado Dos', active: false, category_ids: [cat1] });
  assert.equal((await b.get('/api/me')).status, 401);
});

test('respaldo: genera copia de la base de datos', async () => {
  const f = await srv.backup();
  assert.ok(fs.statSync(f).size > 0);
});


test('personalización y recuperación de administrador de un solo uso', async () => {
  const admin = client(), anon = client();
  assert.equal((await admin.post('/api/login', {username:'admin',password:'Admin-1234'})).status,200);
  assert.equal((await anon.get('/api/branding')).status,200);
  assert.equal((await anon.put('/api/branding',{event_color:'#123456'})).status,401);
  assert.equal((await admin.put('/api/branding',{event_color:'#123456'})).status,200);
  assert.equal((await anon.get('/api/branding')).body.event_color,'#123456');
  assert.equal((await admin.post('/api/recovery-code',{current:'wrong'})).status,400);
  const r=await admin.post('/api/recovery-code',{current:'Admin-1234'});
  assert.equal(r.status,200); assert.ok(r.body.code.length>=32);
  assert.equal((await anon.post('/api/recover',{username:'admin',code:r.body.code,next:'Admin-New-1234'})).status,200);
  assert.equal((await admin.get('/api/me')).status,401);
  assert.equal((await anon.post('/api/recover',{username:'admin',code:r.body.code,next:'Admin-Other-1234'})).status,400);
  assert.equal((await anon.post('/api/login',{username:'admin',password:'Admin-New-1234'})).status,200);
});


test('categorías del festival y datos artísticos opcionales', async () => {
  const admin=client(), anon=client();
  assert.equal((await admin.post('/api/login',{username:'admin',password:'Admin-New-1234'})).status,200);
  assert.equal((await anon.post('/api/categories/festival-defaults')).status,401);
  const first=await admin.post('/api/categories/festival-defaults');
  assert.equal(first.status,200); assert.equal(first.body.created,8);
  assert.equal((await admin.post('/api/categories/festival-defaults')).body.created,0);
  const cats=(await admin.get('/api/categories')).body;
  const cat=cats.find(c=>c.name==='Adulto mayor - Amateur');
  assert.equal(cat.min_age,65); assert.equal(cat.max_age,null);
  const p=await admin.post('/api/participants',{full_name:'Persona de prueba',category_id:cat.id,musical_genre:'Bolero',modality:'capela'});
  assert.equal(p.status,200);
  const row=(await admin.get('/api/participants')).body.find(x=>x.id===p.body.id);
  assert.equal(row.musical_genre,'Bolero'); assert.equal(row.modality,'capela'); assert.equal(row.song,'');
  assert.equal((await admin.post('/api/participants',{full_name:'Prueba',modality:'pista'})).status,400);
});


test('rúbrica ponderada: escala 1 a 10 y validación de límites', () => {
  const crit=[{id:1,name:'A',max_points:10,weight:60},{id:2,name:'B',max_points:10,weight:40}];
  assert.deepEqual(scoreEvaluation(crit,{1:9,2:8}),{scores:{1:9,2:8},total:8.6,totalMax:10});
  assert.throws(()=>scoreEvaluation(crit,{1:0,2:8}),/entre 1 y 10/);
  assert.throws(()=>scoreEvaluation(crit,{1:11,2:8}),/entre 1 y 10/);
});


test('abogado: consulta sin votos, cambios, credenciales ni respaldos',async()=>{
  const admin=client(), lawyer=client();
  assert.equal((await admin.post('/api/login',{username:'admin',password:'Admin-New-1234'})).status,200);
  const created=await admin.post('/api/lawyers',{username:'fiscal1',name:'Fiscal de prueba',password:'Temporal-1234'});
  assert.equal(created.status,200);
  assert.equal((await lawyer.post('/api/login',{username:'fiscal1',password:'Temporal-1234'})).status,200);
  assert.equal((await lawyer.get('/api/participants')).status,403);
  assert.equal((await lawyer.post('/api/password',{current:'Temporal-1234',next:'Fiscal-12345'})).status,200);
  for(const url of ['/api/admin/dashboard','/api/participants','/api/jurors','/api/criteria','/api/rounds','/api/audit']){
    const res=await lawyer.get(url);assert.equal(res.status,200,url);assert.ok(!JSON.stringify(res.body).includes('password_hash'));
  }
  const rounds=(await lawyer.get('/api/rounds')).body;
  assert.equal((await lawyer.get('/api/observer/evaluations?round='+rounds[0].id)).status,200);
  for(const url of ['/api/categories','/api/backup','/api/lawyers','/api/recovery-code'])assert.equal((await lawyer.post(url,{})).status,403,url);
  assert.equal((await lawyer.put('/api/jury/evaluation',{})).status,403);
  assert.equal((await lawyer.get('/api/settings')).status,403);
  assert.equal((await lawyer.get('/api/admin/info')).status,403);
  assert.equal((await lawyer.get('/api/results/export?round='+rounds[0].id)).status,403);
  assert.equal((await admin.put('/api/lawyers/'+created.body.id,{name:'Fiscal',active:false})).status,200);
  assert.equal((await lawyer.get('/api/me')).status,401);
});
test('recuperación correo: código inválido y configuración restringida',async()=>{
  const anon=client();
  assert.equal((await anon.get('/api/recovery-status')).status,401);
  assert.equal((await anon.post('/api/recover-email/confirm',{username:'admin',code:'00000000',next:'Otra-12345'})).status,400);
});

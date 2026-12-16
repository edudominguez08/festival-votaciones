'use strict';
(() => {
  // ================= utilidades =================
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  class Raw { constructor(s) { this.s = s; } }
  const raw = s => new Raw(s);
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c]);
  const one = v => v instanceof Raw ? v.s : esc(v);
  // Plantilla que escapa todo lo interpolado salvo fragmentos creados con html``/raw().
  function html(strings, ...vals) {
    let out = '';
    strings.forEach((s, i) => { out += s; if (i < vals.length) { const v = vals[i]; out += Array.isArray(v) ? v.map(one).join('') : one(v); } });
    return raw(out);
  }
  const fmt = n => n == null ? '—' : Number(n).toLocaleString('es-CR', { maximumFractionDigits: 2 });
  const STATUS_LABEL = { pendiente: 'Pendiente', en_correccion: 'En corrección', aprobado: 'Aprobado', rechazado: 'Rechazado' };
  const STATUS_CLASS = { pendiente: 'warn', en_correccion: 'warn', aprobado: 'ok', rechazado: 'err' };
  const LEVEL_LABEL = { todos: 'Todos los niveles', amateur: 'Amateur (Aficionado)', profesional: 'Profesional' };
  const LEGACY_LEVEL = {principiante:'Principiante (anterior)',intermedio:'Intermedio (anterior)'};
  const ROUND_LABEL = { preparada: 'Preparada', abierta: 'Abierta', cerrada: 'Cerrada' };
  const ROUND_CLASS = { preparada: '', abierta: 'ok', cerrada: 'gold' };

  class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  class NetError extends Error { }

  const state = { user: null, settings: {}, timer: null };

  async function api(method, url, body) {
    let r;
    try {
      r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'festival' }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw new NetError('Sin conexión con el equipo principal.'); }
    let data = null; try { data = await r.json(); } catch { /* sin cuerpo */ }
    if (r.status === 401 && url !== '/api/login') {
      if (state.user) { state.user = null; render(); toast('Su sesión terminó. Inicie sesión de nuevo.', 'err'); }
      throw new ApiError(401, 'Sesión no iniciada.');
    }
    if (!r.ok) throw new ApiError(r.status, (data && data.error) || 'Ocurrió un error.');
    return data;
  }
  const GET = u => api('GET', u), POST = (u, b) => api('POST', u, b || {}), PUT = (u, b) => api('PUT', u, b), DEL = u => api('DELETE', u);

  function toast(msg, kind = '') {
    const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg;
    $('#toasts').appendChild(t); setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
  }
  const fail = e => { if (!(e instanceof ApiError && e.status === 401)) toast(e.message || 'Error', 'err'); };

  // ---------- diálogos ----------
  function modal({ title, body, submit = 'Guardar', onSubmit, cancel = 'Cancelar', danger = false }) {
    const dlg = $('#dlg');
    dlg.innerHTML = html`<form id="dform" novalidate>
      <div class="dhead"><h2>${title}</h2><button type="button" class="btn secondary small" data-act="close-modal" aria-label="Cerrar">✕</button></div>
      <div class="dbody">${body}<p class="notice err" id="derr" hidden></p></div>
      <div class="dfoot"><button type="button" class="btn secondary" data-act="close-modal">${onSubmit ? cancel : 'Cerrar'}</button>
      ${onSubmit ? html`<button type="submit" class="btn ${danger ? 'danger' : ''}">${submit}</button>` : ''}</div></form>`.s;
    const form = $('#dform', dlg);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (!onSubmit) return;
      if (!form.reportValidity()) return;
      const btn = $('button[type=submit]', form); btn.disabled = true;
      try { await onSubmit(new FormData(form), form); dlg.close(); }
      catch (err) { const box = $('#derr', form); box.textContent = err.message || 'Error'; box.hidden = false; btn.disabled = false; }
    });
    dlg.showModal();
    const first = $('input:not([type=hidden]),select,textarea', form); if (first) first.focus();
  }
  const closeModal = () => { const d = $('#dlg'); if (d.open) d.close(); };
  // Confirmación; si withReason, devuelve el texto del motivo.
  function ask({ title, message, confirm = 'Aceptar', danger = false, withReason = false }) {
    return new Promise(resolve => {
      let done = false;
      modal({
        title, submit: confirm, danger,
        body: html`<p>${message}</p>${withReason ? html`<div class="field"><label for="reason">Motivo (queda registrado en la auditoría)</label><textarea id="reason" name="reason" rows="3" required minlength="5"></textarea></div>` : ''}`,
        onSubmit: async fd => { done = true; resolve(withReason ? String(fd.get('reason')) : true); }
      });
      $('#dlg').addEventListener('close', () => { if (!done) resolve(null); }, { once: true });
    });
  }

  // ---------- acciones por data-act ----------
  const actions = {};
  actions['toggle-local-pw'] = el => {
    const input = el.parentElement.querySelector('input');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    el.textContent = show ? 'Ocultar' : 'Mostrar';
    el.setAttribute('aria-pressed', String(show));
  };
  actions['close-modal'] = () => closeModal();
  document.addEventListener('click', async e => {
    const el = e.target.closest('[data-act]'); if (!el) return;
    const fn = actions[el.dataset.act]; if (!fn) return;
    e.preventDefault();
    try { await fn(el, e); } catch (err) { fail(err); }
  });
  document.addEventListener('submit', async e => {
    const f = e.target.closest('[data-form]'); if (!f) return;
    e.preventDefault();
    const fn = actions[f.dataset.form]; if (!fn) return;
    try { await fn(f, new FormData(f)); } catch (err) { fail(err); }
  });
  // Cierra el modal al pulsar Esc/fuera sin dejar estado colgado
  $('#dlg').addEventListener('cancel', () => { /* Esc cierra normalmente */ });

  // ================= arranque y enrutamiento =================
  const eventImage = () => state.settings.event_image || '/voces-esperanza.jpg';
  const eventName = () => state.settings.festival_name || 'I Festival Nacional de la Canción · Voces de Esperanza';
  function applyBrand() { const c = state.settings.event_color; document.documentElement.style.setProperty('--violet', /^#[0-9a-f]{6}$/i.test(c || '') ? c : '#6949bb'); }
  async function boot() {
    try { state.settings = await GET('/api/branding'); } catch { /* default local */ }
    applyBrand();
    try { state.user = await GET('/api/me'); state.settings = state.user.settings || {}; } catch { state.user = null; }
    render();
  }
  window.addEventListener('hashchange', () => { if (state.user && !state.user.must_change) route(); });

  function render() {
    clearTimer();
    applyBrand();
    if (!state.user) return loginView();
    if (state.user.must_change) return passwordView(true);
    updateTitle();
    route();
  }
  function updateTitle() { document.title = (state.settings.festival_name ? state.settings.festival_name + ' · ' : '') + 'Votaciones'; }
  function clearTimer() { if (state.timer) { clearInterval(state.timer); state.timer = null; } }
  const setTimer = (fn, ms) => { clearTimer(); state.timer = setInterval(fn, ms); };

  const ADMIN_NAV = [
    ['resumen', 'Resumen'], ['participantes', 'Participantes'], ['categorias', 'Categorías'], ['jurados', 'Jurados'],
    ['abogados','Abogados'], ['rubrica', 'Rúbrica'], ['rondas', 'Rondas'], ['resultados', 'Resultados'], ['auditoria', 'Auditoría'], ['ajustes', 'Ajustes']
  ];
  const ADMIN_VIEWS = {
    resumen: viewResumen, participantes: viewParticipantes, categorias: viewCategorias, jurados: viewJurados,
    abogados: viewLawyers, rubrica: viewRubrica, rondas: viewRondas, resultados: viewResultados, auditoria: viewAuditoria, ajustes: viewAjustes, acta: viewActa
  };

  function route() {
    clearTimer();
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    if (state.user.role === 'admin') {
      const name = ADMIN_VIEWS[parts[0]] ? parts[0] : 'resumen';
      adminShell(name);
      Promise.resolve(ADMIN_VIEWS[name](parts.slice(1))).catch(fail);
    } else if (state.user.role === 'abogado') {
      observerView(parts).catch(fail);
    } else {
      jurorShell();
      const p = parts[0] === 'evaluar' ? viewEvaluar(Number(parts[1]), Number(parts[2])) : viewJurado();
      Promise.resolve(p).catch(fail);
    }
  }

  const topbar = () => html`<header class="topbar">
    <div class="brand"><img class="brand-art" src="${eventImage()}" alt=""><span>${eventName()}</span></div>
    <button class="btn small" data-act="pw">Mi contraseña</button>
    <span class="who">${state.user.name === 'Administrador' ? state.user.name : state.user.name + ' · ' + (state.user.role === 'admin' ? 'Administrador' : state.user.role === 'abogado' ? 'Abogado · Solo lectura' : 'Jurado')}</span>
    <span id="network-status" class="network-status" role="status">Verificando red…</span><button class="btn small" data-act="logout">Cerrar sesión</button></header>`;
  actions.logout = async () => { try { await POST('/api/logout'); } catch { /* ignorar */ } state.user = null; location.hash = ''; render(); };

  function adminShell(current) {
    $('#app').innerHTML = html`${topbar()}<div class="layout"><nav class="nav" aria-label="Secciones">
      ${ADMIN_NAV.map(([k, label]) => html`<a href="#/${k}" ${k === current ? raw('aria-current="page"') : ''}>${label}</a>`)}</nav>
      <main id="main" tabindex="-1"><p class="muted">Cargando…</p></main></div>`.s;
  }
  function jurorShell() {
    $('#app').innerHTML = html`${topbar()}<main id="main" class="jury-main" tabindex="-1"><p class="muted">Cargando…</p></main>`.s;
  }
  const main = () => $('#main');
  const pageHead = (title, actionsHtml = '') => html`<div class="page-head"><h1>${title}</h1><div class="actions no-print">${actionsHtml}</div></div>`;

  // ================= login / contraseña =================
  function loginView() {
    $('#app').innerHTML = html`<div class="login-wrap"><section class="login-split"><div class="login-art"><img src="${eventImage()}" alt="Imagen del festival"></div><form class="login-card" data-form="login">
      <p class="eyebrow">SISTEMA DE EVALUACIÓN</p><h1>${eventName()}</h1><p class="muted">Acceso para coordinación, jurados y fiscalización</p>
      <div class="field"><label for="u">Usuario</label><input id="u" name="username" required autofocus autocomplete="username"></div>
      <div class="field"><label for="p">Contraseña</label><div class="pw-row"><input id="p" name="password" type="password" required autocomplete="current-password"><button type="button" class="btn secondary" data-act="toggle-pw" data-target="p" aria-pressed="false">Mostrar</button></div></div>
      <p class="notice err" id="lerr" hidden></p><button class="btn big" style="width:100%;justify-content:center">Entrar</button>
      <button type="button" class="text-link" data-act="forgot">¿Olvidó su contraseña?</button><p class="small muted version">Festival Votaciones · 0.3.0</p></form></section></div>`.s;
  }
  actions['toggle-pw'] = el => { const i = document.getElementById(el.dataset.target); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; el.textContent = show ? 'Ocultar' : 'Mostrar'; el.setAttribute('aria-pressed',String(show)); };
  actions.forgot = () => modal({title:'Recuperar contraseña',body:html`<p>Jurados y abogados: soliciten una contraseña temporal a coordinación.</p><p>Administrador: solicite un código por correo o use el código de emergencia previamente guardado.</p><button type="button" class="btn" data-act="email-request">Enviar código por correo</button> <button type="button" class="btn secondary" data-act="email-confirm">Ya tengo código</button> <button type="button" class="btn secondary" data-act="offline-recover">Código de emergencia</button>`});
  const nextModal=opts=>{closeModal();modal(opts);};
  actions['email-request']=()=>nextModal({title:'Enviar código',submit:'Enviar',body:html`<div class="field"><label>Usuario administrador<input name="username" value="admin" required></label></div>`,onSubmit:async fd=>{const result=await POST('/api/recover-email/request',{username:fd.get('username')});toast(result.message,'ok');setTimeout(()=>actions['email-confirm'](),100);}});
  const recoverModal=(email)=>nextModal({title:email?'Código recibido por correo':'Código de emergencia',submit:'Restablecer',body:html`<div class="field"><label>Usuario administrador<input name="username" value="admin" required></label></div><div class="field"><label>Código<div class="pw-row"><input name="code" type="password" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></label></div><div class="field"><label>Nueva contraseña<div class="pw-row"><input name="next" type="password" minlength="8" maxlength="256" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></label></div><div class="field"><label>Confirmar contraseña<div class="pw-row"><input name="repeat" type="password" minlength="8" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></label></div>`,onSubmit:async fd=>{if(fd.get('next')!==fd.get('repeat'))throw new Error('Las contraseñas no coinciden.');await POST(email?'/api/recover-email/confirm':'/api/recover',{username:fd.get('username'),code:fd.get('code'),next:fd.get('next')});toast('Contraseña restablecida. Inicie sesión.','ok');}});
  actions['email-confirm']=()=>recoverModal(true);
  actions['offline-recover']=()=>recoverModal(false);
  actions.login = async (f, fd) => {
    const err = $('#lerr'); err.hidden = true;
    try {
      state.user = await POST('/api/login', { username: fd.get('username'), password: fd.get('password') });
      try { const me = await GET('/api/me'); state.settings = me.settings || {}; } catch { /* ignorar */ }
      location.hash = state.user.role === 'jurado' ? '#/jurado' : '#/resumen';
      render(); flushQueue();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  };

  function passwordView(forced) {
    $('#app').innerHTML = html`<div class="login-wrap"><form class="login-card" data-form="change-password">
      <h1>${forced ? 'Cree su contraseña' : 'Cambiar contraseña'}</h1>
      ${forced ? html`<p class="muted">Por seguridad debe reemplazar la contraseña temporal antes de continuar.</p>` : ''}
      <div class="field"><label for="c">Contraseña actual</label><div class="pw-row"><input id="c" name="current" type="password" required autofocus><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></div>
      <div class="field"><label for="n">Nueva contraseña (mínimo 8 caracteres)</label><div class="pw-row"><input id="n" name="next" type="password" minlength="8" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></div>
      <div class="field"><label for="n2">Repita la nueva contraseña</label><div class="pw-row"><input id="n2" name="repeat" type="password" minlength="8" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></div>
      <p class="notice err" id="perr" hidden></p>
      <button class="btn big" style="width:100%;justify-content:center">Guardar contraseña</button>
      ${forced ? '' : html`<p style="text-align:center;margin:1rem 0 0"><a href="#" data-act="back">Cancelar y volver</a></p>`}</form></div>`.s;
  }
  actions.back = () => render();
  actions['change-password'] = async (f, fd) => {
    const err = $('#perr'); err.hidden = true;
    try {
      if (fd.get('next') !== fd.get('repeat')) throw new Error('Las contraseñas nuevas no coinciden.');
      await POST('/api/password', { current: fd.get('current'), next: fd.get('next') });
      state.user.must_change = false; toast('Contraseña actualizada.', 'ok'); render();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  };

  // ================= FISCALIZACIÓN =================
  function readonlyTable(headers, rows) {
    return html`<div class="table-wrap"><table><thead><tr>${headers.map(h=>html`<th>${h}</th>`)}</tr></thead><tbody>${rows.map(row=>html`<tr>${row.map(v=>html`<td>${v??'—'}</td>`)}</tr>`)}</tbody></table></div>`;
  }
  async function observerView(parts) {
    const nav=[['resumen','Resumen'],['participantes','Participantes'],['categorias','Categorías'],['jurados','Jurados'],['rubrica','Rúbrica'],['rondas','Rondas'],['resultados','Resultados'],['auditoria','Auditoría']];
    const section=nav.some(([k])=>k===parts[0])?parts[0]:'resumen';
    $('#app').innerHTML=html`${topbar()}<div class="layout"><nav class="nav">${nav.map(([k,label])=>html`<a href="#/${k}" ${k===section?raw('aria-current="page"'):''}>${label}</a>`)}</nav><main id="main"><p>Cargando…</p></main></div>`.s;
    const show=body=>{if(state.user?.role==='abogado' && location.hash.replace(/^#\/?/,'').split('/')[0]===section)main().innerHTML=html`${pageHead(nav.find(([k])=>k===section)[1])}<div class="notice info">Fiscalización legal · Solo lectura. No puede votar ni modificar información.</div>${body}`.s;};
    if(section==='resumen'){const d=await GET('/api/admin/dashboard');show(html`<div class="card"><h2>Resumen del festival</h2><p>Participantes: ${d.participants} · Aprobados: ${d.approved} · Jurados: ${d.jurors} · Evaluaciones: ${d.evaluations}</p></div>${roundsTable(d.rounds,false)}`);}
    if(section==='participantes'){const a=await GET('/api/participants');show(readonlyTable(['Código','Nombre','Categoría','Género musical','Canción','Estado'],a.map(x=>[x.code,x.full_name,x.category_name,x.musical_genre,x.song,STATUS_LABEL[x.status]])));}
    if(section==='categorias'){const a=await GET('/api/categories');show(readonlyTable(['Categoría','Edad mínima','Edad máxima','Nivel','Estado'],a.map(x=>[x.name,x.min_age,x.max_age,LEVEL_LABEL[x.level]||LEGACY_LEVEL[x.level],x.active?'Activa':'Inactiva'])));}
    if(section==='jurados'){const a=await GET('/api/jurors');show(readonlyTable(['Nombre','Usuario','Estado'],a.map(x=>[x.name,x.username,x.active?'Activo':'Inactivo'])));}
    if(section==='rubrica'){const a=await GET('/api/criteria');show(readonlyTable(['Criterio','Máximo','Peso %'],a.map(x=>[x.name,x.max_points,x.weight])));}
    if(section==='rondas'){show(roundsTable(await GET('/api/rounds'),false));}
    if(section==='auditoria'){const a=await GET('/api/audit?limit=500');show(readonlyTable(['Fecha','Usuario','Acción','Entidad'],a.map(x=>[x.ts,x.username,x.action,x.entity])));}
    if(section==='resultados'){
      const rounds=await GET('/api/rounds');if(!rounds.length){show(html`<p>No hay rondas.</p>`);return;}
      const id=Number(parts[1])||rounds[rounds.length-1].id;
      const refresh=async()=>{const [res,prog,detail]=await Promise.all([GET('/api/results?round='+id),GET('/api/progress?round='+id),GET('/api/observer/evaluations?round='+id)]);
        show(html`<div class="actions">${rounds.map(x=>html`<a class="btn secondary" href="#/resultados/${x.id}">${x.name}</a>`)}</div>${resultsHtml(res,prog)}<h2>Detalle de evaluaciones recibidas</h2>${readonlyTable(['Participante','Jurado',...detail.criteria.map(c=>c.name),'Total','Fecha'],detail.rows.map(e=>[e.participant,e.juror,...detail.criteria.map(c=>e.scores[c.id]),e.total+' / '+e.total_max,e.updated_at]))}`);};
      await refresh();if(state.user?.role==='abogado'&&location.hash.startsWith('#/resultados'))setTimer(()=>refresh().catch(fail),10000);
    }
  }
  async function viewLawyers(){
    const list=await GET('/api/lawyers');
    main().innerHTML=html`${pageHead('Abogados · Fiscalización',html`<button class="btn" data-act="law-new">Agregar abogado</button>`)}<p class="muted">Acceso de solo lectura, sin permisos de votación ni administración.</p>${readonlyTable(['Nombre','Usuario','Estado','Acciones'],list.map(x=>[x.name,x.username,x.active?'Activo':'Inactivo',html`<button class="btn secondary small" data-act="law-edit" data-id="${x.id}">Editar</button> <button class="btn secondary small" data-act="law-reset" data-id="${x.id}">Restablecer contraseña</button>`]))}`.s;
    actions['law-new']=()=>modal({title:'Nuevo abogado',body:html`<div class="field"><label>Nombre<input name="name" required></label></div><div class="field"><label>Usuario<input name="username" required></label></div><div class="field"><label>Contraseña temporal<div class="pw-row"><input name="password" type="password" minlength="8" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></label></div>`,onSubmit:async fd=>{await POST('/api/lawyers',Object.fromEntries(fd));viewLawyers();}});
    actions['law-edit']=el=>{const x=list.find(x=>x.id===Number(el.dataset.id));modal({title:'Editar abogado',body:html`<div class="field"><label>Nombre<input name="name" value="${x.name}" required></label></div><label><input type="checkbox" name="active" ${x.active?raw('checked'):''}> Activo</label>`,onSubmit:async fd=>{await PUT('/api/lawyers/'+x.id,{name:fd.get('name'),active:fd.has('active')});viewLawyers();}});};
    actions['law-reset']=el=>modal({title:'Restablecer contraseña',body:html`<div class="field"><label>Nueva contraseña temporal<div class="pw-row"><input name="password" type="password" minlength="8" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></label></div>`,onSubmit:async fd=>{await POST('/api/lawyers/'+el.dataset.id+'/reset-password',{password:fd.get('password')});toast('Contraseña temporal guardada.','ok');}});
  }

  // ================= ADMIN: resumen =================
  async function viewResumen() {
    const [d, info] = await Promise.all([GET('/api/admin/dashboard'), GET('/api/admin/info')]);
    const empty = d.participants === 0 && d.jurors === 0;
    main().innerHTML = html`${pageHead('Resumen')}
      <section class="event-banner"><img src="${eventImage()}" alt="Imagen del evento"><div><p class="eyebrow">COORDINACIÓN DEL FESTIVAL</p><h2>${eventName()}</h2><p>Gestione participantes, jurados y resultados desde un solo lugar.</p></div></section>
      <div class="stats">
        <div class="stat"><b>${d.approved}</b><span>participantes aprobados (de ${d.participants})</span></div>
        <div class="stat"><b>${d.jurors}</b><span>jurados activos</span></div>
        <div class="stat"><b>${d.categories}</b><span>categorías activas</span></div>
        <div class="stat"><b>${d.evaluations}</b><span>evaluaciones guardadas</span></div>
      </div>
      <div class="notice">Rúbrica, fórmula de consolidación y desempate son <b>configurables</b> y están pendientes de aprobación oficial (documento de requerimientos, secciones 6 y 10). Revíselas en <a href="#/rubrica">Rúbrica</a> y <a href="#/ajustes">Ajustes</a> antes de abrir una ronda.</div>
      <div class="card"><h2>Conectar los equipos de los jurados</h2>
        <p>En cada computadora de jurado abra la aplicación, elija <b>Modo jurado</b> y escriba una de estas direcciones (los equipos deben estar en la misma red/Wi‑Fi que este):</p>
        ${info.addresses.length ? info.addresses.map(a => html`<p class="addr"><span class="mono">http://${a}:${info.port}</span></p>`) : html`<p class="notice err">No se detectó ninguna red. Conecte este equipo a la red del evento.</p>`}
        <p class="small muted">Si Windows pregunta por el Firewall la primera vez, permita el acceso en <b>redes privadas</b>.<br>Base de datos y respaldos: <span class="mono">${info.dataDir}</span></p>
        <div class="actions"><button class="btn secondary" data-act="backup">Respaldar ahora</button></div></div>
      <div class="card"><h2>Rondas</h2>${roundsTable(d.rounds, false)}</div>
      ${empty ? html`<div class="card"><h2>¿Quiere probar la aplicación?</h2><p>Puede cargar categorías, participantes y jurados <b>ficticios</b> de ejemplo para ensayar el flujo completo. Podrá eliminarlos antes del evento real.</p>
        <button class="btn gold" data-act="demo">Cargar datos de ejemplo</button></div>` : ''}`.s;
  }
  actions.backup = async () => { const r = await POST('/api/backup'); toast('Respaldo creado: ' + r.file, 'ok'); };
  actions.demo = async () => {
    if (!await ask({ title: 'Cargar datos de ejemplo', message: 'Se crearán 8 categorías, 8 participantes ficticios, 3 jurados (usuarios jurado1, jurado2, jurado3 con contraseña temporal «jurado1234») y una ronda abierta.', confirm: 'Cargar' })) return;
    const cats = {};
    await POST('/api/categories/festival-defaults');
    for (const c of await GET('/api/categories')) if (c.active) cats[c.name]=c.id;
    const k = Object.keys(cats);
    const ppl = [['Camila Rojas', 'Cami', 'Color Esperanza', k[0]], ['Mateo Vargas', null, 'Volver a Empezar', k[0]], ['Sofía Jiménez', 'Sofi', 'Latidos', k[1]], ['Daniel Mora', null, 'Mi Fuerza', k[1]],
    ['Laura Campos', null, 'Gracias a la Vida', k[2]], ['Andrés Solano', 'Andy', 'Libre', k[2]], ['Marta Quesada', null, 'Resistiré', k[4]], ['Jorge Araya', null, 'Hoy', k[5]]];
    let turn = 1;
    for (const [full_name, artistic_name, song, c] of ppl) await POST('/api/participants', { full_name, artistic_name, song, artist: 'Intérprete original', category_id: cats[c], status: 'aprobado', turn: turn++ });
    for (let i = 1; i <= 3; i++) await POST('/api/jurors', { username: 'jurado' + i, name: 'Jurado ' + i + ' (ejemplo)', password: 'jurado1234', category_ids: Object.values(cats) });
    const r = await POST('/api/rounds', { name: 'Ronda de prueba' }); await POST(`/api/rounds/${r.id}/open`);
    toast('Datos de ejemplo cargados.', 'ok'); route();
  };

  function roundsTable(rounds, withActions) {
    if (!rounds.length) return html`<p class="muted">Todavía no hay rondas.</p>`;
    return html`<div class="table-wrap"><table><thead><tr><th>Ronda</th><th>Estado</th><th>Abierta</th><th>Cerrada</th>${withActions ? html`<th></th>` : ''}</tr></thead><tbody>
      ${rounds.map(r => html`<tr><td><b>${r.name}</b></td><td><span class="badge ${ROUND_CLASS[r.status]}">${ROUND_LABEL[r.status]}</span></td><td>${r.opened_at || '—'}</td><td>${r.closed_at || '—'}</td>
      ${withActions ? html`<td class="actions" style="justify-content:flex-end">
        ${r.status === 'preparada' ? html`<button class="btn small" data-act="round-open" data-id="${r.id}">Abrir</button><button class="btn small danger" data-act="round-del" data-id="${r.id}">Eliminar</button>` : ''}
        ${r.status === 'abierta' ? html`<button class="btn small gold" data-act="round-close" data-id="${r.id}">Cerrar ronda</button>` : ''}
        ${r.status === 'cerrada' ? html`<button class="btn small secondary" data-act="round-reopen" data-id="${r.id}">Reabrir…</button>` : ''}
        <a class="btn small secondary" href="#/resultados/${r.id}">Resultados</a></td>` : ''}</tr>`)}</tbody></table></div>`;
  }

  // ================= ADMIN: participantes =================
  let P = { list: [], cats: [] };
  async function viewParticipantes() {
    [P.list, P.cats] = await Promise.all([GET('/api/participants'), GET('/api/categories')]);
    main().innerHTML = html`${pageHead('Participantes', html`<button class="btn secondary" data-act="p-import">Importar CSV</button><button class="btn" data-act="p-new">Agregar participante</button>`)}
      <p class="muted">Solo se guardan datos artísticos. Los documentos médicos <b>no</b> se almacenan en esta aplicación (RNF‑02): la validación documental se hace en el módulo de inscripción. Únicamente los participantes <b>aprobados</b> con categoría llegan a los jurados.</p>
      <div class="card no-print"><div class="grid3">
        <div><label for="fq">Buscar</label><input id="fq" type="search" placeholder="Nombre, código o canción"></div>
        <div><label for="fs">Estado</label><select id="fs"><option value="">Todos</option>${Object.entries(STATUS_LABEL).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></div>
        <div><label for="fc">Categoría</label><select id="fc"><option value="">Todas</option>${P.cats.map(c => html`<option value="${c.id}">${c.name}</option>`)}</select></div></div></div>
      <div id="plist"></div>`.s;
    ['fq', 'fs', 'fc'].forEach(id => $('#' + id).addEventListener('input', drawParticipants));
    drawParticipants();
  }
  function drawParticipants() {
    const q = $('#fq').value.trim().toLowerCase(), st = $('#fs').value, c = $('#fc').value;
    const rows = P.list.filter(p => (!st || p.status === st) && (!c || String(p.category_id) === c) &&
      (!q || [p.code, p.full_name, p.song, p.musical_genre].join(' ').toLowerCase().includes(q)));
    $('#plist').innerHTML = !rows.length ? html`<div class="card empty">No hay participantes que mostrar.</div>`.s :
      html`<div class="table-wrap"><table><thead><tr><th>Código</th><th>Participante</th><th>Canción</th><th>Categoría</th><th>Estado</th><th class="num">Turno</th><th></th></tr></thead><tbody>
      ${rows.map(p => html`<tr><td class="mono">${p.code}</td><td><b>${p.full_name}</b></td>
        <td>${p.song || 'Por definir'}${p.musical_genre ? html`<br><span class="small muted">${p.musical_genre}</span>` : ''}${p.artist ? html`<br><span class="small muted">${p.artist}</span>` : ''}</td><td>${p.category_name || html`<span class="badge warn">Sin categoría</span>`}</td>
        <td><span class="badge ${STATUS_CLASS[p.status]}">${STATUS_LABEL[p.status]}</span></td><td class="num">${p.turn ?? '—'}</td>
        <td class="actions" style="justify-content:flex-end"><button class="btn small secondary" data-act="p-edit" data-id="${p.id}">Editar</button>
        <button class="btn small danger" data-act="p-del" data-id="${p.id}">Eliminar</button></td></tr>`)}</tbody></table></div>`.s;
  }
  function participantForm(p = {}) {
    return html`<div class="grid2"><div class="field"><label for="f1">Nombre completo *</label><input id="f1" name="full_name" required value="${p.full_name || ''}"></div>
      <div class="field"><label for="f2">Género musical (opcional)</label><input id="f2" name="musical_genre" maxlength="100" placeholder="Balada, pop, ranchera…" value="${p.musical_genre || ''}"></div></div>
      <div class="grid2"><div class="field"><label for="f3">Canción (opcional)</label><input id="f3" name="song" value="${p.song || ''}"></div>
      <div class="field"><label for="f4">Artista original</label><input id="f4" name="artist" value="${p.artist || ''}"></div></div>
      <div class="field"><label for="modality">Modalidad de audición</label><select id="modality" name="modality">${[['','Por definir'],['capela','A capela'],['instrumento','Con instrumento musical']].map(([v,l])=>html`<option value="${v}" ${(p.modality || '') === v ? raw('selected') : ''}>${l}</option>`)}</select></div>
      <div class="grid3"><div class="field"><label for="f5">Categoría</label><select id="f5" name="category_id"><option value="">— Sin categoría —</option>
        ${P.cats.filter(c => c.active || c.id === p.category_id).map(c => html`<option value="${c.id}" ${c.id === p.category_id ? raw('selected') : ''}>${c.name}</option>`)}</select></div>
      <div class="field"><label for="f6">Estado</label><select id="f6" name="status">${Object.entries(STATUS_LABEL).map(([k, v]) => html`<option value="${k}" ${(p.status || 'aprobado') === k ? raw('selected') : ''}>${v}</option>`)}</select></div>
      <div class="field"><label for="f7">Turno</label><input id="f7" name="turn" type="number" min="1" step="1" value="${p.turn ?? ''}"></div></div>
      <div class="field"><label for="f8">Código (opcional; se genera solo)</label><input id="f8" name="code" value="${p.code || ''}"></div>`;
  }
  const pBody = fd => Object.fromEntries(['code', 'full_name', 'song', 'artist', 'category_id', 'status', 'turn','musical_genre','modality'].map(k => [k, fd.get(k)]));
  actions['p-new'] = () => modal({ title: 'Agregar participante', body: participantForm(), onSubmit: async fd => { await POST('/api/participants', pBody(fd)); toast('Participante agregado.', 'ok'); viewParticipantes(); } });
  actions['p-edit'] = el => {
    const p = P.list.find(x => x.id === Number(el.dataset.id));
    modal({ title: 'Editar participante', body: participantForm(p), onSubmit: async fd => { await PUT('/api/participants/' + p.id, pBody(fd)); toast('Cambios guardados.', 'ok'); viewParticipantes(); } });
  };
  actions['p-del'] = async el => {
    const p = P.list.find(x => x.id === Number(el.dataset.id));
    if (!await ask({ title: 'Eliminar participante', message: `¿Eliminar a ${p.artistic_name || p.full_name} (${p.code})? Esta acción no se puede deshacer.`, confirm: 'Eliminar', danger: true })) return;
    await DEL('/api/participants/' + p.id); toast('Participante eliminado.', 'ok'); viewParticipantes();
  };

  // --- importación CSV ---
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
  const COLS = { codigo: 'code', code: 'code', nombre: 'full_name', nombrecompleto: 'full_name', participante: 'full_name', nombreartistico: 'artistic_name', artistico: 'artistic_name',
    genero: 'musical_genre', generomusical: 'musical_genre', modalidad: 'modality', cancion: 'song', artista: 'artist', artistaoriginal: 'artist', categoria: 'category', estado: 'status', turno: 'turn' };
  function parseCSV(text) {
    text = text.replace(/^﻿/, '');
    const first = text.split(/\r?\n/)[0] || '';
    const delim = [';', '\t', ','].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === delim) { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(c => c.trim())) rows.push(row); row = []; }
      else cur += ch;
    }
    row.push(cur); if (row.some(c => c.trim())) rows.push(row);
    if (rows.length < 2) return [];
    const keys = rows[0].map(h => COLS[norm(h)] || null);
    return rows.slice(1).map(r => { const o = {}; keys.forEach((k, i) => { if (k) o[k] = (r[i] || '').trim(); }); return o; });
  }
  actions['p-import'] = () => modal({
    title: 'Importar participantes desde CSV', submit: 'Importar',
    body: html`<p>Columnas reconocidas: <span class="mono">codigo, nombre, cancion, artista, genero musical, modalidad (capela o instrumento), categoria, estado, turno</span>. La categoría debe existir con el mismo nombre. Si el código ya existe, se actualiza. Funciona con CSV exportado desde Excel (coma o punto y coma).</p>
      <p><a href="#" data-act="p-template">Descargar plantilla</a></p>
      <div class="field"><label for="csvf">Archivo CSV</label><input id="csvf" type="file" accept=".csv,text/csv,text/plain"></div>
      <div class="field"><label for="csvt">…o pegue el contenido aquí</label><textarea id="csvt" name="csv" rows="6" class="mono"></textarea></div>`,
    onSubmit: async fd => {
      const rows = parseCSV(String(fd.get('csv') || ''));
      if (!rows.length) throw new Error('No se encontraron filas. Verifique que la primera fila tenga los encabezados.');
      const r = await POST('/api/participants/import', { rows });
      closeModal();
      modal({ title: 'Resultado de la importación', body: html`<p><b>${r.created}</b> creados · <b>${r.updated}</b> actualizados · <b>${r.errors.length}</b> con error.</p>
        ${r.errors.length ? html`<div class="notice err"><ul>${r.errors.map(e => html`<li>Fila ${e.row}: ${e.error}</li>`)}</ul></div>` : ''}` });
      viewParticipantes();
    }
  });
  document.addEventListener('change', e => {
    if (e.target.id !== 'csvf' || !e.target.files[0]) return;
    const rd = new FileReader(); rd.onload = () => { $('#csvt').value = rd.result; }; rd.readAsText(e.target.files[0], 'utf-8');
  });
  actions['p-template'] = () => {
    const csv = '﻿codigo;nombre;cancion;artista;genero musical;modalidad;categoria;estado;turno\r\n;Nombre Apellido;Título de la canción;Artista original;Balada;capela;Adulto - Amateur;aprobado;1\r\n';
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'plantilla-participantes.csv'; a.click();
  };

  // ================= ADMIN: categorías =================
  let CATS = [];
  async function viewCategorias() {
    CATS = await GET('/api/categories');
    main().innerHTML = html`${pageHead('Categorías', html`<button class="btn secondary" data-act="c-defaults">Cargar 8 categorías del festival</button> <button class="btn" data-act="c-new">Nueva categoría</button>`)}
      <div class="notice">Los rangos de edad y el cruce edad/experiencia están <b>por definir</b> con la organización (RN‑08). Aquí puede configurarlos libremente; no cambian a los participantes ya asignados.</div>
      ${!CATS.length ? html`<div class="card empty">Aún no hay categorías.</div>` : html`<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Edad</th><th>Nivel</th><th>Estado</th><th></th></tr></thead><tbody>
      ${CATS.map(c => html`<tr><td><b>${c.name}</b></td><td>${c.min_age == null && c.max_age == null ? 'Todas' : `${c.min_age ?? 0} – ${c.max_age ?? '+'}`}</td><td>${LEVEL_LABEL[c.level] || LEGACY_LEVEL[c.level] || c.level}</td>
        <td><span class="badge ${c.active ? 'ok' : ''}">${c.active ? 'Activa' : 'Inactiva'}</span></td>
        <td class="actions" style="justify-content:flex-end"><button class="btn small secondary" data-act="c-edit" data-id="${c.id}">Editar</button><button class="btn small danger" data-act="c-del" data-id="${c.id}">Eliminar</button></td></tr>`)}</tbody></table></div>`}`.s;
  }
  const catForm = (c = {}) => html`<div class="field"><label for="cn">Nombre *</label><input id="cn" name="name" required value="${c.name || ''}"></div>
    <div class="grid3"><div class="field"><label for="c1">Edad mínima</label><input id="c1" name="min_age" type="number" min="0" max="120" value="${c.min_age ?? ''}"></div>
    <div class="field"><label for="c2">Edad máxima</label><input id="c2" name="max_age" type="number" min="0" max="120" value="${c.max_age ?? ''}"></div>
    <div class="field"><label for="c3">Nivel musical</label><select id="c3" name="level">${Object.entries(LEVEL_LABEL).map(([k, v]) => html`<option value="${k}" ${(c.level || 'todos') === k ? raw('selected') : ''}>${v}</option>`)}</select></div></div>
    <label class="check"><input type="checkbox" name="active" ${c.active === 0 ? '' : raw('checked')}> Categoría activa</label>`;
  const catBody = fd => ({ name: fd.get('name'), min_age: fd.get('min_age'), max_age: fd.get('max_age'), level: fd.get('level'), active: fd.get('active') === 'on' });
  actions['c-defaults'] = async () => { const r = await POST('/api/categories/festival-defaults'); toast(r.created+' categorías nuevas. Las anteriores se conservan.', 'ok'); viewCategorias(); };
  actions['c-new'] = () => modal({ title: 'Nueva categoría', body: catForm(), onSubmit: async fd => { await POST('/api/categories', catBody(fd)); viewCategorias(); } });
  actions['c-edit'] = el => { const c = CATS.find(x => x.id === Number(el.dataset.id)); modal({ title: 'Editar categoría', body: catForm(c), onSubmit: async fd => { await PUT('/api/categories/' + c.id, catBody(fd)); viewCategorias(); } }); };
  actions['c-del'] = async el => {
    const c = CATS.find(x => x.id === Number(el.dataset.id));
    if (!await ask({ title: 'Eliminar categoría', message: `¿Eliminar «${c.name}»?`, confirm: 'Eliminar', danger: true })) return;
    await DEL('/api/categories/' + c.id); viewCategorias();
  };

  // ================= ADMIN: jurados =================
  let J = { list: [], cats: [] };
  async function viewJurados() {
    [J.list, J.cats] = await Promise.all([GET('/api/jurors'), GET('/api/categories')]);
    const cname = id => (J.cats.find(c => c.id === id) || {}).name;
    main().innerHTML = html`${pageHead('Jurados', html`<button class="btn" data-act="j-new">Nuevo jurado</button>`)}
      <p class="muted">Cada jurado tiene usuario y contraseña propios, y solo ve a los participantes aprobados de las categorías que usted le asigne. Nunca ve información médica.</p>
      ${!J.list.length ? html`<div class="card empty">Aún no hay jurados.</div>` : html`<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Usuario</th><th>Categorías asignadas</th><th>Estado</th><th></th></tr></thead><tbody>
      ${J.list.map(j => html`<tr><td><b>${j.name}</b></td><td class="mono">${j.username}</td><td>${j.category_ids.length ? j.category_ids.map(id => html`<span class="badge">${cname(id)}</span> `) : html`<span class="badge warn">Ninguna</span>`}</td>
        <td><span class="badge ${j.active ? 'ok' : ''}">${j.active ? 'Activo' : 'Inactivo'}</span></td>
        <td class="actions" style="justify-content:flex-end"><button class="btn small secondary" data-act="j-edit" data-id="${j.id}">Editar</button><button class="btn small secondary" data-act="j-pass" data-id="${j.id}">Nueva contraseña</button></td></tr>`)}</tbody></table></div>`}`.s;
  }
  const catChecks = sel => html`<div class="field"><label>Categorías que evaluará</label><div class="checks">${J.cats.filter(c => c.active).map(c => html`<label class="check"><input type="checkbox" name="category_ids" value="${c.id}" ${sel.includes(c.id) ? raw('checked') : ''}> ${c.name}</label>`)}</div></div>`;
  actions['j-new'] = () => modal({
    title: 'Nuevo jurado', body: html`<div class="field"><label for="jn">Nombre completo *</label><input id="jn" name="name" required></div>
    <div class="grid2"><div class="field"><label for="ju">Usuario *</label><input id="ju" name="username" required pattern="[A-Za-z0-9._\\-]{3,30}" autocapitalize="none"></div>
    <div class="field"><label for="jp">Contraseña temporal *</label><input id="jp" name="password" required minlength="8"></div></div>
    <p class="small muted">El jurado deberá cambiar esta contraseña en su primer ingreso.</p>${catChecks([])}`,
    onSubmit: async fd => { await POST('/api/jurors', { name: fd.get('name'), username: fd.get('username'), password: fd.get('password'), category_ids: fd.getAll('category_ids').map(Number) }); toast('Jurado creado.', 'ok'); viewJurados(); }
  });
  actions['j-edit'] = el => {
    const j = J.list.find(x => x.id === Number(el.dataset.id));
    modal({
      title: 'Editar jurado', body: html`<div class="field"><label for="jn">Nombre completo *</label><input id="jn" name="name" required value="${j.name}"></div>
      <p class="small muted">Usuario: <span class="mono">${j.username}</span></p>${catChecks(j.category_ids)}
      <label class="check"><input type="checkbox" name="active" ${j.active ? raw('checked') : ''}> Jurado activo (puede iniciar sesión)</label>`,
      onSubmit: async fd => { await PUT('/api/jurors/' + j.id, { name: fd.get('name'), active: fd.get('active') === 'on', category_ids: fd.getAll('category_ids').map(Number) }); viewJurados(); }
    });
  };
  actions['j-pass'] = el => {
    const j = J.list.find(x => x.id === Number(el.dataset.id));
    modal({
      title: 'Nueva contraseña temporal', body: html`<p>Para <b>${j.name}</b>. Deberá cambiarla al entrar.</p><div class="field"><label for="jp">Contraseña temporal (mínimo 8)</label><input id="jp" name="password" required minlength="8"></div>`,
      onSubmit: async fd => { await POST(`/api/jurors/${j.id}/reset-password`, { password: fd.get('password') }); toast('Contraseña restablecida.', 'ok'); }
    });
  };

  // ================= ADMIN: rúbrica =================
  async function viewRubrica() {
    const [crit, d] = await Promise.all([GET('/api/criteria'), GET('/api/admin/dashboard')]);
    const locked = d.rounds.some(r=>r.status==='abierta');
    let rows = crit.map(c => ({ name: c.name, max: c.weight }));
    const sync = () => { $$('[data-crit]').forEach((tr, i) => { rows[i] = { name: $('.cn', tr).value, max: $('.cm', tr).value }; }); };
    const total = () => rows.reduce((a, r) => a + (Number(r.max) || 0), 0);
    const draw = () => {
      $('#crit').innerHTML = html`<div class="table-wrap"><table><thead><tr><th>#</th><th>Criterio</th><th class="num">Ponderación (%)</th><th></th></tr></thead><tbody>
      ${rows.map((r, i) => html`<tr data-crit><td>${i + 1}</td><td><input class="cn" aria-label="Nombre del criterio ${i + 1}" value="${r.name}" ${locked ? raw('disabled') : ''}></td>
        <td class="num"><input class="cm" aria-label="Máximo del criterio ${i + 1}" type="number" min="0.5" step="0.5" value="${r.max}" style="width:7rem;text-align:right" ${locked ? raw('disabled') : ''}></td>
        <td class="actions" style="justify-content:flex-end">${locked ? '' : html`<button class="btn small secondary" data-act="cr-up" data-i="${i}" aria-label="Subir">↑</button><button class="btn small secondary" data-act="cr-down" data-i="${i}" aria-label="Bajar">↓</button><button class="btn small danger" data-act="cr-del" data-i="${i}" aria-label="Quitar">✕</button>`}</td></tr>`)}
      <tr><td></td><td><b>TOTAL</b></td><td class="num"><b id="crit-total">${fmt(total())}</b></td><td></td></tr></tbody></table></div>`.s;
      $$('.cm').forEach(el => el.addEventListener('input', () => { sync(); $('#crit-total').textContent = fmt(total()); }));
    };
    main().innerHTML = html`${pageHead('Rúbrica de calificación', locked ? '' : html`<button class="btn secondary" data-act="cr-add">Agregar criterio</button><button class="btn" data-act="cr-save">Guardar rúbrica</button>`)}
      <div class="notice">La rúbrica precargada es el <b>ejemplo ilustrativo</b> del documento de requerimientos (sección 6) y <b>no está aprobada</b>. Ajústela a lo que decida la organización antes de iniciar la evaluación.</div>
      ${locked ? html`<div class="notice err">Hay rondas abiertas. Cierre las rondas antes de editar la rúbrica de futuras rondas.</div>` : ''}
      <div id="crit"></div><p class="small muted">Cada criterio se califica del 1 al 10. Las ponderaciones deben sumar 100%. Los cambios se aplican solo a nuevas rondas.</p>`.s;
    draw();
    actions['cr-add'] = () => { sync(); rows.push({ name: '', max: 10 }); draw(); };
    actions['cr-del'] = el => { sync(); rows.splice(Number(el.dataset.i), 1); draw(); };
    actions['cr-up'] = el => { sync(); const i = Number(el.dataset.i); if (i > 0) { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } };
    actions['cr-down'] = el => { sync(); const i = Number(el.dataset.i); if (i < rows.length - 1) { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); } };
    actions['cr-save'] = async () => { sync(); await PUT('/api/criteria', { criteria: rows.map(r => ({ name: r.name, weight: Number(r.max) })) }); toast('Rúbrica guardada.', 'ok'); viewRubrica(); };
  }

  // ================= ADMIN: rondas =================
  let ROUNDS = [];
  async function viewRondas() {
    ROUNDS = await GET('/api/rounds');
    main().innerHTML = html`${pageHead('Rondas', html`<button class="btn" data-act="r-new">Nueva ronda</button>`)}
      <p class="muted">Un jurado solo puede registrar o corregir calificaciones mientras la ronda está <b>abierta</b>. Al <b>cerrarla</b>, las notas quedan bloqueadas (RF‑35). Reabrir es excepcional y queda en auditoría con su motivo.</p>
      ${roundsTable(ROUNDS, true)}`.s;
  }
  actions['r-new'] = () => modal({
    title: 'Nueva ronda', body: html`<div class="field"><label for="rn">Nombre (p. ej. Eliminatoria, Semifinal, Final)</label><input id="rn" name="name" required></div>`,
    onSubmit: async fd => { await POST('/api/rounds', { name: fd.get('name') }); viewRondas(); }
  });
  actions['round-open'] = async el => { await POST(`/api/rounds/${el.dataset.id}/open`); toast('Ronda abierta: los jurados ya pueden votar.', 'ok'); viewRondas(); };
  actions['round-close'] = async el => {
    const r = ROUNDS.find(x => x.id === Number(el.dataset.id));
    if (!await ask({ title: 'Cerrar ronda', message: `¿Cerrar «${r.name}»? Los jurados ya no podrán registrar ni modificar calificaciones.`, confirm: 'Cerrar ronda' })) return;
    await POST(`/api/rounds/${r.id}/close`); toast('Ronda cerrada.', 'ok'); viewRondas();
  };
  actions['round-reopen'] = async el => {
    const r = ROUNDS.find(x => x.id === Number(el.dataset.id));
    const reason = await ask({ title: 'Reabrir ronda (excepcional)', message: `«${r.name}» está cerrada. Reabrirla permite modificar calificaciones.`, confirm: 'Reabrir', withReason: true });
    if (!reason) return;
    await POST(`/api/rounds/${r.id}/reopen`, { reason }); toast('Ronda reabierta.', 'ok'); viewRondas();
  };
  actions['round-del'] = async el => {
    if (!await ask({ title: 'Eliminar ronda', message: '¿Eliminar esta ronda?', confirm: 'Eliminar', danger: true })) return;
    await DEL('/api/rounds/' + el.dataset.id); viewRondas();
  };

  // ================= ADMIN: resultados =================
  async function viewResultados(args) {
    const rounds = await GET('/api/rounds');
    if (!rounds.length) { main().innerHTML = html`${pageHead('Resultados')}<div class="card empty">Cree una ronda en la sección Rondas.</div>`.s; return; }
    const pick = Number(args && args[0]) || (rounds.find(r => r.status === 'abierta') || rounds[rounds.length - 1]).id;
    const load = async () => {
      const [res, prog] = await Promise.all([GET('/api/results?round=' + pick), GET('/api/progress?round=' + pick)]);
      if (!$('#res')) return;
      $('#res').innerHTML = resultsHtml(res, prog).s;
    };
    main().innerHTML = html`${pageHead('Resultados', html`<select id="rsel" aria-label="Ronda" style="width:auto">${rounds.map(r => html`<option value="${r.id}" ${r.id === pick ? raw('selected') : ''}>${r.name} (${ROUND_LABEL[r.status]})</option>`)}</select>
      <a class="btn secondary" href="/api/results/export?round=${pick}">Descargar Excel</a><a class="btn" href="#/acta/${pick}">Acta imprimible</a>`)}<div id="res"><p class="muted">Cargando…</p></div>`.s;
    $('#rsel').addEventListener('change', e => { location.hash = '#/resultados/' + e.target.value; });
    await load();
    if (rounds.find(r => r.id === pick).status === 'abierta') setTimer(() => load().catch(() => { }), 10000);
  }
  function resultsHtml(res, prog) {
    const { settings, criteria, rows, round } = res;
    const groups = new Map();
    for (const r of rows) { const k = r.category_name || '(sin categoría)'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    for (const l of groups.values()) l.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.code.localeCompare(b.code));
    const anyTie = rows.some(r => r.tied);
    return html`<p class="muted">Escala: ${round.score_scale === 10 ? '1–10' : 'histórica'} · Fórmula: <b>${settings.consolidation === 'suma' ? 'suma de jurados' : 'promedio de jurados'}</b> · Desempate: <b>${settings.tie_break === 'criterios' ? 'por criterios, en orden de la rúbrica' : 'ninguno (se marca el empate)'}</b> · <i>pendientes de aprobación oficial</i>. ${round.status === 'abierta' ? 'Se actualiza cada 10 s.' : ''}</p>
      ${anyTie ? html`<div class="notice">Hay empates sin resolver. Defina el criterio de desempate aprobado en <a href="#/ajustes">Ajustes</a>.</div>` : ''}
      <div class="card"><h2>Avance de los jurados</h2>${!prog.jurors.length ? html`<p class="muted">No hay jurados activos.</p>` : prog.jurors.map(j => {
      const pct = j.assigned ? Math.round(100 * j.done / j.assigned) : 0;
      return html`<div style="display:grid;grid-template-columns:200px 1fr 80px;gap:.8rem;align-items:center;margin:.35rem 0"><span>${j.name}</span><div class="bar ${pct === 100 ? 'done' : ''}" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></div><span class="num small">${j.done} / ${j.assigned}</span></div>`;
    })}</div>
      ${!rows.length ? html`<div class="card empty">No hay participantes aprobados.</div>` : html`<div class="table-wrap"><table><thead><tr><th class="num">Pos.</th><th>Código</th><th>Participante</th><th>Canción</th><th class="num">Jurados</th>${criteria.map(c => html`<th class="num" title="Promedio sobre ${c.max_points}">${c.name}</th>`)}<th class="num">Final</th></tr></thead><tbody>
      ${[...groups].map(([cat, list]) => html`<tr class="group"><td colspan="${6 + criteria.length}">${cat}</td></tr>${list.map(r => html`<tr>
        <td class="num"><b>${r.rank ?? '—'}</b></td><td class="mono">${r.code}</td><td><b>${r.display_name}</b></td><td>${r.song}</td>
        <td class="num"><span class="badge ${r.complete ? 'ok' : 'warn'}">${r.evaluations}/${r.expected || '?'}</span></td>
        ${criteria.map(c => html`<td class="num">${fmt(r.criteria[c.id])}</td>`)}
        <td class="num"><b>${fmt(r.final)}</b> ${r.tied ? html`<span class="badge err">Empate</span>` : ''}</td></tr>`)}`)}</tbody></table></div>`}`;
  }

  // ---------- acta imprimible ----------
  async function viewActa(args) {
    const id = Number(args[0]);
    const [res, jurors] = await Promise.all([GET('/api/results?round=' + id), GET('/api/jurors')]);
    const { settings, criteria, rows, round } = res;
    const groups = new Map();
    for (const r of rows) { const k = r.category_name || '(sin categoría)'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    for (const l of groups.values()) l.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.code.localeCompare(b.code));
    main().innerHTML = html`${pageHead('Acta de resultados', html`<a class="btn secondary" href="#/resultados/${id}">Volver</a><button class="btn" data-act="print">Imprimir / Guardar PDF</button>`)}
      ${round.status !== 'cerrada' ? html`<div class="notice no-print">La ronda aún no está cerrada: este documento es <b>provisional</b>.</div>` : ''}
      <div class="acta"><h1>${settings.festival_name}</h1><h2 style="text-align:center">Acta de resultados — ${round.name}</h2>
      <p style="text-align:center" class="muted">Fecha de emisión: ${new Date().toLocaleString('es-CR')} · Estado de la ronda: ${ROUND_LABEL[round.status]}<br>Escala: ${round.score_scale === 10 ? '1–10' : 'histórica'} · Fórmula: ${settings.consolidation === 'suma' ? 'suma' : 'promedio'} de las calificaciones de los jurados</p>
      ${[...groups].map(([cat, list]) => html`<h3>${cat}</h3><div class="table-wrap"><table><thead><tr><th class="num">Pos.</th><th>Código</th><th>Participante</th><th>Canción</th><th class="num">Puntaje final</th></tr></thead><tbody>
        ${list.map(r => html`<tr><td class="num">${r.rank ?? '—'}</td><td>${r.code}</td><td>${r.display_name}</td><td>${r.song}</td><td class="num"><b>${fmt(r.final)}</b>${r.tied ? ' (empate)' : ''}</td></tr>`)}</tbody></table></div>`)}
      <div class="sign">${jurors.filter(j => j.active).map(j => html`<div>${j.name}<br><span class="small">Jurado</span></div>`)}<div>Coordinación del festival</div></div></div>`.s;
  }
  actions.print = () => window.print();

  // ================= ADMIN: auditoría / ajustes =================
  async function viewAuditoria() {
    const rows = await GET('/api/audit?limit=500');
    main().innerHTML = html`${pageHead('Auditoría')}<p class="muted">Registro de quién hizo qué y cuándo (RF‑36). Se muestran los últimos 500 eventos.</p>
      <div class="card no-print"><label for="aq">Filtrar</label><input id="aq" type="search" placeholder="Usuario, acción…"></div><div id="alist"></div>`.s;
    const draw = () => {
      const q = $('#aq').value.toLowerCase();
      const f = rows.filter(r => !q || JSON.stringify(r).toLowerCase().includes(q));
      $('#alist').innerHTML = html`<div class="table-wrap"><table><thead><tr><th>Fecha y hora</th><th>Usuario</th><th>Acción</th><th>Entidad</th><th>Detalle</th></tr></thead><tbody>
      ${f.map(r => html`<tr><td class="mono">${r.ts}</td><td>${r.username || '—'}</td><td><b>${r.action}</b></td><td>${r.entity || ''} ${r.entity_id || ''}</td><td class="small muted" style="max-width:420px;word-break:break-word">${r.detail || ''}</td></tr>`)}</tbody></table></div>`.s;
    };
    $('#aq').addEventListener('input', draw); draw();
  }

  async function viewAjustes() {
    const s = await GET('/api/settings'); const info = await GET('/api/admin/info'); const recovery=await GET('/api/recovery-status');
    main().innerHTML = html`${pageHead('Ajustes')}
      <form class="card" data-form="save-settings"><h2>Reglas de evaluación</h2>
        <div class="notice">Estas reglas están <b>pendientes de aprobación</b> por la organización (preguntas 5 y 6 del documento). Cualquier cambio queda en auditoría.</div>
        <div class="grid2"><div class="field"><label for="s1">Calificación final de cada participante</label><select id="s1" name="consolidation">
          <option value="promedio" ${s.consolidation === 'promedio' ? raw('selected') : ''}>Promedio de los jurados</option><option value="suma" ${s.consolidation === 'suma' ? raw('selected') : ''}>Suma de los jurados</option></select></div>
        <div class="field"><label for="s2">Desempate</label><select id="s2" name="tie_break">
          <option value="criterios" ${s.tie_break === 'criterios' ? raw('selected') : ''}>Mayor puntaje en los criterios, en el orden de la rúbrica</option><option value="ninguno" ${s.tie_break === 'ninguno' ? raw('selected') : ''}>Ninguno (solo marcar el empate)</option></select></div></div>
        <div class="field"><label for="s3">Nombre del festival (aparece en pantalla y reportes)</label><input id="s3" name="festival_name" value="${s.festival_name}"></div>
        <button class="btn">Guardar ajustes</button></form>
      <form class="card" data-form="branding"><h2>Identidad visual</h2><img class="settings-art" src="${eventImage()}" alt="Imagen actual"><div class="field"><label>Imagen del evento (PNG o JPG, máximo 1 MB)<input type="file" name="image" accept="image/png,image/jpeg"></label></div><div class="field"><label>Color principal<input type="color" name="color" value="${s.event_color || '#6949bb'}"></label></div><button class="btn">Guardar imagen y color</button> <button type="button" class="btn secondary" data-act="reset-brand">Restaurar imagen original</button></form>
      <div class="card"><h2>Recuperación del administrador</h2><p>Correo: ${recovery.configured?'Configurado en el servidor':'Pendiente de configurar en el servidor'}. La recuperación requiere Internet.</p><p>Como respaldo de emergencia, genere un código de un solo uso y guárdelo fuera de esta computadora. Generar uno nuevo invalida el anterior.</p><button class="btn secondary" data-act="recovery-code">Generar código de recuperación</button></div>
      <div class="card"><h2>Seguridad de los datos</h2><p>Los votos se guardan en la base de datos SQLite de este equipo con escritura sincronizada; se hace una copia automática al iniciar, cada 10 minutos y al cerrar la aplicación.</p>
        <p class="small muted">Carpeta: <span class="mono">${info.dataDir}</span></p><button class="btn secondary" data-act="backup">Respaldar ahora</button>
        <button class="btn secondary" data-act="pw">Cambiar mi contraseña</button></div>`.s;
  }
  actions['save-settings'] = async (f, fd) => { state.settings = await PUT('/api/settings', { consolidation: fd.get('consolidation'), tie_break: fd.get('tie_break'), festival_name: fd.get('festival_name') }); updateTitle(); toast('Ajustes guardados.', 'ok'); route(); };
  actions.branding = async (f,fd) => { const file=fd.get('image'); const body={event_color:fd.get('color')}; if(file && file.size){if(file.size>1024*1024 || !['image/png','image/jpeg'].includes(file.type))throw new Error('Seleccione PNG o JPG de máximo 1 MB.');body.event_image=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(file);});} state.settings=await PUT('/api/branding',body);applyBrand();route();toast('Identidad actualizada.','ok'); };
  actions['reset-brand']=async()=>{state.settings=await PUT('/api/branding',{event_color:'#6949bb',event_image:''});applyBrand();route();};
  actions['recovery-code']=()=>modal({title:'Generar código',body:html`<div class="field"><label>Contraseña actual<div class="pw-row"><input name="current" type="password" required><button type="button" class="btn secondary" data-act="toggle-local-pw" aria-pressed="false">Mostrar</button></div></label></div>`,onSubmit:async fd=>{const r=await POST('/api/recovery-code',{current:fd.get('current')});setTimeout(()=>modal({title:'Guarde este código ahora',body:html`<p>Solo se muestra una vez. Guárdelo en un lugar seguro.</p><div class="field"><input readonly value="${r.code}" aria-label="Código de recuperación"></div>`}),50);}});
  actions.pw = () => { clearTimer(); passwordView(false); };

  // ================= JURADO =================
  const QKEY = 'fv_queue';
  const readQ = () => { try { return JSON.parse(localStorage.getItem(QKEY) || '[]'); } catch { return []; } };
  const writeQ = q => { try { localStorage.setItem(QKEY, JSON.stringify(q)); } catch { /* sin almacenamiento */ } updateConn(); };
  const myQ = () => readQ().filter(x => state.user && x.user_id === state.user.id);
  function enqueue(item) { const q = readQ().filter(x => !(x.user_id === item.user_id && x.round_id === item.round_id && x.participant_id === item.participant_id)); q.push(item); writeQ(q); }
  let flushing = false;
  async function flushQueue() {
    if (flushing || !state.user || state.user.role !== 'jurado') return;
    flushing = true;
    try {
      for (const it of myQ()) {
        try {
          await PUT('/api/jury/evaluation', { round_id: it.round_id, participant_id: it.participant_id, scores: it.scores, comments: it.comments });
          writeQ(readQ().filter(x => x !== it && !(x.user_id === it.user_id && x.round_id === it.round_id && x.participant_id === it.participant_id)));
          toast('Se envió una calificación guardada sin conexión.', 'ok');
        } catch (e) {
          if (e instanceof NetError || (e instanceof ApiError && e.status === 401)) break;
          writeQ(readQ().filter(x => !(x.user_id === it.user_id && x.round_id === it.round_id && x.participant_id === it.participant_id)));
          toast('Una calificación guardada sin conexión fue rechazada: ' + e.message, 'err');
        }
      }
    } finally { flushing = false; updateConn(); }
  }
  function updateConn() {
    let el = $('#conn');
    const n = state.user ? myQ().length : 0;
    if (!n) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'conn'; el.className = 'conn'; document.body.appendChild(el); }
    el.innerHTML = html`<div class="notice err" style="margin:0"><b>${n} calificación(es) sin enviar.</b> Están guardadas en este equipo y se reenviarán solas.
      <button class="btn small" data-act="q-flush">Reintentar ahora</button></div>`.s;
  }
  actions['q-flush'] = () => flushQueue();
  setInterval(flushQueue, 5000);

  const jurorState = { round: null, cat: '', filter: 'pendientes' };

  async function viewJurado() {
    const rounds = (await GET('/api/rounds')).filter(r => r.status === 'abierta');
    if (!rounds.length) {
      main().innerHTML = html`<h1>Hola, ${state.user.name}</h1><div class="card"><h2>No hay una ronda abierta</h2><p>Espere la indicación de la coordinación. Esta pantalla se actualiza sola.</p></div>`.s;
      setTimer(() => viewJurado().catch(() => { }), 8000);
      return;
    }
    if (!rounds.find(r => r.id === jurorState.round)) jurorState.round = rounds[0].id;
    const data = await GET('/api/jury/participants?round=' + jurorState.round);
    const queued = new Set(myQ().filter(x => x.round_id === jurorState.round).map(x => x.participant_id));
    const cats = [...new Map(data.participants.map(p => [p.category_id, p.category_name])).entries()];
    if (jurorState.cat && !cats.find(([id]) => String(id) === jurorState.cat)) jurorState.cat = '';
    const visible = data.participants.filter(p => (!jurorState.cat || String(p.category_id) === jurorState.cat) &&
      (jurorState.filter === 'todos' || (jurorState.filter === 'pendientes' ? (p.my_total == null && !queued.has(p.id)) : (p.my_total != null || queued.has(p.id)))));
    const done = data.participants.filter(p => p.my_total != null || queued.has(p.id)).length;
    main().innerHTML = html`<div class="page-head"><h1>Hola, ${state.user.name}</h1>
      <div class="actions">${rounds.length > 1 ? html`<select id="jr" aria-label="Ronda" style="width:auto">${rounds.map(r => html`<option value="${r.id}" ${r.id === jurorState.round ? raw('selected') : ''}>${r.name}</option>`)}</select>` : html`<span class="badge ok">${data.round.name} · abierta</span>`}
      <button class="btn secondary small" data-act="pw">Cambiar contraseña</button></div></div>
      <section class="jury-progress"><p class="eyebrow">MI PROGRESO</p><h2>${done} de ${data.participants.length} participantes</h2><p>${data.participants.length-done} por evaluar · Incluye pendientes de envío</p></section>
      <div class="bar ${done === data.participants.length && done ? 'done' : ''}"><i style="width:${data.participants.length ? 100 * done / data.participants.length : 0}%"></i></div>
      <div class="chips" role="group" aria-label="Filtrar por categoría">
        <button class="chip" data-act="jcat" data-v="" aria-pressed="${jurorState.cat === ''}">Todas las categorías</button>
        ${cats.map(([id, n]) => html`<button class="chip" data-act="jcat" data-v="${id}" aria-pressed="${jurorState.cat === String(id)}">${n}</button>`)}</div>
      <div class="chips" role="group" aria-label="Filtrar por estado">${[['todos', 'Todos'], ['pendientes', 'Por evaluar'], ['hechos', 'Evaluados']].map(([k, l]) => html`<button class="chip" data-act="jfil" data-v="${k}" aria-pressed="${jurorState.filter === k}">${l}</button>`)}</div>
      ${!visible.length ? html`<div class="card empty">${data.participants.length ? 'No hay participantes con ese filtro.' : 'No tiene participantes asignados en esta ronda. Consulte con la coordinación.'}</div>` :
        html`<div class="pcards">${visible.map(p => {
          const isDone = p.my_total != null, q = queued.has(p.id);
          return html`<button class="pcard ${isDone || q ? 'done' : ''}" data-act="jopen" data-id="${p.id}">
          <span class="code"><span>${p.code}</span><span>${p.turn ? 'Turno ' + p.turn : ''}</span></span><span class="nm">${p.display_name}</span>
          <span class="sg">♪ ${p.song}${p.artist ? html` <span class="muted">— ${p.artist}</span>` : ''}</span><span class="small muted">${p.category_name}${p.musical_genre ? ' · '+p.musical_genre : ''}</span>
          <span class="st">${q ? html`<span class="badge err">Sin enviar · guardada en este equipo</span>` : isDone ? html`<span class="badge ok">✓ Evaluado · ${fmt(p.my_total)} / ${fmt(p.my_total_max)}</span>` : html`<span class="badge warn">Por evaluar</span>`}</span></button>`;
        })}</div>`}`.s;
    const sel = $('#jr'); if (sel) sel.addEventListener('change', e => { jurorState.round = Number(e.target.value); viewJurado(); });
    window.__jury = data;
  }
  actions.jcat = el => { jurorState.cat = el.dataset.v; viewJurado(); };
  actions.jfil = el => { jurorState.filter = el.dataset.v; viewJurado(); };
  actions.jopen = el => { location.hash = `#/evaluar/${jurorState.round}/${el.dataset.id}`; };

  async function viewEvaluar(roundId, participantId) {
    const [crit, data, existing] = await Promise.all([GET('/api/criteria?round=' + roundId), GET('/api/jury/participants?round=' + roundId), GET(`/api/jury/evaluation?round=${roundId}&participant=${participantId}`)]);
    const p = data.participants.find(x => x.id === participantId);
    if (!p) { toast('Ese participante no está disponible.', 'err'); location.hash = '#/jurado'; return; }
    const queued = myQ().find(x => x.round_id === roundId && x.participant_id === participantId);
    const prev = queued ? { scores: queued.scores, comments: queued.comments } : existing;
    const open = data.round.status === 'abierta';
    const weighted = data.round.score_scale === 10;
    const min = weighted ? 1 : 0;
    const totalMax = weighted ? 10 : crit.reduce((a,c)=>a+c.max_points,0);
    const calc = values => crit.reduce((a,c)=>a+(Number(values[c.id])||0)*(weighted?c.weight/100:1),0);
    const val = c => prev && prev.scores && prev.scores[c.id] != null ? prev.scores[c.id] : '';
    main().innerHTML = html`<p><a href="#/jurado">← Volver a la lista</a></p>
      <div class="eval-head"><div class="meta">${p.code} · ${p.category_name}${p.turn ? ' · Turno ' + p.turn : ''}</div><h1>${p.display_name}</h1><div class="meta">♪ ${p.song || 'Por definir'}${p.artist ? ' — ' + p.artist : ''}${p.musical_genre ? ' · '+p.musical_genre : ''}</div></div>
      ${!open ? html`<div class="notice err">Esta ronda está cerrada: solo puede consultar su calificación.</div>` : ''}
      ${existing ? html`<div class="notice info">Ya calificó a este participante (${fmt(existing.total)} / ${fmt(existing.total_max)}). Puede corregirla mientras la ronda esté abierta.</div>` : ''}
      <form id="evalform" data-form="eval-save" novalidate>${crit.map(c => html`<div class="crit" data-cid="${c.id}">
        <div><div class="cname">${c.name}</div><div class="cmax">de ${min} a ${c.max_points} puntos ${weighted ? '· Peso '+c.weight+'%' : ''}</div></div>
        <div class="cin"><button type="button" class="step" data-act="step" data-d="-1" aria-label="Restar un punto a ${c.name}" ${open ? '' : raw('disabled')}>−</button>
          <input type="number" inputmode="decimal" min="${min}" max="${c.max_points}" step="0.5" value="${val(c)}" placeholder="0" aria-label="Puntos de ${c.name}" data-max="${c.max_points}" ${open ? '' : raw('disabled')}>
          <button type="button" class="step" data-act="step" data-d="1" aria-label="Sumar un punto a ${c.name}" ${open ? '' : raw('disabled')}>+</button></div>
        <input type="range" min="${min}" max="${c.max_points}" step="0.5" value="${val(c) === '' ? min : val(c)}" aria-hidden="true" tabindex="-1" ${open ? '' : raw('disabled')}></div>`)}
      <div class="field"><label for="cm">Comentario (opcional, solo lo ve la organización)</label><textarea id="cm" rows="2" maxlength="1000" ${open ? '' : raw('disabled')}>${(prev && prev.comments) || ''}</textarea></div>
      <p class="notice err" id="everr" hidden></p>
      <div class="total-bar"><div class="tot"><small class="total-label">PUNTAJE TOTAL</small><span id="tot">0</span> <small>/ ${fmt(totalMax)}</small></div>
        ${open ? html`<button type="submit" class="btn secondary big" data-next="0">Guardar</button><button type="submit" class="btn big" data-next="1">Guardar y siguiente</button>` : ''}</div></form>`.s;
    const form = $('#evalform');
    const recalc = () => { let t = 0; $$('.crit', form).forEach(r => { const v = parseFloat($('input[type=number]', r).value); if (Number.isFinite(v)) t += v * (weighted ? crit.find(c=>c.id===Number(r.dataset.cid)).weight/100 : 1); }); $('#tot').textContent = fmt(t); };
    form.addEventListener('input', e => {
      const row = e.target.closest('.crit'); if (!row) return;
      const num = $('input[type=number]', row), rng = $('input[type=range]', row);
      if (e.target === rng) num.value = rng.value; else rng.value = num.value === '' ? min : num.value;
      recalc();
    });
    actions.step = el => {
      const row = el.closest('.crit'), num = $('input[type=number]', row), max = Number(num.dataset.max);
      const cur = parseFloat(num.value) || 0; num.value = Math.min(max, Math.max(min, cur + Number(el.dataset.d)));
      num.dispatchEvent(new Event('input', { bubbles: true }));
    };
    let nextFlag = false;
    $$('button[type=submit]', form).forEach(b => b.addEventListener('click', () => { nextFlag = b.dataset.next === '1'; }));
    actions['eval-save'] = async () => {
      const err = $('#everr'); err.hidden = true;
      const scores = {};
      for (const c of crit) {
        const input = $(`.crit[data-cid="${c.id}"] input[type=number]`, form);
        const v = input.value.trim() === '' ? NaN : Number(input.value);
        if (!Number.isFinite(v)) { err.textContent = `Falta el puntaje de «${c.name}».`; err.hidden = false; input.focus(); return; }
        if (v < min || v > c.max_points) { err.textContent = `«${c.name}» debe estar entre ${min} y ${c.max_points}.`; err.hidden = false; input.focus(); return; }
        if (Math.round(v * 2) / 2 !== v) { err.textContent = `«${c.name}» solo admite enteros o medios puntos.`; err.hidden = false; input.focus(); return; }
        scores[c.id] = v;
      }
      if (!await ask({title:'Confirmar evaluación',message:`${p.display_name}: ${fmt(calc(scores))} / ${fmt(totalMax)} puntos. ¿Guardar esta calificación?`,confirm:'Confirmar'})) return;
      const payload = { round_id: roundId, participant_id: participantId, scores, comments: $('#cm').value };
      let saved = false, offline = false;
      try { await PUT('/api/jury/evaluation', payload); saved = true; toast('Calificación guardada.', 'ok'); }
      catch (e) {
        if (e instanceof NetError) { offline = true; enqueue({ ...payload, user_id: state.user.id, ts: Date.now() }); toast('Sin conexión: la calificación quedó guardada en este equipo y se enviará sola.', 'err'); saved = true; }
        else throw e;
      }
      if (!saved) return;
      if (queued && !offline) writeQ(readQ().filter(x => x !== queued && !(x.user_id === state.user.id && x.round_id === roundId && x.participant_id === participantId)));
      if (nextFlag) {
        const q = new Set(myQ().map(x => x.participant_id)); const list = data.participants;
        const idx = list.findIndex(x => x.id === participantId);
        const nxt = [...list.slice(idx + 1), ...list.slice(0, idx)].find(x => x.my_total == null && !q.has(x.id));
        if (nxt) { location.hash = `#/evaluar/${roundId}/${nxt.id}`; return; }
        toast('No quedan participantes por evaluar.', 'ok');
      }
      location.hash = '#/jurado';
    };
    recalc();
  }

  async function checkNetwork(){const el=$('#network-status');if(!el)return;try{await GET('/api/ping');el.textContent='● Conectado';el.classList.remove('offline');}catch{el.textContent='● Sin conexión';el.classList.add('offline');}}
  setInterval(checkNetwork,5000);
  // ================= inicio =================
  boot();
})();

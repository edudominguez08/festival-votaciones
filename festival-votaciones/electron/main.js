'use strict';
const { app, BrowserWindow, Menu, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setName('Festival Votaciones');
if (!app.requestSingleInstanceLock()) { app.quit(); }

const DEFAULT_PORT = 3737;
let win = null;
let backend = null;        // servidor + base de datos (solo en modo principal)

// ---------- configuración local de este equipo ----------
const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
const dataDir = () => path.join(app.getPath('userData'), 'datos');
const loadCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { return null; } };
const saveCfg = c => { fs.mkdirSync(path.dirname(cfgFile()), { recursive: true }); fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2)); };
const lan = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

function normalizeUrl(input, port = DEFAULT_PORT) {
  let s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('Escriba la dirección del equipo principal.');
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  const u = new URL(s);
  if (!u.port) u.port = String(port);
  return `${u.protocol}//${u.hostname}:${u.port}`;
}

async function ping(url) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
  try {
    const r = await fetch(url + '/api/ping', { signal: ctl.signal });
    const j = await r.json();
    return j && j.app === 'festival-votaciones';
  } catch { return false; } finally { clearTimeout(t); }
}

// ---------- ventana ----------
function createWindow() {
  if (win && !win.isDestroyed()) return win;
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 600, show: false,
    title: 'Festival Votaciones', backgroundColor: '#f6f3fc',
    icon: path.join(__dirname, '..', 'public', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.once('ready-to-show', () => { if(win && !win.isDestroyed()) win.show(); });
  win.webContents.on('did-finish-load',()=>{if(win&&!win.isDestroyed())win.show();});
  setTimeout(()=>{if(win&&!win.isDestroyed()&&!win.isVisible())win.show();},4000);
  win.on('closed', () => { win = null; });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    const cur = win.webContents.getURL();
    try { if (url.startsWith('file:') || new URL(url).origin === new URL(cur).origin) return; } catch { /* continuar */ }
    e.preventDefault();
  });
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || url.startsWith('file:')) return;   // -3 = cancelado
    const cfg = loadCfg();
    if (cfg && cfg.mode === 'jurado') win.loadFile(path.join(__dirname, 'error.html'));
  });
  return win;
}

const page = name => { createWindow().loadFile(path.join(__dirname, name)); };

async function stopBackend() {
  if (!backend) return;
  const b = backend; backend = null;
  try { await b.close(); } catch (e) { console.error('Error al cerrar servidor:', e); }
}

async function launch() {
  const cfg = loadCfg();
  if (!cfg) return page('setup.html');
  try {
    if (cfg.mode === 'principal') {
      if (!backend) {
        const { start } = require('../server/index');
        backend = await start({ dataDir: dataDir(), port: cfg.port || DEFAULT_PORT, adminPassword: cfg.pendingAdminPassword });
        if (cfg.pendingAdminPassword) { delete cfg.pendingAdminPassword; saveCfg(cfg); }
      }
      createWindow().loadURL(`http://localhost:${backend.port}/`);
    } else {
      createWindow().loadURL(cfg.serverUrl + '/');
    }
  } catch (e) {
    const msg = e && e.code === 'EADDRINUSE'
      ? `El puerto ${cfg.port || DEFAULT_PORT} ya está en uso. ¿Hay otra copia de la aplicación abierta? Elija otro puerto.`
      : 'No se pudo iniciar: ' + (e && e.message);
    dialog.showErrorBox('Festival Votaciones', msg);
    page('setup.html');
  }
}

// ---------- IPC (solo páginas locales: setup / error) ----------
ipcMain.handle('state', () => {
  const cfg = loadCfg() || {};
  return { cfg: { mode: cfg.mode, port: cfg.port || DEFAULT_PORT, serverUrl: cfg.serverUrl || '' }, firstRun: !fs.existsSync(path.join(dataDir(), 'festival.db')), addresses: lan(), version: app.getVersion() };
});
ipcMain.handle('save', async (_e, input) => {
  try {
    if (input.mode === 'jurado') {
      const url = normalizeUrl(input.serverUrl);
      if (!(await ping(url))) return { ok: false, error: `No se pudo conectar con ${url}. Verifique que el equipo principal esté encendido, con la aplicación abierta y en la misma red.` };
      await stopBackend();
      saveCfg({ mode: 'jurado', serverUrl: url });
    } else if (input.mode === 'principal') {
      const port = Number(input.port) || DEFAULT_PORT;
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, error: 'El puerto debe estar entre 1024 y 65535.' };
      const firstRun = !fs.existsSync(path.join(dataDir(), 'festival.db'));
      if (firstRun && String(input.adminPassword || '').length < 8) return { ok: false, error: 'Defina una contraseña de administrador de al menos 8 caracteres.' };
      await stopBackend();
      saveCfg({ mode: 'principal', port, pendingAdminPassword: firstRun ? String(input.adminPassword) : undefined });
    } else return { ok: false, error: 'Elija un modo.' };
    setImmediate(launch);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('retry', () => { setImmediate(launch); });
ipcMain.handle('change-mode', async () => { await stopBackend(); page('setup.html'); });

// ---------- menú ----------
function buildMenu() {
  const t = [
    { label: 'Archivo', submenu: [
      { label: 'Respaldar base de datos ahora', click: async () => {
        if (!backend) return dialog.showMessageBox({ message: 'Solo el equipo principal guarda la base de datos.' });
        const f = await backend.backup(); dialog.showMessageBox({ message: 'Respaldo creado:\n' + f });
      } },
      { label: 'Abrir carpeta de datos y respaldos', click: () => { fs.mkdirSync(dataDir(), { recursive: true }); shell.openPath(dataDir()); } },
      { type: 'separator' },
      { label: 'Cambiar modo o servidor…', click: async () => {
        const r = await dialog.showMessageBox({ type: 'question', buttons: ['Continuar', 'Cancelar'], defaultId: 1, cancelId: 1, message: '¿Cambiar el modo de este equipo?', detail: 'Si es el equipo principal, se detendrá el servidor y los jurados perderán la conexión. Los datos NO se borran.' });
        if (r.response === 0) { await stopBackend(); page('setup.html'); }
      } },
      { type: 'separator' }, { role: 'quit', label: 'Salir' } ] },
    { label: 'Ver', submenu: [{ role: 'reload', label: 'Recargar' }, { role: 'togglefullscreen', label: 'Pantalla completa' }, { type: 'separator' },
      { role: 'zoomIn', label: 'Acercar' }, { role: 'zoomOut', label: 'Alejar' }, { role: 'resetZoom', label: 'Tamaño normal' }] },
    { label: 'Ayuda', submenu: [{ label: 'Acerca de', click: () => dialog.showMessageBox({ message: 'Festival Votaciones', detail: `Versión ${app.getVersion()}\nAplicación de evaluación para jurados.` }) }] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(t));
}

// ---------- ciclo de vida ----------
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.whenReady().then(() => { if(!app.hasSingleInstanceLock())return; buildMenu(); launch(); }).catch(e=>dialog.showErrorBox('Festival Votaciones',String(e.message||e)));
app.on('window-all-closed', () => app.quit());
let quitting = false;
app.on('before-quit', async e => {
  if (backend && !quitting) {
    e.preventDefault(); quitting = true;
    await stopBackend();     // cierra la base y deja un respaldo final
    app.quit();
  }
});

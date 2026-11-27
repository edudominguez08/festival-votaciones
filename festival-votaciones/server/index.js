'use strict';
const path = require('path');
const { openDatabase, ensureAdmin, backupTo } = require('./db');
const { createApp, lanAddresses } = require('./app');

// Arranca la base de datos + servidor HTTP (accesible desde la red local).
async function start({ dataDir, port = 3737, host = '0.0.0.0', adminPassword, backupEveryMin = 10 }) {
  const dbFile = path.join(dataDir, 'festival.db');
  const backupDir = path.join(dataDir, 'respaldos');
  const db = openDatabase(dbFile);
  const generatedPassword = ensureAdmin(db, adminPassword);
  const app = createApp({ db, dataDir, port, backupDir });

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.once('error', reject);
  });
  const realPort = server.address().port;

  // Respaldo al iniciar y cada N minutos (RNF-07).
  backupTo(db, backupDir).catch(e => console.error('Respaldo falló:', e.message));
  const timer = backupEveryMin > 0 ? setInterval(() => backupTo(db, backupDir).catch(() => { }), backupEveryMin * 60 * 1000) : null;
  if (timer) timer.unref();

  return {
    db, server, port: realPort, dbFile, backupDir, generatedPassword, addresses: lanAddresses(),
    backup: () => backupTo(db, backupDir),
    async close() {
      if (timer) clearInterval(timer);
      await new Promise(r => server.close(r));
      server.closeAllConnections && server.closeAllConnections();
      try { await backupTo(db, backupDir); } catch { /* ignorar */ }
      db.close();
    }
  };
}

module.exports = { start };

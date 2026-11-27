'use strict';
// Uso para desarrollo / pruebas sin Electron:  npm run server
const path = require('path');
const { start } = require('./index');

start({
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'datos-dev'),
  port: Number(process.env.PORT) || 3737,
  adminPassword: process.env.ADMIN_PASSWORD
}).then(s => {
  console.log(`Servidor listo en http://localhost:${s.port}`);
  console.log('Direcciones en la red:', s.addresses.map(a => `http://${a}:${s.port}`).join(', ') || '(ninguna)');
  console.log('Base de datos:', s.dbFile);
  if (s.generatedPassword) console.log(`Usuario: admin   Contraseña temporal: ${s.generatedPassword}`);
}).catch(e => { console.error(e); process.exit(1); });

'use strict';
const $ = s => document.querySelector(s);
let st;
(async () => {
  st = await window.desktop.state();
  $('#addrs').textContent = st.addresses.length ? 'Los equipos de jurado usarán una de estas direcciones: ' + st.addresses.join(', ') : 'No se detectó red: conecte este equipo a la red del evento.';
  $('#port').value = st.cfg.port;
  if (!st.firstRun) { $('#pw-field').hidden = true; }
  if (st.cfg.serverUrl) $('#srv').value = st.cfg.serverUrl.replace(/^https?:\/\//, '');
  if (st.cfg.mode) document.querySelector(`input[value="${st.cfg.mode}"]`).checked = true;
  sync();
})();
function sync() {
  const m = (document.querySelector('input[name=mode]:checked') || {}).value;
  $('#p-fields').hidden = m !== 'principal'; $('#j-fields').hidden = m !== 'jurado';
}
document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', sync));
$('#f').addEventListener('submit', async e => {
  e.preventDefault();
  const mode = (document.querySelector('input[name=mode]:checked') || {}).value;
  const err = $('#err'); err.hidden = true;
  if (!mode) { err.textContent = 'Elija una de las dos opciones.'; err.hidden = false; return; }
  const btn = $('#go'); btn.disabled = true; btn.textContent = 'Conectando…';
  const r = await window.desktop.save({ mode, adminPassword: $('#pw').value, port: $('#port').value, serverUrl: $('#srv').value });
  if (!r.ok) { err.textContent = r.error; err.hidden = false; btn.disabled = false; btn.textContent = 'Continuar'; }
});

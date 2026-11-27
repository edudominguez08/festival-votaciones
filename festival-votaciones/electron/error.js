'use strict';
(async () => {
  const st = await window.desktop.state();
  document.getElementById('url').textContent = st.cfg.serverUrl;
  document.getElementById('retry').onclick = () => window.desktop.retry();
  document.getElementById('change').onclick = () => window.desktop.changeMode();
  setTimeout(() => window.desktop.retry(), 6000);   // reintento automático
})();

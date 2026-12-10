/* Appli installable sur le téléphone : manifeste, travail hors ligne, bouton « Installer ». Ne fait rien dans Alinote. */
(function () {
  if (!/^https?:$/.test(location.protocol) || (window.AliSync && window.AliSync.isAlinote)) return;
  const l = document.createElement('link'); l.rel = 'manifest'; l.href = 'manifest.webmanifest'; document.head.appendChild(l);
  const t = document.createElement('meta'); t.name = 'theme-color'; t.content = document.documentElement.dataset.theme || '#1E7B4E'; document.head.appendChild(t);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  let ev = null, btn = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); ev = e;
    if (btn) return;
    btn = document.createElement('button'); btn.type = 'button'; btn.textContent = '⬇ Installer l’appli';
    btn.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9998;border:0;border-radius:20px;padding:9px 15px;font:600 13.5px system-ui,sans-serif;background:#2e6bd8;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.25)';
    btn.onclick = async () => { if (!ev) return; ev.prompt(); try { await ev.userChoice; } catch (er) {} ev = null; btn.remove(); btn = null; };
    document.body.appendChild(btn);
  });
  window.addEventListener('appinstalled', () => { if (btn) { btn.remove(); btn = null; } });
})();

/* Alinote Sync — moteur de synchronisation commun à Courses et Recettes.
 * Les données vivent sur l'appareil (ouverture instantanée, marche hors réseau) ;
 * les modifications partent en arrière-plan vers le script Google qui les range dans le Drive.
 * Chaque donnée est un « enregistrement » (clé "type/id") : la modification la plus récente gagne.
 */
(function () {
  'use strict';
  const GKEY = 'alisync.global';
  const now = () => Date.now();
  const J = (v) => JSON.stringify(v === undefined ? null : v);
  const rd = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const wr = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const b64u = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64u = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));
  const isAlinote = !!(window.alinote || (window.parent && window.parent !== window && (() => { try { return window.parent.alinote; } catch (e) { return null; } })()));

  async function call(url, body) {
    const r = await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', cache: 'no-store' });
    if (!r.ok) throw new Error('http ' + r.status);
    let j; try { j = await r.json(); } catch (e) { throw new Error('reponse'); }
    if (!j || !j.ok) { const e = new Error((j && j.err) || 'erreur'); e.code = j && j.err; throw e; }
    return j;
  }

  /* ---------- adaptateur générique pour un objet { tableaux d'éléments + réglages } ---------- */
  function objAdapter(spec) {
    // spec = { arrays: { articles: { p: 'a', id: 'id' }, ... } } ; le reste des champs = réglages ("m/<champ>")
    const A = spec.arrays;
    return {
      toRecords(S) {
        const out = {};
        for (const f in S) {
          if (A[f]) { (S[f] || []).forEach((x) => { const id = x && x[A[f].id]; if (id != null && id !== '') out[A[f].p + '/' + id] = x; }); }
          else if (!(spec.skip || []).includes(f)) out['m/' + f] = S[f];
        }
        return out;
      },
      fromRecords(view, S) {
        const next = {};
        for (const f in A) {
          const p = A[f].p + '/', id = A[f].id, seen = new Set(), arr = [];
          (S[f] || []).forEach((x) => { const k = p + x[id]; if (k in view && !seen.has(k)) { arr.push(view[k]); seen.add(k); } });
          Object.keys(view).forEach((k) => { if (k.startsWith(p) && !seen.has(k)) { arr.push(view[k]); seen.add(k); } });
          next[f] = arr;
        }
        Object.keys(view).forEach((k) => { if (k.startsWith('m/')) next[k.slice(2)] = view[k]; });
        (spec.skip || []).forEach((f) => { if (f in S) next[f] = S[f]; });
        return next;
      }
    };
  }

  /* ---------- un moteur par appli ---------- */
  function create(opt) {
    const app = opt.app, SKEY = 'alisync.' + app;
    let st = rd(SKEY, null) || { key: '', rev: 0, base: {}, pend: {}, last: 0, mode: '' };
    let G = rd(GKEY, {}) || {};
    let busy = false, again = false, tPush = null, tPoll = null, status = 'off', errMsg = '', online = navigator.onLine !== false;
    const save = () => { if (!wr(SKEY, st)) errMsg = "Plus de place sur l'appareil"; };
    const url = () => G.u || '';
    const key = () => st.key || (st.adm ? G.admin : '') || '';
    const connected = () => !!(url() && key());

    // copie indépendante : l'appli peut modifier ses objets sans toucher à ce que le moteur connaît
    function view() { return JSON.parse(JSON.stringify(rawView())); }
    function rawView() {
      const v = {};
      for (const k in st.base) v[k] = st.base[k];
      for (const k in st.pend) { if (st.pend[k].v === null) delete v[k]; else v[k] = st.pend[k].v; }
      return v;
    }
    function setStatus(s, m) { status = s; if (m !== undefined) errMsg = m; paintPill(); if (opt.onStatus) opt.onStatus(s); }

    /* l'appli signale qu'elle a enregistré : on compare avec ce qu'on connaît et on note les différences */
    function changed() {
      if (!started || !connected() || st.mode === 'join') return;
      const cur = opt.toRecords(), v = rawView(), t = now();
      let n = 0;
      for (const k in cur) { const sc = J(cur[k]); if (sc !== J(v[k])) { st.pend[k] = { v: JSON.parse(sc), t }; n++; } }
      for (const k in v) { if (!(k in cur)) { st.pend[k] = { v: null, t }; n++; } }
      if (n) { save(); paintPill(); schedule(900); }
    }
    function schedule(ms) { clearTimeout(tPush); tPush = setTimeout(sync, ms); }

    async function sync() {
      if (!started) return;
      if (!connected()) { setStatus('off'); return; }
      if (busy) { again = true; return; }
      busy = true; again = false; let okSync = false;
      if (opt.beforeSync) { try { await opt.beforeSync(api); } catch (e) {} }
      const sent = Object.keys(st.pend).map((k) => ({ k, v: st.pend[k].v, t: st.pend[k].t }));
      setStatus('busy');
      try {
        const r = await call(url(), { a: 'sync', app, key: key(), since: st.rev, ch: sent });
        sent.forEach((c) => { const p = st.pend[c.k]; if (p && p.t === c.t) delete st.pend[c.k]; });
        let touched = false;
        if (st.mode === 'join') { st.base = {}; touched = true; }
        (r.ch || []).forEach((c) => {
          const p = st.pend[c.k];
          if (c.v === null) delete st.base[c.k]; else st.base[c.k] = c.v;
          if (!p || p.t <= c.t) { if (p) delete st.pend[c.k]; touched = true; }
        });
        const wasJoin = st.mode === 'join';
        st.rev = r.rev; st.last = now(); st.mode = '';
        save();
        if ((touched || wasJoin) && opt.applyRemote) { try { opt.applyRemote(view(), wasJoin); } catch (e) { console.error(e); } }
        online = true; okSync = true;
        setStatus(Object.keys(st.pend).length ? 'pending' : 'ok', '');
        if (opt.afterSync) { try { await opt.afterSync(api); } catch (e) {} }
      } catch (e) {
        online = navigator.onLine !== false && !/Failed to fetch|NetworkError|http 5/.test(String(e.message));
        if (e.code === 'cle') setStatus('error', "Lien d'invitation refusé : demande un nouveau lien.");
        else setStatus(online ? 'error' : 'offline', online ? 'Le script Google ne répond pas correctement.' : '');
      } finally {
        busy = false;
        if (okSync && (again || Object.keys(st.pend).some((k) => !sentHas(sent, k)))) schedule(400);
        else poll();
      }
    }
    const sentHas = (sent, k) => sent.some((c) => c.k === k && st.pend[k] && st.pend[k].t === c.t);

    function poll() {
      clearTimeout(tPoll);
      if (!connected()) return;
      const visible = document.visibilityState !== 'hidden';
      const ms = !online ? 30000 : (visible && document.hasFocus() ? 15000 : 60000);
      tPoll = setTimeout(sync, ms);
    }
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); else if (Object.keys(st.pend).length) sync(); });
    window.addEventListener('focus', () => sync());
    window.addEventListener('online', () => { online = true; sync(); });
    window.addEventListener('offline', () => { online = false; setStatus('offline'); });

    /* ---------- connexion ---------- */
    function joinFromLink(href) {
      const m = String(href || '').match(/[#&?]j=([A-Za-z0-9_-]+)/);
      if (!m) return false;
      try {
        const o = JSON.parse(unb64u(m[1]));
        if (!o.u || !o.k || (o.a && o.a !== app)) return false;
        G = rd(GKEY, {}) || {}; G.u = o.u; if (o.s) G.site = o.s; wr(GKEY, G);
        st = { key: o.k, rev: 0, base: {}, pend: {}, last: 0, mode: 'join' }; save();
        return true;
      } catch (e) { return false; }
    }
    async function setupAdmin(scriptUrl, site) {
      scriptUrl = scriptUrl.trim(); site = (site || '').trim().replace(/\/+$/, '');
      const p = await call(scriptUrl, { a: 'ping' });
      G = rd(GKEY, {}) || {};
      if (p.init && !(G.admin && G.u === scriptUrl)) throw new Error('deja');
      if (!p.init) { const r = await call(scriptUrl, { a: 'init' }); G.admin = r.admin; }
      G.u = scriptUrl; if (site) G.site = site; wr(GKEY, G);
      st = { key: '', adm: true, rev: 0, base: {}, pend: {}, last: 0, mode: '' }; save();
      changed(); // tout ce qui est sur ce PC part vers le Drive
      await sync();
    }
    async function connectExisting() {
      // un autre module d'Alinote est déjà relié : on relie celui-ci au même script.
      // Ce qui est sur ce PC et ce qui est déjà dans le Drive sont fusionnés.
      G = rd(GKEY, {}) || {};
      if (!G.u || !G.admin) return false;
      st = { key: '', adm: true, rev: 0, base: {}, pend: {}, last: 0, mode: '' }; save();
      changed(); await sync();
      return true;
    }
    function disconnect() { st = { key: '', rev: 0, base: {}, pend: {}, last: 0, mode: '' }; save(); setStatus('off'); }
    async function inviteLink() {
      G = rd(GKEY, {}) || {};
      let k = st.key;
      if (!k && st.adm && G.admin) { const r = await call(url(), { a: 'keys', key: G.admin }); k = r.keys[app]; }
      const site = (G.site || (location.protocol.startsWith('http') ? location.href.replace(/[#?].*$/, '').replace(/[^/]*$/, '').replace(/\/[^/]+\/$/, '') : '')).replace(/\/+$/, '');
      if (!site) throw new Error('site');
      return site + '/' + app + '/#j=' + b64u(JSON.stringify({ a: app, u: url(), k, s: site }));
    }
    async function renewInvite() {
      G = rd(GKEY, {}) || {};
      await call(url(), { a: 'newkey', app, key: G.admin });
      return inviteLink();
    }

    /* ---------- photos ---------- */
    async function photoPut(id, blob) {
      const b64 = await new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(String(f.result).split(',')[1]); f.onerror = rej; f.readAsDataURL(blob); });
      await call(url(), { a: 'pput', app, key: key(), id, b64, mime: blob.type || 'image/jpeg' });
    }
    async function photoGet(ids) {
      const r = await call(url(), { a: 'pget', app, key: key(), ids });
      const out = {};
      for (const id in r.photos || {}) {
        const p = r.photos[id], bin = atob(p.b64), u = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        out[id] = new Blob([u], { type: p.mime || 'image/jpeg' });
      }
      return out;
    }

    /* ---------- pastille d'état + panneau ---------- */
    let pill = null, panel = null;
    const LBL = { off: 'Synchro désactivée', ok: 'À jour', busy: 'Synchronisation…', pending: 'Modifications en attente', offline: 'Hors ligne', error: 'Problème de synchro' };
    const COL = { off: '#8a8f98', ok: '#2fbf71', busy: '#4ea8ff', pending: '#f0a030', offline: '#8a8f98', error: '#ff6b5e' };
    function css() {
      if (document.getElementById('alisync-css')) return;
      const s = document.createElement('style'); s.id = 'alisync-css';
      s.textContent = `
.as-pill{position:fixed;right:12px;bottom:12px;z-index:9998;display:flex;align-items:center;gap:7px;padding:7px 12px 7px 10px;border-radius:20px;border:1px solid rgba(128,128,128,.35);background:rgba(30,32,36,.92);color:#eef;font:600 12.5px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25);backdrop-filter:blur(6px)}
.as-pill i{width:9px;height:9px;border-radius:50%;flex:none}
.as-pill.busy i{animation:asp 1s infinite alternate}@keyframes asp{to{opacity:.3}}
.as-pill.min span{display:none}.as-pill.min{padding:8px}
.as-bg{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.45);display:grid;place-items:center;padding:14px}
.as-pan{background:#1d2024;color:#e9edf2;border:1px solid #343a42;border-radius:14px;max-width:460px;width:100%;padding:18px 18px 14px;font:14px/1.45 system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.45);max-height:calc(100vh - 28px);overflow:auto}
.as-pan h3{margin:0 0 6px;font-size:17px}.as-pan p{margin:6px 0;color:#b9c1cb}.as-pan b{color:#fff}
.as-pan label{display:block;font-size:12px;color:#9aa4b0;margin:10px 0 4px}
.as-pan input{width:100%;box-sizing:border-box;background:#121417;border:1px solid #3a414a;border-radius:9px;color:#fff;padding:9px 10px;font:13px system-ui,sans-serif}
.as-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
.as-btn{border:0;border-radius:9px;padding:9px 14px;font:600 13.5px system-ui,sans-serif;cursor:pointer;background:#2e6bd8;color:#fff}
.as-btn.g{background:#2b3038;color:#e9edf2}.as-btn.r{background:#4a2326;color:#ffb3ab}
.as-btn:disabled{opacity:.5;cursor:default}
.as-err{color:#ff9a8f!important}.as-ok{color:#6fdca0!important}
.as-link{word-break:break-all;background:#121417;border:1px solid #3a414a;border-radius:9px;padding:8px 10px;font:12px ui-monospace,monospace;color:#cfe;margin-top:6px}
.as-k{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:8px 0;font-size:13px}.as-k span:nth-child(odd){color:#9aa4b0}`;
      document.head.appendChild(s);
    }
    function paintPill() {
      if (opt.noPill) return;
      if (!document.body) return;
      css();
      if (!pill) { pill = document.createElement('button'); pill.type = 'button'; pill.className = 'as-pill'; pill.addEventListener('click', openPanel); document.body.appendChild(pill); }
      const n = Object.keys(st.pend).length;
      const s = connected() ? status : 'off';
      pill.className = 'as-pill ' + s + (s === 'ok' && !opt.pillLabel ? ' min' : '');
      pill.title = LBL[s] + (n ? ' (' + n + ')' : '') + (st.last ? ' — dernière synchro ' + new Date(st.last).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '');
      pill.innerHTML = `<i style="background:${COL[s]}"></i><span>${esc(LBL[s])}${n && s !== 'busy' ? ' · ' + n : ''}</span>`;
    }
    function close() { if (panel) { panel.remove(); panel = null; } }
    function openPanel() {
      css(); close();
      panel = document.createElement('div'); panel.className = 'as-bg';
      panel.addEventListener('click', (e) => { if (e.target === panel) close(); });
      panel.innerHTML = '<div class="as-pan" role="dialog" aria-modal="true"></div>';
      document.body.appendChild(panel);
      paintPanel();
    }
    function paintPanel(msg, cls) {
      if (!panel) return;
      const box = panel.firstChild, name = opt.label || app;
      G = rd(GKEY, {}) || {};
      const m = msg ? `<p class="${cls || ''}">${esc(msg)}</p>` : '';
      if (!connected()) {
        if (isAlinote && G.u && G.admin) {
          box.innerHTML = `<h3>Synchroniser ${esc(name)}</h3><p>Un autre module d'Alinote est déjà relié à ton Drive. Relie aussi celui-ci.</p>${m}<div class="as-row"><button class="as-btn" data-a="link">Relier ${esc(name)}</button><button class="as-btn g" data-a="x">Fermer</button></div>`;
        } else if (isAlinote) {
          box.innerHTML = `<h3>Synchroniser ${esc(name)}</h3><p>Colle les deux adresses obtenues en suivant le guide d'installation.</p>
<label>Adresse du script Google (se termine par /exec)</label><input id="as-u" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(G.u || '')}">
<label>Adresse du site des applis</label><input id="as-s" placeholder="https://ton-pseudo.github.io/alinote" value="${esc(G.site || '')}">${m}
<div class="as-row"><button class="as-btn" data-a="setup">Activer</button><button class="as-btn g" data-a="x">Fermer</button></div>
<p style="margin-top:12px;font-size:12.5px">Tu as reçu un lien d'invitation ? Colle-le ici :</p><input id="as-j" placeholder="https://…/#j=…"><div class="as-row"><button class="as-btn g" data-a="join">Rejoindre</button></div>`;
        } else {
          box.innerHTML = `<h3>${esc(name)}</h3><p>Pour commencer, ouvre le <b>lien d'invitation</b> qu'on t'a envoyé, ou colle-le ici :</p><input id="as-j" placeholder="https://…/#j=…">${m}<div class="as-row"><button class="as-btn" data-a="join">Rejoindre</button><button class="as-btn g" data-a="x">Fermer</button></div>`;
        }
      } else {
        const n = Object.keys(st.pend).length;
        box.innerHTML = `<h3>Synchronisation</h3>
<div class="as-k"><span>État</span><span><b style="color:${COL[status]}">${esc(LBL[status])}</b>${errMsg ? ' — ' + esc(errMsg) : ''}</span>
<span>Dernière synchro</span><span>${st.last ? esc(new Date(st.last).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })) : 'jamais'}</span>
<span>En attente</span><span>${n ? n + ' modification' + (n > 1 ? 's' : '') : 'rien'}</span></div>${m}
<div class="as-row"><button class="as-btn" data-a="now">Synchroniser maintenant</button><button class="as-btn g" data-a="inv">Inviter quelqu'un</button></div>
<div id="as-inv"></div>
<div class="as-row" style="margin-top:18px"><button class="as-btn g" data-a="x">Fermer</button>${st.adm && G.admin ? '<button class="as-btn g" data-a="renew" title="L\'ancien lien ne marchera plus">Nouveau lien d\'invitation</button>' : ''}<button class="as-btn r" data-a="off">Déconnecter cet appareil</button></div>`;
      }
      box.onclick = onPanel;
    }
    async function showInvite(p) {
      const z = panel && panel.querySelector('#as-inv'); if (!z) return;
      try {
        const link = await p;
        z.innerHTML = `<p style="margin-top:12px">Envoie ce lien à la personne : elle l'ouvre dans Chrome sur son téléphone, puis installe l'appli.</p><div class="as-link">${esc(link)}</div>
<div class="as-row">${navigator.share ? '<button class="as-btn" data-a="share">Partager</button>' : ''}<button class="as-btn g" data-a="copy">Copier le lien</button></div>`;
        z.dataset.link = link;
      } catch (e) { z.innerHTML = `<p class="as-err">${e.message === 'site' ? "Indique d'abord l'adresse du site (Déconnecter puis Activer)." : "Impossible d'obtenir le lien pour le moment (réseau ?)."}</p>`; }
    }
    async function onPanel(e) {
      const b = e.target.closest('[data-a]'); if (!b) return;
      const a = b.dataset.a, box = panel.firstChild;
      if (a === 'x') return close();
      if (a === 'now') { await sync(); return paintPanel(); }
      if (a === 'inv') return showInvite(inviteLink());
      if (a === 'renew') { if (!confirm("Créer un nouveau lien d'invitation ? Les personnes déjà invitées devront rouvrir le nouveau lien.")) return; return showInvite(renewInvite()); }
      if (a === 'copy') { const l = box.querySelector('#as-inv').dataset.link; try { await navigator.clipboard.writeText(l); b.textContent = 'Copié !'; } catch (er) { prompt('Copie ce lien :', l); } return; }
      if (a === 'share') { const l = box.querySelector('#as-inv').dataset.link; try { await navigator.share({ title: opt.label || app, text: 'Rejoins ' + (opt.label || app) + ' :', url: l }); } catch (er) {} return; }
      if (a === 'off') { if (!confirm('Déconnecter cet appareil de la synchronisation ? Les données restent sur l\'appareil et dans le Drive.')) return; disconnect(); return paintPanel(); }
      if (a === 'join') {
        const v = (box.querySelector('#as-j') || {}).value || '';
        if (!joinFromLink(v)) return paintPanel("Ce lien n'est pas un lien d'invitation pour " + (opt.label || app) + '.', 'as-err');
        paintPanel('Récupération des données…'); await sync(); return paintPanel(status === 'ok' ? 'C\'est relié !' : '', status === 'ok' ? 'as-ok' : '');
      }
      if (a === 'link') { b.disabled = true; try { await connectExisting(); paintPanel('Relié !', 'as-ok'); } catch (er) { paintPanel('Échec : ' + er.message, 'as-err'); } return; }
      if (a === 'setup') {
        const u = box.querySelector('#as-u').value, s = box.querySelector('#as-s').value;
        if (!/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(u.trim())) return paintPanel("L'adresse du script doit commencer par https://script.google.com/", 'as-err');
        b.disabled = true; b.textContent = 'Connexion…';
        try { await setupAdmin(u, s); paintPanel('Synchronisation activée : tes données sont dans ton Drive.', 'as-ok'); }
        catch (er) { paintPanel(er.message === 'deja' ? "Ce script est déjà activé depuis un autre appareil : utilise plutôt un lien d'invitation." : 'Connexion impossible : vérifie l\'adresse et que le script est déployé pour « Tout le monde ».', 'as-err'); }
      }
    }

    const api = {
      changed, sync, view, joinFromLink, setupAdmin, connectExisting, disconnect, inviteLink, photoPut, photoGet, openPanel,
      get connected() { return connected(); }, get status() { return status; }, get joining() { return st.mode === 'join'; }, get pending() { return Object.keys(st.pend).length; }
    };
    // lien d'invitation ouvert directement (ou collé dans la barre d'adresse alors que l'appli est ouverte)
    if (joinFromLink(location.hash)) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {} }
    window.addEventListener('hashchange', () => {
      if (!joinFromLink(location.hash)) return;
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
      close(); paintPill(); sync();
    });
    let started = false;
    const start = () => { if (started) return; started = true; paintPill(); if (connected()) sync(); };
    api.start = start;
    if (!opt.manualStart) { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else setTimeout(start, 0); }
    return api;
  }

  window.AliSync = { create, objAdapter, isAlinote };
})();

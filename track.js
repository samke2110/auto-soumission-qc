/*!
 * Auto-Soumission QC (un service de Focus AI) : mesure d'audience et consentement
 * (loi 25 du Québec). Aucun script externe : les événements vont dans notre
 * propre base (Supabase, région Canada), par l'API REST.
 *
 * 1. Tant que ENDPOINT ou KEY est vide : aucun appel réseau. Les événements
 *    restent dans window.gsqTrack.log et window.gsqLead() est rejetée
 *    avec l'erreur « backend_absent ».
 * 2. Sans consentement : événements anonymes, sans identifiant de visiteur ni
 *    code de prospect, avec un identifiant de session gardé en mémoire
 *    seulement. Rien n'est écrit dans le navigateur.
 * 3. Avec consentement : identifiant de visiteur (vid) dans localStorage et code
 *    de prospect (?c=) joint aux événements. Le choix est mémorisé.
 * 4. Le reste de la page passe par window.gsqTrack(nom, proprietes) et
 *    window.gsqLead(donnees).
 *
 * Pour vérifier : ajoutez ?gsq_debug=1 à l'adresse, puis lisez
 * window.gsqTrack.log dans la console.
 */
(function (window, document) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Configuration : la seule section à remplir                          */
  /* ------------------------------------------------------------------ */
  // URL du projet Supabase (ex. https://xxxx.supabase.co), sans barre finale.
  var ENDPOINT = 'https://xtsufoarowcpoaxjvoha.supabase.co';
  // Clé publique du projet (publishable ou anon). Elle permet seulement d'insérer.
  var KEY = 'sb_publishable_d5M7PzaJITfEUf1SCRbpiA_2MM1XN1P';

  if (window.gsqTrack && window.gsqTrack.__gsq) return; // déjà chargé

  var STORAGE_CONSENT = 'gsq_consent';
  var STORAGE_CODE = 'gsq_code';
  var STORAGE_VID = 'gsq_vid';
  var ACCEPT = 'accepte';
  var REFUSE = 'refuse';
  var FLUSH_MS = 5000;
  var BATCH_MAX = 50;
  var QUEUE_MAX = 500;

  function filled(v) { return typeof v === 'string' && v.replace(/\s/g, '') !== ''; }
  function safe(fn) { try { return fn(); } catch (e) { return undefined; } }
  function onReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }
  function backendReady() { return filled(ENDPOINT) && filled(KEY) && typeof window.fetch === 'function'; }
  function base() { return ENDPOINT.trim().replace(/\/+$/, ''); }
  function headers() {
    var k = KEY.trim();
    return {
      'apikey': k,
      'Authorization': 'Bearer ' + k,
      'Content-Type': 'application/json',
      'Prefer': 'return=minimal'
    };
  }
  function randomId() {
    var c = window.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var s = '';
    for (var i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }
  function cut(v, n) { return typeof v === 'string' ? v.slice(0, n) : null; }

  var debug = !!safe(function () { return /[?&]gsq_debug=1\b/.test(window.location.search); });
  var log = [];

  /* ------------------------------------------------------------------ */
  /* Consentement                                                        */
  /* ------------------------------------------------------------------ */
  var memoryConsent = null; // repli si localStorage est indisponible

  function readConsent() {
    var raw = safe(function () { return window.localStorage.getItem(STORAGE_CONSENT); });
    if (raw) {
      var parsed = safe(function () { return JSON.parse(raw); });
      if (parsed && (parsed.choix === ACCEPT || parsed.choix === REFUSE)) return parsed.choix;
    }
    return memoryConsent;
  }

  function writeConsent(choice) {
    memoryConsent = choice;
    safe(function () {
      window.localStorage.setItem(STORAGE_CONSENT, JSON.stringify({ choix: choice, date: new Date().toISOString(), version: 2 }));
    });
  }

  // Signal « Global Privacy Control » du navigateur : on le traite comme un refus,
  // sans déranger le visiteur avec un bandeau. Il peut toujours changer d'avis
  // par le lien « Gérer mes témoins ».
  var gpc = !!safe(function () { return window.navigator.globalPrivacyControl === true; });

  var consent = readConsent();
  function hasConsent() { return consent === ACCEPT; }

  /* ------------------------------------------------------------------ */
  /* Identifiants                                                        */
  /* ------------------------------------------------------------------ */
  // Session : en mémoire seulement, renouvelée à chaque chargement de page.
  var sid = randomId();

  // Visiteur : seulement après consentement, gardé dans localStorage.
  var vid = null;
  function loadVid() {
    if (!hasConsent()) { vid = null; return; }
    vid = safe(function () {
      var v = window.localStorage.getItem(STORAGE_VID);
      if (v && /^[A-Za-z0-9-]{8,64}$/.test(v)) return v;
      v = randomId();
      window.localStorage.setItem(STORAGE_VID, v);
      return v;
    }) || vid || randomId();
  }

  /* ------------------------------------------------------------------ */
  /* Code de prospect : ?c=<code opaque>                                 */
  /* ------------------------------------------------------------------ */
  // Le code reste en mémoire et est retiré de la barre d'adresse. Il n'est joint
  // aux événements qu'après consentement : un code qui désigne un prospect est
  // une donnée qui identifie.
  var prospectCode = null;
  safe(function () {
    var params = new URLSearchParams(window.location.search);
    if (!params.has('c')) return;
    var c = params.get('c') || '';
    if (/^[A-Za-z0-9_-]{3,64}$/.test(c)) prospectCode = c; // jamais un courriel ni un nom
    params.delete('c');
    var q = params.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (q ? '?' + q : '') + window.location.hash);
  });
  if (!prospectCode && hasConsent()) {
    prospectCode = safe(function () {
      var c = window.localStorage.getItem(STORAGE_CODE);
      return c && /^[A-Za-z0-9_-]{3,64}$/.test(c) ? c : null;
    }) || null;
  }
  function persistCode() {
    if (prospectCode && hasConsent()) safe(function () { window.localStorage.setItem(STORAGE_CODE, prospectCode); });
  }

  /* ------------------------------------------------------------------ */
  /* Envoi par lots vers /rest/v1/events                                 */
  /* ------------------------------------------------------------------ */
  var queue = [];

  function referrerHost() {
    return safe(function () {
      if (!document.referrer) return null;
      var u = new URL(document.referrer);
      return u.host === window.location.host ? null : u.host.slice(0, 200);
    }) || null;
  }
  var refHost = referrerHost();

  function flush() {
    if (!queue.length || !backendReady()) return;
    while (queue.length) {
      var batch = queue.splice(0, BATCH_MAX);
      safe(function () {
        window.fetch(base() + '/rest/v1/events', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify(batch),
          keepalive: true,
          credentials: 'omit'
        }).catch(function () { /* perdu : le suivi ne doit jamais gêner la page */ });
      });
    }
  }

  function enqueue(name, data) {
    if (!backendReady()) return;
    var props = data;
    var json = safe(function () { return JSON.stringify(props); }) || '{}';
    if (json.length >= 3500) props = { tronque: true };
    var row = {
      sid: sid,
      vid: hasConsent() ? vid : null,
      code: hasConsent() ? prospectCode : null,
      name: name.slice(0, 80),
      props: props,
      path: cut(safe(function () { return window.location.pathname; }) || '/', 200),
      ref: refHost,
      ua: cut(safe(function () { return window.navigator.userAgent; }) || null, 200),
      w: safe(function () { return Math.round(window.innerWidth); }) || null
    };
    queue.push(row);
    if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
    if (queue.length >= BATCH_MAX) flush();
  }

  if (backendReady()) {
    window.setInterval(flush, FLUSH_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flush();
    });
    window.addEventListener('pagehide', flush);
  }

  /* ------------------------------------------------------------------ */
  /* window.gsqTrack                                                     */
  /* ------------------------------------------------------------------ */
  function cleanProps(props) {
    var out = {};
    if (props && typeof props === 'object') {
      for (var k in props) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
        var v = props[k];
        if (v === null || v === undefined) continue;
        var t = typeof v;
        if (t === 'string') out[k] = v.slice(0, 300);
        else if (t === 'number' || t === 'boolean') out[k] = v;
      }
    }
    return out;
  }

  function gsqTrack(name, props) {
    try {
      if (typeof name !== 'string' || !name) return;
      var data = cleanProps(props);
      data.consentement = consent || 'aucun';
      data.ecran = window.innerWidth < 768 ? 'mobile' : 'ordinateur';

      var entry = { evenement: name, proprietes: data, heure: Date.now() };
      if (prospectCode && hasConsent()) entry.code = prospectCode;
      log.push(entry);
      if (log.length > 300) log.shift();
      if (debug && window.console && console.info) console.info('[gsqTrack]', name, data);

      enqueue(name, data);
    } catch (e) { /* le suivi ne doit jamais faire planter la page */ }
  }
  gsqTrack.__gsq = true;
  gsqTrack.log = log;
  gsqTrack.flush = flush;
  gsqTrack.prospectCode = function () { return prospectCode; };
  window.gsqTrack = gsqTrack;

  /* ------------------------------------------------------------------ */
  /* window.gsqLead : demande de bilan vers /rest/v1/leads               */
  /* ------------------------------------------------------------------ */
  var LEAD_FIELDS = ['nom', 'entreprise', 'courriel', 'tel', 'role', 'volume', 'estimateurs', 'logiciel', 'source'];

  function gsqLead(donnees) {
    if (!backendReady()) return Promise.reject(new Error('backend_absent'));
    try {
      var d = donnees || {};
      var row = {};
      LEAD_FIELDS.forEach(function (f) {
        var v = d[f];
        if (v === null || v === undefined || v === '') return;
        row[f] = String(v).trim().slice(0, 200);
      });
      // Le code de prospect est joint s'il est fourni ou si le visiteur a accepté.
      var code = d.code ? String(d.code).slice(0, 64) : (hasConsent() ? prospectCode : null);
      if (code) row.code = code;
      row.consent = d.consent === true;
      return window.fetch(base() + '/rest/v1/leads', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(row),
        keepalive: true,
        credentials: 'omit'
      }).then(function (res) {
        if (res.status === 201) {
          gsqTrack('form_submit', {});
          flush();
          return { ok: true };
        }
        throw new Error('lead_refuse_' + res.status);
      });
    } catch (e) {
      return Promise.reject(e);
    }
  }
  window.gsqLead = gsqLead;

  /* ------------------------------------------------------------------ */
  /* Bandeau de consentement                                             */
  /* ------------------------------------------------------------------ */
  var banner = null;
  var bannerObserver = null;

  var FONT = 'Archivo,system-ui,sans-serif';
  var BANNER_CSS = '' +
    '#gsq-consent{position:fixed;z-index:70;left:16px;bottom:16px;width:min(350px,calc(100vw - 32px));box-sizing:border-box;' +
      'padding:14px 16px 14px;border-radius:14px;background:#FFFFFF;color:#0D1B3E;border:1px solid #DFE3EC;' +
      'box-shadow:0 18px 40px -20px rgba(13,27,62,.35);font:400 14.5px/1.45 ' + FONT + '}' +
    '#gsq-consent *{box-sizing:border-box}' +
    '#gsq-consent h2{margin:0 0 6px;font:760 18px/1.2 ' + FONT + ';font-stretch:118%;letter-spacing:-0.02em;color:#0D1B3E}' +
    '#gsq-consent p{margin:0;color:#55607A}#gsq-consent strong{color:#0D1B3E;font-weight:650}' +
    '#gsq-consent a{color:#1740D6;text-decoration:underline;text-underline-offset:2px}' +
    '#gsq-consent .gsq-c-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}' +
    '#gsq-consent button{min-height:40px;padding:0 14px;border-radius:10px;border:1.5px solid #1740D6;background:#1740D6;color:#FFFFFF;' +
      'font:600 15px/1 ' + FONT + ';cursor:pointer}' +
    '#gsq-consent button:hover{background:#1236B8;border-color:#1236B8}' +
    '#gsq-consent button:focus-visible,#gsq-consent a:focus-visible{outline:3px solid #DDF247;outline-offset:2px}' +
    '#gsq-consent:focus{outline:none}' +
    '@media (max-width:759px),(max-height:520px){#gsq-consent{left:10px;right:10px;bottom:calc(10px + var(--gsq-bas,0px) + env(safe-area-inset-bottom,0px));width:auto;' +
      'padding:10px 12px;font-size:13.5px;line-height:1.35;display:flex;align-items:center;gap:10px}' +
      '#gsq-consent p{flex:1;min-width:0}#gsq-consent .gsq-c-long{display:none}' +
      '#gsq-consent .gsq-c-actions{margin-top:0;display:flex;gap:6px;flex:none}' +
      '#gsq-consent button{min-height:40px;padding:0 11px;font-size:14px}}' +
    '@media print{#gsq-consent{display:none}}';

  function setBannerHeight(px) {
    safe(function () { document.documentElement.style.setProperty('--gsq-consent-h', px + 'px'); });
  }

  function closeBanner() {
    if (bannerObserver) { safe(function () { bannerObserver.disconnect(); }); bannerObserver = null; }
    if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
    banner = null;
    setBannerHeight(0);
  }

  function openBanner(focus) {
    if (banner || !document.body) { if (banner && focus) banner.focus(); return; }
    if (!document.getElementById('gsq-consent-css')) {
      var style = document.createElement('style');
      style.id = 'gsq-consent-css';
      style.textContent = BANNER_CSS;
      document.head.appendChild(style);
    }
    banner = document.createElement('section');
    banner.id = 'gsq-consent';
    banner.setAttribute('aria-label', 'Témoins et mesure d’audience');
    banner.tabIndex = -1;
    banner.innerHTML =
      '<p><strong>Un témoin pour mesurer les visites\u00a0?</strong> <span class="gsq-c-long">Il relie vos visites entre elles, rien de plus. </span>Aucune publicité. ' +
      '<a href="confidentialite.html">Détails</a></p>' +
      '<div class="gsq-c-actions">' +
      '<button type="button" data-gsq-choix="' + REFUSE + '">Refuser</button>' +
      '<button type="button" data-gsq-choix="' + ACCEPT + '">Accepter</button>' +
      '</div>';
    banner.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-gsq-choix]') : null;
      if (btn) setConsent(btn.getAttribute('data-gsq-choix'));
    });
    document.body.insertBefore(banner, document.body.firstChild);
    setBannerHeight(banner.offsetHeight);
    if (window.ResizeObserver) {
      bannerObserver = new ResizeObserver(function () { if (banner) setBannerHeight(banner.offsetHeight); });
      bannerObserver.observe(banner);
    }
    if (focus) banner.focus();
  }

  function setConsent(choice) {
    if (choice !== ACCEPT && choice !== REFUSE) return;
    consent = choice;
    writeConsent(choice);
    closeBanner();
    if (choice === ACCEPT) {
      loadVid();
      persistCode();
    } else {
      vid = null;
      safe(function () { window.localStorage.removeItem(STORAGE_CODE); });
      safe(function () { window.localStorage.removeItem(STORAGE_VID); });
    }
    gsqTrack('consent_choice', { choix: choice });
    safe(function () { document.dispatchEvent(new CustomEvent('gsq:consent', { detail: { choix: choice } })); });
  }

  window.gsqConsent = {
    get: function () { return consent; },
    set: setConsent,
    open: function () { openBanner(true); }
  };

  /* ------------------------------------------------------------------ */
  /* Événements automatiques                                             */
  /* ------------------------------------------------------------------ */
  function text(el) { return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140) : ''; }

  function watchScroll() {
    var marks = [25, 50, 75, 100];
    var seen = {};
    var ticking = false;
    function measure() {
      ticking = false;
      var doc = document.documentElement;
      var total = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0) - window.innerHeight;
      var y = window.pageYOffset || doc.scrollTop || 0;
      var pct = total <= 0 ? 100 : Math.min(100, (y / total) * 100);
      for (var i = 0; i < marks.length; i++) {
        var m = marks[i];
        if (!seen[m] && pct >= (m === 100 ? 99 : m)) { seen[m] = true; gsqTrack('scroll_depth', { pourcentage: m }); }
      }
    }
    window.addEventListener('scroll', function () {
      if (!ticking) { ticking = true; (window.requestAnimationFrame || window.setTimeout)(measure); }
    }, { passive: true });
  }

  function watchClicks() {
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var cta = t.closest('[data-cta]');
      if (cta) gsqTrack('cta_click', { emplacement: cta.getAttribute('data-cta'), libelle: text(cta) });
      var opener = t.closest('[data-gsq-consent-open]');
      if (opener) { e.preventDefault(); openBanner(true); }
    }, true);
  }

  // Sections marquées data-gsq-view="pricing" : envoie « pricing_view » une fois.
  function watchSections() {
    var nodes = document.querySelectorAll('[data-gsq-view]');
    if (!nodes.length || !window.IntersectionObserver) return;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        io.unobserve(entry.target);
        gsqTrack(entry.target.getAttribute('data-gsq-view') + '_view', {});
      });
    }, { rootMargin: '0px 0px -35% 0px', threshold: 0 });
    Array.prototype.forEach.call(nodes, function (n) { io.observe(n); });
  }

  function watchFaq() {
    var opened = typeof WeakSet === 'function' ? new WeakSet() : null;
    document.addEventListener('toggle', function (e) {
      var d = e.target;
      if (!d || d.tagName !== 'DETAILS' || !d.open || !d.closest || !d.closest('[data-gsq-faq]')) return;
      if (opened) { if (opened.has(d)) return; opened.add(d); }
      var all = d.closest('[data-gsq-faq]').querySelectorAll('details');
      gsqTrack('faq_open', { question: text(d.querySelector('summary')), position: Array.prototype.indexOf.call(all, d) + 1 });
    }, true);
  }

  function watchVideo() {
    var state = typeof WeakMap === 'function' ? new WeakMap() : null;
    function st(v) {
      if (!state) return {};
      var s = state.get(v);
      if (!s) { s = { played: false, marks: {} }; state.set(v, s); }
      return s;
    }
    function isTracked(v) { return v && v.tagName === 'VIDEO' && v.hasAttribute('data-gsq-video'); }
    document.addEventListener('play', function (e) {
      var v = e.target;
      if (!isTracked(v)) return;
      var s = st(v);
      if (s.played) return;
      s.played = true;
      gsqTrack('video_play', { video: v.getAttribute('data-gsq-video') });
    }, true);
    document.addEventListener('timeupdate', function (e) {
      var v = e.target;
      if (!isTracked(v) || !v.duration || !isFinite(v.duration)) return;
      var s = st(v);
      var pct = (v.currentTime / v.duration) * 100;
      [25, 50, 75].forEach(function (m) {
        if (pct >= m && !s.marks[m]) { s.marks[m] = true; gsqTrack('video_progress', { video: v.getAttribute('data-gsq-video'), pourcentage: m }); }
      });
    }, true);
    document.addEventListener('ended', function (e) {
      var v = e.target;
      if (!isTracked(v)) return;
      var s = st(v);
      if (s.marks[100]) return;
      s.marks[100] = true;
      gsqTrack('video_progress', { video: v.getAttribute('data-gsq-video'), pourcentage: 100 });
    }, true);
  }

  // La démo du héros émet « gsq-demo:scene ». Chaque scène est comptée une fois,
  // pour qu'une animation en boucle n'inonde pas le suivi.
  function watchDemo() {
    var seen = {};
    var count = 0;
    window.addEventListener('gsq-demo:scene', function (e) {
      var d = e && e.detail;
      var props = {};
      if (d !== null && typeof d === 'object') props = cleanProps(d);
      else if (d !== undefined && d !== null) props.scene = String(d).slice(0, 80);
      var key = safe(function () { return JSON.stringify(props); }) || '';
      if (seen[key] || count >= 40) return;
      seen[key] = true;
      count++;
      gsqTrack('demo_scene', props);
    }, true);
  }

  /* ------------------------------------------------------------------ */
  /* Démarrage                                                           */
  /* ------------------------------------------------------------------ */
  safe(loadVid);       // ne fait rien sans accord
  safe(persistCode);   // ne fait rien sans accord
  safe(watchDemo);
  safe(watchClicks);
  safe(watchFaq);
  safe(watchVideo);
  safe(watchScroll);

  onReady(function () {
    safe(function () {
      Array.prototype.forEach.call(document.querySelectorAll('[data-gsq-consent-open]'), function (el) { el.hidden = false; });
    });
    safe(watchSections);
    safe(function () { gsqTrack('page_view', { titre: document.title }); });
    if (!consent && !gpc) safe(function () { openBanner(false); });
  });
})(window, document);

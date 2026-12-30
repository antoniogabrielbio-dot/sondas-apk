/**
 * OTA Online v5.2.0 - Sondas 2.0 (Instalação Permanente no Cache do App — sem reinstalar APK!)
 * 1. Grava os arquivos novos (index.html, app.js, style.css, tiledb.js, updater.js) direto no
 *    CacheStorage do Service Worker com os Content-Types corretos -> nas próximas aberturas o app
 *    JÁ ABRE INSTANTANEAMENTE no visual novo 60 FPS (mesmo offline, sem mostrar o visual antigo!).
 * 2. Aplica também imediatamente na sessão atual: Realtime WebSocket, modo dinâmico "✈️ Voo",
 *    mapa limitado ao Brasil e renderização Canvas 60 FPS.
 */
(function () {
  const OTA_VER = '5.2.3';
  const BASE_RAW_URL = 'https://raw.githubusercontent.com/antoniogabrielbio-dot/sondas-apk/main/web/';

  // Remove imediatamente o toast bruto do updater antigo (para não travar na tela)
  try {
    const oldToast = document.getElementById('ota-toast');
    if (oldToast) oldToast.remove();
  } catch (e) {}

  // Se o app já abriu nativamente na v5.2.0+, não precisa aplicar patch legado
  if (window.SONDAS_APP_VERSION === OTA_VER) {
    return;
  }

  // Evita dupla execução na mesma sessão
  if (window.__SONDAS_OTA_520_APPLIED) return;
  window.__SONDAS_OTA_520_APPLIED = true;

  // Garante persistência caso o Service Worker ainda não esteja pronto nesta abertura
  try {
    localStorage.setItem('sondas_ota_version', 'ota-online-auto');
  } catch (e) {}

  // =========================================================
  // INSTALAÇÃO PERMANENTE NO CACHESTORAGE DO SERVICE WORKER
  // (Faz o app JÁ ABRIR no visual novo instantaneamente!)
  // =========================================================
  async function instalarAppShellPermanente() {
    if (!('caches' in window)) return false;

    const arquivos = [
      { remote: 'index.html', keys: ['./', './index.html'], mime: 'text/html; charset=utf-8', check: '<!DOCTYPE html>' },
      { remote: 'css/style.css', keys: ['./css/style.css'], mime: 'text/css; charset=utf-8', check: ':root' },
      { remote: 'js/app.js', keys: ['./js/app.js'], mime: 'application/javascript; charset=utf-8', check: 'SONDAS_APP_VERSION' },
      { remote: 'js/tiledb.js', keys: ['./js/tiledb.js'], mime: 'application/javascript; charset=utf-8', check: 'TileDB' },
      { remote: 'js/updater.js', keys: ['./js/updater.js'], mime: 'application/javascript; charset=utf-8', check: 'AppUpdater' }
    ];

    try {
      const ts = Date.now();
      const baixados = [];

      // Baixa e valida todos os arquivos de forma atômica antes de alterar o cache
      for (const item of arquivos) {
        const res = await fetch(`${BASE_RAW_URL}${item.remote}?_t=${ts}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status} ao baixar ${item.remote}`);
        const texto = await res.text();
        if (!texto || !texto.includes(item.check)) {
          throw new Error(`Validação falhou para ${item.remote}`);
        }
        baixados.push({ item, texto });
      }

      // Garante que o Service Worker esteja registrado
      if ('serviceWorker' in navigator) {
        try {
          await navigator.serviceWorker.register('./service-worker.js');
        } catch (e) {}
      }

      // Encontra todos os caches do app (exceto o cache de tiles do mapa)
      const existentes = await caches.keys();
      const alvos = existentes.filter(name => name !== 'sondas-v2-tiles');
      if (!alvos.includes('sondas-v2.6-cache')) {
        alvos.push('sondas-v2.6-cache');
      }

      for (const cacheName of alvos) {
        const cache = await caches.open(cacheName);

        // Remove lixo antigo de chamadas REST/GitHub acumuladas no cache
        try {
          const reqs = await cache.keys();
          for (const req of reqs) {
            if (req.url.includes('supabase.co') || req.url.includes('githubusercontent.com')) {
              await cache.delete(req);
            }
          }
        } catch (e) {}

        for (const { item, texto } of baixados) {
          for (const relKey of item.keys) {
            const absUrl = new URL(relKey, window.location.href).href;
            await cache.put(absUrl, new Response(texto, {
              status: 200,
              statusText: 'OK',
              headers: { 'Content-Type': item.mime }
            }));
          }
        }
      }

      localStorage.setItem('sondas_ota_installed_ver', OTA_VER);
      console.log('[OTA v5.2.0] App Shell gravado permanentemente no CacheStorage! Próxima abertura já inicia direto na v5.2.0.');
      return true;
    } catch (err) {
      console.warn('[OTA v5.2.0] Não foi possível gravar App Shell permanente:', err);
      return false;
    }
  }

  // Aplica imediatamente o CSS otimizado já baixado (sem blur pesado + estilos novos)
  try {
    const css = localStorage.getItem('sondas_ota_css');
    if (css) {
      let styleEl = document.getElementById('ota-injected-styles');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'ota-injected-styles';
        document.head.appendChild(styleEl);
      }
      styleEl.textContent = css;
    }
  } catch (e) {}

  // Aguarda Leaflet e mapa estarem prontos
  if (typeof L === 'undefined' || typeof map === 'undefined' || !map) {
    console.warn('[OTA v5.1.0] Mapa ainda não inicializado.');
    return;
  }

  console.log('[OTA v5.1.0] Aplicando atualização online (Realtime + Modo Voo + Brasil 60 FPS)...');

  const SUPABASE_URL = 'https://fiprihngxupdlvluhxht.supabase.co';
  const SUPABASE_WS_URL = 'wss://fiprihngxupdlvluhxht.supabase.co/realtime/v1/websocket';
  const SUPABASE_KEY = 'sb_publishable_ToQhrymy2DktpzHdhty-AQ_U8SSg8MV';
  const BRASIL_BOUNDS = L.latLngBounds([-34.5, -75.0], [6.5, -33.0]);
  const BUSCA_STATUS_LIST = ['Recente', 'Pendente', 'Recioso'];

  const IS_NATIVE =
    !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) ||
    window.location.protocol === 'capacitor:' ||
    navigator.userAgent.includes('wv');
  let localApiOk = !IS_NATIVE;

  // =========================================================
  // 1. OTIMIZAR TILEDB (PARA DE TRAVAR CPU COM CORS DO GOOGLE)
  // =========================================================
  if (window.TileDB) {
    const corsBlocked = new Set();
    const saveQueue = [];
    let saving = false;

    window.TileDB.salvarTileDaImg = function (key, img) {
      try {
        if (!img || !img.complete || img.naturalWidth === 0 || !img.src) return;
        const host = new URL(img.src).hostname;
        if (corsBlocked.has(host) || saveQueue.length > 20) return;
        saveQueue.push({ key, img, host });
        if (saving) return;
        saving = true;
        const run = () => {
          const it = saveQueue.shift();
          if (!it) { saving = false; return; }
          if (!corsBlocked.has(it.host)) {
            try {
              const c = document.createElement('canvas');
              c.width = 256; c.height = 256;
              c.getContext('2d').drawImage(it.img, 0, 0, 256, 256);
              window.TileDB.salvarTile(it.key, c.toDataURL('image/jpeg', 0.8));
            } catch (err) {
              corsBlocked.add(it.host);
            }
          }
          saving = false;
          if (saveQueue.length > 0) {
            if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1000 });
            else setTimeout(run, 60);
          }
        };
        if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1000 });
        else setTimeout(run, 60);
      } catch (e) {}
    };
  }

  // =========================================================
  // 2. TRAVAR MAPA NO BRASIL + KEEPBUFFER 2 (SEM GLOBO INTEIRO)
  // =========================================================
  try {
    map.setMinZoom(4);
    map.setMaxBounds(BRASIL_BOUNDS);
    map.options.maxBoundsViscosity = 1.0;
    map.options.worldCopyJump = false;

    if (map.getZoom() < 4) {
      map.setZoom(4);
    }

    // Reconfigura todas as camadas com keepBuffer: 2, noWrap: true e bounds Brasil
    if (typeof camadasDisponiveis !== 'undefined' && camadasDisponiveis) {
      const ativa = (typeof camadaAtual !== 'undefined' && camadasDisponiveis[camadaAtual]) ? camadaAtual : 'satelite';
      Object.keys(camadasDisponiveis).forEach((k) => {
        const layer = camadasDisponiveis[k];
        if (!layer) return;
        const estavaNoMapa = map.hasLayer(layer);
        if (estavaNoMapa) map.removeLayer(layer);

        layer.options.keepBuffer = 2;
        layer.options.noWrap = true;
        layer.options.bounds = BRASIL_BOUNDS;
        layer.options.minZoom = 4;
        layer.options.updateWhenZooming = false;
        layer.options.updateWhenIdle = true;

        if (estavaNoMapa || k === ativa) {
          layer.addTo(map);
        }
      });
    }
  } catch (e) {
    console.warn('[OTA v5.1.0] Aviso ao configurar limites Brasil:', e);
  }

  // =========================================================
  // 3. CLASSIFICAÇÃO DE STATUS (INCLUI VOO / CAINDO / RECENTE)
  // =========================================================
  function limparStatus(raw) {
    if (!raw || typeof raw !== 'string') return 'Pendente';
    return raw.includes('<') ? raw.replace(/<[^>]*>?/gm, '').trim() : raw.trim();
  }

  function isTextoEmVoo(status) {
    const s = (status || '').toLowerCase();
    return s.includes('caindo') || s.includes('subida') || s.includes('voo') || s.includes('voando') || s.includes('ao vivo');
  }

  function obterCategoria(sonda) {
    const raw = limparStatus(sonda && sonda.status);
    if (raw === 'Coletada') return 'Coletada';
    if (raw === 'Inviável/Perdida') return 'Inviável/Perdida';

    if (isTextoEmVoo(raw)) {
      const updMs = sonda && sonda.atualizado_em ? Date.parse(sonda.atualizado_em) : NaN;
      if (!Number.isNaN(updMs) && (Date.now() - updMs) <= 6 * 3600 * 1000) {
        return 'AoVivo';
      }
    }

    if (raw === 'Pendente') return 'Pendente';
    if (raw === 'Recioso') return 'Recioso';

    if (sonda && sonda.data) {
      const m = String(sonda.data).match(/(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const dataMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        const hoje = new Date();
        const hojeUtc = Date.UTC(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
        const dias = Math.floor((hojeUtc - dataMs) / 86400000);
        if (dias <= 1) return 'Recente';
        if (dias < 30) return 'Pendente';
        return 'Recioso';
      }
    }
    return raw === 'Recente' ? 'Recente' : 'Pendente';
  }

  function obterRotulo(sonda) {
    const cat = obterCategoria(sonda);
    return cat === 'AoVivo' ? limparStatus(sonda.status) : cat;
  }

  function corCategoria(cat) {
    switch (cat) {
      case 'AoVivo': return '#ff2a5f';
      case 'Recente': return '#38bdf8';
      case 'Pendente': return '#ef4444';
      case 'Recioso': return '#f59e0b';
      case 'Coletada': return '#10b981';
      case 'Inviável/Perdida': return '#64748b';
      default: return '#ef4444';
    }
  }

  function sanitizar(s) {
    if (!s || typeof s !== 'object') return null;
    const lat = Number(s.latitude);
    const lon = Number(s.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const res = Object.assign({}, s, {
      codigo: String(s.codigo || '').trim(),
      latitude: lat,
      longitude: lon,
      status: limparStatus(s.status)
    });
    delete res._patched;
    return res;
  }

  // =========================================================
  // 4. ESTADO DE FILTROS + MODO DINÂMICO ✈️ VOO
  // =========================================================
  let modoVoo = false;
  let tinhaVoo = false;
  let filtros = new Set(BUSCA_STATUS_LIST);

  // Atualiza barra de filtros com ✈️ Voo (dinâmico) e 🔵 Recentes
  const filterRow = document.getElementById('filter-badges-row');
  if (filterRow) {
    filterRow.innerHTML = `
      <div id="chip-voo" class="badge chip badge-voo" data-status="voo" style="display:none;">
        ✈️ Voo (<span id="badge-voo-count">0</span>)
      </div>
      <div class="badge chip badge-busca active" data-status="busca">
        🎯 Em Busca (<span id="badge-busca-count">0</span>)
      </div>
      <div class="badge chip badge-recente" data-status="Recente">
        🔵 Recentes (<span id="badge-recente-count">0</span>)
      </div>
      <div class="badge chip badge-pendente" data-status="Pendente">
        🔴 Pendentes (<span id="badge-pendente-count">0</span>)
      </div>
      <div class="badge chip badge-recioso" data-status="Recioso">
        🟡 Reciosas (<span id="badge-recioso-count">0</span>)
      </div>
      <div class="badge chip badge-coletada" data-status="Coletada">
        🟢 Coletadas (<span id="badge-coletada-count">0</span>)
      </div>
      <div class="badge chip badge-perdida" data-status="Inviável/Perdida">
        ⚫ Inviáveis (<span id="badge-perdida-count">0</span>)
      </div>
      <div class="badge chip badge-todos" data-status="todos">
        🌐 Todas (<span id="badge-total-count">0</span>)
      </div>
    `;
  }

  // Adiciona botão 🔄 Atualizar na barra FAB se ainda não existir
  const fabCol = document.querySelector('.tactical-fab-column');
  if (fabCol && !document.getElementById('btn-sync-now')) {
    const btnSync = document.createElement('button');
    btnSync.id = 'btn-sync-now';
    btnSync.className = 'tactical-fab';
    btnSync.title = 'Atualizar sondas agora';
    btnSync.innerHTML = '<span class="fab-icon">🔄</span><span class="fab-label">Atualizar</span>';
    btnSync.addEventListener('click', () => {
      otaSync(true);
      if (!rtConectado && navigator.onLine) rtConectar();
    });
    fabCol.appendChild(btnSync);
  }

  function atualizarVisualChips() {
    if (!filterRow) return;
    const isBusca =
      !modoVoo &&
      !filtros.has('todos') &&
      BUSCA_STATUS_LIST.every(s => filtros.has(s)) &&
      filtros.size === BUSCA_STATUS_LIST.length;

    filterRow.querySelectorAll('.badge, .chip').forEach((b) => {
      const st = b.getAttribute('data-status');
      if (st === 'voo') b.classList.toggle('active', modoVoo);
      else if (st === 'busca') b.classList.toggle('active', isBusca);
      else if (st === 'todos') b.classList.toggle('active', !modoVoo && filtros.has('todos'));
      else b.classList.toggle('active', !modoVoo && !isBusca && filtros.has(st));
    });
  }

  if (filterRow) {
    filterRow.querySelectorAll('.badge, .chip').forEach((b) => {
      b.addEventListener('click', () => {
        const st = b.getAttribute('data-status');
        if (st === 'voo') {
          modoVoo = !modoVoo;
          if (!modoVoo) {
            filtros = new Set(BUSCA_STATUS_LIST);
          } else {
            const lista = typeof allSondas !== 'undefined' ? allSondas : [];
            const voando = lista.find(s => obterCategoria(s) === 'AoVivo');
            if (voando) {
              map.setView([voando.latitude, voando.longitude], Math.max(map.getZoom(), 12), { animate: true });
            }
          }
        } else if (st === 'busca') {
          modoVoo = false;
          filtros = new Set(BUSCA_STATUS_LIST);
        } else if (st === 'todos') {
          modoVoo = false;
          filtros = new Set(['todos']);
        } else {
          const eraBusca =
            !modoVoo &&
            BUSCA_STATUS_LIST.every(x => filtros.has(x)) &&
            filtros.size === BUSCA_STATUS_LIST.length;
          if (modoVoo || filtros.has('todos') || eraBusca) {
            modoVoo = false;
            filtros = new Set([st]);
          } else if (filtros.has(st)) {
            filtros.delete(st);
            if (filtros.size === 0) filtros = new Set(BUSCA_STATUS_LIST);
          } else {
            filtros.add(st);
          }
        }
        atualizarVisualChips();
        window.renderizarMarcadores();
      });
    });
  }

  // =========================================================
  // 5. RENDERIZAÇÃO CANVAS GPU 60 FPS + DIFF INCREMENTAL
  // =========================================================
  const otaCanvas = L.canvas({ padding: 0.5, tolerance: 10 });
  const otaMarkerMap = new Map();
  const otaSigMap = new Map();

  // Limpa marcadores DOM antigos do app v4.0.1
  try {
    if (typeof activeMarkers !== 'undefined' && Array.isArray(activeMarkers)) {
      activeMarkers.forEach(m => { try { map.removeLayer(m); } catch (e) {} });
      activeMarkers.length = 0;
    }
  } catch (e) {}

  function iconeAoVivo(sonda) {
    const raw = limparStatus(sonda.status);
    const emoji = raw.toLowerCase().includes('subida') ? '🚀' : '🔴';
    return L.divIcon({
      className: 'live-sonde-wrapper',
      html: `
        <div class="live-sonde-pin">
          <div class="live-sonde-ring"></div>
          <div class="live-sonde-core">${emoji}</div>
          <div class="live-sonde-tag">${sonda.codigo}</div>
        </div>
      `,
      iconSize: [36, 36],
      iconAnchor: [18, 18]
    });
  }

  function estiloPontoCanvas(cat) {
    return {
      renderer: otaCanvas,
      radius: (cat === 'Recente' || cat === 'Pendente') ? 8 : 6.5,
      fillColor: corCategoria(cat),
      color: '#ffffff',
      weight: 2,
      opacity: 1,
      fillOpacity: 0.92
    };
  }

  function passaFiltro(sonda, busca) {
    const cat = obterCategoria(sonda);
    if (modoVoo) {
      if (cat !== 'AoVivo') return false;
    } else if (!filtros.has('todos')) {
      if (!filtros.has(cat)) return false;
    }
    if (busca && !(sonda.codigo || '').toUpperCase().includes(busca)) return false;
    return true;
  }

  window.renderizarMarcadores = function () {
    const lista = typeof allSondas !== 'undefined' && Array.isArray(allSondas) ? allSondas : [];
    const busca = (document.getElementById('search-input')?.value || '').trim().toUpperCase();
    const visiveis = new Set();

    for (let i = 0; i < lista.length; i++) {
      const s = lista[i];
      if (!s || !s.codigo || !Number.isFinite(Number(s.latitude)) || !Number.isFinite(Number(s.longitude))) continue;
      if (!passaFiltro(s, busca)) continue;

      const cod = s.codigo;
      const cat = obterCategoria(s);
      const aoVivo = cat === 'AoVivo';
      const sig = `${s.latitude}|${s.longitude}|${cat}|${obterRotulo(s)}`;
      visiveis.add(cod);

      const ex = otaMarkerMap.get(cod);
      if (ex && otaSigMap.get(cod) === sig) {
        ex._sondaRef = s;
        continue;
      }

      if (ex && ex._ehAoVivo === aoVivo) {
        ex._sondaRef = s;
        ex.setLatLng([Number(s.latitude), Number(s.longitude)]);
        if (aoVivo) ex.setIcon(iconeAoVivo(s));
        else ex.setStyle(estiloPontoCanvas(cat));
        otaSigMap.set(cod, sig);
        continue;
      }

      if (ex) {
        map.removeLayer(ex);
        otaMarkerMap.delete(cod);
        otaSigMap.delete(cod);
      }

      let layer;
      if (aoVivo) {
        layer = L.marker([Number(s.latitude), Number(s.longitude)], { icon: iconeAoVivo(s), zIndexOffset: 500 });
      } else {
        layer = L.circleMarker([Number(s.latitude), Number(s.longitude)], estiloPontoCanvas(cat));
      }
      layer._ehAoVivo = aoVivo;
      layer._sondaRef = s;
      layer.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        if (typeof abrirGavetaSonda === 'function') abrirGavetaSonda(layer._sondaRef);
      });

      layer.addTo(map);
      otaMarkerMap.set(cod, layer);
      otaSigMap.set(cod, sig);
    }

    otaMarkerMap.forEach((layer, cod) => {
      if (!visiveis.has(cod)) {
        map.removeLayer(layer);
        otaMarkerMap.delete(cod);
        otaSigMap.delete(cod);
      }
    });
  };

  let toastTimer = null;
  function mostrarToast(titulo, sub, sondaFoco) {
    let t = document.getElementById('realtime-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'realtime-toast';
      t.className = 'realtime-toast';
      (document.getElementById('app-container') || document.body).appendChild(t);
    }
    t.innerHTML = `
      <div class="rt-toast-info">
        <span class="rt-pulse"></span>
        <div>
          <b>${titulo}</b>
          ${sub ? `<span>${sub}</span>` : ''}
        </div>
      </div>
      ${sondaFoco ? '<button class="btn btn-primary btn-sm" id="btn-rt-focar">Ver</button>' : ''}
    `;
    t.style.display = 'flex';
    if (sondaFoco) {
      const bf = document.getElementById('btn-rt-focar');
      if (bf) {
        bf.onclick = () => {
          t.style.display = 'none';
          if (obterCategoria(sondaFoco) === 'AoVivo') {
            modoVoo = true;
            atualizarVisualChips();
            window.renderizarMarcadores();
          }
          map.setView([Number(sondaFoco.latitude), Number(sondaFoco.longitude)], Math.max(map.getZoom(), 13), { animate: true });
          if (typeof abrirGavetaSonda === 'function') abrirGavetaSonda(sondaFoco);
        };
      }
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.display = 'none'; }, sondaFoco ? 6000 : 3200);
  }

  window.atualizarEstatisticas = function () {
    const lista = typeof allSondas !== 'undefined' && Array.isArray(allSondas) ? allSondas : [];
    let total = lista.length, aoVivo = 0, recentes = 0, pendentes = 0, reciosas = 0, coletadas = 0, perdidas = 0;

    for (let i = 0; i < lista.length; i++) {
      const cat = obterCategoria(lista[i]);
      if (cat === 'AoVivo') aoVivo++;
      else if (cat === 'Recente') recentes++;
      else if (cat === 'Pendente') pendentes++;
      else if (cat === 'Recioso') reciosas++;
      else if (cat === 'Coletada') coletadas++;
      else if (cat === 'Inviável/Perdida') perdidas++;
    }

    const setT = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
    setT('badge-voo-count', aoVivo);
    setT('badge-total-count', total);
    setT('badge-busca-count', recentes + pendentes + reciosas);
    setT('badge-recente-count', recentes);
    setT('badge-pendente-count', pendentes);
    setT('badge-recioso-count', reciosas);
    setT('badge-coletada-count', coletadas);
    setT('badge-perdida-count', perdidas);

    // Mostra ou esconde ✈️ Voo automaticamente
    const chipVoo = document.getElementById('chip-voo');
    if (chipVoo) chipVoo.style.display = aoVivo > 0 ? '' : 'none';

    // Quando a sonda cai, remove a opção Voo e volta automaticamente para as sondas no chão!
    if (aoVivo === 0 && modoVoo) {
      modoVoo = false;
      filtros = new Set(BUSCA_STATUS_LIST);
      atualizarVisualChips();
      if (tinhaVoo) {
        mostrarToast('🎈 Sonda pousou!', 'Mostrando sondas no chão.');
      }
    }
    tinhaVoo = aoVivo > 0;
  };

  // =========================================================
  // 6. SUPABASE REALTIME WEBSOCKET + SYNC INTELIGENTE
  // =========================================================
  let rtWs = null;
  let rtConectado = false;
  let rtHb = null;
  let rtRecon = null;
  let rtTentativas = 0;
  let rtRef = 1;
  let sincronizando = false;

  function atualizarBadgeRede(online) {
    const badge = document.getElementById('network-badge');
    if (!badge) return;
    // Limpa texto antigo ("Sincronizado (HH:MM)") que o APK antigo escrevia dentro da bolinha
    badge.textContent = '';
    if (online && navigator.onLine) {
      badge.className = rtConectado ? 'net-status-dot net-live' : 'net-status-dot net-online';
      badge.title = rtConectado ? 'Tempo Real Ativo' : 'Online';
    } else {
      badge.className = 'net-status-dot net-offline';
      badge.title = 'Offline';
    }
  }

  function rtConectar() {
    if (rtWs && (rtWs.readyState === WebSocket.OPEN || rtWs.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(rtRecon);

    try {
      const ws = new WebSocket(`${SUPABASE_WS_URL}?apikey=${encodeURIComponent(SUPABASE_KEY)}&vsn=1.0.0`);
      rtWs = ws;

      ws.onopen = () => {
        rtTentativas = 0;
        ws.send(JSON.stringify({
          topic: 'realtime:public:sondas',
          event: 'phx_join',
          payload: { config: { postgres_changes: [{ event: '*', schema: 'public', table: 'sondas' }] } },
          ref: String(rtRef++)
        }));
        clearInterval(rtHb);
        rtHb = setInterval(() => {
          if (rtWs && rtWs.readyState === WebSocket.OPEN) {
            rtWs.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(rtRef++) }));
          }
        }, 25000);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.event === 'phx_reply' && msg.topic === 'realtime:public:sondas' && msg.payload?.status === 'ok') {
            rtConectado = true;
            atualizarBadgeRede(true);
            return;
          }
          if (msg.event === 'postgres_changes' && msg.payload?.data) {
            const d = msg.payload.data;
            if (d.type === 'DELETE' && d.old_record) {
              const idx = allSondas.findIndex(s => s.id === d.old_record.id || s.codigo === d.old_record.codigo);
              if (idx !== -1) allSondas.splice(idx, 1);
              window.atualizarEstatisticas();
              window.renderizarMarcadores();
              return;
            }
            const nova = sanitizar(d.record);
            if (!nova || !nova.codigo) return;
            const idx = allSondas.findIndex(s => (nova.id !== undefined && s.id === nova.id) || s.codigo === nova.codigo);
            const ehNova = idx === -1;
            if (ehNova) allSondas.unshift(nova);
            else allSondas[idx] = Object.assign({}, allSondas[idx], nova);

            try { localStorage.setItem('sondas_cache_local', JSON.stringify(allSondas)); } catch (e) {}
            window.atualizarEstatisticas();
            window.renderizarMarcadores();

            if (typeof selectedSonda !== 'undefined' && selectedSonda && selectedSonda.codigo === nova.codigo) {
              selectedSonda = ehNova ? nova : allSondas[idx];
              if (typeof abrirGavetaSonda === 'function' && document.getElementById('sonde-drawer')?.classList.contains('open')) {
                abrirGavetaSonda(selectedSonda);
              }
            }

            const cat = obterCategoria(nova);
            if (ehNova || cat === 'AoVivo') {
              mostrarToast(
                cat === 'AoVivo' ? `✈️ Sonda em voo: ${nova.codigo}` : `Nova sonda: ${nova.codigo}`,
                `${obterRotulo(nova)}${nova.altitude != null ? ' • Alt: ' + Math.round(nova.altitude) + 'm' : ''}`,
                nova
              );
            }
          }
        } catch (e) {}
      };

      ws.onerror = () => { rtConectado = false; };
      ws.onclose = () => {
        rtConectado = false;
        clearInterval(rtHb);
        rtWs = null;
        atualizarBadgeRede(navigator.onLine);
        if (navigator.onLine && !document.hidden) {
          const delay = Math.min(30000, 2000 * Math.pow(2, rtTentativas));
          rtTentativas = Math.min(rtTentativas + 1, 5);
          rtRecon = setTimeout(rtConectar, delay);
        }
      };
    } catch (e) {}
  }

  async function otaSync(manual) {
    if (sincronizando || !navigator.onLine) return;
    sincronizando = true;
    const btn = document.getElementById('btn-sync-now');
    if (btn) btn.classList.add('syncing');

    try {
      if (typeof SyncEngine !== 'undefined' && typeof SyncEngine.drenarFilaOffline === 'function') {
        await SyncEngine.drenarFilaOffline();
      }

      let dados = null;
      if (localApiOk) {
        try {
          const rLoc = await fetch(`/api/sondas?_t=${Date.now()}`, { cache: 'no-store' });
          if (rLoc.ok) dados = await rLoc.json();
          else localApiOk = false;
        } catch (e) { localApiOk = false; }
      }

      if (!dados) {
        const rSb = await fetch(`${SUPABASE_URL}/rest/v1/sondas?select=*&order=id.desc&limit=1000&_t=${Date.now()}`, {
          cache: 'no-store',
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Cache-Control': 'no-cache'
          }
        });
        if (rSb.ok) dados = await rSb.json();
      }

      if (Array.isArray(dados)) {
        allSondas = dados.map(sanitizar).filter(Boolean);
        try {
          localStorage.setItem('sondas_cache_local', JSON.stringify(allSondas));
          localStorage.setItem('sondas_last_sync_time', new Date().toISOString());
        } catch (e) {}
        window.atualizarEstatisticas();
        window.renderizarMarcadores();
        atualizarBadgeRede(true);
        if (manual) mostrarToast(`Atualizado: ${allSondas.length} sondas`, rtConectado ? 'Tempo Real Ativo' : 'Sincronizado');
      }
    } catch (e) {
      atualizarBadgeRede(false);
    } finally {
      sincronizando = false;
      if (btn) btn.classList.remove('syncing');
    }
  }

  // Substitui o polling antigo de 20s do SyncEngine por polling inteligente + Realtime
  if (typeof SyncEngine !== 'undefined') {
    if (SyncEngine.timer) clearInterval(SyncEngine.timer);
    SyncEngine.sincronizar = otaSync;
    SyncEngine.atualizarBadgeUI = atualizarBadgeRede;
  }

  function agendarSync() {
    setTimeout(async () => {
      if (navigator.onLine && !document.hidden) await otaSync(false);
      agendarSync();
    }, rtConectado ? 30000 : 12000);
  }
  agendarSync();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && navigator.onLine) {
      if (!rtConectado) rtConectar();
      otaSync(false);
    }
  });
  window.addEventListener('online', () => {
    rtTentativas = 0;
    rtConectar();
    otaSync(false);
  });

  // Melhora cor do badge na gaveta para sondas Em Voo e Recente
  if (typeof window.abrirGavetaSonda === 'function') {
    const _origAbrirGaveta = window.abrirGavetaSonda;
    window.abrirGavetaSonda = function (sonda) {
      _origAbrirGaveta(sonda);
      try {
        const statusEl = document.getElementById('drawer-status-badge');
        if (statusEl && sonda) {
          const cat = obterCategoria(sonda);
          statusEl.textContent = obterRotulo(sonda);
          statusEl.className = 'badge ' + (
            cat === 'AoVivo' ? 'badge-voo active' :
            cat === 'Recente' ? 'badge-recente active' :
            cat === 'Pendente' ? 'badge-pendente active' :
            cat === 'Recioso' ? 'badge-recioso active' :
            cat === 'Coletada' ? 'badge-coletada active' : 'badge-perdida active'
          );
        }
      } catch (e) {}
    };
  }

  // Limpa imediatamente o texto vazado do #network-badge
  atualizarBadgeRede(navigator.onLine);

  // Inicia imediatamente e grava o novo visual permanentemente no CacheStorage!
  if (navigator.onLine) rtConectar();
  window.atualizarEstatisticas();
  window.renderizarMarcadores();
  otaSync(false);

  instalarAppShellPermanente().then((salvo) => {
    try {
      if (salvo && localStorage.getItem('sondas_ota_notified_ver') !== OTA_VER) {
        localStorage.setItem('sondas_ota_notified_ver', OTA_VER);
        mostrarToast('✨ v5.2.0 salvo no aparelho!', 'Nas próximas vezes já abre direto no visual novo.');
      }
    } catch (e) {}
  });

  console.log('[OTA v5.2.0] Atualização online aplicada com sucesso!');
})();

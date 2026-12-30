/**
 * Sondas 2.0 (v5.0.0) - Core Application Logic
 * - Recepção de sondas e atualizações em TEMPO REAL via Supabase Realtime (WebSocket)
 * - Suporte completo a todos os status (Ao Vivo / Caindo Agora / Em Subida / Recente / Pendente / Recioso / Coletada / Inviável)
 * - Renderização 60 FPS em Canvas GPU + Diff Incremental de marcadores (zero travamento no celular)
 * - Cache Offline + Fila de Sincronização + Bússola Suave (rAF)
 */

window.SONDAS_APP_VERSION = '5.2.3';

const SUPABASE_URL = 'https://fiprihngxupdlvluhxht.supabase.co';
const SUPABASE_WS_URL = 'wss://fiprihngxupdlvluhxht.supabase.co/realtime/v1/websocket';
const SUPABASE_KEY = 'sb_publishable_ToQhrymy2DktpzHdhty-AQ_U8SSg8MV';

// Limites geográficos do Brasil (evita carregar o globo inteiro ao tirar o zoom)
const BRASIL_BOUNDS_ARR = [[-34.5, -75.0], [6.5, -33.0]];
let BRASIL_BOUNDS = null;

let map = null;
let canvasRenderer = null;
let allSondas = [];
// Mapa de marcadores ativos por código para atualização incremental O(1) sem destruir tudo
let markerMap = new Map();
let markerSignatureMap = new Map();
let selectedSonda = null;

// Padrão "Em Busca": mostra sondas no chão aguardando resgate (Recente, Pendente, Recioso)
const BUSCA_STATUS_LIST = ['Recente', 'Pendente', 'Recioso'];
let activeStatusFilters = new Set(BUSCA_STATUS_LIST);
let modoVooAtivo = false;
let _tinhaSondaEmVoo = false;

// GPS do Caçador & Bússola
let hunterMarker = null;
let hunterAccuracyCircle = null;
let hunterWatchId = null;
let hunterPosition = null;
let huntTrackingLine = null;
let compassHeading = null;
let compassOrientationListener = null;
let _lastCompassDeg = null;
let _compassRafPending = false;
let _lastHudCompassTs = 0;

// Camadas de Mapa
let camadasDisponiveis = {};
let camadaAtual = localStorage.getItem('sondas_camada_preferida') || 'satelite';

// Detecção de ambiente nativo (evita chamadas inúteis a /api/sondas no APK)
const IS_NATIVE_APP =
  !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) ||
  window.location.protocol === 'capacitor:' ||
  navigator.userAgent.includes('wv');

let _localApiDisponivel = !IS_NATIVE_APP;

// =========================================================
// 0. NORMALIZAÇÃO E CLASSIFICAÇÃO INTELIGENTE DE STATUS
// =========================================================
function limparTextoStatus(raw) {
  if (!raw || typeof raw !== 'string') return 'Pendente';
  return raw.includes('<') ? raw.replace(/<[^>]*>?/gm, '').trim() : raw.trim();
}

function isStatusAoVivoTexto(status) {
  const s = (status || '').toLowerCase();
  return s.includes('caindo') || s.includes('subida') || s.includes('voo') || s.includes('voando') || s.includes('ao vivo');
}

/**
 * Retorna a categoria lógica usada nos filtros/cores:
 * 'AoVivo' | 'Recente' | 'Pendente' | 'Recioso' | 'Coletada' | 'Inviável/Perdida'
 * Se uma sonda antiga ficou presa no banco como Recente/Caindo/Subida, envelhece
 * automaticamente na visualização para nunca mostrar uma sonda de dias atrás como "ao vivo".
 */
function obterCategoriaStatus(sonda) {
  const raw = limparTextoStatus(sonda?.status);
  if (raw === 'Coletada') return 'Coletada';
  if (raw === 'Inviável/Perdida') return 'Inviável/Perdida';

  const agoraMs = Date.now();

  // Status em tempo real (Caindo Agora / Em Subida / Voo) só vale como Ao Vivo se atualizado nas últimas 6h
  if (isStatusAoVivoTexto(raw)) {
    const updMs = sonda?.atualizado_em ? Date.parse(sonda.atualizado_em) : NaN;
    if (!Number.isNaN(updMs) && (agoraMs - updMs) <= 6 * 3600 * 1000) {
      return 'AoVivo';
    }
    // Se passou de 6h sem telemetria nova, envelhece pela data normalmente
  }

  if (raw === 'Pendente') return 'Pendente';
  if (raw === 'Recioso') return 'Recioso';

  // Para 'Recente' ou status ao vivo antigo, calcula idade pela data
  if (sonda?.data) {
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

function obterRotuloStatus(sonda) {
  const cat = obterCategoriaStatus(sonda);
  if (cat === 'AoVivo') return limparTextoStatus(sonda.status);
  return cat;
}

function obterCorCategoria(cat) {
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

function sanitizarSonda(s) {
  if (!s || typeof s !== 'object') return null;
  const lat = Number(s.latitude);
  const lon = Number(s.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  const limpo = {
    ...s,
    codigo: String(s.codigo || '').trim(),
    latitude: lat,
    longitude: lon,
    status: limparTextoStatus(s.status)
  };
  delete limpo._patched;
  return limpo;
}

document.addEventListener('DOMContentLoaded', () => {
  initServiceWorker();
  initMap();
  initEventListeners();
  SyncEngine.iniciar();
  RealtimeEngine.iniciar();
});

// =========================================================
// 1. SUPABASE REALTIME ENGINE (WEBSOCKET EM TEMPO REAL)
// =========================================================
const RealtimeEngine = {
  ws: null,
  conectado: false,
  heartbeatTimer: null,
  reconnectTimer: null,
  tentativas: 0,
  refCounter: 1,

  iniciar() {
    if (navigator.onLine) {
      this.conectar();
    }

    window.addEventListener('online', () => {
      this.tentativas = 0;
      this.conectar();
    });

    window.addEventListener('offline', () => {
      this.desconectar();
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && navigator.onLine) {
        if (!this.conectado) this.conectar();
        SyncEngine.sincronizar();
      }
    });
  },

  conectar() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    clearTimeout(this.reconnectTimer);

    try {
      const url = `${SUPABASE_WS_URL}?apikey=${encodeURIComponent(SUPABASE_KEY)}&vsn=1.0.0`;
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        this.tentativas = 0;
        this._enviar({
          topic: 'realtime:public:sondas',
          event: 'phx_join',
          payload: {
            config: {
              broadcast: { self: false },
              presence: { key: '' },
              postgres_changes: [
                { event: '*', schema: 'public', table: 'sondas' }
              ]
            }
          },
          ref: String(this.refCounter++)
        });

        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this._enviar({
              topic: 'phoenix',
              event: 'heartbeat',
              payload: {},
              ref: String(this.refCounter++)
            });
          }
        }, 25000);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.event === 'phx_reply' && msg.topic === 'realtime:public:sondas') {
            if (msg.payload?.status === 'ok') {
              this.conectado = true;
              console.log('[REALTIME] Conectado ao Supabase em tempo real!');
              SyncEngine.atualizarBadgeUI(true);
            }
            return;
          }

          if (msg.event === 'postgres_changes' && msg.payload?.data) {
            this._processarMudanca(msg.payload.data);
          }
        } catch (e) {
          console.warn('[REALTIME] Erro ao interpretar mensagem:', e);
        }
      };

      ws.onerror = () => {
        this.conectado = false;
      };

      ws.onclose = () => {
        this.conectado = false;
        clearInterval(this.heartbeatTimer);
        this.ws = null;
        SyncEngine.atualizarBadgeUI(navigator.onLine);
        if (navigator.onLine && !document.hidden) {
          this._agendarReconexao();
        }
      };
    } catch (e) {
      console.warn('[REALTIME] Falha ao iniciar WebSocket:', e);
      this._agendarReconexao();
    }
  },

  desconectar() {
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.reconnectTimer);
    this.conectado = false;
    if (this.ws) {
      try { this.ws.close(); } catch (e) {}
      this.ws = null;
    }
  },

  _agendarReconexao() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(30000, 2000 * Math.pow(2, this.tentativas));
    this.tentativas = Math.min(this.tentativas + 1, 5);
    this.reconnectTimer = setTimeout(() => {
      if (navigator.onLine && !document.hidden) {
        this.conectar();
      }
    }, delay);
  },

  _enviar(obj) {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(obj));
      }
    } catch (e) {}
  },

  _processarMudanca(data) {
    const tipo = data.type; // 'INSERT' | 'UPDATE' | 'DELETE'

    if (tipo === 'DELETE') {
      const oldRec = data.old_record;
      if (!oldRec) return;
      const idx = allSondas.findIndex(s =>
        (oldRec.id !== undefined && s.id === oldRec.id) ||
        (oldRec.codigo && s.codigo === oldRec.codigo)
      );
      if (idx !== -1) {
        allSondas.splice(idx, 1);
        SyncEngine.salvarCacheLocal();
        atualizarEstatisticas();
        renderizarMarcadores();
      }
      return;
    }

    const nova = sanitizarSonda(data.record);
    if (!nova || !nova.codigo) return;

    const idx = allSondas.findIndex(s =>
      (nova.id !== undefined && s.id === nova.id) ||
      s.codigo === nova.codigo
    );

    const ehNova = idx === -1;
    if (ehNova) {
      allSondas.unshift(nova);
    } else {
      allSondas[idx] = { ...allSondas[idx], ...nova };
    }

    SyncEngine.ultimaSincronizacao = new Date();
    SyncEngine.salvarCacheLocal();
    SyncEngine.atualizarBadgeUI(true);

    atualizarEstatisticas();
    renderizarMarcadores();

    // Se a gaveta estiver aberta nessa sonda, atualiza os dados ao vivo!
    if (selectedSonda && selectedSonda.codigo === nova.codigo) {
      selectedSonda = ehNova ? nova : allSondas[idx];
      atualizarConteudoGaveta(selectedSonda);
      atualizarHudCacada();
    }

    // Notifica discretamente se chegou sonda nova ou em voo/queda ao vivo
    const cat = obterCategoriaStatus(nova);
    if (ehNova || cat === 'AoVivo') {
      exibirNotificacaoTempoReal(nova, ehNova);
    }
  }
};

let _rtToastTimer = null;
function exibirNotificacaoTempoReal(sonda, ehNova) {
  let toast = document.getElementById('realtime-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'realtime-toast';
    toast.className = 'realtime-toast';
    document.getElementById('app-container')?.appendChild(toast);
  }

  const titulo = ehNova ? `Nova sonda: ${sonda.codigo}` : `Atualização ao vivo: ${sonda.codigo}`;
  const sub = `${obterRotuloStatus(sonda)}${sonda.altitude != null ? ` • Alt: ${Math.round(sonda.altitude)}m` : ''}`;

  toast.innerHTML = `
    <div class="rt-toast-info">
      <span class="rt-pulse"></span>
      <div>
        <b>${titulo}</b>
        <span>${sub}</span>
      </div>
    </div>
    <button class="btn btn-primary btn-sm" id="btn-rt-focar">Ver</button>
  `;
  toast.style.display = 'flex';

  const btnFocar = document.getElementById('btn-rt-focar');
  if (btnFocar) {
    btnFocar.onclick = () => {
      toast.style.display = 'none';
      map.setView([sonda.latitude, sonda.longitude], Math.max(map.getZoom(), 14), { animate: true });
      abrirGavetaSonda(sonda);
    };
  }

  clearTimeout(_rtToastTimer);
  _rtToastTimer = setTimeout(() => {
    toast.style.display = 'none';
  }, 6000);
}

// =========================================================
// 2. AUTO-SYNC ENGINE (SINCRONIZAÇÃO INTELIGENTE + OFFLINE)
// =========================================================
const SyncEngine = {
  ultimaSincronizacao: null,
  timer: null,
  sincronizando: false,
  _saveTimer: null,

  iniciar() {
    this.carregarDadosLocais();
    this.sincronizar();

    // Polling de fallback inteligente: 30s se Realtime WS está ativo, 12s se não estiver
    const agendarProximo = () => {
      clearTimeout(this.timer);
      const intervalo = RealtimeEngine.conectado ? 30000 : 12000;
      this.timer = setTimeout(async () => {
        if (navigator.onLine && !document.hidden) {
          await this.sincronizar();
        }
        agendarProximo();
      }, intervalo);
    };
    agendarProximo();

    window.addEventListener('online', () => {
      this.drenarFilaOffline();
      this.sincronizar();
    });

    window.addEventListener('offline', () => {
      this.atualizarBadgeUI(false);
    });
  },

  salvarCacheLocal() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      try {
        localStorage.setItem('sondas_cache_local', JSON.stringify(allSondas));
        if (this.ultimaSincronizacao) {
          localStorage.setItem('sondas_last_sync_time', this.ultimaSincronizacao.toISOString());
        }
      } catch (e) {}
    }, 300);
  },

  carregarDadosLocais() {
    const cache = localStorage.getItem('sondas_cache_local');
    if (!cache) return;
    try {
      const parsed = JSON.parse(cache);
      if (Array.isArray(parsed)) {
        allSondas = parsed.map(sanitizarSonda).filter(Boolean);

        // Aplica alterações offline pendentes
        const fila = this.obterFilaOffline();
        Object.keys(fila).forEach(cod => {
          const item = allSondas.find(s => s.codigo === cod);
          if (item) item.status = fila[cod].status;
        });

        atualizarEstatisticas();
        renderizarMarcadores();
      }
    } catch (e) {}
  },

  async sincronizar(manual = false) {
    if (this.sincronizando) return;
    if (!navigator.onLine) {
      this.atualizarBadgeUI(false);
      return;
    }

    this.sincronizando = true;
    const btnSync = document.getElementById('btn-sync-now');
    if (btnSync) btnSync.classList.add('syncing');

    try {
      await this.drenarFilaOffline();

      let dadosNovos = null;

      // 1. Tenta API local apenas se rodando no servidor web local (nunca no APK)
      if (_localApiDisponivel) {
        try {
          const resLocal = await fetch(`/api/sondas?_t=${Date.now()}`, { cache: 'no-store' });
          if (resLocal.ok) {
            const json = await resLocal.json();
            dadosNovos = Array.isArray(json) ? json : (json.sondas || null);
          } else {
            _localApiDisponivel = false;
          }
        } catch (e) {
          _localApiDisponivel = false;
        }
      }

      // 2. Busca direto no Supabase sem cache
      if (!dadosNovos) {
        const url = `${SUPABASE_URL}/rest/v1/sondas?select=*&order=id.desc&limit=1000&_t=${Date.now()}`;
        const resSb = await fetch(url, {
          cache: 'no-store',
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Cache-Control': 'no-cache'
          }
        });
        if (resSb.ok) {
          dadosNovos = await resSb.json();
        }
      }

      if (dadosNovos && Array.isArray(dadosNovos)) {
        const fila = this.obterFilaOffline();
        allSondas = dadosNovos.map(sanitizarSonda).filter(Boolean);

        // Reaplica alterações offline ainda não drenadas
        Object.keys(fila).forEach(cod => {
          const item = allSondas.find(s => s.codigo === cod);
          if (item) item.status = fila[cod].status;
        });

        this.ultimaSincronizacao = new Date();
        this.salvarCacheLocal();

        atualizarEstatisticas();
        renderizarMarcadores();
        this.atualizarBadgeUI(true);

        if (selectedSonda) {
          const atual = allSondas.find(s => s.codigo === selectedSonda.codigo);
          if (atual) {
            selectedSonda = atual;
            atualizarConteudoGaveta(selectedSonda);
          }
        }

        if (manual) {
          exibirFeedbackSync(`Sincronizado: ${allSondas.length} sondas`);
        }
      }
    } catch (err) {
      console.warn('[SYNC] Erro na sincronização:', err);
      this.atualizarBadgeUI(false);
    } finally {
      this.sincronizando = false;
      if (btnSync) btnSync.classList.remove('syncing');
    }
  },

  salvarAlteracaoOffline(codigo, novoStatus) {
    const fila = this.obterFilaOffline();
    fila[codigo] = { status: novoStatus, timestamp: new Date().toISOString() };
    localStorage.setItem('sondas_offline_queue', JSON.stringify(fila));
  },

  obterFilaOffline() {
    try {
      return JSON.parse(localStorage.getItem('sondas_offline_queue')) || {};
    } catch (e) {
      return {};
    }
  },

  async drenarFilaOffline() {
    const fila = this.obterFilaOffline();
    const codigos = Object.keys(fila);
    if (codigos.length === 0) return;

    for (const cod of codigos) {
      const st = fila[cod].status;
      try {
        let enviado = false;
        if (_localApiDisponivel) {
          try {
            const res = await fetch('/api/status', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ codigo: cod, status: st })
            });
            if (res.ok) enviado = true;
          } catch (e) {}
        }

        if (!enviado && navigator.onLine) {
          const resSb = await fetch(`${SUPABASE_URL}/rest/v1/sondas?codigo=eq.${encodeURIComponent(cod)}`, {
            method: 'PATCH',
            headers: {
              'apikey': SUPABASE_KEY,
              'Authorization': `Bearer ${SUPABASE_KEY}`,
              'Content-Type': 'application/json',
              'Prefer': 'return=minimal'
            },
            body: JSON.stringify({ status: st, atualizado_em: new Date().toISOString() })
          });
          if (resSb.ok) enviado = true;
        }

        if (enviado) delete fila[cod];
      } catch (err) {}
    }
    localStorage.setItem('sondas_offline_queue', JSON.stringify(fila));
  },

  atualizarBadgeUI(online) {
    const badge = document.getElementById('network-badge');
    if (!badge) return;

    // Garante que nunca sobre texto ("Sincronizado (HH:MM)") vazando da bolinha de status
    badge.textContent = '';

    const dataHora = this.ultimaSincronizacao ||
      (localStorage.getItem('sondas_last_sync_time') ? new Date(localStorage.getItem('sondas_last_sync_time')) : null);
    const horaStr = dataHora ? dataHora.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

    if (online && navigator.onLine) {
      if (RealtimeEngine.conectado) {
        badge.className = 'net-status-dot net-live';
        badge.title = `Tempo Real Ativo • Última sinc: ${horaStr || 'agora'} (toque para atualizar)`;
      } else {
        badge.className = 'net-status-dot net-online';
        badge.title = `Online • Última sinc: ${horaStr || 'agora'} (toque para atualizar)`;
      }
    } else {
      badge.className = 'net-status-dot net-offline';
      badge.title = `Offline • Última sinc: ${horaStr || '--'}`;
    }
  }
};

function exibirFeedbackSync(msg) {
  let toast = document.getElementById('realtime-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'realtime-toast';
    toast.className = 'realtime-toast';
    document.getElementById('app-container')?.appendChild(toast);
  }
  toast.innerHTML = `
    <div class="rt-toast-info">
      <span class="rt-pulse"></span>
      <div><b>${msg}</b></div>
    </div>
  `;
  toast.style.display = 'flex';
  clearTimeout(_rtToastTimer);
  _rtToastTimer = setTimeout(() => { toast.style.display = 'none'; }, 2200);
}

function initServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./service-worker.js')
      .then(reg => console.log('Service Worker ativo:', reg.scope))
      .catch(err => console.warn('Falha Service Worker:', err));
  }
}

// =========================================================
// 3. MAPA LEAFLET 60 FPS + CAMADAS OTIMIZADAS
// =========================================================
const LocalOfflineTileLayer = L.TileLayer.extend({
  createTile(coords, done) {
    const tile = document.createElement('img');
    tile.setAttribute('role', 'presentation');
    tile.decoding = 'async';

    const tipo = this.options.tipo || 'satelite';
    const key = `${tipo}_${coords.z}_${coords.x}_${coords.y}`;

    let isDone = false;
    const finish = (err) => {
      if (!isDone) {
        isDone = true;
        done(err, tile);
      }
    };

    // Quando online, carrega da rede direto e só usa IndexedDB como fallback offline (muito mais rápido!)
    if (navigator.onLine) {
      this._carregarTileOnline(coords, key, tipo, tile, finish);
      return tile;
    }

    if (window.TileDB) {
      TileDB.obterTile(key).then(cachedData => {
        if (cachedData) {
          tile.onload = () => finish(null);
          tile.onerror = () => finish(null);
          tile.src = cachedData;
          return;
        }
        this._carregarFallbackPai(coords, tipo, tile, finish);
      }).catch(() => finish(null));
    } else {
      finish(null);
    }

    return tile;
  },

  _carregarTileOnline(coords, key, tipo, tile, finish) {
    const url = this.getTileUrl(coords);

    tile.onload = () => {
      finish(null);
      if (window.TileDB && tile.naturalWidth > 0) {
        TileDB.salvarTileDaImg(key, tile);
      }
    };

    tile.onerror = () => {
      // Se falhar rede na mata, tenta o cache IndexedDB exato e depois o bloco pai
      if (window.TileDB) {
        TileDB.obterTile(key).then(cachedData => {
          if (cachedData) {
            tile.onload = () => finish(null);
            tile.onerror = () => finish(null);
            tile.src = cachedData;
          } else {
            this._carregarFallbackPai(coords, tipo, tile, finish);
          }
        }).catch(() => finish(null));
      } else {
        finish(null);
      }
    };

    tile.src = url;
  },

  _carregarFallbackPai(coords, tipo, tile, finish) {
    if (!window.TileDB) {
      finish(null);
      return;
    }
    TileDB.buscarBlocoPai(tipo, coords).then(canvasData => {
      if (canvasData) {
        tile.onload = () => finish(null);
        tile.onerror = () => finish(null);
        tile.src = canvasData;
      } else {
        finish(null);
      }
    }).catch(() => finish(null));
  }
});
window.LocalOfflineTileLayer = LocalOfflineTileLayer;

function criarCamadasMapas() {
  // keepBuffer: 2 + bounds Brasil + noWrap: true -> nunca carrega o globo inteiro!
  const opcoesHD = {
    maxNativeZoom: 20,
    maxZoom: 22,
    minZoom: 4,
    keepBuffer: 2,
    noWrap: true,
    bounds: BRASIL_BOUNDS,
    updateWhenZooming: false,
    updateWhenIdle: true
  };

  camadasDisponiveis = {
    satelite: new LocalOfflineTileLayer('https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
      subdomains: ['0', '1', '2', '3'],
      tipo: 'satelite',
      ...opcoesHD
    }),
    relevo: new LocalOfflineTileLayer('https://mt{s}.google.com/vt/lyrs=p&x={x}&y={y}&z={z}', {
      subdomains: ['0', '1', '2', '3'],
      tipo: 'relevo',
      maxNativeZoom: 18,
      maxZoom: 22,
      minZoom: 4,
      keepBuffer: 2,
      noWrap: true,
      bounds: BRASIL_BOUNDS,
      updateWhenZooming: false,
      updateWhenIdle: true
    }),
    ruas: new LocalOfflineTileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      tipo: 'ruas',
      maxNativeZoom: 19,
      maxZoom: 22,
      minZoom: 4,
      keepBuffer: 2,
      noWrap: true,
      bounds: BRASIL_BOUNDS,
      updateWhenZooming: false,
      updateWhenIdle: true
    }),
    satelite_puro: new LocalOfflineTileLayer('https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', {
      subdomains: ['0', '1', '2', '3'],
      tipo: 'satelite_puro',
      ...opcoesHD
    })
  };
}

function mudarEstiloMapa(chave) {
  if (!camadasDisponiveis[chave]) return;

  Object.keys(camadasDisponiveis).forEach(k => {
    if (k !== chave && map.hasLayer(camadasDisponiveis[k])) {
      map.removeLayer(camadasDisponiveis[k]);
    }
  });

  if (!map.hasLayer(camadasDisponiveis[chave])) {
    camadasDisponiveis[chave].addTo(map);
  }

  camadaAtual = chave;
  localStorage.setItem('sondas_camada_preferida', chave);

  document.querySelectorAll('.layer-option-card').forEach(card => {
    card.classList.toggle('active', card.getAttribute('data-layer') === chave);
  });

  const fabIcon = document.getElementById('fab-camada-icon');
  const icones = { satelite: '🛰️', relevo: '🏔️', ruas: '🗺️', satelite_puro: '📷' };
  if (fabIcon && icones[chave]) {
    fabIcon.innerText = icones[chave];
  }
}

function initMap() {
  const defaultCenter = [-2.445, -54.725];
  const defaultZoom = 11;

  BRASIL_BOUNDS = L.latLngBounds(BRASIL_BOUNDS_ARR[0], BRASIL_BOUNDS_ARR[1]);
  canvasRenderer = L.canvas({ padding: 0.5, tolerance: 10 });

  map = L.map('map', {
    zoomControl: false,
    attributionControl: false,
    minZoom: 4,
    maxZoom: 22,
    maxBounds: BRASIL_BOUNDS,
    maxBoundsViscosity: 1.0,
    worldCopyJump: false,
    preferCanvas: true,
    renderer: canvasRenderer,
    zoomAnimation: true,
    fadeAnimation: false,
    markerZoomAnimation: true
  }).setView(defaultCenter, defaultZoom);

  L.control.zoom({ position: 'bottomleft' }).addTo(map);

  map.on('click', () => {
    fecharGaveta();
  });

  criarCamadasMapas();

  if (!camadasDisponiveis[camadaAtual]) camadaAtual = 'satelite';
  camadasDisponiveis[camadaAtual].addTo(map);
  mudarEstiloMapa(camadaAtual);
}

// =========================================================
// 4. RENDERIZAÇÃO INCREMENTAL EM CANVAS (60 FPS)
// =========================================================
function criarIconeAoVivo(sonda) {
  const raw = limparTextoStatus(sonda.status);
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

function estiloCircleMarker(cat) {
  const cor = obterCorCategoria(cat);
  const raio = (cat === 'Recente' || cat === 'Pendente') ? 8 : 6.5;
  return {
    renderer: canvasRenderer,
    radius: raio,
    fillColor: cor,
    color: '#ffffff',
    weight: 2,
    opacity: 1,
    fillOpacity: 0.92
  };
}

function sondaPassaNoFiltro(sonda, termoBusca) {
  const cat = obterCategoriaStatus(sonda);

  // Modo VOO: exibe SOMENTE a(s) sonda(s) voando/caindo agora (nenhuma do chão)
  if (modoVooAtivo) {
    if (cat !== 'AoVivo') return false;
  } else if (!activeStatusFilters.has('todos')) {
    if (!activeStatusFilters.has(cat)) return false;
  }

  if (termoBusca && !sonda.codigo?.toUpperCase().includes(termoBusca)) {
    return false;
  }
  return true;
}

function renderizarMarcadores() {
  if (!map) return;

  const termoBusca = (document.getElementById('search-input')?.value || '').trim().toUpperCase();
  const codigosVisiveis = new Set();

  for (let i = 0; i < allSondas.length; i++) {
    const sonda = allSondas[i];
    if (!sonda.codigo || !sondaPassaNoFiltro(sonda, termoBusca)) continue;

    const codigo = sonda.codigo;
    const cat = obterCategoriaStatus(sonda);
    const ehAoVivo = cat === 'AoVivo';
    const assinatura = `${sonda.latitude}|${sonda.longitude}|${cat}|${obterRotuloStatus(sonda)}`;
    codigosVisiveis.add(codigo);

    const existente = markerMap.get(codigo);
    const assinaturaAnterior = markerSignatureMap.get(codigo);

    // Se já está no mapa e nada mudou, pula sem tocar no DOM/Canvas!
    if (existente && assinaturaAnterior === assinatura) {
      existente._sondaRef = sonda;
      continue;
    }

    // Se já existe e é do mesmo tipo (Canvas vs DivIcon), apenas move/reestiliza!
    if (existente && existente._ehAoVivo === ehAoVivo) {
      existente._sondaRef = sonda;
      existente.setLatLng([sonda.latitude, sonda.longitude]);
      if (ehAoVivo) {
        existente.setIcon(criarIconeAoVivo(sonda));
      } else {
        existente.setStyle(estiloCircleMarker(cat));
      }
      markerSignatureMap.set(codigo, assinatura);
      continue;
    }

    // Se mudou de tipo (ex: deixou de ser Ao Vivo e virou Recente), remove o antigo
    if (existente) {
      map.removeLayer(existente);
      markerMap.delete(codigo);
      markerSignatureMap.delete(codigo);
    }

    // Cria novo marcador (Canvas leve para sondas paradas; DivIcon pulsante apenas para Ao Vivo)
    let layer;
    if (ehAoVivo) {
      layer = L.marker([sonda.latitude, sonda.longitude], {
        icon: criarIconeAoVivo(sonda),
        zIndexOffset: 500
      });
    } else {
      layer = L.circleMarker([sonda.latitude, sonda.longitude], estiloCircleMarker(cat));
    }

    layer._ehAoVivo = ehAoVivo;
    layer._sondaRef = sonda;
    layer.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      abrirGavetaSonda(layer._sondaRef);
    });

    layer.addTo(map);
    markerMap.set(codigo, layer);
    markerSignatureMap.set(codigo, assinatura);
  }

  // Remove apenas os marcadores que saíram do filtro/banco
  markerMap.forEach((layer, codigo) => {
    if (!codigosVisiveis.has(codigo)) {
      map.removeLayer(layer);
      markerMap.delete(codigo);
      markerSignatureMap.delete(codigo);
    }
  });
}

function atualizarEstatisticas() {
  let total = allSondas.length;
  let aoVivo = 0;
  let recentes = 0;
  let pendentes = 0;
  let reciosas = 0;
  let coletadas = 0;
  let perdidas = 0;

  for (let i = 0; i < allSondas.length; i++) {
    const cat = obterCategoriaStatus(allSondas[i]);
    if (cat === 'AoVivo') aoVivo++;
    else if (cat === 'Recente') recentes++;
    else if (cat === 'Pendente') pendentes++;
    else if (cat === 'Recioso') reciosas++;
    else if (cat === 'Coletada') coletadas++;
    else if (cat === 'Inviável/Perdida') perdidas++;
  }

  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  };

  setTxt('badge-voo-count', aoVivo);
  setTxt('badge-total-count', total);
  setTxt('badge-busca-count', recentes + pendentes + reciosas);
  setTxt('badge-recente-count', recentes);
  setTxt('badge-pendente-count', pendentes);
  setTxt('badge-recioso-count', reciosas);
  setTxt('badge-coletada-count', coletadas);
  setTxt('badge-perdida-count', perdidas);

  // Controla visibilidade dinâmica da opção ✈️ Voo
  const chipVoo = document.getElementById('chip-voo');
  if (chipVoo) {
    chipVoo.style.display = aoVivo > 0 ? '' : 'none';
  }

  // Se havia sonda em voo e ela acabou de cair, tira a opção Voo e volta para as do chão!
  if (aoVivo === 0 && modoVooAtivo) {
    modoVooAtivo = false;
    activeStatusFilters = new Set(BUSCA_STATUS_LIST);
    if (typeof window.__atualizarVisualBadges === 'function') {
      window.__atualizarVisualBadges();
    }
    if (_tinhaSondaEmVoo) {
      exibirFeedbackSync('🎈 Sonda pousou! Mostrando sondas no chão.');
    }
  }
  _tinhaSondaEmVoo = aoVivo > 0;
}

// =========================================================
// 5. GAVETA DE DETALHES DA SONDA (DRAWER)
// =========================================================
function atualizarConteudoGaveta(sonda) {
  if (!sonda) return;

  const cat = obterCategoriaStatus(sonda);
  const rotulo = obterRotuloStatus(sonda);

  document.getElementById('drawer-codigo').textContent = sonda.codigo || 'Sem Código';

  const statusEl = document.getElementById('drawer-status-badge');
  statusEl.textContent = rotulo;
  statusEl.className = 'badge ' +
    (cat === 'AoVivo' ? 'badge-aovivo active' :
     cat === 'Recente' ? 'badge-recente active' :
     cat === 'Pendente' ? 'badge-pendente active' :
     cat === 'Recioso' ? 'badge-recioso active' :
     cat === 'Coletada' ? 'badge-coletada active' : 'badge-perdida active');

  let dataTxt = sonda.data || '--';
  if (sonda.atualizado_em) {
    try {
      const dt = new Date(sonda.atualizado_em);
      if (!Number.isNaN(dt.getTime())) {
        const hm = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        dataTxt = `${dataTxt} (${hm})`;
      }
    } catch (e) {}
  }

  document.getElementById('stat-data').textContent = dataTxt;
  document.getElementById('stat-altitude').textContent =
    (sonda.altitude !== undefined && sonda.altitude !== null) ? `${Math.round(Number(sonda.altitude))} m` : '--';
  document.getElementById('stat-coordenadas').textContent =
    `${Number(sonda.latitude).toFixed(5)}, ${Number(sonda.longitude).toFixed(5)}`;

  const vz = (sonda.velocidade_vertical !== undefined && sonda.velocidade_vertical !== null)
    ? `${Number(sonda.velocidade_vertical).toFixed(1)} m/s` : '--';
  const vh = (sonda.velocidade_horizontal !== undefined && sonda.velocidade_horizontal !== null)
    ? `${Number(sonda.velocidade_horizontal).toFixed(1)} m/s` : '--';
  document.getElementById('stat-velocidades').textContent = `V: ${vz} | H: ${vh}`;

  const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${sonda.latitude},${sonda.longitude}`;
  document.getElementById('btn-nav-maps').href = mapsUrl;

  const geoUrl = `geo:${sonda.latitude},${sonda.longitude}?q=${sonda.latitude},${sonda.longitude}(Sonda_${sonda.codigo})`;
  document.getElementById('btn-nav-offline').href = geoUrl;
}

function abrirGavetaSonda(sonda) {
  selectedSonda = sonda;
  atualizarConteudoGaveta(sonda);
  atualizarHudCacada();
  document.getElementById('sonde-drawer').classList.add('open');
}

function fecharGaveta() {
  document.getElementById('sonde-drawer').classList.remove('open');
}

// =========================================================
// 6. MUDANÇA DE STATUS DA SONDA
// =========================================================
async function alterarStatus(novoStatus) {
  if (!selectedSonda) return;

  const codigo = selectedSonda.codigo;
  selectedSonda.status = novoStatus;
  selectedSonda.atualizado_em = new Date().toISOString();

  const item = allSondas.find(s => s.codigo === codigo);
  if (item) {
    item.status = novoStatus;
    item.atualizado_em = selectedSonda.atualizado_em;
  }

  SyncEngine.salvarCacheLocal();
  atualizarEstatisticas();
  renderizarMarcadores();
  atualizarConteudoGaveta(selectedSonda);

  try {
    let enviado = false;
    if (_localApiDisponivel) {
      try {
        const res = await fetch('/api/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ codigo, status: novoStatus })
        });
        if (res.ok) enviado = true;
      } catch (e) {}
    }

    if (!enviado) {
      if (navigator.onLine) {
        const resSb = await fetch(`${SUPABASE_URL}/rest/v1/sondas?codigo=eq.${encodeURIComponent(codigo)}`, {
          method: 'PATCH',
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json',
            'Prefer': 'return=minimal'
          },
          body: JSON.stringify({ status: novoStatus, atualizado_em: selectedSonda.atualizado_em })
        });
        if (!resSb.ok) throw new Error('Supabase PATCH falhou');
      } else {
        SyncEngine.salvarAlteracaoOffline(codigo, novoStatus);
      }
    }
  } catch (err) {
    SyncEngine.salvarAlteracaoOffline(codigo, novoStatus);
  }
}

// =========================================================
// 7. MODO CAÇADA - GPS DO CAÇADOR & BÚSSOLA SUAVE (rAF)
// =========================================================
function ativarBussolaCelular() {
  if (compassOrientationListener) return;

  const processOrientation = (e) => {
    let heading = null;
    if (e.webkitCompassHeading !== undefined) {
      heading = e.webkitCompassHeading;
    } else if (e.alpha !== null) {
      heading = (360 - e.alpha) % 360;
    }

    if (heading !== null && !Number.isNaN(heading)) {
      const deg = Math.round(heading);
      // Ignora micro-oscilações < 2° para economizar CPU/GPU
      if (_lastCompassDeg !== null && Math.abs(deg - _lastCompassDeg) < 2) return;
      _lastCompassDeg = deg;
      compassHeading = deg;

      if (!_compassRafPending) {
        _compassRafPending = true;
        requestAnimationFrame(() => {
          _compassRafPending = false;
          atualizarRotacaoPonteiro(compassHeading);
        });
      }
    }
  };

  if ('ondeviceorientationabsolute' in window) {
    window.addEventListener('deviceorientationabsolute', processOrientation, true);
    compassOrientationListener = { event: 'deviceorientationabsolute', handler: processOrientation };
  } else if ('ondeviceorientation' in window) {
    window.addEventListener('deviceorientation', processOrientation, true);
    compassOrientationListener = { event: 'deviceorientation', handler: processOrientation };
  }
}

function desativarBussolaCelular() {
  if (compassOrientationListener) {
    window.removeEventListener(compassOrientationListener.event, compassOrientationListener.handler, true);
    compassOrientationListener = null;
  }
  _lastCompassDeg = null;
}

function atualizarRotacaoPonteiro(graus) {
  const beam = document.getElementById('hunter-heading-beam');
  if (beam) {
    beam.style.transform = `rotate(${graus}deg)`;
  }
  // Atualiza texto do HUD no máximo a cada 180ms
  const now = performance.now();
  if (now - _lastHudCompassTs > 180) {
    _lastHudCompassTs = now;
    atualizarHudCacada();
  }
}

function toggleHunterGPS() {
  const btn = document.getElementById('btn-hunter-gps');
  const icon = document.getElementById('fab-gps-icon');

  if (hunterWatchId !== null) {
    navigator.geolocation.clearWatch(hunterWatchId);
    hunterWatchId = null;
    desativarBussolaCelular();
    compassHeading = null;

    if (hunterMarker) map.removeLayer(hunterMarker);
    if (hunterAccuracyCircle) map.removeLayer(hunterAccuracyCircle);
    if (huntTrackingLine) map.removeLayer(huntTrackingLine);
    hunterMarker = null;
    hunterAccuracyCircle = null;
    huntTrackingLine = null;
    document.getElementById('hunter-hud').style.display = 'none';
    if (btn) {
      btn.classList.remove('active', 'fab-active');
      btn.title = 'Ativar GPS e Radar de Caçada';
    }
    if (icon) icon.textContent = '🧭';
    return;
  }

  if (!('geolocation' in navigator)) {
    alert('Geolocalização não suportada neste dispositivo.');
    return;
  }

  if (btn) {
    btn.classList.add('active', 'fab-active');
    btn.title = 'GPS & Bússola Ativos (Toque para desligar)';
  }
  if (icon) icon.textContent = '🛰️';

  ativarBussolaCelular();

  hunterWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      hunterPosition = {
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracy: pos.coords.accuracy
      };

      const latlng = [hunterPosition.lat, hunterPosition.lon];

      if (!hunterMarker) {
        const hunterIcon = L.divIcon({
          className: 'google-maps-hunter-wrapper',
          html: `
            <div class="google-hunter-marker">
              <div id="hunter-heading-beam" class="heading-beam-wrapper" style="transform: rotate(${compassHeading || 0}deg);">
                <div class="heading-cone"></div>
                <div class="heading-arrow">▲</div>
              </div>
              <div class="hunter-core-dot"></div>
              <div class="hunter-pulse-ring"></div>
            </div>
          `,
          iconSize: [60, 60],
          iconAnchor: [30, 30]
        });
        hunterMarker = L.marker(latlng, { icon: hunterIcon, zIndexOffset: 600 }).addTo(map);
        hunterAccuracyCircle = L.circle(latlng, {
          renderer: canvasRenderer,
          radius: pos.coords.accuracy,
          color: '#38bdf8',
          fillColor: '#38bdf8',
          fillOpacity: 0.14,
          weight: 1
        }).addTo(map);

        map.setView(latlng, 15);
      } else {
        hunterMarker.setLatLng(latlng);
        hunterAccuracyCircle.setLatLng(latlng);
        hunterAccuracyCircle.setRadius(pos.coords.accuracy);
      }

      if (pos.coords.heading !== null && !Number.isNaN(pos.coords.heading) && pos.coords.heading >= 0) {
        if (compassHeading === null) {
          atualizarRotacaoPonteiro(Math.round(pos.coords.heading));
        }
      }

      atualizarHudCacada();
    },
    (err) => {
      console.warn('Erro ao obter GPS:', err);
      alert('Não foi possível obter a posição GPS. Verifique a permissão no aparelho.');
      toggleHunterGPS();
    },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 12000 }
  );
}

function calcularDistanciaRumo(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const dist = R * c;

  const y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
  const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) -
            Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
  let brng = Math.atan2(y, x) * 180 / Math.PI;
  brng = (brng + 360) % 360;

  const cardinais = ['N', 'NE', 'L', 'SE', 'S', 'SO', 'O', 'NO', 'N'];
  const index = Math.round(brng / 45);
  const pontoCardinal = cardinais[index];

  return { distanciaMetros: Math.round(dist), azimuteGraus: Math.round(brng), pontoCardinal };
}

function atualizarHudCacada() {
  const hud = document.getElementById('hunter-hud');
  if (!hud) return;

  if (!hunterPosition || !selectedSonda) {
    hud.style.display = 'none';
    if (huntTrackingLine) {
      map.removeLayer(huntTrackingLine);
      huntTrackingLine = null;
    }
    return;
  }

  const pCacador = [hunterPosition.lat, hunterPosition.lon];
  const pSonda = [selectedSonda.latitude, selectedSonda.longitude];

  if (!huntTrackingLine) {
    huntTrackingLine = L.polyline([pCacador, pSonda], {
      renderer: canvasRenderer,
      color: '#38bdf8',
      weight: 3,
      dashArray: '5, 5'
    }).addTo(map);
  } else {
    huntTrackingLine.setLatLngs([pCacador, pSonda]);
  }

  const res = calcularDistanciaRumo(
    hunterPosition.lat, hunterPosition.lon,
    selectedSonda.latitude, selectedSonda.longitude
  );

  document.getElementById('hud-sonda-nome').textContent = `🎯 Alvo: ${selectedSonda.codigo}`;
  document.getElementById('hud-distancia').textContent =
    res.distanciaMetros >= 1000
      ? `${(res.distanciaMetros / 1000).toFixed(2)} km`
      : `${res.distanciaMetros} m`;

  let rumoTxt = `Rumo: ${res.azimuteGraus}° (${res.pontoCardinal})`;
  if (compassHeading !== null) {
    const diff = Math.abs((res.azimuteGraus - compassHeading + 180) % 360 - 180);
    if (diff <= 18) {
      rumoTxt += ` • <span style="color:#10b981; font-weight:800;">🎯 NA MIRA!</span>`;
    } else {
      rumoTxt += ` • Celular: ${compassHeading}°`;
    }
  }
  document.getElementById('hud-rumo').innerHTML = rumoTxt;
  hud.style.display = 'block';
}

// =========================================================
// 8. TRAJETÓRIA E PREDIÇÃO DE QUEDA
// =========================================================
async function verTrajetoriaSonda() {
  if (!selectedSonda) return;

  const sonda = selectedSonda;
  const predicao = TrajetoriaEngine.calcularPontoQueda(sonda);
  TrajetoriaEngine.plotarPredicao(map, sonda, predicao);

  if (_localApiDisponivel) {
    try {
      const res = await fetch(`/api/trajetoria/${encodeURIComponent(sonda.codigo)}`);
      if (res.ok) {
        const pontos = await res.json();
        if (pontos && pontos.length > 1) {
          TrajetoriaEngine.plotarRastroTelemetria(map, pontos);
        }
      }
    } catch (e) {}
  }

  fecharGaveta();
}

// =========================================================
// 9. EVENT LISTENERS & MODAIS
// =========================================================
function initEventListeners() {
  const badges = document.querySelectorAll('#filter-badges-row .badge, #filter-badges-row .chip');

  function atualizarVisualBadges() {
    const isBusca =
      !modoVooAtivo &&
      !activeStatusFilters.has('todos') &&
      BUSCA_STATUS_LIST.every(s => activeStatusFilters.has(s)) &&
      activeStatusFilters.size === BUSCA_STATUS_LIST.length;

    badges.forEach(b => {
      const status = b.getAttribute('data-status');
      if (status === 'voo') {
        b.classList.toggle('active', modoVooAtivo);
      } else if (status === 'busca') {
        b.classList.toggle('active', isBusca);
      } else if (status === 'todos') {
        b.classList.toggle('active', !modoVooAtivo && activeStatusFilters.has('todos'));
      } else {
        b.classList.toggle('active', !modoVooAtivo && !isBusca && activeStatusFilters.has(status));
      }
    });
  }
  window.__atualizarVisualBadges = atualizarVisualBadges;

  badges.forEach(badge => {
    badge.addEventListener('click', () => {
      const status = badge.getAttribute('data-status');

      if (status === 'voo') {
        modoVooAtivo = !modoVooAtivo;
        if (!modoVooAtivo) {
          activeStatusFilters = new Set(BUSCA_STATUS_LIST);
        } else {
          // Centraliza automaticamente na sonda que está voando
          const voando = allSondas.find(s => obterCategoriaStatus(s) === 'AoVivo');
          if (voando && map) {
            map.setView([voando.latitude, voando.longitude], Math.max(map.getZoom(), 12), { animate: true });
          }
        }
      } else if (status === 'busca') {
        modoVooAtivo = false;
        activeStatusFilters = new Set(BUSCA_STATUS_LIST);
      } else if (status === 'todos') {
        modoVooAtivo = false;
        activeStatusFilters = new Set(['todos']);
      } else {
        const eraBusca =
          !modoVooAtivo &&
          BUSCA_STATUS_LIST.every(s => activeStatusFilters.has(s)) &&
          activeStatusFilters.size === BUSCA_STATUS_LIST.length;

        if (modoVooAtivo || activeStatusFilters.has('todos') || eraBusca) {
          modoVooAtivo = false;
          activeStatusFilters = new Set([status]);
        } else if (activeStatusFilters.has(status)) {
          activeStatusFilters.delete(status);
          if (activeStatusFilters.size === 0) {
            activeStatusFilters = new Set(BUSCA_STATUS_LIST);
          }
        } else {
          activeStatusFilters.add(status);
        }
      }

      atualizarVisualBadges();
      renderizarMarcadores();
    });
  });

  atualizarVisualBadges();

  // Busca com debounce de 120ms para não engasgar ao digitar
  const searchInput = document.getElementById('search-input');
  const btnClearSearch = document.getElementById('btn-clear-search');
  let searchDebounce = null;

  const atualizarVisibilidadeLimpar = () => {
    if (btnClearSearch) {
      btnClearSearch.style.display = searchInput && searchInput.value.trim() ? 'block' : 'none';
    }
  };

  searchInput?.addEventListener('input', () => {
    atualizarVisibilidadeLimpar();
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => renderizarMarcadores(), 120);
  });

  btnClearSearch?.addEventListener('click', () => {
    if (searchInput) {
      searchInput.value = '';
      atualizarVisibilidadeLimpar();
      renderizarMarcadores();
      searchInput.focus();
    }
  });

  // Toque na marca ou botão de sync força atualização imediata
  document.querySelector('.capsule-brand')?.addEventListener('click', () => {
    SyncEngine.sincronizar(true);
    if (!RealtimeEngine.conectado && navigator.onLine) {
      RealtimeEngine.conectar();
    }
  });

  document.getElementById('btn-sync-now')?.addEventListener('click', () => {
    SyncEngine.sincronizar(true);
    if (!RealtimeEngine.conectado && navigator.onLine) {
      RealtimeEngine.conectar();
    }
  });

  const filterRow = document.getElementById('filter-badges-row');
  const toggleArrow = document.getElementById('toggle-arrow');
  document.getElementById('btn-toggle-filters')?.addEventListener('click', () => {
    if (filterRow) {
      filterRow.classList.toggle('collapsed');
      const isCollapsed = filterRow.classList.contains('collapsed');
      if (toggleArrow) toggleArrow.textContent = isCollapsed ? '▸' : '▾';
    }
  });

  document.getElementById('btn-recentralizar')?.addEventListener('click', () => {
    if (hunterPosition && selectedSonda) {
      const bounds = L.latLngBounds([
        [hunterPosition.lat, hunterPosition.lon],
        [selectedSonda.latitude, selectedSonda.longitude]
      ]);
      map.fitBounds(bounds, { padding: [50, 50], maxZoom: 16 });
    } else if (hunterPosition) {
      map.setView([hunterPosition.lat, hunterPosition.lon], 15, { animate: true });
    } else if (selectedSonda) {
      map.setView([selectedSonda.latitude, selectedSonda.longitude], 14, { animate: true });
    } else {
      map.setView([-2.445, -54.725], 11, { animate: true });
    }
  });

  document.getElementById('btn-hunter-gps')?.addEventListener('click', toggleHunterGPS);

  document.getElementById('btn-copiar-coords')?.addEventListener('click', () => {
    if (!selectedSonda) return;
    const txt = `${selectedSonda.latitude}, ${selectedSonda.longitude}`;
    navigator.clipboard.writeText(txt).then(() => {
      exibirFeedbackSync(`Copiado: ${txt}`);
    }).catch(() => alert(`Coordenadas: ${txt}`));
  });

  document.querySelector('.drawer-handle-bar')?.addEventListener('click', fecharGaveta);

  // Modal Offline
  const modalOffline = document.getElementById('modal-offline');
  document.getElementById('btn-abrir-offline')?.addEventListener('click', async () => {
    modalOffline.classList.add('open');
    const salvos = await OfflineManager.contarBlocosSalvos();
    document.getElementById('offline-stats').textContent = `${salvos} blocos de mapa salvos no aparelho.`;
  });

  document.getElementById('btn-fechar-offline')?.addEventListener('click', () => {
    modalOffline.classList.remove('open');
  });

  document.getElementById('btn-baixar-offline')?.addEventListener('click', async () => {
    const progressoEl = document.getElementById('offline-progress-bar');
    const statusEl = document.getElementById('offline-progress-text');
    const btn = document.getElementById('btn-baixar-offline');
    const selectTipo = document.getElementById('select-offline-map-type');
    const tipo = selectTipo ? selectTipo.value : 'ruas';

    btn.disabled = true;
    btn.textContent = 'Baixando...';

    await OfflineManager.baixarAreaOffline(10, 13, null, (baixados, total) => {
      const pct = Math.round((baixados / total) * 100);
      progressoEl.style.width = `${pct}%`;
      statusEl.textContent = `${baixados} de ${total} blocos (${pct}%) baixados.`;
    }, tipo);

    btn.disabled = false;
    btn.textContent = 'Concluído!';
    const salvos = await OfflineManager.contarBlocosSalvos();
    document.getElementById('offline-stats').textContent = `Total: ${salvos} blocos salvos no aparelho.`;
  });

  // Modal Camadas
  const modalCamadas = document.getElementById('modal-camadas');
  document.getElementById('btn-mudar-camada')?.addEventListener('click', () => {
    modalCamadas?.classList.add('open');
  });
  document.getElementById('btn-fechar-camadas')?.addEventListener('click', () => {
    modalCamadas?.classList.remove('open');
  });
  modalCamadas?.addEventListener('click', (e) => {
    if (e.target === modalCamadas) modalCamadas.classList.remove('open');
  });

  document.querySelectorAll('.layer-option-card').forEach(card => {
    card.addEventListener('click', () => {
      const layerKey = card.getAttribute('data-layer');
      if (layerKey) {
        mudarEstiloMapa(layerKey);
        setTimeout(() => modalCamadas?.classList.remove('open'), 150);
      }
    });
  });

  // Modo App Nativo
  const isNativeUI = IS_NATIVE_APP ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';

  if (isNativeUI) {
    document.body.classList.add('is-native-app');
    const btnApk = document.getElementById('btn-abrir-apk');
    if (btnApk) btnApk.style.display = 'none';
    const mobileBanner = document.getElementById('mobile-apk-banner');
    if (mobileBanner) mobileBanner.style.display = 'none';
  }

  const modalApk = document.getElementById('modal-apk');
  document.getElementById('btn-abrir-apk')?.addEventListener('click', () => {
    modalApk?.classList.add('open');
  });
  document.getElementById('btn-fechar-apk')?.addEventListener('click', () => {
    modalApk?.classList.remove('open');
  });
  modalApk?.addEventListener('click', (e) => {
    if (e.target === modalApk) modalApk.classList.remove('open');
  });
  modalOffline?.addEventListener('click', (e) => {
    if (e.target === modalOffline) modalOffline.classList.remove('open');
  });

  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const mobileBanner = document.getElementById('mobile-apk-banner');
  if (isMobile && !isNativeUI && mobileBanner) {
    setTimeout(() => { mobileBanner.style.display = 'flex'; }, 1500);
    document.getElementById('btn-banner-baixar')?.addEventListener('click', () => {
      modalApk?.classList.add('open');
    });
    document.getElementById('btn-banner-fechar')?.addEventListener('click', () => {
      mobileBanner.style.display = 'none';
    });
  }
}

// Expõe funções globais usadas em onclick do HTML
window.abrirGavetaSonda = abrirGavetaSonda;
window.fecharGaveta = fecharGaveta;
window.alterarStatus = alterarStatus;
window.verTrajetoriaSonda = verTrajetoriaSonda;
window.SyncEngine = SyncEngine;
window.RealtimeEngine = RealtimeEngine;

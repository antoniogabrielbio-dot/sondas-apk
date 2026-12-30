/**
 * Auto-Updater Over-The-Air (OTA) Permanente do Sondas 2.0 (v5.2.0)
 * Baixa os arquivos atualizados da nuvem e grava direto no CacheStorage do Service Worker
 * com os Content-Types corretos, fazendo o app já abrir instantaneamente na versão nova!
 */
const AppUpdater = {
  APP_VERSION: '5.2.3',
  MANIFEST_URL: 'https://raw.githubusercontent.com/antoniogabrielbio-dot/sondas-apk/main/web/version.json',
  BASE_URL: 'https://raw.githubusercontent.com/antoniogabrielbio-dot/sondas-apk/main/web/',
  TILE_CACHE_NAME: 'sondas-v2-tiles',

  SHELL_FILES: [
    { remote: 'index.html', keys: ['./', './index.html'], mime: 'text/html; charset=utf-8', check: '<!DOCTYPE html>' },
    { remote: 'css/style.css', keys: ['./css/style.css'], mime: 'text/css; charset=utf-8', check: ':root' },
    { remote: 'js/app.js', keys: ['./js/app.js'], mime: 'application/javascript; charset=utf-8', check: 'SONDAS_APP_VERSION' },
    { remote: 'js/tiledb.js', keys: ['./js/tiledb.js'], mime: 'application/javascript; charset=utf-8', check: 'TileDB' },
    { remote: 'js/updater.js', keys: ['./js/updater.js'], mime: 'application/javascript; charset=utf-8', check: 'AppUpdater' }
  ],

  iniciar() {
    this.limparCacheLegado();

    if (navigator.onLine) {
      setTimeout(() => this.verificarAtualizacao(), 2500);
    }

    window.addEventListener('online', () => {
      this.verificarAtualizacao();
    });
  },

  limparCacheLegado() {
    try {
      // Remove CSS injetado de versões OTA antigas (agora style.css já vem atualizado no CacheStorage)
      const oldStyle = document.getElementById('ota-injected-styles');
      if (oldStyle) oldStyle.remove();
      localStorage.removeItem('sondas_ota_css');
      localStorage.removeItem('sondas_ota_js');
    } catch (e) {}
  },

  _limparVersao(v) {
    const match = String(v || '0.0.0').match(/\d+(\.\d+)*/);
    return match ? match[0] : '0.0.0';
  },

  _compararVersoes(a, b) {
    const pa = this._limparVersao(a).split('.').map(Number);
    const pb = this._limparVersao(b).split('.').map(Number);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  },

  async verificarAtualizacao() {
    try {
      const url = `${this.MANIFEST_URL}?_nocache=${Date.now()}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;

      const manifest = await res.json();
      const versaoRemota = this._limparVersao(manifest.version);
      const versaoSalva = localStorage.getItem('sondas_ota_installed_ver') || this.APP_VERSION;
      const baseVersao = this._compararVersoes(this.APP_VERSION, versaoSalva) >= 0
        ? this.APP_VERSION
        : versaoSalva;

      if (this._compararVersoes(versaoRemota, baseVersao) > 0) {
        console.log(`[OTA] Nova versão encontrada: v${versaoRemota} (Atual: v${baseVersao})`);
        await this.baixarEInstalarNoCache(versaoRemota);
      }
    } catch (err) {
      console.log('[OTA] Sem atualizações no momento:', err.message);
    }
  },

  async baixarEInstalarNoCache(versaoLimpa) {
    if (!('caches' in window)) return false;

    try {
      const ts = Date.now();
      const baixados = [];

      // 1. Baixa e valida todos os arquivos antes de gravar (atualização atômica)
      for (const item of this.SHELL_FILES) {
        const res = await fetch(`${this.BASE_URL}${item.remote}?_t=${ts}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status} em ${item.remote}`);
        const texto = await res.text();
        if (!texto || (item.check && !texto.includes(item.check))) {
          throw new Error(`Conteúdo inválido em ${item.remote}`);
        }
        baixados.push({ item, texto });
      }

      // 2. Descobre todos os caches de App Shell ativos (preservando o cache de tiles!)
      const cacheNames = (await caches.keys()).filter(name => name !== this.TILE_CACHE_NAME);
      if (cacheNames.length === 0) {
        cacheNames.push('sondas-v2.6-cache');
      }

      // 3. Grava no CacheStorage com Content-Type correto
      for (const cacheName of cacheNames) {
        const cache = await caches.open(cacheName);

        // Limpa entradas temporárias antigas de API/GitHub para manter o cache enxuto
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
            const resp = new Response(texto, {
              status: 200,
              statusText: 'OK',
              headers: { 'Content-Type': item.mime }
            });
            await cache.put(absUrl, resp);
          }
        }
      }

      localStorage.setItem('sondas_ota_installed_ver', versaoLimpa);
      localStorage.setItem('sondas_ota_version', versaoLimpa);
      this.exibirAvisoSucesso(versaoLimpa);
      return true;
    } catch (e) {
      console.warn('[OTA] Falha ao gravar atualização permanente:', e);
      return false;
    }
  },

  exibirAvisoSucesso(versao) {
    let toast = document.getElementById('ota-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'ota-toast';
      toast.className = 'mobile-apk-toast';
      toast.style.display = 'flex';
      toast.style.zIndex = '9999';
      toast.style.border = '1px solid #10b981';
      document.body.appendChild(toast);
    }

    toast.innerHTML = `
      <div style="display:flex; align-items:center; gap:10px;">
        <span style="font-size:1.4em;">✨</span>
        <div style="display:flex; flex-direction:column;">
          <b style="color:#10b981; font-size:0.9rem;">App Atualizado (v${versao})!</b>
          <span style="color:#94a3b8; font-size:0.75rem;">Já salvo no aparelho para abrir direto.</span>
        </div>
      </div>
      <button class="btn btn-primary btn-sm" onclick="location.reload()" style="background:#10b981; border:none; font-weight:700;">
        Recarregar
      </button>
    `;
  }
};

window.AppUpdater = AppUpdater;

document.addEventListener('DOMContentLoaded', () => {
  AppUpdater.iniciar();
});

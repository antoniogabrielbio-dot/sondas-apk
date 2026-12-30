/**
 * Auto-Updater Over-The-Air (OTA) do Sondas 2.0 (v5.0.0)
 * Baixa e persiste CSS e hotfixes JS no armazenamento local e reaplica em toda abertura.
 */
const AppUpdater = {
  APP_VERSION: '5.1.0',
  MANIFEST_URL: 'https://raw.githubusercontent.com/antoniogabrielbio-dot/sondas-apk/main/web/version.json',
  BASE_URL: 'https://raw.githubusercontent.com/antoniogabrielbio-dot/sondas-apk/main/web/',

  iniciar() {
    this.aplicarCacheLocal();

    if (navigator.onLine) {
      setTimeout(() => this.verificarAtualizacao(), 3000);
    }

    window.addEventListener('online', () => {
      this.verificarAtualizacao();
    });
  },

  aplicarCacheLocal() {
    try {
      const versaoSalva = localStorage.getItem('sondas_ota_version');
      // Se o APK embutido já for igual ou mais novo que o cache OTA antigo, limpa cache obsoleto
      if (!versaoSalva || this._compararVersoes(this.APP_VERSION, versaoSalva) >= 0) {
        localStorage.removeItem('sondas_ota_css');
        localStorage.removeItem('sondas_ota_js');
        return;
      }

      const css = localStorage.getItem('sondas_ota_css');
      if (css) {
        let style = document.getElementById('ota-injected-styles');
        if (!style) {
          style = document.createElement('style');
          style.id = 'ota-injected-styles';
          document.head.appendChild(style);
        }
        style.textContent = css;
      }

      const jsPatch = localStorage.getItem('sondas_ota_js');
      if (jsPatch && jsPatch.trim().length > 0) {
        try {
          (new Function(jsPatch))();
        } catch (errJs) {
          console.warn('[OTA] Erro ao aplicar patch JS salvo:', errJs);
        }
      }
    } catch (e) {
      console.warn('[OTA] Erro ao carregar cache local:', e);
    }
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
      const versaoAtual = localStorage.getItem('sondas_ota_version') || this.APP_VERSION;
      const baseVersao = this._compararVersoes(this.APP_VERSION, versaoAtual) >= 0
        ? this.APP_VERSION
        : versaoAtual;

      if (this._compararVersoes(versaoRemota, baseVersao) > 0) {
        console.log(`[OTA] Nova versão encontrada: v${versaoRemota} (Atual: v${baseVersao})`);
        await this.baixarEAtualizar(manifest, versaoRemota);
      }
    } catch (err) {
      console.log('[OTA] Sem atualizações no momento:', err.message);
    }
  },

  async baixarEAtualizar(manifest, versaoLimpa) {
    try {
      const ts = Date.now();
      const [resCss, resPatch] = await Promise.allSettled([
        fetch(`${this.BASE_URL}css/style.css?_t=${ts}`, { cache: 'no-store' }),
        fetch(`${this.BASE_URL}js/ota_patch.js?_t=${ts}`, { cache: 'no-store' })
      ]);

      if (resCss.status === 'fulfilled' && resCss.value.ok) {
        const cssContent = await resCss.value.text();
        localStorage.setItem('sondas_ota_css', cssContent);
      }

      if (resPatch.status === 'fulfilled' && resPatch.value.ok) {
        const jsContent = await resPatch.value.text();
        localStorage.setItem('sondas_ota_js', jsContent);
      }

      localStorage.setItem('sondas_ota_version', versaoLimpa);
      this.exibirAvisoSucesso(versaoLimpa);
    } catch (e) {
      console.warn('[OTA] Falha ao baixar arquivos da atualização:', e);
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
          <span style="color:#94a3b8; font-size:0.75rem;">Melhorias carregadas pela nuvem.</span>
        </div>
      </div>
      <button class="btn btn-primary btn-sm" onclick="location.reload()" style="background:#10b981; border:none; font-weight:700;">
        Recarregar
      </button>
    `;
  }
};

document.addEventListener('DOMContentLoaded', () => {
  AppUpdater.iniciar();
});

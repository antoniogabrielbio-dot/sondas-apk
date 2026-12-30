/**
 * Sondas 2.0 - TileDB (Armazenamento Nativo IndexedDB com Fallback Canvas)
 * Otimizado para 60 FPS: nunca bloqueia a thread principal e evita erros repetidos de CORS.
 */

const TileDB = {
  DB_NAME: 'SondasMapTilesDB',
  DB_VERSION: 1,
  STORE_NAME: 'tiles',
  db: null,
  _corsBlockedHosts: new Set(),
  _saveQueue: [],
  _saving: false,

  async init() {
    if (this.db) return this.db;

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.DB_NAME, this.DB_VERSION);

      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(this.STORE_NAME)) {
          db.createObjectStore(this.STORE_NAME);
        }
      };

      request.onsuccess = (e) => {
        this.db = e.target.result;
        resolve(this.db);
      };

      request.onerror = (e) => {
        console.warn('[TileDB] Erro ao abrir IndexedDB:', e);
        reject(e);
      };
    });
  },

  async salvarTile(key, dataUrl) {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.STORE_NAME, 'readwrite');
        const store = tx.objectStore(this.STORE_NAME);
        store.put(dataUrl, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  },

  async obterTile(key) {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.STORE_NAME, 'readonly');
        const store = tx.objectStore(this.STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  },

  /**
   * Agenda o salvamento do tile em tempo ocioso (nunca trava o scroll/zoom do mapa).
   * Se o host não permitir CORS (ex: Google Tiles sem header CORS), marca o host e não tenta mais.
   */
  salvarTileDaImg(key, img) {
    try {
      if (!img || !img.complete || img.naturalWidth === 0 || !img.src) return;
      let host = '';
      try {
        host = new URL(img.src).hostname;
      } catch (e) {
        return;
      }
      if (this._corsBlockedHosts.has(host)) return;

      // Limita fila para não acumular memória durante pan rápido
      if (this._saveQueue.length > 24) return;
      this._saveQueue.push({ key, img, host });
      this._processarFila();
    } catch (e) {}
  },

  _processarFila() {
    if (this._saving || this._saveQueue.length === 0) return;
    this._saving = true;

    const executar = () => {
      const item = this._saveQueue.shift();
      if (!item) {
        this._saving = false;
        return;
      }

      if (!this._corsBlockedHosts.has(item.host)) {
        try {
          if (item.img.complete && item.img.naturalWidth > 0) {
            const canvas = document.createElement('canvas');
            canvas.width = 256;
            canvas.height = 256;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(item.img, 0, 0, 256, 256);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
            this.salvarTile(item.key, dataUrl);
          }
        } catch (e) {
          // Host sem CORS (SecurityError) — nunca mais desperdiça CPU neste host
          this._corsBlockedHosts.add(item.host);
        }
      }

      this._saving = false;
      if (this._saveQueue.length > 0) {
        this._processarFila();
      }
    };

    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(executar, { timeout: 1200 });
    } else {
      setTimeout(executar, 60);
    }
  },

  /**
   * Se o bloco exato não estiver salvo no aparelho, busca o bloco-pai
   * em zooms menores (até 4 níveis) e corta/estica no Canvas.
   */
  async buscarBlocoPai(tipo, coords) {
    for (let delta = 1; delta <= 4; delta++) {
      const pz = coords.z - delta;
      if (pz < 5) break;

      const fator = Math.pow(2, delta);
      const px = Math.floor(coords.x / fator);
      const py = Math.floor(coords.y / fator);
      const parentKey = `${tipo}_${pz}_${px}_${py}`;

      const parentData = await this.obterTile(parentKey);
      if (parentData) {
        return new Promise((resolve) => {
          const pImg = new Image();
          pImg.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = 256;
              canvas.height = 256;
              const ctx = canvas.getContext('2d');
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'medium';

              const subSize = 256 / fator;
              const sx = (coords.x % fator) * subSize;
              const sy = (coords.y % fator) * subSize;

              ctx.drawImage(pImg, sx, sy, subSize, subSize, 0, 0, 256, 256);
              resolve(canvas.toDataURL('image/jpeg', 0.85));
            } catch (err) {
              resolve(null);
            }
          };
          pImg.onerror = () => resolve(null);
          pImg.src = parentData;
        });
      }
    }
    return null;
  },

  async contarBlocosSalvos() {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.STORE_NAME, 'readonly');
        const store = tx.objectStore(this.STORE_NAME);
        const req = store.count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
      });
    } catch (e) {
      return 0;
    }
  }
};

window.TileDB = TileDB;

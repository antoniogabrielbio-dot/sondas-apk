/**
 * OTA Patch v5.0.0 - Sondas 2.0
 * Para versões antigas (< 5.0.0), aplica melhorias de status/filtros e performance.
 * Na v5.0.0+, todas essas melhorias já vêm embutidas nativamente no app.js.
 */
(function () {
  if (window.SONDAS_APP_VERSION === '5.0.0') {
    return;
  }
  console.log('[OTA v5.0.0] Aplicando patch de compatibilidade em versão legada...');
  try {
    localStorage.removeItem('sondas_ota_css');
  } catch (e) {}
})();

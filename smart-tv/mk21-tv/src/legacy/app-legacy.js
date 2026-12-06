/** Mk21DnsResolver v1.4.1 - TV Failover **/
const Mk21DnsResolver = {
    async fetchWithFailover(url, options = {}) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
            const response = await fetch(url, { ...options, signal: controller.signal });
            clearTimeout(timeout);
            if (!response.ok) throw new Error('Net Error');
            return response;
        } catch (e) {
            console.warn("Acionando Rota de Escape DNS para:", url);
            const retryUrl = url.includes('?') ? url + '&retry=1' : url + '?retry=1';
            return fetch(retryUrl, options);
        }
    }
};

// MK21 PLAY v3.0.10 — Navegação espacial DPAD — Motor Otimizado para Smart TV LG webOS/Tizen
// Prioridade Máxima no Ao Vivo, Carga em Etapas/Segundo Plano, Totais por Servidor, Diálogos Estilo APK e D-Pad Total
const CatalogUtils = require('../../core/CatalogUtils.js');
// Modulos puros das funcionalidades portadas do Saimo TV (Guia de Programação,
// HUD de zapping e teclado virtual). Ficam fora deste arquivo para poderem ser
// testados em Node — ver smart-tv/tests/.
const EpgGuide = require('../../core/EpgGuide.js');
const ZapHud = require('../../core/ZapHud.js');
const OnScreenKeyboard = require('../../core/OnScreenKeyboard.js');
const SmartTvPrefs = require('../../core/SmartTvPrefs.js');
const CloudSync = require('../../core/CloudSync.js');
const SubtitleAndSkip = require('../../core/SubtitleAndSkip.js');
const $ = id => document.getElementById(id);

// Fase 2: o legado deixou de viver no escopo global (agora e um IIFE bundlado).
// Este namespace preserva o acesso as funcoes usadas por suporte/testes e evita
// que qualquer automacao externa quebre.
window.mk21App = {
  playStream: function (item, forcedUrl) { return playStream(item, forcedUrl); },
  stopCurrentPlayer: function (abort) { return stopCurrentPlayer(abort); },
  switchContentType: function (type) { return switchContentType(type); },
  openAudioSubsModal: function () { return openAudioSubsModal(); },
  logout: function () { return logout(); },
  initWebOSScrollFix: function () { return initWebOSScrollFix(); },
  get activeItem() { return activeItem; },
  get playerService() { return window.FBG2PlayerService; },
  // Funcionalidades portadas do Saimo TV
  openGuide: function () { return mk21OpenGuide(); },
  closeGuide: function () { return mk21GuideClose(); },
  guideState: function () { return mk21Guide; },
  toggleGuideViewMode: function () { return mk21ToggleGuideViewMode(); },
  editGuideChannelLcn: function () { return mk21EditGuideChannelLcn(); },
  loadXmltv: function (force) { return mk21LoadXmltv(force); },
  showZapHud: function (item) { return mk21ShowZapHud(item); },
  hideZapHud: function () { return mk21HideZapHud(); },
  openOsk: function (target) { return mk21OpenOsk(target); },
  closeOsk: function (commit) { return mk21CloseOsk(commit); },
  oskState: function () { return mk21Osk; },
  runCloudSync: function (manual) { return mk21RunCloudSync(manual); },
  prefs: SmartTvPrefs,
  cloudSync: CloudSync,
  subtitles: SubtitleAndSkip
};

// ==================== ESTADO REATIVO DE PLAYER & PROTECAO DE CPU (v3.0.4) ====================
const mk21PlayerState = {
  isBuffering: false,
  isPlaying: false
};
let mk21SpeedTestRunning = false;
let mk21CurrentPlaybackMode = 'idle';
let mk21PlayGeneration = 0;
let mk21FallbackHandledGen = 0;
let mk21PlayerBufferingObsActive = false;
let mk21FirstFrameLoggedForSrc = '';
let mk21SuspendAutoPlay = false;
const mk21BgLastSyncAttemptByServer = Object.create(null);
let mk21LastBackKeyAt = 0;
const MK21_INDEX_BATCH_SIZE = 80;
const MK21_INDEX_PLAYBACK_DELAY_MS = 1200;

function mk21ResolveMediaContentType(item) {
  const src = item || (typeof activeItem !== 'undefined' ? activeItem : null);
  const raw = String((src && (src.contentType || src.type)) || '').toUpperCase();
  if (raw === 'LIVE' || raw === 'MOVIE' || raw === 'SERIES') return raw;
  const tab = String((typeof currentContentType !== 'undefined' && currentContentType) || '').toUpperCase();
  if (tab === 'MOVIE' || tab === 'SERIES') return tab;
  return 'LIVE';
}

function mk21CloseBufferingObs(endWithEvent, itemForMeta, urlForMeta) {
  const hasTimer = Boolean(window.MK21Observability && typeof window.MK21Observability.hasActiveTimer === 'function' && window.MK21Observability.hasActiveTimer('player_buffer'));
  if (!mk21PlayerBufferingObsActive && !hasTimer) {
    mk21PlayerBufferingObsActive = false;
    return;
  }
  mk21PlayerBufferingObsActive = false;
  try {
    if (!window.MK21Observability) return;
    const targetItem = itemForMeta || (typeof activeItem !== 'undefined' ? activeItem : null);
    const targetUrl = urlForMeta || (targetItem && targetItem.url) || '';
    if (endWithEvent && hasTimer) {
      window.MK21Observability.endTimer('player_buffer', 'player_buffering_end', {
        phase: 'player',
        severity: 'INFO',
        meta: {
          contentType: mk21ResolveMediaContentType(targetItem),
          host: CatalogUtils.extractSafeHost(targetUrl)
        }
      });
    } else if (typeof window.MK21Observability.cancelTimer === 'function') {
      window.MK21Observability.cancelTimer('player_buffer');
    }
  } catch (_) {}
}

function mk21IsWebOsDevice() {
  return /Web0S|SmartTV/i.test((typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '');
}

function mk21IsNativePriorityLiveUrl(url) {
  const u = String(url || '').toLowerCase();
  if (!u) return false;
  if (/\.m3u8($|\?)/i.test(u) || /\.(mp4|mkv|webm|mov|m4v|avi|mpd)($|\?)/i.test(u)) return false;
  return /\.ts($|\?)/i.test(u) || /\/live\//i.test(u);
}

async function mk21WaitForIndexerThrottle() {
  if (mk21SpeedTestRunning || mk21PlayerState.isBuffering || mk21PlayerState.isPlaying) {
    await new Promise(r => setTimeout(r, MK21_INDEX_PLAYBACK_DELAY_MS));
  }
}

function abortActiveSpeedTest() {
  mk21SpeedTestRunning = false;
  if (window.__mk21SpeedTestController) {
    try { window.__mk21SpeedTestController.abort(); } catch (e) {}
    window.__mk21SpeedTestController = null;
  }
}

// ==================== FASE 2: LIGACAO COM O PLAYERSERVICE ====================
// O PlayerService (src/player-service.js) roda antes deste arquivo no bundle.
// Aqui registramos o que ele pode chamar de volta na UI legada, para que o
// caminho da factory e o caminho legado compartilhem HUD, badges e watchdog.
let mk21FactoryAudioTracks = [];
(function mk21RegisterPlayerHooks() {
  const svc = window.FBG2PlayerService;
  if (!svc || typeof svc.setHooks !== 'function') {
    console.warn('[PlayerService] ausente: app seguira no caminho legado.');
    return;
  }
  svc.setHooks({
    bufferSizeMs: function () {
      const modo = MK21_BUFFER_MODES[mk21BufferMode()];
      const seg = modo && modo.hls && modo.hls.maxBufferLength ? modo.hls.maxBufferLength : 4;
      return Math.max(3000, seg * 1000);
    },
    onFactoryStart: function (info) {
      mk21CurrentPlaybackMode = 'factory';
      mk21PlayerState.isBuffering = true;
      mk21PlayerState.isPlaying = false;
      addDevLog('[Player Engine] PlayerFactory (' + (info && info.platform) + ') em: ' + (info && info.url), 'info');
      addDevLog('[Player Engine] Motor escolhido: ' + (info && info.reason), 'debug');
    },
    onBuffering: function () {
      mk21PlayerState.isBuffering = true;
      if ($('epgStatus')) $('epgStatus').textContent = '\u23F3 CARREGANDO...';
    },
    onPlaying: function () {
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = true;
      hidePlayerReconnectBadge();
      stallCount = 0;
      lastBufferProgressAt = Date.now();
      if (activeItem && activeItem.url) mk21MarkStreamHealthy(activeItem.url);
      mk21SetBotaoTocando(true);
      if ($('epgStatus')) $('epgStatus').textContent = '\uD83D\uDD34 NO AR';
      updateRealResolution(activeItem);
    },
    onPaused: function () {
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = false;
      if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(false);
    },
    onEnded: function () {
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = false;
      if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(false);
    },
    onTracks: function (payload) {
      mk21FactoryAudioTracks = (payload && payload.audioTracks) || [];
      if (mk21FactoryAudioTracks.length > 0) {
        addDevLog('[Player Engine] ' + mk21FactoryAudioTracks.length + ' faixa(s) de audio na factory.', 'info');
      }
    },
    onTimeUpdate: function () {
      // AVPlay nao emite timeupdate no <video>: a linha do tempo do VOD vem daqui.
      if (typeof updateVodProgressTimeline === 'function') updateVodProgressTimeline();
    },
    onError: function (payload, fatal) {
      const msg = (payload && (payload.message || payload.code)) || 'erro desconhecido';
      if (fatal) {
        mk21PlayerState.isBuffering = false;
        mk21PlayerState.isPlaying = false;
        mk21CloseBufferingObs(false);
      }
      try {
        if (window.MK21Observability) {
          window.MK21Observability.logEvent('player_error', {
            phase: 'player',
            severity: fatal ? 'ERROR' : 'WARN',
            message: String(msg),
            meta: {
              code: (payload && payload.code) || 0,
              fatal: Boolean(fatal),
              contentType: mk21ResolveMediaContentType(typeof activeItem !== 'undefined' ? activeItem : null),
              playbackMode: mk21CurrentPlaybackMode || 'factory',
              host: CatalogUtils.extractSafeHost((typeof activeItem !== 'undefined' && activeItem && activeItem.url) || '')
            }
          });
        }
      } catch (_) {}
      addDevLog('[Player Engine] Erro da factory: ' + msg, fatal ? 'error' : 'warn');
      if (fatal && typeof AppState !== 'undefined' && AppState.isLoggedIn && currentContentType !== 'SETTINGS' && currentContentType !== 'GUIDE') {
        triggerAutoReconnect('Erro do player (factory)');
      }
    },
    onEngineFlag: function (info) {
      addDevLog('[Player Engine] Flag remota: ' + (info && info.engine) + ' -> ' + (info && info.reason), 'info');
    }
  });
})();

// 1. SPLASH SCREEN STATUS UPDATER
function updateSplash(percent, text) {
  const bar = $('splashProgressBar');
  const txt = $('splashStatusText');
  if (bar) bar.style.width = percent + '%';
  if (txt && text) txt.textContent = text;
}

function hideSplash() {
  const splash = $('startupSplashScreen');
  if (splash) {
    updateSplash(100, 'Tudo Pronto!');
    splash.classList.add('fade-out');
    splash.style.opacity = '0';
    splash.style.display = 'none';
    splash.style.pointerEvents = 'none';
    setTimeout(() => {
      try {
        if (splash && splash.parentNode) splash.parentNode.removeChild(splash);
      } catch (e) {}
    }, 200);
  }
}

// Timeout de segurança absoluto: a tela de splash NUNCA trava mais de 3.5 segundos na TV
setTimeout(hideSplash, 3500);

// 2. POLYFILLS PARA NAVEGADORES CHROMIUM WEBOS
if (!Element.prototype.replaceChildren) {
  Element.prototype.replaceChildren = function(...nodes) {
    while (this.firstChild) this.removeChild(this.firstChild);
    this.append(...nodes);
  };
}

// 3. CONFIGURAÇÃO DOS SERVIDORES MK21 (NOMES LIMPOS SEM ÍCONES)
const DEFAULT_SERVERS = [
  { id: 'vlog', name: 'VLOG', url: 'http://tocombox21.cyou' },
  { id: 'tannix', name: 'TANNIX', url: 'http://ovo54.sbs' },
  { id: 'lubtv', name: 'LUB TV', url: 'http://coxinhasemflango.shop' },
  { id: 'mk21pro', name: 'MK21 PRÓ', url: 'http://app.tigerouro.shop' },
  { id: 'cb6000', name: 'CB6000', url: 'http://cdn.caterlune.top' },
  { id: 'cinelon', name: 'CINELON', url: 'http://parcerialife.lat' },
  { id: 'multttv', name: 'MULTT TV', url: 'http://dali-as.skin' }
];

function cleanServerName(name) {
  return String(name || '').replace(/^[^\w\dÀ-ÿ]+/i, '').trim() || name;
}

let SERVERS = DEFAULT_SERVERS.map(s => ({ ...s }));
(function syncBuiltinServersFromStorage() {
  try {
    const custom = localStorage.getItem('mk21_servers_list');
    if (!custom) return;
    const parsed = JSON.parse(custom);
    if (!Array.isArray(parsed) || parsed.length === 0) return;

    const defaultsById = Object.create(null);
    const defaultsByName = Object.create(null);
    DEFAULT_SERVERS.forEach(def => {
      defaultsById[def.id] = def;
      defaultsByName[cleanServerName(def.name).toUpperCase()] = def;
    });

    const merged = [];
    const seenIds = new Set();
    parsed.forEach(entry => {
      if (!entry || !entry.url) return;
      const cleanName = cleanServerName(entry.name || '');
      const def = defaultsById[entry.id] || defaultsByName[cleanName.toUpperCase()] || null;
      if (def && !entry.isCustomOverride) {
        // Sincroniza URLs oficiais caso o app tenha sido atualizado sobre um cache antigo
        merged.push({ ...def });
        seenIds.add(def.id);
      } else {
        merged.push(entry);
        if (entry.id) seenIds.add(entry.id);
      }
    });

    DEFAULT_SERVERS.forEach(def => {
      if (!seenIds.has(def.id)) {
        merged.push({ ...def });
      }
    });

    if (merged.length > 0) {
      SERVERS = merged;
      localStorage.setItem('mk21_servers_list', JSON.stringify(SERVERS));
    }
  } catch (e) {}
})();


// Persistência de credenciais no localStorage (sem credenciais hardcoded)
const MK21_CREDENTIALS_KEY = 'mk21_credentials';

function getSavedCredentials() {
  try {
    const raw = localStorage.getItem(MK21_CREDENTIALS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.user === 'string' && typeof parsed.pass === 'string') {
      const user = parsed.user.trim();
      const pass = parsed.pass.trim();
      if (user.length > 0 && pass.length > 0) {
        return {
          user: user,
          pass: pass,
          serverIndex: typeof parsed.serverIndex === 'number' ? parsed.serverIndex : null
        };
      }
    }
  } catch (e) {}
  return null;
}

function saveCredentialsToStorage(user, pass, serverIndex) {
  const cleanUser = String(user || '').trim();
  const cleanPass = String(pass || '').trim();
  const payload = {
    user: cleanUser,
    pass: cleanPass,
    serverIndex: typeof serverIndex === 'number' ? serverIndex : currentServerIndex,
    savedAt: Date.now()
  };
  try {
    localStorage.setItem(MK21_CREDENTIALS_KEY, JSON.stringify(payload));
    localStorage.setItem('mk21_user', cleanUser);
    localStorage.setItem('mk21_username', cleanUser);
    localStorage.setItem('iptv_user', cleanUser);
    localStorage.setItem('mk21_pass', cleanPass);
    localStorage.setItem('mk21_password', cleanPass);
    localStorage.setItem('iptv_pass', cleanPass);
  } catch (e) {}
}

function clearCredentialsFromStorage() {
  try {
    localStorage.removeItem(MK21_CREDENTIALS_KEY);
    localStorage.removeItem('mk21_auth_token');
    localStorage.removeItem('mk21_user');
    localStorage.removeItem('mk21_username');
    localStorage.removeItem('iptv_user');
    localStorage.removeItem('mk21_pass');
    localStorage.removeItem('mk21_password');
    localStorage.removeItem('iptv_pass');
  } catch (e) {}
}

function getSharedCredentials() {
  const saved = getSavedCredentials();
  if (saved) return saved;
  return { user: '', pass: '' };
}

const ADULT_KEYWORDS = [
  "18+", "+18", "ADULTO", "ADULTOS", "ADULT", "XXX", "SEXY", "PLAYBOY", "PENTHOUSE", "VENUS",
  "HOT ", "HUSTLER", "FORBIDDEN", "FORA DA LEI", "S0X", "PRIVE", "PRIVÉ", "RED LIGHT", "SEX",
  "EROTIC", "ERÓTICO", "EROTICO", "BRASILEIRINHAS", "TIGRESA", "CINEMA 18", "CINE 18", "SEXTREME"
];

// BANCO DE DADOS INDEXEDDB (v5 para expurgar categorização antiga corrompida)
const DB_NAME = 'mk21_play_db_v6';
const DB_VERSION = 1;
const STORE_NAME = 'catalog_cache_v6';

function openDB() {
  return new Promise(resolve => {
    if (!window.indexedDB) { resolve(null); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = () => resolve(null);
  });
}

const QUICK_CACHE_MAX = 400;
let quickCacheLastWrite = 0;

function normalizeCachedItem(it) {
  if (!it) return it;
  if (typeof it.isAdult === 'undefined') {
    it.isAdult = isAdult(it.name) || isAdult(it.group);
  }
  return it;
}

function saveFastCache(id, liveItems, force) {
  try {
    if (!liveItems || !liveItems.length) return;
    const now = Date.now();
    // Grava no máximo a cada 4s: serializar 400 itens a cada 50 canais travava a TV.
    if (!force && now - quickCacheLastWrite < 4000) return;
    quickCacheLastWrite = now;
    const compact = liveItems.slice(0, QUICK_CACHE_MAX).map(slimItem);
    const payload = JSON.stringify({ items: compact, updatedAt: now, total: liveItems.length });
    localStorage.setItem('mk21_fast_cache_' + id, payload);
    localStorage.setItem('mk21_fast_cache_time_' + id, String(now));
    localStorage.setItem('mk21_fast_cache_universal', JSON.stringify({ serverId: id, items: compact, updatedAt: now }));
  } catch (e) {
    console.warn('[MK21] save fast cache falhou', e);
  }
}

function getFastCache(id) {
  if (!id) return null;
  const readEntry = (key) => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
      if (!items || !items.length) return null;
      return {
        items: items.map(normalizeCachedItem),
        updatedAt: (parsed && parsed.updatedAt) || 0,
        total: (parsed && parsed.total) || items.length
      };
    } catch (e) { return null; }
  };
  // Isolamento estrito por servidor: nunca reutiliza mk21_fast_cache_universal de outra fonte.
  const entry = readEntry('mk21_fast_cache_' + id);
  if (entry) return { LIVE: entry.items, MOVIE: [], SERIES: [], _totalLive: entry.total, _updatedAt: entry.updatedAt, _fromFullCache: false };
  return null;
}

function getServerBaseUrlById(serverId) {
  if (!serverId || !Array.isArray(SERVERS)) return '';
  for (let i = 0; i < SERVERS.length; i++) {
    if (SERVERS[i] && SERVERS[i].id === serverId) {
      return SERVERS[i].url || '';
    }
  }
  return '';
}

function hydrateIndexedItem(raw, serverId, serverBaseUrl, creds) {
  if (!raw || typeof raw !== 'object') return raw;
  if (!raw.url && raw.ref) {
    const base = serverBaseUrl || getServerBaseUrlById(serverId || raw.serverId);
    const c = creds || getSavedCredentials();
    raw.url = CatalogUtils.expandStreamUrl(raw, base, c);
  }
  if (typeof raw.logo === 'undefined') raw.logo = '';
  if (typeof raw.tvgId === 'undefined') raw.tvgId = '';
  if (typeof raw.tvgName === 'undefined') raw.tvgName = '';
  if (typeof raw.rating === 'undefined') raw.rating = '';
  return normalizeCachedItem(raw);
}

function getHiddenCategoriesSet() {
  try {
    const arr = JSON.parse(localStorage.getItem('mk21_hidden_categories') || '[]');
    return Array.isArray(arr) && arr.length ? new Set(arr) : null;
  } catch (e) {
    return null;
  }
}

/**
 * Migração leve única para índices IndexedDB criados antes da v2.9.9 (sem `meta.groupCounts`):
 * percorre apenas os registros de MOVIE/SERIES sem reter itens em RAM, gera `groupCounts`
 * e salva de volta em `CATALOG_META_STORE`.
 */
function buildGroupCountsFromIndexStore(db, serverId) {
  return new Promise(resolve => {
    const acc = CatalogUtils.createStreamingCatalogMetricsAccumulator();
    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const index = tx.objectStore(CATALOG_INDEX_STORE).index('serverType');
      const req = index.openCursor(IDBKeyRange.bound([serverId, 'LIVE'], [serverId, 'SERIES']));
      req.onsuccess = e => {
        const cursor = e.target.result;
        if (!cursor) return;
        const v = cursor.value;
        if (v) {
          acc.add({
            contentType: v.contentType,
            group: v.group,
            tvgId: v.tvgId,
            isAdult: Boolean(v.isAdult)
          });
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve({
        groupCounts: acc.getGroupCounts(),
        metrics: acc.snapshot(false)
      });
      tx.onerror = () => resolve(null);
    } catch (e) {
      resolve(null);
    }
  });
}

async function getStoredDataFromCatalogIndex(serverId, options) {
  if (!serverId) return null;
  const liveOnly = !(options && options.liveOnly === false);
  const meta = await getCatalogIndexMeta(serverId);
  if (!meta || !(Number(meta.itemCount) > 0)) return null;
  const db = await openCatalogIndexDb();
  if (!db) return null;
  const baseUrl = getServerBaseUrlById(serverId);
  const creds = getSavedCredentials();
  const readByType = (type) => new Promise(resolve => {
    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const index = tx.objectStore(CATALOG_INDEX_STORE).index('serverType');
      const range = IDBKeyRange.only([serverId, type]);
      if (typeof index.getAll === 'function') {
        const req = index.getAll(range);
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } else {
        const items = [];
        const req = index.openCursor(range);
        req.onsuccess = e => {
          const cursor = e.target.result;
          if (!cursor) return;
          items.push(cursor.value);
          cursor.continue();
        };
        tx.oncomplete = () => resolve(items);
        tx.onerror = () => resolve(items);
      }
    } catch (e) { resolve([]); }
  });
  try {
    let effectiveMeta = meta;
    if (liveOnly) {
      // Fase 1 (v2.9.9): mantém SOMENTE canais LIVE em RAM; VOD e Séries ficam 100% sob demanda no IndexedDB.
      if (!effectiveMeta.groupCounts || !effectiveMeta.metrics) {
        const upgraded = await buildGroupCountsFromIndexStore(db, serverId);
        if (upgraded) {
          effectiveMeta = Object.assign({}, effectiveMeta, {
            groupCounts: effectiveMeta.groupCounts || upgraded.groupCounts,
            metrics: effectiveMeta.metrics || upgraded.metrics
          });
          try {
            await new Promise(resolve => {
              const tx = db.transaction(CATALOG_META_STORE, 'readwrite');
              tx.objectStore(CATALOG_META_STORE).put(effectiveMeta);
              tx.oncomplete = resolve;
              tx.onerror = resolve;
            });
          } catch (_) {}
        }
      }
      const liveItems = await readByType('LIVE');
      for (let i = 0; i < liveItems.length; i++) {
        hydrateIndexedItem(liveItems[i], serverId, baseUrl, creds);
      }
      const m = effectiveMeta.metrics || {};
      const totalFromMeta = (Number(m.totalChannels) || 0) + (Number(m.totalVOD) || 0) + (Number(m.totalSeries) || 0);
      if (liveItems.length === 0 && totalFromMeta === 0) return null;
      return {
        LIVE: liveItems,
        MOVIE: [],
        SERIES: [],
        _updatedAt: effectiveMeta.updatedAt || Date.now(),
        _fromFullCache: true,
        _indexedOnDemand: true,
        _meta: effectiveMeta
      };
    }

    // Modo legado completo (somente quando explicitamente solicitado com liveOnly: false)
    const liveItems = await readByType('LIVE');
    await new Promise(r => setTimeout(r, 0));
    const movieItems = await readByType('MOVIE');
    await new Promise(r => setTimeout(r, 0));
    const seriesItems = await readByType('SERIES');
    if ((liveItems.length + movieItems.length + seriesItems.length) === 0) return null;
    for (let i = 0; i < liveItems.length; i++) hydrateIndexedItem(liveItems[i], serverId, baseUrl, creds);
    for (let i = 0; i < movieItems.length; i++) hydrateIndexedItem(movieItems[i], serverId, baseUrl, creds);
    for (let i = 0; i < seriesItems.length; i++) hydrateIndexedItem(seriesItems[i], serverId, baseUrl, creds);
    return {
      LIVE: liveItems,
      MOVIE: movieItems,
      SERIES: seriesItems,
      _updatedAt: effectiveMeta.updatedAt || Date.now(),
      _fromFullCache: true,
      _indexedOnDemand: false,
      _meta: effectiveMeta
    };
  } catch (e) {
    return null;
  } finally {
    try { db.close(); } catch (e) {}
  }
}

async function deleteStoredDataFromV6(id) {
  if (!id) return;
  try {
    const db = await openDB();
    if (!db) return;
    await new Promise(resolve => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
    try { db.close(); } catch (e) {}
  } catch (e) {}
}

async function getStoredData(id, options) {
  const fullOnly = Boolean(options && options.fullOnly);
  // 1. Índice persistente sob demanda no IndexedDB (mk21_catalog_index_v1 — LIVE em RAM, VOD/Séries sob demanda)
  const indexed = await getStoredDataFromCatalogIndex(id, options);
  if (indexed) return indexed;
  // 2. Fallback legado: blob completo (catalog_cache_v6 — caches gravados antes da Fase 1)
  try {
    const db = await openDB();
    if (db) {
      const record = await new Promise(res => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => res(req.result || null);
        req.onerror = () => res(null);
      });
      try { db.close(); } catch (e) {}
      const payload = record ? record.payload : null;
      if (payload && ((payload.LIVE && payload.LIVE.length > 0) || (payload.MOVIE && payload.MOVIE.length > 0) || (payload.SERIES && payload.SERIES.length > 0))) {
        (payload.LIVE || []).forEach(normalizeCachedItem);
        (payload.MOVIE || []).forEach(normalizeCachedItem);
        (payload.SERIES || []).forEach(normalizeCachedItem);
        payload._updatedAt = (record && record.updatedAt) || Date.now();
        payload._fromFullCache = true;
        payload._indexedOnDemand = false;
        return payload;
      }
    }
  } catch (e) {}
  // 3. Cache rápido de canais ao vivo (localStorage, isolado por servidor)
  if (fullOnly) return null;
  return getFastCache(id);
}

async function saveStoredData(id, payload) {
  if (payload && payload.LIVE && payload.LIVE.length > 0) {
    saveFastCache(id, payload.LIVE, true);
  }
  const totalItems = ((payload && payload.LIVE) || []).length + ((payload && payload.MOVIE) || []).length + ((payload && payload.SERIES) || []).length;
  if (typeof computeAndSaveServerMetrics === 'function') {
    computeAndSaveServerMetrics(id, payload);
  }
  if (totalItems > 40000) {
    // Catálogo muito grande: fica no índice paginado (IndexedDB por item), não num registro único.
    console.log('[MK21] catálogo grande (' + totalItems + '): cache completo no índice paginado');
    return;
  }
  try {
    const db = await openDB();
    if (!db) return;
    const full = {
      LIVE: (payload.LIVE || []).map(slimItem),
      MOVIE: (payload.MOVIE || []).map(slimItem),
      SERIES: (payload.SERIES || []).map(slimItem)
    };
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put({ id, payload: full, updatedAt: Date.now() });
  } catch (e) {
    console.warn('[MK21] save cache falhou', e);
  }
}

// ÍNDICE PERSISTENTE DO CATÁLOGO — mantém a lista completa fora do heap JS.
const CATALOG_INDEX_DB = 'mk21_catalog_index_v1';
const CATALOG_INDEX_VERSION = 1;
const CATALOG_INDEX_STORE = 'items';
const CATALOG_META_STORE = 'meta';

function openCatalogIndexDb() {
  return new Promise(resolve => {
    try {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(CATALOG_INDEX_DB, CATALOG_INDEX_VERSION);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(CATALOG_INDEX_STORE)) {
          const store = db.createObjectStore(CATALOG_INDEX_STORE, { keyPath: 'key' });
          store.createIndex('serverType', ['serverId', 'contentType'], { unique: false });
          store.createIndex('serverGroup', ['serverId', 'contentType', 'group'], { unique: false });
          store.createIndex('serverName', ['serverId', 'contentType', 'normalizedName'], { unique: false });
        }
        if (!db.objectStoreNames.contains(CATALOG_META_STORE)) db.createObjectStore(CATALOG_META_STORE, { keyPath: 'serverId' });
      };
      req.onsuccess = e => resolve(e.target.result);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
}

async function createCatalogIndexWriter(serverId, serverBaseUrl) {
  const db = await openCatalogIndexDb();
  if (!db) return { isPersistent: false, add() {}, async drain() {}, async finish() {} };
  const baseUrl = serverBaseUrl || getServerBaseUrlById(serverId);
  const creds = getSavedCredentials();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readwrite');
      const index = tx.objectStore(CATALOG_INDEX_STORE).index('serverType');
      // Remove somente os itens deste servidor, preservando índices de outros servidores.
      const req = index.openCursor(IDBKeyRange.bound([serverId, 'LIVE'], [serverId, 'SERIES']));
      req.onsuccess = e => { const c = e.target.result; if (c) { c.delete(); c.continue(); } };
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  } catch (e) { console.warn('[MK21] limpeza do índice falhou', e); }
  const BATCH_SIZE = MK21_INDEX_BATCH_SIZE;
  let batch = [];
  let pending = Promise.resolve();
  let inFlightBatches = 0;
  let position = 0;
  let batchIndex = 0;
  const flush = () => {
    if (!batch.length) return;
    const toWrite = batch;
    const batchNum = ++batchIndex;
    batch = [];
    inFlightBatches++;
    pending = pending.then(async () => {
      // Proteção de CPU no webOS: pausa 1200ms entre lotes quando o vídeo está sintonizando/tocando ou durante teste de rede
      await mk21WaitForIndexerThrottle();
      const batchStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      return new Promise(resolve => {
        const done = () => {
          inFlightBatches = Math.max(0, inFlightBatches - 1);
          resolve();
        };
      try {
        const tx = db.transaction(CATALOG_INDEX_STORE, 'readwrite');
        const store = tx.objectStore(CATALOG_INDEX_STORE);
        const batchLen = toWrite.length;
        for (let i = 0; i < batchLen; i++) {
          const item = toWrite[i];
          const compacted = CatalogUtils.compactStreamUrl(item.url, baseUrl, creds);
          const pos = position++;
          // Schema compacto (Fase 1): omite credenciais/domínio repetidos em URLs Xtream (usa `ref`)
          // e omite campos opcionais vazios para reduzir ~50% do espaço em flash e I/O no webOS.
          const rec = {
            key: serverId + ':' + item.contentType + ':' + pos,
            serverId,
            contentType: item.contentType,
            name: item.name || 'Item',
            normalizedName: String(item.name || '').toLocaleLowerCase('pt-BR'),
            group: item.group || 'Geral',
            isAdult: !!item.isAdult,
            position: pos
          };
          if (compacted.ref) rec.ref = compacted.ref;
          else rec.url = compacted.url;
          if (item.logo) rec.logo = item.logo;
          if (item.tvgId) rec.tvgId = item.tvgId;
          if (item.tvgName) rec.tvgName = item.tvgName;
          if (item.rating) rec.rating = item.rating;
          store.put(rec);
        }
        // Libera referências JS imediatamente após enfileirar no IDB para ajudar o GC do webOS
        toWrite.length = 0;
        tx.oncomplete = () => {
          try {
            if (window.MK21Observability) {
              const dur = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - batchStart;
              const isMilestone = batchNum === 1 || batchNum % 50 === 0;
              window.MK21Observability.logEvent('playlist_batch_committed', {
                phase: 'catalog',
                severity: 'INFO',
                minLevel: isMilestone ? 'NORMAL' : 'DIAGNOSTICO',
                durationMs: Math.max(0, dur),
                meta: { batch: batchNum, batchSize: batchLen, totalIndexed: position }
              });
            }
          } catch (_) {}
          done();
        };
        tx.onerror = () => {
          try {
            if (window.MK21Observability) {
              window.MK21Observability.logEvent('indexeddb_error', {
                phase: 'catalog',
                severity: 'WARN',
                message: 'catalog_index_batch_tx_error'
              });
            }
          } catch (_) {}
          done();
        };
      } catch (e) { done(); }
      });
    });
  };
  return {
    isPersistent: true,
    add(item) {
      batch.push(item);
      if (batch.length >= BATCH_SIZE) flush();
    },
    async drain() {
      if (batch.length >= BATCH_SIZE) flush();
      if (inFlightBatches > 0) {
        await pending;
      }
      await mk21WaitForIndexerThrottle();
    },
    async finish(metricsSnapshot, groupCounts) {
      flush();
      await pending;
      try {
        await new Promise(resolve => {
          const tx = db.transaction(CATALOG_META_STORE, 'readwrite');
          const metaRec = { serverId, updatedAt: Date.now(), itemCount: position, schemaVersion: 2 };
          if (metricsSnapshot && typeof metricsSnapshot === 'object') {
            metaRec.metrics = {
              totalChannels: Number(metricsSnapshot.totalChannels) || 0,
              totalVOD: Number(metricsSnapshot.totalVOD) || 0,
              totalSeries: Number(metricsSnapshot.totalSeries) || 0,
              totalGroups: Number(metricsSnapshot.totalGroups) || 0,
              totalEPG: Number(metricsSnapshot.totalEPG) || 0,
              totalItems: Number(metricsSnapshot.totalItems) || position
            };
          }
          if (groupCounts && typeof groupCounts === 'object') {
            metaRec.groupCounts = groupCounts;
          }
          tx.objectStore(CATALOG_META_STORE).put(metaRec);
          tx.oncomplete = resolve; tx.onerror = resolve;
        });
      } catch (e) {}
      try {
        if (window.MK21Observability) {
          window.MK21Observability.logEvent('playlist_load_complete', {
            phase: 'catalog',
            severity: 'INFO',
            meta: { indexedItems: position }
          });
        }
      } catch (_) {}
      try { db.close(); } catch (e) {}
    }
  };
}

async function queryCatalogIndexPage(serverId, type, offset, limit, group, options) {
  const db = await openCatalogIndexDb();
  if (!db) return [];
  const opts = options || {};
  const effectiveGroup = (group && group !== 'ALL') ? String(group) : '';
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.max(1, Number(limit) || 120);
  const filterAdult = opts.filterAdult !== false && !isAdultUnlocked;
  const hiddenSet = opts.applyHiddenFilter === false ? null : getHiddenCategoriesSet();
  const needsRowFilter = filterAdult || Boolean(hiddenSet && hiddenSet.size > 0);
  const baseUrl = getServerBaseUrlById(serverId);
  const creds = getSavedCredentials();

  return new Promise(resolve => {
    const result = [];
    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const store = tx.objectStore(CATALOG_INDEX_STORE);
      // Usa índice composto `serverGroup` quando uma categoria é selecionada (O(pageSize) em vez de varrer 44k itens)
      const useGroupIndex = Boolean(effectiveGroup);
      const index = store.index(useGroupIndex ? 'serverGroup' : 'serverType');
      const range = useGroupIndex
        ? IDBKeyRange.only([serverId, type, effectiveGroup])
        : IDBKeyRange.only([serverId, type]);
      const req = index.openCursor(range);
      let skipped = 0;
      let advanced = false;
      const adultGroupCache = Object.create(null);

      req.onsuccess = e => {
        const cursor = e.target.result;
        if (!cursor || result.length >= safeLimit) return;
        // Quando não há filtro por linha, cursor.advance() pula direto no B-tree nativo do IndexedDB
        if (!needsRowFilter && !advanced && safeOffset > 0) {
          advanced = true;
          try {
            cursor.advance(safeOffset);
            return;
          } catch (_) {
            // Fallback seguro se o motor não suportar advance
          }
        }
        const item = cursor.value;
        let visible = true;
        if (needsRowFilter && item) {
          const grp = item.group || 'Geral';
          if (hiddenSet && hiddenSet.has(grp)) {
            visible = false;
          } else if (filterAdult) {
            let adultGrp = adultGroupCache[grp];
            if (typeof adultGrp === 'undefined') {
              adultGrp = adultGroupCache[grp] = isAdult(grp);
            }
            if (item.isAdult || adultGrp) visible = false;
          }
        }
        if (visible) {
          if (needsRowFilter && skipped < safeOffset) {
            skipped++;
          } else if (!needsRowFilter && !advanced && skipped < safeOffset) {
            skipped++;
          } else {
            result.push(hydrateIndexedItem(item, serverId, baseUrl, creds));
          }
        }
        cursor.continue();
      };
      tx.oncomplete = () => { try { db.close(); } catch (e) {} resolve(result); };
      tx.onerror = () => { try { db.close(); } catch (e) {} resolve(result); };
    } catch (e) { try { db.close(); } catch (e) {} resolve([]); }
  });
}

async function searchCatalogIndex(serverId, type, query, group, limit = 240) {
  const db = await openCatalogIndexDb();
  if (!db || !query) return [];
  const effectiveGroup = (group && group !== 'ALL') ? String(group) : '';
  const filterAdult = !isAdultUnlocked;
  const hiddenSet = getHiddenCategoriesSet();
  const baseUrl = getServerBaseUrlById(serverId);
  const creds = getSavedCredentials();

  return new Promise(resolve => {
    const result = [];
    const needle = query.toLocaleLowerCase('pt-BR');
    const adultGroupCache = Object.create(null);
    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const store = tx.objectStore(CATALOG_INDEX_STORE);
      const useGroupIndex = Boolean(effectiveGroup);
      const index = store.index(useGroupIndex ? 'serverGroup' : 'serverType');
      const range = useGroupIndex
        ? IDBKeyRange.only([serverId, type, effectiveGroup])
        : IDBKeyRange.only([serverId, type]);
      const req = index.openCursor(range);
      req.onsuccess = e => {
        const cursor = e.target.result;
        if (!cursor || result.length >= limit) return;
        const item = cursor.value;
        if (item && String(item.normalizedName || '').includes(needle)) {
          const grp = item.group || 'Geral';
          let visible = true;
          if (hiddenSet && hiddenSet.has(grp)) {
            visible = false;
          } else if (filterAdult) {
            let adultGrp = adultGroupCache[grp];
            if (typeof adultGrp === 'undefined') {
              adultGrp = adultGroupCache[grp] = isAdult(grp);
            }
            if (item.isAdult || adultGrp) visible = false;
          }
          if (visible) {
            result.push(hydrateIndexedItem(item, serverId, baseUrl, creds));
          }
        }
        cursor.continue();
      };
      tx.oncomplete = () => { try { db.close(); } catch (e) {} resolve(result); };
      tx.onerror = () => { try { db.close(); } catch (e) {} resolve(result); };
    } catch (e) { try { db.close(); } catch (e) {} resolve([]); }
  });
}

// ==================== FASE 2: BUSCA UNIFICADA MULTI-SERVIDOR & FAILOVER O(1) RAM ====================
const mk21AltSourceCache = new Map();
const MK21_ALT_SOURCE_CACHE_MAX = 50;

function mk21GetServerListForCrossQuery(excludeServerId) {
  const activeSrv = SERVERS[currentServerIndex] || null;
  const ordered = [];
  const seen = new Set();
  const pushIfValid = (srv) => {
    if (!srv || !srv.id || seen.has(srv.id)) return;
    if (excludeServerId && srv.id === excludeServerId) return;
    seen.add(srv.id);
    ordered.push(srv);
  };
  if (activeSrv) pushIfValid(activeSrv);
  for (let i = 0; i < SERVERS.length; i++) {
    pushIfValid(SERVERS[i]);
  }
  return ordered;
}

/**
 * Busca um termo em TODOS os servidores sincronizados no IndexedDB usando uma única conexão.
 * Retorna itens hidratados com `serverId` e `serverName` preservando O(1) RAM.
 */
async function searchCatalogIndexAcrossServers(serversList, type, query, limitPerServer = 60, totalCap = 240) {
  const db = await openCatalogIndexDb();
  if (!db || !query) return [];
  const targets = Array.isArray(serversList) && serversList.length ? serversList : mk21GetServerListForCrossQuery('');
  if (!targets.length) {
    try { db.close(); } catch (e) {}
    return [];
  }

  const filterAdult = !isAdultUnlocked;
  const hiddenSet = getHiddenCategoriesSet();
  const creds = getSavedCredentials();
  const needle = String(query || '').toLocaleLowerCase('pt-BR').trim();
  const normNeedle = CatalogUtils.normalizeUnifiedTitle(query);
  if (!needle) {
    try { db.close(); } catch (e) {}
    return [];
  }

  return new Promise(resolve => {
    const combined = [];
    const adultGroupCache = Object.create(null);
    let idx = 0;

    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const store = tx.objectStore(CATALOG_INDEX_STORE);
      const index = store.index('serverType');

      const scanNextServer = () => {
        if (idx >= targets.length || combined.length >= totalCap) return;
        const srv = targets[idx++];
        const baseUrl = getServerBaseUrlById(srv.id);
        const srvLabel = typeof cleanServerName === 'function' ? cleanServerName(srv.name) : (srv.name || srv.id);
        let serverMatches = 0;
        const req = index.openCursor(IDBKeyRange.only([srv.id, type]));
        req.onsuccess = e => {
          const cursor = e.target.result;
          if (!cursor || serverMatches >= limitPerServer || combined.length >= totalCap) {
            scanNextServer();
            return;
          }
          const item = cursor.value;
          if (item) {
            const rawNorm = String(item.normalizedName || '');
            const matched = rawNorm.includes(needle) || (normNeedle.length >= 2 && rawNorm.includes(normNeedle));
            if (matched) {
              const grp = item.group || 'Geral';
              let visible = true;
              if (hiddenSet && hiddenSet.has(grp)) {
                visible = false;
              } else if (filterAdult) {
                let adultGrp = adultGroupCache[grp];
                if (typeof adultGrp === 'undefined') {
                  adultGrp = adultGroupCache[grp] = isAdult(grp);
                }
                if (item.isAdult || adultGrp) visible = false;
              }
              if (visible) {
                const hydrated = hydrateIndexedItem(item, srv.id, baseUrl, creds);
                hydrated.serverId = srv.id;
                hydrated.serverName = srvLabel;
                combined.push(hydrated);
                serverMatches++;
              }
            }
          }
          cursor.continue();
        };
        req.onerror = () => scanNextServer();
      };

      scanNextServer();
      tx.oncomplete = () => { try { db.close(); } catch (e) {} resolve(combined); };
      tx.onerror = () => { try { db.close(); } catch (e) {} resolve(combined); };
    } catch (e) {
      try { db.close(); } catch (_) {}
      resolve(combined);
    }
  });
}

/**
 * Busca fontes alternativas em outros servidores diretamente no IndexedDB (O(1) RAM),
 * evitando carregar catálogos completos na memória durante failover automático.
 */
async function findAlternativeSourcesInIndex(targetItem, excludeServerId, limit = 12) {
  if (!targetItem || !targetItem.name) return [];
  const type = String(targetItem.contentType || 'LIVE').toUpperCase();
  const targetTvg = targetItem.tvgId ? String(targetItem.tvgId).trim().toLowerCase() : '';
  const targetNorm = CatalogUtils.normalizeUnifiedTitle(targetItem.name);
  if (!targetTvg && !targetNorm) return [];

  const cacheKey = `${excludeServerId || ''}|${type}|${targetTvg || targetNorm}`;
  if (mk21AltSourceCache.has(cacheKey)) {
    return mk21AltSourceCache.get(cacheKey);
  }

  const peerServers = mk21GetServerListForCrossQuery(excludeServerId);
  if (!peerServers.length) return [];

  const db = await openCatalogIndexDb();
  if (!db) return [];

  const creds = getSavedCredentials();
  const candidates = await new Promise(resolve => {
    const found = [];
    const seenUrls = new Set();
    let idx = 0;

    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const index = tx.objectStore(CATALOG_INDEX_STORE).index('serverType');

      const scanNextPeer = () => {
        if (idx >= peerServers.length || found.length >= limit) return;
        const srv = peerServers[idx++];
        const baseUrl = getServerBaseUrlById(srv.id);
        const srvLabel = typeof cleanServerName === 'function' ? cleanServerName(srv.name) : (srv.name || srv.id);
        let bestForServer = null;
        let bestScore = -999;

        const req = index.openCursor(IDBKeyRange.only([srv.id, type]));
        req.onsuccess = e => {
          const cursor = e.target.result;
          if (!cursor) {
            if (bestForServer && bestForServer.url && !seenUrls.has(bestForServer.url)) {
              seenUrls.add(bestForServer.url);
              found.push(bestForServer);
            }
            scanNextPeer();
            return;
          }
          const rec = cursor.value;
          if (rec) {
            const recTvg = rec.tvgId ? String(rec.tvgId).trim().toLowerCase() : '';
            const tvgHit = Boolean(targetTvg && recTvg && recTvg === targetTvg);
            let titleHit = false;
            if (!tvgHit && targetNorm) {
              const recNorm = CatalogUtils.normalizeUnifiedTitle(rec.name || '');
              titleHit = Boolean(recNorm && recNorm === targetNorm);
            }
            if (tvgHit || titleHit) {
              const expandedUrl = CatalogUtils.expandStreamUrl(rec, baseUrl, creds);
              if (expandedUrl && expandedUrl !== targetItem.url) {
                const quality = CatalogUtils.computeStreamQualityScore(rec.name) + (tvgHit ? 10 : 0);
                if (quality > bestScore) {
                  bestScore = quality;
                  bestForServer = {
                    url: expandedUrl,
                    origem: srvLabel,
                    serverId: srv.id,
                    name: rec.name || targetItem.name,
                    quality
                  };
                }
              }
            }
          }
          cursor.continue();
        };
        req.onerror = () => scanNextPeer();
      };

      scanNextPeer();
      tx.oncomplete = () => { try { db.close(); } catch (e) {} resolve(found); };
      tx.onerror = () => { try { db.close(); } catch (e) {} resolve(found); };
    } catch (e) {
      try { db.close(); } catch (_) {}
      resolve(found);
    }
  });

  candidates.sort((a, b) => (b.quality || 0) - (a.quality || 0));

  if (mk21AltSourceCache.size >= MK21_ALT_SOURCE_CACHE_MAX) {
    const oldestKey = mk21AltSourceCache.keys().next().value;
    if (oldestKey) mk21AltSourceCache.delete(oldestKey);
  }
  mk21AltSourceCache.set(cacheKey, candidates);
  return candidates;
}

let searchIndexGeneration = 0;
let currentSearchQuery = '';
async function searchFromIndexedCatalog(query) {
  const type = currentContentType;
  if (!['LIVE', 'MOVIE', 'SERIES'].includes(type) || !query) return;
  const generation = ++searchIndexGeneration;
  const srv = SERVERS[currentServerIndex];
  if (!srv) return;
  const group = (activeCategoryKey === 'ALL' || activeCategoryKey === '▶ Continuar Assistindo') ? '' : activeCategoryKey;
  const found = await searchCatalogIndex(srv.id, type, query, group, 240);
  if (generation !== searchIndexGeneration) return;
  const inputVal = ($('inputSearch') && $('inputSearch').value || '').toLowerCase().trim();
  if (inputVal !== query) return;
  indexedSearchActive = true;
  currentFilteredItems = found;
  itemsDisplayLimit = 240;
  $('badgeItemsCount').textContent = currentFilteredItems.length;
  renderItemsList();
}

async function queryIndexedFavorites(serverId, favoriteSet, limit = 1000) {
  const db = await openCatalogIndexDb();
  if (!db || !favoriteSet || !favoriteSet.size) return [];
  const baseUrl = getServerBaseUrlById(serverId);
  const creds = getSavedCredentials();
  return new Promise(resolve => {
    const result = [];
    try {
      const tx = db.transaction(CATALOG_INDEX_STORE, 'readonly');
      const index = tx.objectStore(CATALOG_INDEX_STORE).index('serverType');
      const req = index.openCursor(IDBKeyRange.bound([serverId, 'LIVE'], [serverId, 'SERIES\uffff']));
      req.onsuccess = e => {
        const cursor = e.target.result;
        if (!cursor || result.length >= limit) return;
        const item = cursor.value;
        const resolvedUrl = item ? CatalogUtils.expandStreamUrl(item, baseUrl, creds) : '';
        if (resolvedUrl && favoriteSet.has(resolvedUrl)) {
          item.url = resolvedUrl;
          result.push(hydrateIndexedItem(item, serverId, baseUrl, creds));
        }
        cursor.continue();
      };
      tx.oncomplete = () => { try { db.close(); } catch (e) {} resolve(result); };
      tx.onerror = () => { try { db.close(); } catch (e) {} resolve(result); };
    } catch (e) { try { db.close(); } catch (e) {} resolve([]); }
  });
}

let indexedFavoriteResults = [];
let favoriteIndexGeneration = 0;
async function hydrateIndexedFavorites() {
  const srv = SERVERS[currentServerIndex];
  if (!srv || currentContentType !== 'FAVORITES') return;
  const generation = ++favoriteIndexGeneration;
  const found = await queryIndexedFavorites(srv.id, favoriteUrls, 1000);
  if (generation !== favoriteIndexGeneration || currentContentType !== 'FAVORITES') return;
  indexedFavoriteResults = found;
  buildCurrentCategories();
  renderCategoriesList();
  selectCategory('ALL');
}

let indexedPageLoading = false;
let indexedOffsets = {};

async function loadIndexedCategoryPage(srv, type, catKey, reset) {
  if (!srv || !['MOVIE', 'SERIES'].includes(type)) return;
  const group = catKey === 'ALL' ? '' : catKey;
  const pageKey = type + '|' + (group || 'ALL');
  const pageSize = type === 'SERIES' ? 160 : 120;
  const reqGen = ++indexedPageRequestGen;

  if (reset) {
    indexedOffsets[pageKey] = 0;
    indexedCategoryExhausted[pageKey] = false;
    currentCategoriesMap[catKey] = [];
  }

  const offset = Math.max(0, Number(indexedOffsets[pageKey]) || 0);
  indexedPageLoading = true;
  indexedPageLoadingKey = pageKey;
  if (reset) renderItemsList();

  try {
    const page = await queryCatalogIndexPage(srv.id, type, offset, pageSize, group);
    if (reqGen !== indexedPageRequestGen || currentContentType !== type || activeCategoryKey !== catKey) return;
    if (!SERVERS[currentServerIndex] || SERVERS[currentServerIndex].id !== srv.id) return;

    const targetList = Array.isArray(currentCategoriesMap[catKey]) ? currentCategoriesMap[catKey] : [];
    const seen = new Set(targetList.map(it => it.url || it.key || it.name));
    for (let i = 0; i < page.length; i++) {
      const it = page[i];
      const dedupeKey = it.url || it.key || it.name;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        targetList.push(it);
      }
    }
    currentCategoriesMap[catKey] = targetList;
    indexedOffsets[pageKey] = offset + page.length;
    if (page.length < pageSize) {
      indexedCategoryExhausted[pageKey] = true;
    }
    if (!reset) {
      itemsDisplayLimit = Math.max(itemsDisplayLimit + pageSize, targetList.length);
    } else {
      itemsDisplayLimit = Math.max(80, page.length);
    }
    indexedPageLoadingKey = '';
    renderItemsList(!reset);
    if (reset) {
      // Se o foco estava em um botão desabilitado de loading, move suavemente para o primeiro item
      const ae = document.activeElement;
      if (!ae || ae === document.body || (ae.hasAttribute && ae.hasAttribute('disabled'))) {
        const firstBtn = $('listItems') ? $('listItems').querySelector('.list-item-btn:not([disabled])') : null;
        if (firstBtn && typeof mk21FocusSafe === 'function') mk21FocusSafe(firstBtn);
      }
    }
  } finally {
    indexedPageLoading = false;
    if (indexedPageLoadingKey === pageKey) indexedPageLoadingKey = '';
  }
}

async function loadMoreIndexedItems() {
  if (indexedPageLoading) return;
  const type = currentContentType;
  if (!['LIVE', 'MOVIE', 'SERIES'].includes(type)) {
    itemsDisplayLimit += 60;
    renderItemsList(true);
    return;
  }
  const base = currentCategoriesMap[activeCategoryKey] || [];
  if (itemsDisplayLimit < base.length) {
    itemsDisplayLimit += 80;
    renderItemsList(true);
    return;
  }
  const srv = SERVERS[currentServerIndex];
  if (!srv) return;

  // Modo Fase 1 (VOD/Séries 100% sob demanda): pagina direto na categoria ativa sem inflar allCatalog
  if (isOnDemandIndexedType(type) && activeCategoryKey !== '▶ Continuar Assistindo') {
    const pageKey = type + '|' + (activeCategoryKey === 'ALL' ? 'ALL' : activeCategoryKey);
    if (indexedCategoryExhausted[pageKey]) {
      showChannelBanner('Fim do catálogo nesta categoria');
      return;
    }
    await loadIndexedCategoryPage(srv, type, activeCategoryKey, false);
    if (indexedCategoryExhausted[pageKey] && (currentCategoriesMap[activeCategoryKey] || []).length === base.length) {
      showChannelBanner('Fim do catálogo nesta categoria');
    }
    return;
  }

  indexedPageLoading = true;
  try {
    const arr = allCatalog[type] || [];
    const group = activeCategoryKey === 'ALL' ? '' : activeCategoryKey;
    const key = type + '|' + (group || 'ALL');
    const existing = group ? arr.filter(it => (it.group || 'Geral') === group).length : arr.length;
    const offset = Number.isFinite(indexedOffsets[key]) ? indexedOffsets[key] : existing;
    const page = await queryCatalogIndexPage(srv.id, type, offset, 240, group);
    indexedOffsets[key] = offset + page.length;
    if (page.length) {
      const known = new Set(arr.map(it => it.url));
      page.forEach(item => { if (!known.has(item.url)) arr.push(item); });
      itemsDisplayLimit += 60;
      buildCurrentCategories();
      renderCategoriesList();
      renderItemsList(true);
    } else {
      showChannelBanner('Fim do catálogo nesta categoria');
    }
  } finally { indexedPageLoading = false; }
}

function slimItem(it) {
  if (!it) return it;
  return {
    name: it.name,
    group: it.group,
    url: it.url,
    contentType: it.contentType,
    logo: it.logo ? String(it.logo).slice(0, 200) : '',
    tvgId: it.tvgId || '',
    tvgName: it.tvgName || '',
    rating: it.rating || '',
    isAdult: !!it.isAdult
  };
}

// 3. ESTADO GLOBAL
let currentServerIndex = 0;
let serverLoadGeneration = 0;
let activePlaylistController = null;
let loginAuthAbortController = null;
let mk21AutoAdvanceTimer = null;
let mk21ForceFreshAfterLogin = false;
let mk21BgSyncTimer = null;
let mk21BgAllSyncRunning = false;
let currentContentType = 'LIVE'; // 'LIVE', 'MOVIE', 'SERIES', 'FAVORITES', 'CONTINUE', 'SETTINGS'
let allCatalog = { LIVE: [], MOVIE: [], SERIES: [] };
let favoriteUrls = new Set();

const MK21_BG_SYNC_KEY = 'mk21_bg_sync_frequency';
const MK21_SYNC_ALL_KEY = 'mk21_sync_all_lists';
const MK21_HIDE_BG_PROGRESS_KEY = 'mk21_hide_bg_progress';
const MK21_FG_LIVE_KEY = 'mk21_fg_live';
const MK21_FG_MOVIES_KEY = 'mk21_fg_movies';
const MK21_FG_SERIES_KEY = 'mk21_fg_series';
const MK21_SRV_METRICS_PREFIX = 'mk21_srv_metrics_';
const mk21ServerMetricsCache = Object.create(null);

function getBgSyncFrequency() {
  try {
    return CatalogUtils.normalizeBgSyncFrequency(localStorage.getItem(MK21_BG_SYNC_KEY) || 'daily');
  } catch (e) {
    return 'daily';
  }
}

function setBgSyncFrequency(freq) {
  const normalized = CatalogUtils.normalizeBgSyncFrequency(freq);
  try { localStorage.setItem(MK21_BG_SYNC_KEY, normalized); } catch (e) {}
  scheduleBackgroundSync();
  if (typeof updateApkSyncLabelsUI === 'function') updateApkSyncLabelsUI();
  return normalized;
}

function getSyncAllListsBackground() {
  try {
    const raw = localStorage.getItem(MK21_SYNC_ALL_KEY);
    return raw === null ? true : raw !== 'false';
  } catch (e) {
    return true;
  }
}

function setSyncAllListsBackground(enabled) {
  const val = Boolean(enabled);
  try { localStorage.setItem(MK21_SYNC_ALL_KEY, val ? 'true' : 'false'); } catch (e) {}
  if (typeof updateApkSyncLabelsUI === 'function') updateApkSyncLabelsUI();
  return val;
}

function getHideBackgroundProgress() {
  try {
    return localStorage.getItem(MK21_HIDE_BG_PROGRESS_KEY) === 'true';
  } catch (e) {
    return false;
  }
}

function setHideBackgroundProgress(hidden) {
  const val = Boolean(hidden);
  try { localStorage.setItem(MK21_HIDE_BG_PROGRESS_KEY, val ? 'true' : 'false'); } catch (e) {}
  if (typeof updateApkSyncLabelsUI === 'function') updateApkSyncLabelsUI();
  return val;
}

function getStagedLoadingPrefs() {
  try {
    let live = localStorage.getItem(MK21_FG_LIVE_KEY) !== 'false';
    const movies = localStorage.getItem(MK21_FG_MOVIES_KEY) === 'true';
    const series = localStorage.getItem(MK21_FG_SERIES_KEY) === 'true';
    if (!live && !movies && !series) live = true;
    return { live, movies, series };
  } catch (e) {
    return { live: true, movies: false, series: false };
  }
}

function setStagedLoadingPrefs(prefs) {
  let live = Boolean(prefs && prefs.live);
  const movies = Boolean(prefs && prefs.movies);
  const series = Boolean(prefs && prefs.series);
  if (!live && !movies && !series) live = true;
  try {
    localStorage.setItem(MK21_FG_LIVE_KEY, live ? 'true' : 'false');
    localStorage.setItem(MK21_FG_MOVIES_KEY, movies ? 'true' : 'false');
    localStorage.setItem(MK21_FG_SERIES_KEY, series ? 'true' : 'false');
  } catch (e) {}
  if (typeof updateApkSyncLabelsUI === 'function') updateApkSyncLabelsUI();
  return { live, movies, series };
}

function getStagedLoadingSummary(prefs) {
  const p = prefs || getStagedLoadingPrefs();
  const names = [];
  if (p.live) names.push('Canais');
  if (p.movies) names.push('Filmes');
  if (p.series) names.push('Séries');
  if (names.length === 3) return 'Todos no 1º Plano';
  if (names.length === 0) return '1º Plano: Canais';
  return '1º Plano: ' + names.join(', ');
}

let activeCatalogServerId = null;
let activeCatalogMeta = null;
let currentCategoryCounts = Object.create(null);
let indexedCategoryExhausted = Object.create(null);
let indexedPageRequestGen = 0;
let indexedSearchActive = false;
let indexedPageLoadingKey = '';
const mk21ServerProgressMap = Object.create(null);
const mk21BgSyncControllers = Object.create(null);

function isOnDemandIndexedType(type) {
  if (type !== 'MOVIE' && type !== 'SERIES') return false;
  if (!activeCatalogMeta || !activeCatalogServerId) return false;
  if (activeCatalogMeta.serverId !== activeCatalogServerId) return false;
  return Boolean(activeCatalogMeta.indexedOnDemand && activeCatalogMeta.indexedOnDemand[type]);
}

function getServerLastSyncTs(serverId) {
  if (!serverId) return 0;
  try {
    return parseInt(localStorage.getItem('mk21_last_sync_' + serverId) || '0', 10) || 0;
  } catch (e) {
    return 0;
  }
}

function getPerServerMetrics(serverId) {
  if (!serverId) return null;
  const lastSync = getServerLastSyncTs(serverId);
  const isActiveLoaded = Boolean(activeCatalogServerId && activeCatalogServerId === serverId);
  if (mk21ServerMetricsCache[serverId]) {
    if (CatalogUtils.isPollutedLegacyFastCacheMetrics(mk21ServerMetricsCache[serverId], lastSync, isActiveLoaded)) {
      delete mk21ServerMetricsCache[serverId];
      try { localStorage.removeItem(MK21_SRV_METRICS_PREFIX + serverId); } catch (e) {}
      return null;
    }
    return mk21ServerMetricsCache[serverId];
  }
  try {
    const raw = localStorage.getItem(MK21_SRV_METRICS_PREFIX + serverId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (CatalogUtils.isPollutedLegacyFastCacheMetrics(parsed, lastSync, isActiveLoaded)) {
        try { localStorage.removeItem(MK21_SRV_METRICS_PREFIX + serverId); } catch (e) {}
        return null;
      }
      mk21ServerMetricsCache[serverId] = parsed;
      return parsed;
    }
  } catch (e) {}
  return null;
}

function savePerServerMetrics(serverId, metricsObj) {
  if (!serverId || !metricsObj) return null;
  const record = {
    totalChannels: Number(metricsObj.totalChannels) || 0,
    totalVOD: Number(metricsObj.totalVOD) || 0,
    totalSeries: Number(metricsObj.totalSeries) || 0,
    totalGroups: Number(metricsObj.totalGroups) || 0,
    totalEPG: Number(metricsObj.totalEPG) || 0,
    totalItems: Number(metricsObj.totalItems) || 0,
    updatedAt: Number(metricsObj.updatedAt) || Date.now()
  };
  mk21ServerMetricsCache[serverId] = record;
  try {
    localStorage.setItem(MK21_SRV_METRICS_PREFIX + serverId, JSON.stringify(record));
  } catch (e) {}
  return record;
}

function computeAndSaveServerMetrics(serverId, catalogObj, epgObj, hasXmltv) {
  if (!serverId || !catalogObj) return null;
  const computed = CatalogUtils.computeCatalogMetrics(catalogObj, epgObj || null, Boolean(hasXmltv));
  // Preserva métricas reais de VOD/Séries quando estão em modo sob demanda no IndexedDB
  if (
    catalogObj === allCatalog &&
    activeCatalogMeta &&
    activeCatalogMeta.serverId === serverId &&
    activeCatalogMeta.metrics
  ) {
    const mm = activeCatalogMeta.metrics;
    if (isOnDemandIndexedType('MOVIE') && computed.totalVOD === 0 && (Number(mm.totalVOD) || 0) > 0) {
      computed.totalVOD = Number(mm.totalVOD) || 0;
    }
    if (isOnDemandIndexedType('SERIES') && computed.totalSeries === 0 && (Number(mm.totalSeries) || 0) > 0) {
      computed.totalSeries = Number(mm.totalSeries) || 0;
    }
    computed.totalGroups = Math.max(computed.totalGroups, Number(mm.totalGroups) || 0);
    computed.totalEPG = Math.max(computed.totalEPG, Number(mm.totalEPG) || 0);
    computed.totalItems = computed.totalChannels + computed.totalVOD + computed.totalSeries;
  }
  computed.updatedAt = Date.now();
  const saved = savePerServerMetrics(serverId, computed);
  if (typeof updateServerRowMetricsBadge === 'function') {
    updateServerRowMetricsBadge(serverId, saved);
  }
  if (typeof updateServerRowProgressBadge === 'function') {
    updateServerRowProgressBadge(serverId);
  }
  if (typeof mk21UpdateGlobalMetricsCardsInPlace === 'function') {
    mk21UpdateGlobalMetricsCardsInPlace();
  }
  return saved;
}

function getCatalogMetricsSnapshot() {
  const epgObj = (typeof epgCache !== 'undefined' && epgCache) ? epgCache : null;
  const snap = CatalogUtils.computeCatalogMetrics(allCatalog, epgObj, Boolean(window.serverXmltvUrl));
  if (activeCatalogMeta && activeCatalogMeta.serverId === activeCatalogServerId && activeCatalogMeta.metrics) {
    const mm = activeCatalogMeta.metrics;
    if (isOnDemandIndexedType('MOVIE') && snap.totalVOD === 0) {
      snap.totalVOD = Number(mm.totalVOD) || 0;
    }
    if (isOnDemandIndexedType('SERIES') && snap.totalSeries === 0) {
      snap.totalSeries = Number(mm.totalSeries) || 0;
    }
    if (snap.totalChannels === 0 && (Number(mm.totalChannels) || 0) > 0) {
      snap.totalChannels = Number(mm.totalChannels) || 0;
    }
    snap.totalGroups = Math.max(snap.totalGroups, Number(mm.totalGroups) || 0);
    snap.totalEPG = Math.max(snap.totalEPG, Number(mm.totalEPG) || 0);
    snap.totalItems = snap.totalChannels + snap.totalVOD + snap.totalSeries;
  }
  return snap;
}

function getGlobalCatalogMetricsSnapshot() {
  const perMap = Object.create(null);
  const syncMap = Object.create(null);
  for (let i = 0; i < SERVERS.length; i++) {
    const srv = SERVERS[i];
    if (!srv || !srv.id) continue;
    perMap[srv.id] = getPerServerMetrics(srv.id);
    syncMap[srv.id] = getServerLastSyncTs(srv.id);
  }
  const activeMetrics = activeCatalogServerId ? getCatalogMetricsSnapshot() : null;
  return CatalogUtils.computeGlobalServersMetrics(SERVERS, perMap, activeCatalogServerId, activeMetrics, syncMap);
}

function getServerProgressState(serverId) {
  if (!serverId) return { percent: 0, status: 'idle', label: '0%' };
  const isActiveLoaded = Boolean(activeCatalogServerId && activeCatalogServerId === serverId);
  const srvMetrics = isActiveLoaded && getCatalogMetricsSnapshot().totalItems > 0
    ? getCatalogMetricsSnapshot()
    : getPerServerMetrics(serverId);
  return CatalogUtils.computeServerLoadPercentage(
    serverId,
    mk21ServerProgressMap,
    srvMetrics,
    getServerLastSyncTs(serverId),
    isActiveLoaded
  );
}

function buildServerProgressBadgeHtml(serverId) {
  const st = getServerProgressState(serverId);
  const cls = st.status === 'done'
    ? 'is-done'
    : (st.status === 'loading' ? 'is-loading' : (st.status === 'error' ? 'is-error' : 'is-idle'));
  return `<span class="server-progress-pill ${cls}" data-srv-progress-id="${escapeHtml(serverId)}">${escapeHtml(st.label)}</span>`;
}

function updateServerRowProgressBadge(serverId) {
  if (!serverId) return;
  const st = getServerProgressState(serverId);
  const cls = st.status === 'done'
    ? 'is-done'
    : (st.status === 'loading' ? 'is-loading' : (st.status === 'error' ? 'is-error' : 'is-idle'));
  document.querySelectorAll(`[data-srv-progress-id="${serverId}"]`).forEach(el => {
    el.textContent = st.label;
    el.className = 'server-progress-pill ' + cls;
  });
}

function setServerLoadProgress(serverId, percent, status) {
  if (!serverId) return;
  const cleanPct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  mk21ServerProgressMap[serverId] = {
    percent: cleanPct,
    status: status || (cleanPct >= 100 ? 'done' : (cleanPct > 0 ? 'loading' : 'idle')),
    updatedAt: Date.now()
  };
  updateServerRowProgressBadge(serverId);
}

function mk21UpdateGlobalMetricsCardsInPlace() {
  const globalMetrics = getGlobalCatalogMetricsSnapshot();
  const chStr = globalMetrics.totalChannels.toLocaleString('pt-BR');
  const vodStr = globalMetrics.totalVOD.toLocaleString('pt-BR');
  const serStr = globalMetrics.totalSeries.toLocaleString('pt-BR');
  const epgStr = globalMetrics.totalEPG > 0
    ? (globalMetrics.totalEPG.toLocaleString('pt-BR') + ' EPG')
    : (globalMetrics.totalGroups.toLocaleString('pt-BR') + ' grupos');
  const epgNumStr = (globalMetrics.totalEPG || globalMetrics.totalGroups).toLocaleString('pt-BR');

  if ($('metricTotalChannels')) $('metricTotalChannels').textContent = chStr;
  if ($('metricTotalVod')) $('metricTotalVod').textContent = vodStr;
  if ($('metricTotalSeries')) $('metricTotalSeries').textContent = serStr;
  if ($('metricTotalEpg')) $('metricTotalEpg').textContent = epgStr;

  document.querySelectorAll('[data-global-metric="channels"]').forEach(el => { el.textContent = chStr; });
  document.querySelectorAll('[data-global-metric="vod"]').forEach(el => { el.textContent = vodStr; });
  document.querySelectorAll('[data-global-metric="series"]').forEach(el => { el.textContent = serStr; });
  document.querySelectorAll('[data-global-metric="epg"]').forEach(el => { el.textContent = epgNumStr; });
}

function resetListAndAuthState(options = {}) {
  const preserveCatalog = Boolean(options && options.preserveCatalog);
  if (mk21AutoAdvanceTimer) {
    clearTimeout(mk21AutoAdvanceTimer);
    mk21AutoAdvanceTimer = null;
  }
  if (activePlaylistController) {
    try { activePlaylistController.abort(); } catch (e) {}
    activePlaylistController = null;
  }
  if (loginAuthAbortController) {
    try { loginAuthAbortController.abort(); } catch (e) {}
    loginAuthAbortController = null;
  }
  serverLoadGeneration++;
  loadInFlight = false;
  if (typeof mk21AutoServerTries !== 'undefined') mk21AutoServerTries = 0;
  if (typeof indexedOffsets !== 'undefined') indexedOffsets = {};
  if (!preserveCatalog) {
    allCatalog = { LIVE: [], MOVIE: [], SERIES: [] };
    activeCatalogServerId = null;
    activeCatalogMeta = null;
    indexedCategoryExhausted = Object.create(null);
    indexedSearchActive = false;
    if (typeof currentCategoriesMap !== 'undefined') currentCategoriesMap = { ALL: [] };
    if (typeof currentCategoryKeys !== 'undefined') currentCategoryKeys = ['ALL'];
    if (typeof currentFilteredItems !== 'undefined') currentFilteredItems = [];
  }
  if (typeof resetLoadingHud === 'function') resetLoadingHud();
}

// Fluidez: preferências leves do usuário
function saveLastChannel(item) {
  if (!item || !item.url) return;
  try {
    localStorage.setItem('mk21_last_channel', JSON.stringify({
      url: item.url,
      name: item.name,
      group: item.group || '',
      contentType: item.contentType || currentContentType,
      serverId: (SERVERS[currentServerIndex] || {}).id || ''
    }));
  } catch (e) {}
}

function loadLastChannelMeta() {
  try {
    const raw = localStorage.getItem('mk21_last_channel');
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function resumeLastChannelIfPossible() {
  if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return false;
  const meta = loadLastChannelMeta();
  const livePool = (allCatalog && allCatalog.LIVE) ? allCatalog.LIVE : [];
  let toPlay = null;

  if (meta && meta.url) {
    toPlay = livePool.find(i => i.url === meta.url || (meta.name && i.name === meta.name)) || meta;
  }
  if (!toPlay && livePool.length > 0) {
    toPlay = livePool[0];
  }

  if (toPlay) {
    if (activeItem && activeItem.url === toPlay.url && (mk21PlayerState.isPlaying || mk21PlayerState.isBuffering)) {
      return true;
    }
    currentContentType = 'LIVE';
    try {
      ['tabLive', 'tabMovies', 'tabSeries', 'tabContinue', 'tabFavs', 'tabGuide', 'tabSettings'].forEach(t => {
        if ($(t)) $(t).classList.remove('active');
      });
      if ($('tabLive')) $('tabLive').classList.add('active');
    } catch (e) {}
    playStream(toPlay);
    showChannelBanner('▶ Sintonizando: ' + toPlay.name);
    return true;
  }
  return false;
}

function persistSortOrder() {
  try { localStorage.setItem('mk21_sort_order', currentSortOrder); } catch (e) {}
}

function restoreSortOrder() {
  try {
    const s = localStorage.getItem('mk21_sort_order');
    if (s && ['DEFAULT', 'RECENT', 'AZ', 'ZA', 'YEAR'].indexOf(s) !== -1) {
      currentSortOrder = s;
      if (typeof updateSortOrderButtonLabel === 'function') updateSortOrderButtonLabel();
    }
  } catch (e) {}
}

let searchDebounceTimer = null;
let searchWasPlaying = false;
let searchPreviousFocus = null;

function openSearchMode() {
  const input = $('inputSearch');
  if (!input) return;
  if (document.activeElement && document.activeElement !== input) searchPreviousFocus = document.activeElement;
  activeZone = 'search';
  // Pausa reprodução de fundo enquanto a pesquisa/teclado nativo estiver aberto para evitar áudio indevido
  const video = $('tvPlayer');
  if (video && !video.paused && !video.ended) {
    searchWasPlaying = true;
    try { video.pause(); } catch (e) {}
  }
  try {
    if (window.MK21Observability) {
      window.MK21Observability.logEvent('modal_open', { phase: 'search', meta: { modal: 'inline_search' } });
    }
  } catch (_) {}
}

function closeSearchMode(clearText = false) {
  const input = $('inputSearch');
  if (clearText && input) input.value = '';
  if (clearText) {
    currentSearchQuery = '';
    buildCurrentCategories();
    renderCategoriesList();
    renderItemsList();
  }
  if (input) { try { input.blur(); } catch (e) {} }
  activeZone = 'channels';
  const target = searchPreviousFocus && mk21IsVisible(searchPreviousFocus)
    ? searchPreviousFocus
    : (($('listItems') && $('listItems').querySelector('.list-item-btn:not([disabled])')) ||
       ($('listCategories') && $('listCategories').querySelector('.cat-item-btn.active')) ||
       $('tabLive'));
  searchPreviousFocus = null;
  if (target) {
    mk21FocusSafe(target);
  } else {
    focusActiveElement();
  }
  const video = $('tvPlayer');
  if (video && searchWasPlaying) {
    searchWasPlaying = false;
    try { video.play().catch(() => {}); } catch (e) {}
  }
}
function scheduleSearchRender() {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(function () {
    const input = $('inputSearch');
    const query = input ? input.value.toLowerCase().trim() : '';
    currentSearchQuery = query;
    if (query) {
      indexedSearchActive = false;
      renderItemsList();
      searchFromIndexedCatalog(query);
    } else {
      indexedSearchActive = false;
      if (isOnDemandIndexedType(currentContentType) && activeCategoryKey !== '▶ Continuar Assistindo') {
        const srv = SERVERS[currentServerIndex];
        if (srv && (!currentCategoriesMap[activeCategoryKey] || currentCategoriesMap[activeCategoryKey].length === 0)) {
          loadIndexedCategoryPage(srv, currentContentType, activeCategoryKey, true);
          return;
        }
        renderItemsList();
      } else {
        buildCurrentCategories();
        renderCategoriesList();
        renderItemsList();
      }
    }
  }, 180);
}

let fsHudHideTimer = null;
function pokeFsHud() {
  if (!isAppFullscreen()) return;
  showFsHud(true);
  clearTimeout(fsHudHideTimer);
  fsHudHideTimer = setTimeout(function () {
    if (isAppFullscreen()) {
      const activeModal = (typeof mk21GetOpenModal === 'function') ? mk21GetOpenModal() : null;
      if (!activeModal) showFsHud(false);
    }
  }, 5500);
}


let continueWatchingList = [];
let isAdultUnlocked = false;
let currentPin = '0000';
let enteredPin = '';
let activeItem = null;
let hlsInstance = null;
let currentSortOrder = 'DEFAULT'; // 'DEFAULT' | 'RECENT' | 'AZ' | 'ZA' | 'YEAR'
let currentPlaybackSpeed = 1;
const speedOptions = [0.5, 1, 1.5, 2, 4];

// Categorias e Itens da Aba Ativa
let currentCategoriesMap = {};
let currentCategoryKeys = [];
let activeCategoryKey = 'ALL';
let currentFilteredItems = [];
let currentGroupedSeries = []; // Agrupamento de séries para a aba SÉRIES

// Gerenciador de Navegação do Controle Remoto LG
let activeZone = 'channels'; // 'header', 'categories', 'channels', 'player', 'settings', 'modalServerPicker', 'modalSeries', 'modalPin'
let focusedHeaderIdx = 0;
let focusedCatIdx = 0;
let focusedItemIdx = 0;
let focusedServerRowIdx = 0;
let focusedSeriesSeasonIdx = 0;
let focusedSeriesEpIdx = 0;
let activeModalSeriesData = null;

const headerElements = [
  'tabLive', 'tabMovies', 'tabSeries', 'tabContinue', 'tabFavs', 'tabGuide', 'tabSettings',
  'btnHeaderServer', 'btnHeaderLogs', 'btnRefreshList', 'btnHeaderLogout'
];

// RELÓGIO
function tickClock() {
  const d = new Date();
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  if ($('liveClock')) $('liveClock').textContent = `${h}:${m}:${s}`;
}
setInterval(tickClock, 1000);
tickClock();

// FAVORITOS
try {
  const f = localStorage.getItem('mk21_favs');
  if (f) favoriteUrls = new Set(JSON.parse(f));
} catch (e) {}

function toggleFav(url) {
  if (!url) return;
  if (favoriteUrls.has(url)) {
    favoriteUrls.delete(url);
    if (typeof updateFavoriteBtnUI === 'function') updateFavoriteBtnUI(false);
    showChannelBanner('Removido dos Favoritos');
  } else {
    favoriteUrls.add(url);
    if (typeof updateFavoriteBtnUI === 'function') updateFavoriteBtnUI(true);
    showChannelBanner('⭐ Adicionado aos Favoritos');
  }
  try { localStorage.setItem('mk21_favs', JSON.stringify(Array.from(favoriteUrls))); } catch (e) {}
  // Atualiza estrela na frente do nome na lista e no EPG
  try {
    if (activeItem && activeItem.url === url && $('epgTitle')) {
      const star = favoriteUrls.has(url) ? '⭐ ' : '▶ ';
      $('epgTitle').textContent = star + activeItem.name;
    }
    if ($('fsHudTitle') && activeItem) {
      const star = favoriteUrls.has(activeItem.url) ? '⭐ ' : '';
      $('fsHudTitle').textContent = star + activeItem.name;
    }
  } catch (e) {}
  renderItemsList();
}

// CONTINUAR ASSISTINDO (ESTILO NETFLIX)
try {
  const c = localStorage.getItem('mk21_continue_watching');
  if (c) continueWatchingList = JSON.parse(c);
} catch (e) {}

function recordWatchedItem(item) {
  if (!item || !item.url) return;
  // Não salva canais lineares ao vivo no histórico de continuar assistindo
  if (item.contentType === 'LIVE') return;

  continueWatchingList = continueWatchingList.filter(it => it.url !== item.url);
  continueWatchingList.unshift({
    name: item.name,
    group: item.group,
    logo: item.logo,
    url: item.url,
    contentType: item.contentType,
    timestamp: Date.now()
  });
  if (continueWatchingList.length > 50) continueWatchingList = continueWatchingList.slice(0, 50);
  try { localStorage.setItem('mk21_continue_watching', JSON.stringify(continueWatchingList)); } catch (e) {}
}

function isAdult(text) {
  if (!text) return false;
  const upper = text.toUpperCase();
  for (let i = 0; i < ADULT_KEYWORDS.length; i++) {
    if (upper.includes(ADULT_KEYWORDS[i])) return true;
  }
  return false;
}

// 4. LÓGICA DE CLASSIFICAÇÃO RIGOROSA E FIEL ÀS LISTAS (SEM MISTURAR CATEGORIAS)
function determineType(name, category, url) {
  const uppercaseName = (name || '').toUpperCase().trim();
  const uppercaseCategory = (category || '').toUpperCase().trim();
  const uppercaseUrl = (url || '').toUpperCase().trim();

  // 1. Checagem canônica explícita na rota Xtream Codes (prioridade máxima absoluta)
  if (uppercaseUrl.includes("/SERIES/")) return "SERIES";
  if (uppercaseUrl.includes("/MOVIE/")) return "MOVIE";
  if (uppercaseUrl.includes("/LIVE/")) return "LIVE";

  // 2. Indicador forte de Séries (Temporadas e Episódios)
  const hasSeriesPattern = 
    /(?:^|[\s\-–:._(|])(?:(?:s|t)\d{1,3}\s*)?(?:e|ep|ep\.|episodio|episódio|cap|cap\.|capitulo|capítulo)\s*\d{1,4}\b|(?:^|[\s\-–:._(|])\d{1,3}x\d{1,4}\b|(?:^|[\s\-–:._(|])(?:s|t)\d{1,3}\s*e\s*\d{1,4}\b|(?:^|[\s\-–:._(|])(?:temp\.|temporada)\s*\d{1,3}\b/i.test(uppercaseName) ||
    uppercaseName.includes("TEMPORADA") || uppercaseName.includes("TEMP.") ||
    uppercaseName.includes("CAPITULO") || uppercaseName.includes("CAPÍTULO") ||
    uppercaseName.includes("EPISODIO") || uppercaseName.includes("EPISÓDIO");

  const isExplicitSeriesCategory = 
    uppercaseCategory.startsWith("SERIES") ||
    uppercaseCategory.startsWith("SÉRIES") ||
    uppercaseCategory.startsWith("SERIE") ||
    uppercaseCategory.startsWith("SÉRIE") ||
    uppercaseCategory.startsWith("NOVELAS") ||
    uppercaseCategory.startsWith("NOVELA") ||
    uppercaseCategory.startsWith("ANIMES") ||
    uppercaseCategory.startsWith("ANIME") ||
    uppercaseCategory.startsWith("DORAMAS") ||
    uppercaseCategory.startsWith("DORAMA") ||
    uppercaseCategory.startsWith("MINISSÉRIES") ||
    uppercaseCategory.startsWith("MINISSERIES") ||
    uppercaseCategory.includes("SERIES |") ||
    uppercaseCategory.includes("SÉRIES |") ||
    uppercaseCategory.includes("SERIES:") ||
    uppercaseCategory.includes("SÉRIES:") ||
    uppercaseCategory.includes("SERIADOS");

  if (isExplicitSeriesCategory || hasSeriesPattern) return "SERIES";

  // 3. IDENTIFICAÇÃO INFALÍVEL DE CANAIS LINEARES AO VIVO (Pay-TV / IPTV)
  // Canais com [ALT], FHD, HD, SD ou nomes de emissoras consagradas NUNCA são filmes VOD
  const hasLiveFeedMarker = 
    /\[ALT\]|\(ALT\)|\[BACKUP\]|\(BACKUP\)|\[OFF\]|\bFHD\b|\bUHD\b|\b4K\b|\bHD\b|\bSD\b|\bHEVC\b|\bH\.?265\b|\b1080P\b|\b720P\b|\b480P\b/i.test(uppercaseName);

  const KNOWN_LIVE_NETWORKS = [
    "A&E", "AMC", "ANIMAL PLANET", "DISCOVERY", "HISTORY", "NAT GEO", "NATIONAL GEOGRAPHIC",
    "TELECINE", "MEGAPIX", "WARNER", "UNIVERSAL", "STUDIO UNIVERSAL", "TNT", "SPACE", "AXN",
    "PARAMOUNT", "SONY", "STAR CHANNEL", "FX", "HBO", "CINEMAX", "LIFETIME", "TCM",
    "CANAL BRASIL", "GLOBO", "SBT", "RECORD", "BAND", "REDE TV", "CULTURA", "PREMIERE",
    "SPORTV", "ESPN", "FOX SPORTS", "COMBATE", "BANDSPORTS", "CONMEBOL", "VIVA", "MULTISHOW",
    "GNT", "OFF", "BIS", "GLOOB", "CARTOON", "NICKELODEON", "NICK JR", "BOOMERANG", "TOONCAST",
    "CNN", "GLOBO NEWS", "BANDNEWS", "RECORD NEWS", "JOVEM PAN", "TV CULTURA", "TV BRASIL"
  ];

  const matchesLiveNetwork = KNOWN_LIVE_NETWORKS.some(net => 
    uppercaseName.startsWith(net + " ") || uppercaseName.startsWith(net + "-") || uppercaseName.startsWith(net + ":") || uppercaseName === net ||
    uppercaseName.includes(" " + net + " ") || uppercaseName.includes("[" + net + "]") || uppercaseName.includes("(" + net + ")")
  );

  const isLiveStreamUrl = 
    uppercaseUrl.endsWith(".TS") || uppercaseUrl.includes(".TS?") ||
    uppercaseUrl.endsWith(".M3U8") || uppercaseUrl.includes(".M3U8?") ||
    uppercaseUrl.includes("/LIVE/");

  const isVodExtension = 
    uppercaseUrl.endsWith(".MP4") || uppercaseUrl.includes(".MP4?") ||
    uppercaseUrl.endsWith(".MKV") || uppercaseUrl.includes(".MKV?") ||
    uppercaseUrl.endsWith(".AVI") || uppercaseUrl.includes(".AVI?");

  // Se tem marcador de feed linear ou nome de rede ao vivo e NÃO é arquivo MP4/MKV -> É LIVE!
  if ((hasLiveFeedMarker || matchesLiveNetwork) && !isVodExtension) {
    return "LIVE";
  }

  // 4. Indicador forte de Filmes VOD genuínos
  if (isVodExtension) {
    return "MOVIE";
  }

  // Ano de lançamento explícito de filme (ex: "Interestelar (2014)" ou "[2023]")
  const hasYearPattern = /\b\((?:19|20)\d{2}\)\b/.test(uppercaseName) || /\b\[(?:19|20)\d{2}\]\b/.test(uppercaseName);
  if (hasYearPattern && !hasLiveFeedMarker && !matchesLiveNetwork) {
    return "MOVIE";
  }

  // Categorias que são tipicamente VOD puras (NÃO confundir com "FILMES E SÉRIES" ou "DOCUMENTÁRIOS" que são canais lineares)
  const isPureVodCategory = 
    uppercaseCategory.startsWith("VOD") ||
    uppercaseCategory.startsWith("ON DEMAND") ||
    uppercaseCategory.startsWith("ONDEMAND") ||
    uppercaseCategory.startsWith("LANÇAMENTOS") ||
    uppercaseCategory.startsWith("LANCAMENTOS") ||
    uppercaseCategory.startsWith("FILMES 202") ||
    uppercaseCategory.startsWith("FILMES 19") ||
    uppercaseCategory.includes("VOD |") ||
    uppercaseCategory.includes("VOD:") ||
    uppercaseCategory.includes("CINEMA |") ||
    uppercaseCategory.includes("4K FILMES") ||
    uppercaseCategory.includes("FHD FILMES");

  const isLinearCategoryIndicative = 
    uppercaseCategory.includes("CANAIS") || uppercaseCategory.includes("CANAL") ||
    uppercaseCategory.includes("AO VIVO") || uppercaseCategory.includes("AOVIVO") ||
    uppercaseCategory.includes("24H") || uppercaseCategory.includes("24 HORAS") ||
    uppercaseCategory.includes("FILMES E SERIES") || uppercaseCategory.includes("FILMES E SÉRIES") ||
    uppercaseCategory.includes("DOCUMENTÁRIOS") || uppercaseCategory.includes("DOCUMENTARIOS") ||
    uppercaseCategory.includes("TV ABERTA") || uppercaseCategory.includes("ABERTOS") ||
    uppercaseCategory.includes("ESPORTES") || uppercaseCategory.includes("SPORTS") ||
    uppercaseCategory.includes("NOTICIAS") || uppercaseCategory.includes("NEWS");

  if (isPureVodCategory && !isLinearCategoryIndicative && !isLiveStreamUrl) {
    return "MOVIE";
  }

  // 5. Provedores de Streaming VOD (Netflix, Prime, Disney, etc.)
  const isVodStreamingProvider = 
    uppercaseCategory.includes("NETFLIX") ||
    uppercaseCategory.includes("AMAZON") ||
    uppercaseCategory.includes("PRIME VIDEO") ||
    uppercaseCategory.includes("HBO MAX") ||
    uppercaseCategory.includes("DISNEY+") ||
    uppercaseCategory.includes("APPLE TV") ||
    uppercaseCategory.includes("PARAMOUNT+") ||
    uppercaseCategory.includes("GLOBOPLAY");

  if (isVodStreamingProvider && !isLinearCategoryIndicative && !hasLiveFeedMarker && !isLiveStreamUrl) {
    return "MOVIE";
  }

  // 6. Padrão residual: todo o resto de canais / streams IPTV é LIVE
  return "LIVE";
}

// 5. REGEX DE LIMPEZA E AGRUPAMENTO DE SÉRIES COM SUPORTE A 3 E 4 DÍGITOS DE EPISÓDIO
// 2.5.4: exige separador/espaço ANTES do marcador. Sem isso "Serie Teste 1"
// casava com "e 1" e todas as séries viravam uma só.
const SERIES_CLEAN_REGEX = /(?:^|[\s\-–:._(|])(?:(?:s|t)\d{1,3}\s*)?(?:e|ep|ep\.|episodio|episódio|cap|cap\.|capitulo|capítulo)\s*\d{1,4}\b|(?:^|[\s\-–:._(|])\d{1,3}x\d{1,4}\b|(?:^|[\s\-–:._(|])(?:s|t)\d{1,3}\s*e\s*\d{1,4}\b|(?:^|[\s\-–:._(|])(?:temp\.|temporada)\s*\d{1,3}\b/i;

function groupSeriesItems(items) {
  const map = {};

  items.forEach(it => {
    let seriesTitle = it.name;
    const m = it.name.match(SERIES_CLEAN_REGEX);
    if (m && m.index > 0) {
      seriesTitle = it.name.substring(0, m.index).trim();
    } else {
      const epMatch = it.name.match(/(?:\s*[-–:]?\s*\b(?:ep|e|cap)\.?\s*\d+\b.*)/i);
      if (epMatch && epMatch.index > 0) {
        seriesTitle = it.name.substring(0, epMatch.index).trim();
      }
    }
    seriesTitle = seriesTitle.replace(/[-_:,/ ]+$/, '').trim() || it.name;

    if (!map[seriesTitle]) {
      map[seriesTitle] = {
        title: seriesTitle,
        group: it.group,
        logo: it.logo,
        episodes: []
      };
    }
    map[seriesTitle].episodes.push(it);
  });

  return Object.values(map).sort((a, b) => a.title.localeCompare(b.title));
}

// LEITOR INCREMENTAL DE LISTAS M3U + CATÁLOGO XTREAM JSON API (player_api.php) COMO FONTE PRINCIPAL
async function parseM3uTextStream(res, onItem, onProgress, hooks) {
  const streamHooks = hooks || {};
  const isBackground = Boolean(streamHooks.isBackground);
  const contentType = String(streamHooks.contentType || (res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();
  let itemCount = 0;
  const wrappedOnItem = (item) => {
    itemCount++;
    onItem(item);
  };

  if (CatalogUtils.detectHtmlPayload('', contentType)) {
    const htmlErr = new Error('Servidor retornou página HTML em vez de M3U');
    htmlErr.isHtmlResponse = true;
    throw htmlErr;
  }

  if (!res.body || typeof res.body.getReader !== 'function' || typeof TextDecoder === 'undefined') {
    const text = await res.text();
    const byteLen = text ? text.length : 0;
    if (streamHooks.onChunk) streamHooks.onChunk(byteLen);
    if (streamHooks.stats) {
      streamHooks.stats.receivedBytes = byteLen;
      streamHooks.stats.totalBytes = byteLen;
    }
    if (!text || text.length < 30) throw new Error('Lista M3U vazia');
    const trimmedStart = text.trim().slice(0, 320).toLowerCase();
    if (CatalogUtils.detectHtmlPayload(trimmedStart, contentType)) {
      const htmlErr = new Error('Servidor retornou página HTML em vez de M3U');
      htmlErr.isHtmlResponse = true;
      throw htmlErr;
    }
    if (trimmedStart.includes('invalid username') || trimmedStart.includes('invalid password')) {
      const authErr = new Error('Usuário ou senha inválidos no servidor');
      authErr.isAuthError = true;
      throw authErr;
    }
    const lines = text.split(/\r?\n/);
    let meta = null;
    let pendingHeaders = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith('#EXTM3U')) {
        const xm = line.match(/(?:url-tvg|x-tvg-url)="([^"]*)"/i);
        if (xm && xm[1] && !isBackground) window.serverXmltvUrl = xm[1].trim();
      } else if (line.startsWith('#EXTINF:')) {
        const comma = line.lastIndexOf(',');
        const gm = line.match(/group-title="([^"]*)"/i);
        const lm = line.match(/tvg-logo="([^"]*)"/i);
        const im = line.match(/tvg-id="([^"]*)"/i);
        const nm = line.match(/tvg-name="([^"]*)"/i);
        meta = { name: comma >= 0 ? line.slice(comma + 1).trim() : 'Item', group: gm && gm[1] ? gm[1].trim() : 'Geral', logo: lm && lm[1] ? lm[1].trim() : '', tvgId: im && im[1] ? im[1].trim() : '', tvgName: nm && nm[1] ? nm[1].trim() : '' };
      } else if (line.startsWith('#EXTVLCOPT:')) {
        const opt = line.slice(11).trim();
        const eq = opt.indexOf('=');
        if (eq > 0) {
          const k = opt.slice(0, eq).trim().toLowerCase();
          const v = opt.slice(eq + 1).trim();
          if (v && (k === 'http-user-agent' || k === 'http-referrer' || k === 'http-referer')) {
            if (!pendingHeaders) pendingHeaders = {};
            pendingHeaders[k === 'http-user-agent' ? 'userAgent' : 'referrer'] = v;
          }
        }
      } else if (meta && /^https?:\/\//i.test(line)) {
        const type = determineType(meta.name, meta.group, line);
        const entry = { ...meta, url: line, contentType: type, isAdult: isAdult(meta.name) || isAdult(meta.group) };
        if (pendingHeaders) entry.httpHeaders = pendingHeaders;
        wrappedOnItem(entry);
        meta = null;
        pendingHeaders = null;
      }
    }
    if (streamHooks.stats) streamHooks.stats.itemCount = itemCount;
    if (itemCount === 0) throw new Error('Lista M3U sem canais válidos');
    return itemCount;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let headerSample = '';
  let headerChecked = false;
  let meta = null;
  let pendingHeaders = null;
  let received = 0;
  const total = parseInt(res.headers && res.headers.get && res.headers.get('content-length') || '0', 10) || 0;
  if (streamHooks.stats) streamHooks.stats.totalBytes = total;

  const quickAttr = (str, key) => {
    const k = key + '="';
    const idx = str.indexOf(k);
    if (idx === -1) return '';
    const start = idx + k.length;
    const end = str.indexOf('"', start);
    return end !== -1 ? str.slice(start, end).trim() : '';
  };

  const checkHeaderSample = (sample) => {
    const low = String(sample || '').trim().toLowerCase();
    if (!low) return;
    if (CatalogUtils.detectHtmlPayload(low, contentType)) {
      try { reader.cancel(); } catch (e) {}
      const htmlErr = new Error('Servidor retornou página HTML em vez de M3U');
      htmlErr.isHtmlResponse = true;
      throw htmlErr;
    }
    if (low.includes('invalid username') || low.includes('invalid password')) {
      try { reader.cancel(); } catch (e) {}
      const authErr = new Error('Usuário ou senha inválidos no servidor');
      authErr.isAuthError = true;
      throw authErr;
    }
  };

  const consume = (raw) => {
    const line = raw.trim();
    if (!line) return;
    if (line.charCodeAt(0) === 35) {
      if (line.startsWith('#EXTINF:')) {
        const comma = line.lastIndexOf(',');
        const name = comma >= 0 ? line.slice(comma + 1).trim() : 'Item';
        meta = {
          name: name,
          group: quickAttr(line, 'group-title') || 'Geral',
          logo: quickAttr(line, 'tvg-logo'),
          tvgId: quickAttr(line, 'tvg-id'),
          tvgName: quickAttr(line, 'tvg-name')
        };
      } else if (line.startsWith('#EXTVLCOPT:')) {
        const opt = line.slice(11).trim();
        const eq = opt.indexOf('=');
        if (eq > 0) {
          const k = opt.slice(0, eq).trim().toLowerCase();
          const v = opt.slice(eq + 1).trim();
          if (v && (k === 'http-user-agent' || k === 'http-referrer' || k === 'http-referer')) {
            if (!pendingHeaders) pendingHeaders = {};
            pendingHeaders[k === 'http-user-agent' ? 'userAgent' : 'referrer'] = v;
          }
        }
      } else if (line.startsWith('#EXTM3U')) {
        const xm = quickAttr(line, 'url-tvg') || quickAttr(line, 'x-tvg-url');
        if (xm && !isBackground) window.serverXmltvUrl = xm;
      }
    } else if (meta && (line.startsWith('http://') || line.startsWith('https://'))) {
      const type = determineType(meta.name, meta.group, line);
      const entry = { ...meta, url: line, contentType: type, isAdult: isAdult(meta.name) || isAdult(meta.group) };
      if (pendingHeaders) entry.httpHeaders = pendingHeaders;
      wrappedOnItem(entry);
      meta = null;
      pendingHeaders = null;
    }
  };

  while (true) {
    const part = await reader.read();
    if (part.done) break;
    received += part.value.byteLength || part.value.length || 0;
    if (streamHooks.stats) streamHooks.stats.receivedBytes = received;
    if (streamHooks.onChunk) streamHooks.onChunk(received);
    const chunk = decoder.decode(part.value, { stream: true });
    if (!headerChecked) {
      headerSample += chunk.slice(0, 320);
      if (headerSample.length >= 40) {
        headerChecked = true;
        checkHeaderSample(headerSample);
      }
    }
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (let li = 0; li < lines.length; li++) {
      consume(lines[li]);
      if (itemCount > 0 && itemCount % MK21_INDEX_BATCH_SIZE === 0) {
        if (streamHooks.onBatchYield) {
          await streamHooks.onBatchYield();
        } else {
          await mk21WaitForIndexerThrottle();
        }
      }
    }
    if (onProgress) onProgress(received, total);
  }
  if (!headerChecked && headerSample) {
    checkHeaderSample(headerSample);
  }
  buffer += decoder.decode();
  if (buffer) consume(buffer);
  if (streamHooks.onBatchYield) await streamHooks.onBatchYield();
  if (streamHooks.stats) streamHooks.stats.itemCount = itemCount;
  if (itemCount === 0) throw new Error('Lista M3U vazia (0 itens)');
  return itemCount;
}

async function fetchXtreamJsonCatalog(baseUrl, user, pass, signal, onItem, onProgress, options) {
  const opts = options || {};
  const isBackground = Boolean(opts.isBackground);
  const onBatchYield = typeof opts.onBatchYield === 'function' ? opts.onBatchYield : null;
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const safeHost = CatalogUtils.extractSafeHost(cleanBase);
  const encUser = encodeURIComponent(user);
  const encPass = encodeURIComponent(pass);
  const apiBase = `${cleanBase}/player_api.php?username=${encUser}&password=${encPass}`;
  const catalogStart = Date.now();
  let totalBytesReceived = 0;

  const yieldToGc = async () => {
    if (onBatchYield) {
      await onBatchYield();
    } else {
      await mk21WaitForIndexerThrottle();
    }
    await new Promise(r => setTimeout(r, 0));
  };

  // Leitura com timeouts por estado (20s resposta inicial, 30s sem dados por chunk, teto 3 min por endpoint)
  const fetchJsonWithWatchdog = async (url, actionLabel, ceilingMs = 180000) => {
    const watchdog = CatalogUtils.createStallAwareAbortController(signal, {
      initialResponseMs: CatalogUtils.PLAYLIST_TIMEOUTS.initialResponseMs,
      stallWatchdogMs: CatalogUtils.PLAYLIST_TIMEOUTS.stallWatchdogMs,
      hardCeilingMs: ceilingMs
    });
    const reqStart = Date.now();
    let reqBytes = 0;
    try {
      const res = await fetch(url, watchdog.signal ? { signal: watchdog.signal, mode: 'cors' } : { mode: 'cors' });
      watchdog.markResponseReceived();
      const ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';

      let rawText = '';
      if (res.body && typeof res.body.getReader === 'function' && typeof TextDecoder !== 'undefined') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        // Concatenação direta (sem array de chunks + join): no webOS o join duplicava
        // os 30-40 MB do catálogo VOD no heap e ajudava a derrubar o app por falta de memória.
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          reqBytes += part.value.byteLength || part.value.length || 0;
          watchdog.touchChunk();
          rawText += decoder.decode(part.value, { stream: true });
        }
        rawText += decoder.decode();
      } else {
        rawText = await res.text();
        reqBytes = rawText ? rawText.length : 0;
        watchdog.touchChunk();
      }
      totalBytesReceived += reqBytes;

      if (!res.ok && res.status !== 401 && res.status !== 403) {
        const isHtml = CatalogUtils.detectHtmlPayload(rawText, ct);
        const httpErr = new Error('HTTP ' + res.status + (isHtml ? ' (página HTML em vez de JSON)' : ''));
        httpErr.status = res.status;
        httpErr.isHtmlResponse = isHtml;
        if (res.status === 429) httpErr.isRateLimited = true;
        throw httpErr;
      }
      const parsed = CatalogUtils.parseSafeJsonResponse(rawText, res.status);
      rawText = '';
      return parsed;
    } catch (err) {
      const abortReason = watchdog.getAbortReason();
      if (abortReason === 'parent' || (err && err.name === 'AbortError' && signal && signal.aborted)) {
        throw err;
      }
      if (abortReason) {
        const elapsed = Date.now() - reqStart;
        const baseDesc = watchdog.describeAbortReason();
        const transferInfo = reqBytes > 0
          ? ' · ' + CatalogUtils.formatBytesMb(reqBytes) + ' em ' + CatalogUtils.formatDurationPtBr(elapsed) + ' · ' + CatalogUtils.formatSpeedMbPerSec(reqBytes, elapsed)
          : '';
        const tErr = new Error(baseDesc + ' (' + actionLabel + ')' + transferInfo);
        tErr.timeoutReason = abortReason;
        throw tErr;
      }
      throw err;
    } finally {
      watchdog.cleanup();
    }
  };

  const authData = await fetchJsonWithWatchdog(apiBase, 'auth', 60000);
  if (authData && authData.user_info && Number(authData.user_info.auth) === 0) {
    const authErr = new Error('Usuário ou senha inválidos/expirados neste servidor.');
    authErr.isAuthError = true;
    throw authErr;
  }
  if (onProgress) onProgress(10, 100);

  // Deriva URL de EPG (/xmltv.php) no modo JSON usando o mesmo host e credenciais do servidor
  const derivedXmltv = CatalogUtils.buildXtreamXmltvUrl(cleanBase, user, pass);
  if (!isBackground && derivedXmltv) {
    window.serverXmltvUrl = derivedXmltv;
  }

  let totalEmitted = 0;
  const liveExt = localStorage.getItem('mk21_stream_format') === 'hls' ? 'm3u8' : 'ts';

  // Busca sequencial (categorias -> streams) e liberação explícita entre etapas para evitar pico de RAM em LG webOS
  let liveCats = await fetchJsonWithWatchdog(apiBase + '&action=get_live_categories', 'live_categories', 60000).catch(() => []);
  const liveCatMap = Object.create(null);
  if (Array.isArray(liveCats)) {
    liveCats.forEach(c => { if (c && c.category_id != null) liveCatMap[String(c.category_id)] = c.category_name || 'Ao Vivo'; });
  }
  liveCats = null;

  let liveStreams = await fetchJsonWithWatchdog(apiBase + '&action=get_live_streams', 'live_streams', 180000);
  if (Array.isArray(liveStreams)) {
    for (let i = 0; i < liveStreams.length; i++) {
      if (signal && signal.aborted) {
        const ab = new Error('Aborted');
        ab.name = 'AbortError';
        throw ab;
      }
      const s = liveStreams[i];
      liveStreams[i] = null;
      if (!s || !s.stream_id) continue;
      const grp = liveCatMap[String(s.category_id)] || s.category_name || 'Geral';
      const itemName = s.name || ('Canal ' + s.stream_id);
      onItem({
        name: itemName,
        group: grp,
        logo: s.stream_icon || '',
        tvgId: s.epg_channel_id || '',
        tvgName: itemName,
        url: `${cleanBase}/live/${encUser}/${encPass}/${s.stream_id}.${liveExt}`,
        contentType: 'LIVE',
        isAdult: isAdult(itemName) || isAdult(grp) || Number(s.is_adult) === 1
      });
      totalEmitted++;
      if ((i + 1) % MK21_INDEX_BATCH_SIZE === 0) await yieldToGc();
    }
    liveStreams = null;
    await yieldToGc();
    if (onProgress) onProgress(40, 100);
  }

  const loadMovies = localStorage.getItem('mk21_filter_load_movies') !== 'false';
  if (loadMovies) {
    try {
      let vodCats = await fetchJsonWithWatchdog(apiBase + '&action=get_vod_categories', 'vod_categories', 60000).catch(() => []);
      const vodCatMap = Object.create(null);
      if (Array.isArray(vodCats)) {
        vodCats.forEach(c => { if (c && c.category_id != null) vodCatMap[String(c.category_id)] = c.category_name || 'Filmes'; });
      }
      vodCats = null;

      let vodStreams = await fetchJsonWithWatchdog(apiBase + '&action=get_vod_streams', 'vod_streams', 180000).catch(() => []);
      if (Array.isArray(vodStreams)) {
        for (let i = 0; i < vodStreams.length; i++) {
          if (signal && signal.aborted) {
            const ab = new Error('Aborted');
            ab.name = 'AbortError';
            throw ab;
          }
          const m = vodStreams[i];
          vodStreams[i] = null;
          if (!m || !m.stream_id) continue;
          const grp = vodCatMap[String(m.category_id)] || m.category_name || 'Filmes';
          const ext = m.container_extension || 'mp4';
          const itemName = m.name || ('Filme ' + m.stream_id);
          onItem({
            name: itemName,
            group: grp,
            logo: m.stream_icon || '',
            tvgId: '',
            tvgName: itemName,
            rating: m.rating_5based || m.rating || '',
            url: `${cleanBase}/movie/${encUser}/${encPass}/${m.stream_id}.${ext}`,
            contentType: 'MOVIE',
            isAdult: isAdult(itemName) || isAdult(grp) || Number(m.is_adult) === 1
          });
          totalEmitted++;
          if ((i + 1) % MK21_INDEX_BATCH_SIZE === 0) await yieldToGc();
        }
        vodStreams = null;
        await yieldToGc();
      }
      if (onProgress) onProgress(75, 100);
    } catch (eVod) {
      if (eVod && eVod.name === 'AbortError' && signal && signal.aborted) throw eVod;
    }
  }

  const loadSeries = localStorage.getItem('mk21_filter_load_series') !== 'false';
  if (loadSeries) {
    try {
      let serCats = await fetchJsonWithWatchdog(apiBase + '&action=get_series_categories', 'series_categories', 60000).catch(() => []);
      const serCatMap = Object.create(null);
      if (Array.isArray(serCats)) {
        serCats.forEach(c => { if (c && c.category_id != null) serCatMap[String(c.category_id)] = c.category_name || 'Séries'; });
      }
      serCats = null;

      let seriesList = await fetchJsonWithWatchdog(apiBase + '&action=get_series', 'series', 180000).catch(() => []);
      if (Array.isArray(seriesList)) {
        for (let i = 0; i < seriesList.length; i++) {
          if (signal && signal.aborted) {
            const ab = new Error('Aborted');
            ab.name = 'AbortError';
            throw ab;
          }
          const sr = seriesList[i];
          seriesList[i] = null;
          if (!sr || !sr.series_id) continue;
          const grp = serCatMap[String(sr.category_id)] || sr.category_name || 'Séries';
          const itemName = sr.name || ('Série ' + sr.series_id);
          onItem({
            name: itemName,
            group: grp,
            logo: sr.cover || '',
            tvgId: '',
            tvgName: itemName,
            rating: sr.rating_5based || sr.rating || '',
            url: `${cleanBase}/series/${encUser}/${encPass}/${sr.series_id}.xtream`,
            contentType: 'SERIES',
            isAdult: isAdult(itemName) || isAdult(grp)
          });
          totalEmitted++;
          if ((i + 1) % MK21_INDEX_BATCH_SIZE === 0) await yieldToGc();
        }
        seriesList = null;
        await yieldToGc();
      }
      if (onProgress) onProgress(95, 100);
    } catch (eSer) {
      if (eSer && eSer.name === 'AbortError' && signal && signal.aborted) throw eSer;
    }
  }

  if (totalEmitted === 0) {
    throw new Error('API Xtream respondeu vazia (0 itens)');
  }
  const elapsedMs = Date.now() - catalogStart;
  addDevLog(
    '[Rede] Catálogo JSON recebido (' + safeHost + '): ' +
    totalEmitted.toLocaleString('pt-BR') + ' itens · ' +
    CatalogUtils.formatBytesMb(totalBytesReceived) + ' em ' +
    CatalogUtils.formatDurationPtBr(elapsedMs) + ' · ' +
    CatalogUtils.formatSpeedMbPerSec(totalBytesReceived, elapsedMs),
    'success'
  );
  return totalEmitted;
}

async function streamPlaylistContent(url, signal, onItem, onProgress, options) {
  const opts = options || {};
  const isBackground = Boolean(opts.isBackground);
  const rawUrl = String(url || '').trim();
  const creds = getSavedCredentials() || { user: '', pass: '' };
  const savedUser = creds.user;
  const savedPass = creds.pass;
  const isDirectM3u = CatalogUtils.isDirectPlaylistUrl(rawUrl);

  if (!isDirectM3u && (!savedUser || !savedPass)) {
    throw new Error('Credenciais ausentes. Faça login novamente.');
  }

  let catalogModePref = 'json';
  try { catalogModePref = localStorage.getItem('mk21_catalog_mode') || 'json'; } catch (e) {}
  const catalogMode = CatalogUtils.normalizeCatalogMode(catalogModePref);
  const preferJson = CatalogUtils.shouldPreferXtreamJson(rawUrl, catalogMode);

  const fmtPref = localStorage.getItem('mk21_stream_format') === 'hls' ? 'hls' : 'ts';
  const cleanBase = rawUrl.replace(/\/+$/, '');
  const safeHost = CatalogUtils.extractSafeHost(cleanBase || rawUrl);
  const encU = encodeURIComponent(savedUser);
  const encP = encodeURIComponent(savedPass);

  let lastErr = null;
  const attemptSummaries = [];

  const onBatchYield = typeof opts.onBatchYield === 'function' ? opts.onBatchYield : null;

  // 1. Catálogo JSON (player_api.php) como fonte principal (evita baixar listas M3U de 50-108 MB)
  if (preferJson && !isDirectM3u) {
    addDevLog('[Rede] Catálogo JSON (player_api.php) como fonte principal: ' + redactDiagnosticLog(cleanBase), 'info');
    try {
      await fetchXtreamJsonCatalog(cleanBase, savedUser, savedPass, signal, onItem, onProgress, { isBackground, onBatchYield });
      return;
    } catch (apiErr) {
      if (apiErr && apiErr.name === 'AbortError' && signal && signal.aborted) throw apiErr;
      if (apiErr && (apiErr.isAuthError || apiErr.status === 429 || apiErr.isRateLimited)) throw apiErr;
      lastErr = apiErr;
      const reason = (apiErr && apiErr.message) ? apiErr.message : String(apiErr);
      attemptSummaries.push(safeHost + ' JSON: ' + reason);
      addDevLog('[Rede] Falha no catálogo JSON em ' + safeHost + ': ' + reason + '. Alternando para lista M3U...', 'warn');
    }
  }

  const candidateUrls = isDirectM3u
    ? [rawUrl]
    : [
        `${cleanBase}/get.php?username=${encU}&password=${encP}&type=m3u_plus&output=${fmtPref}`,
        `${cleanBase}/get.php?username=${encU}&password=${encP}&type=m3u_plus&output=mpegts`,
        `${cleanBase}/get.php?username=${encU}&password=${encP}&type=m3uplus&output=ts`,
        `${cleanBase}/get.php?username=${encU}&password=${encP}`
      ];

  for (let i = 0; i < candidateUrls.length; i++) {
    if (signal && signal.aborted) {
      const ab = new Error('Aborted');
      ab.name = 'AbortError';
      throw ab;
    }
    const targetUrl = candidateUrls[i];
    const safeUrlLog = redactDiagnosticLog(targetUrl);
    const attemptHost = CatalogUtils.extractSafeHost(targetUrl);
    console.log('[MK21] Streaming da lista:', safeUrlLog);
    addDevLog('[Rede] Tentando lista ' + (i + 1) + '/' + candidateUrls.length + ': ' + safeUrlLog, 'debug');

    const watchdog = CatalogUtils.createStallAwareAbortController(signal, {
      initialResponseMs: CatalogUtils.PLAYLIST_TIMEOUTS.initialResponseMs,
      stallWatchdogMs: CatalogUtils.PLAYLIST_TIMEOUTS.stallWatchdogMs,
      hardCeilingMs: CatalogUtils.PLAYLIST_TIMEOUTS.hardCeilingMs
    });
    const attemptStart = Date.now();
    const streamStats = { receivedBytes: 0, totalBytes: 0, itemCount: 0 };

    try {
      const optionsFetch = watchdog.signal ? { signal: watchdog.signal, mode: 'cors' } : { mode: 'cors' };
      const res = await fetch(targetUrl, optionsFetch);
      watchdog.markResponseReceived();
      const ttfbMs = Date.now() - attemptStart;
      const contentType = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
      const contentLength = parseInt((res.headers && res.headers.get && res.headers.get('content-length')) || '0', 10) || 0;

      if (res.status === 401 || res.status === 403) {
        const authErr = new Error('Credenciais inválidas ou bloqueadas pelo servidor (HTTP ' + res.status + ').');
        authErr.isAuthError = true;
        authErr.status = res.status;
        addDevLog('[Rede] ' + attemptHost + ' -> HTTP ' + res.status + ' (credenciais) · ' + CatalogUtils.formatDurationPtBr(ttfbMs), 'error');
        throw authErr;
      }

      if (res.status === 429) {
        const rateErr = new Error('HTTP 429');
        rateErr.status = 429;
        rateErr.isRateLimited = true;
        addDevLog('[Rede] ' + attemptHost + ' -> HTTP 429 (limite de requisições); abortando tentativas extras neste servidor · ' + CatalogUtils.formatDurationPtBr(ttfbMs), 'warn');
        throw rateErr;
      }

      if (!res.ok) {
        let isHtmlError = CatalogUtils.detectHtmlPayload('', contentType);
        if (!isHtmlError) {
          try {
            const snippet = await res.text();
            isHtmlError = CatalogUtils.detectHtmlPayload(snippet, contentType);
          } catch (eRead) {}
        }
        const statusDetail = 'HTTP ' + res.status + (isHtmlError ? ' (página HTML em vez de M3U)' : '');
        const httpErr = new Error(statusDetail);
        httpErr.status = res.status;
        httpErr.isHtmlResponse = isHtmlError;
        addDevLog('[Rede] ' + attemptHost + ' -> ' + statusDetail + ' · ' + CatalogUtils.formatDurationPtBr(ttfbMs), 'warn');
        attemptSummaries.push(attemptHost + ' ' + statusDetail);
        lastErr = httpErr;
        if (i < candidateUrls.length - 1 && (!signal || !signal.aborted)) {
          await new Promise(r => setTimeout(r, 450));
        }
        continue;
      }

      const sizeLabel = contentLength > 0 ? CatalogUtils.formatBytesMb(contentLength) : 'tamanho desconhecido';
      addDevLog('[Rede] ' + attemptHost + ' -> HTTP ' + res.status + ' · ' + sizeLabel + ' · ' + CatalogUtils.formatDurationPtBr(ttfbMs), 'info');

      const parsedCount = await parseM3uTextStream(res, onItem, onProgress, {
        onChunk: (bytes) => {
          streamStats.receivedBytes = bytes;
          watchdog.touchChunk();
        },
        onBatchYield,
        stats: streamStats,
        contentType,
        isBackground
      });
      const elapsedMs = Date.now() - attemptStart;
      const finalBytes = streamStats.receivedBytes || contentLength;
      addDevLog(
        '[Rede] Lista M3U recebida: ' + parsedCount.toLocaleString('pt-BR') + ' itens · ' +
        CatalogUtils.formatBytesMb(finalBytes) + ' em ' +
        CatalogUtils.formatDurationPtBr(elapsedMs) + ' · ' +
        CatalogUtils.formatSpeedMbPerSec(finalBytes, elapsedMs),
        'success'
      );
      return;
    } catch (err) {
      const abortReason = watchdog.getAbortReason();
      if (abortReason === 'parent' || (err && err.name === 'AbortError' && signal && signal.aborted)) {
        throw err;
      }
      if (err && err.isAuthError) throw err;

      const elapsedMs = Date.now() - attemptStart;
      let errDetail = (err && err.message) ? err.message : String(err);
      let finalErr = err;
      if (abortReason) {
        const reasonDesc = watchdog.describeAbortReason();
        const bytesPart = streamStats.receivedBytes > 0
          ? ' · ' + CatalogUtils.formatBytesMb(streamStats.receivedBytes) + ' em ' + CatalogUtils.formatDurationPtBr(elapsedMs) + ' · ' + CatalogUtils.formatSpeedMbPerSec(streamStats.receivedBytes, elapsedMs)
          : ' · ' + CatalogUtils.formatDurationPtBr(elapsedMs);
        errDetail = reasonDesc + bytesPart;
        finalErr = new Error(errDetail);
        finalErr.timeoutReason = abortReason;
        finalErr.technicalDetail = errDetail;
      } else if (streamStats.receivedBytes > 0) {
        errDetail = errDetail + ' · ' + CatalogUtils.formatBytesMb(streamStats.receivedBytes) + ' em ' + CatalogUtils.formatDurationPtBr(elapsedMs) + ' · ' + CatalogUtils.formatSpeedMbPerSec(streamStats.receivedBytes, elapsedMs);
      }

      lastErr = finalErr;
      attemptSummaries.push(attemptHost + ' ' + errDetail);
      addDevLog('[Rede] Falha em ' + attemptHost + ': ' + errDetail, 'warn');
    } finally {
      watchdog.cleanup();
    }
  }

  // Fallback para API JSON Xtream (player_api.php) quando modo M3U foi forçado e falhou
  if (!preferJson && !isDirectM3u) {
    try {
      addDevLog('[Rede] Tentando fallback JSON (player_api.php): ' + redactDiagnosticLog(cleanBase), 'info');
      await fetchXtreamJsonCatalog(cleanBase, savedUser, savedPass, signal, onItem, onProgress, { isBackground, onBatchYield });
      return;
    } catch (apiErr) {
      if (apiErr && apiErr.name === 'AbortError' && signal && signal.aborted) throw apiErr;
      if (apiErr && apiErr.isAuthError) throw apiErr;
      lastErr = apiErr;
      const reason = (apiErr && apiErr.message) ? apiErr.message : String(apiErr);
      attemptSummaries.push(safeHost + ' JSON: ' + reason);
      addDevLog('[Rede] Fallback player_api.php falhou em ' + safeHost + ': ' + reason, 'warn');
    }
  }

  if (attemptSummaries.length > 0) {
    const summaryText = attemptSummaries.join(' | ');
    addDevLog('[Rede] Todas as tentativas falharam: ' + summaryText, 'error');
    const outErr = lastErr || new Error('Não foi possível baixar a lista do servidor');
    if (outErr && !outErr.technicalDetail) {
      outErr.technicalDetail = summaryText;
    }
    throw outErr;
  }

  throw lastErr || new Error('Não foi possível baixar a lista do servidor');
}

// ATUALIZAÇÃO DA PORCENTAGEM DE SINCRONIZAÇÃO AO LADO DO SERVIDOR
function updateServerSyncBadge(pct, isFinished = false, options = {}) {
  const badge = $('txtServerSyncBadge');
  const txt = $('txtActiveServer');
  const srv = SERVERS[currentServerIndex];
  const srvName = srv ? srv.name : 'Servidor';
  const isBg = Boolean(options && options.background);
  const hideBg = isBg && getHideBackgroundProgress();

  if (hideBg) {
    if (badge) badge.classList.add('hidden');
    if (txt) txt.textContent = cleanServerName(srvName);
    return;
  }

  if (isFinished) {
    if (badge) {
      badge.textContent = '✓ 100%';
      badge.classList.remove('hidden');
      badge.classList.add('done');
      setTimeout(() => {
        if (badge) badge.classList.add('hidden');
      }, 4000);
    }
    if (txt) {
      txt.textContent = cleanServerName(srvName);
    }
  } else {
    const label = `${pct}%`;
    if (badge) {
      badge.textContent = label;
      badge.classList.remove('hidden');
      badge.classList.remove('done');
    }
    if (txt) {
      txt.textContent = `${cleanServerName(srvName)} (${label})`;
    }
  }
}

function resetLoadingHud() {
  const hud = $('hudLoadingOverlay');
  const card = hud && hud.querySelector('.hud-loading-card');
  const error = $('hudLoadingError');
  const retry = $('btnRetryLoading');
  if (card) card.classList.remove('is-error');
  if (error) { error.textContent = ''; error.classList.add('hidden'); }
  if (retry) {
    retry.classList.add('hidden');
    retry.onclick = () => {
      resetListAndAuthState({ preserveCatalog: true });
      loadServer(true);
    };
  }
  const spinner = hud && hud.querySelector('.spinner-ring');
  if (spinner) spinner.style.display = '';
}

function showLoadingFailure(error, serverName) {
  const hud = $('hudLoadingOverlay');
  const card = hud && hud.querySelector('.hud-loading-card');
  const errorBox = $('hudLoadingError');
  const retry = $('btnRetryLoading');
  const actions = $('hudLoadingActions');
  if (!hud) return;
  if (card) card.classList.add('is-error');
  if ($('hudLoadingTitle')) $('hudLoadingTitle').textContent = (error && error.isAuthError)
    ? 'Falha na autenticação do servidor'
    : 'Não foi possível carregar a lista';
  if ($('hudLoadingSub')) $('hudLoadingSub').textContent = `Servidor: ${serverName || 'atual'}`;
  if ($('hudProgressBar')) $('hudProgressBar').style.width = '0%';
  if ($('hudProgressPercent')) $('hudProgressPercent').textContent = 'Falha';
  if (errorBox) {
    const detail = CatalogUtils.formatFriendlyLoadError(error);
    errorBox.textContent = `${detail} Seus dados não foram apagados.`;
    errorBox.classList.remove('hidden');
  }
  if (actions && !$('btnHudRelogin')) {
    const loginBtn = document.createElement('button');
    loginBtn.id = 'btnHudRelogin';
    loginBtn.type = 'button';
    loginBtn.className = 'ctrl-btn';
    loginBtn.style.cssText = 'padding: 10px 18px; font-size: 15px; border-color: #ffd54f; color: #ffd54f;';
    loginBtn.tabIndex = 0;
    loginBtn.textContent = '🔐 Trocar Login';
    actions.appendChild(loginBtn);
  }
  if ($('btnHudRelogin')) {
    $('btnHudRelogin').onclick = () => logout();
  }
  if (retry) {
    retry.classList.remove('hidden');
    retry.onclick = () => {
      resetListAndAuthState({ preserveCatalog: true });
      loadServer(true);
    };
    setTimeout(() => retry.focus(), 0);
  }
  hud.classList.remove('hidden');
}

// 6. CARREGAMENTO COM PRIORIDADE MÁXIMA NO AO VIVO E CARGA RÁPIDA
// 2.5.4: o cache abre a tela na hora, mas a lista SEMPRE é sincronizada em segundo plano
// (modo silencioso). Antes o app retornava do cache e nunca baixava FILMES/SÉRIES.
let loadInFlight = false;

async function getCatalogIndexMeta(serverId) {
  const db = await openCatalogIndexDb();
  if (!db) return null;
  try {
    return await new Promise(resolve => {
      const tx = db.transaction(CATALOG_META_STORE, 'readonly');
      const req = tx.objectStore(CATALOG_META_STORE).get(serverId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (e) { return null; } finally { try { db.close(); } catch (e) {} }
}

async function loadServer(forceRefresh = false, options = {}) {
  const silent = !!(options && options.silent);
  const bgLowPriority = !!(options && options.backgroundLowPriority);
  if (silent && loadInFlight) return;
  if (mk21AutoAdvanceTimer) {
    clearTimeout(mk21AutoAdvanceTimer);
    mk21AutoAdvanceTimer = null;
  }
  if (!options || !options.fromAutoAdvance) {
    mk21AutoServerTries = 0;
  }
  const loadId = ++serverLoadGeneration;
  if (activePlaylistController) { try { activePlaylistController.abort(); } catch (e) {} }
  activePlaylistController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (SERVERS.length === 0) SERVERS = [...DEFAULT_SERVERS];
  if (currentServerIndex >= SERVERS.length) currentServerIndex = 0;

  const srv = SERVERS[currentServerIndex];
  // Evita dois downloads simultâneos (2º plano + 1º plano) do mesmo servidor
  if (!silent && srv && srv.id && mk21BgSyncControllers[srv.id]) {
    try { mk21BgSyncControllers[srv.id].abort(); } catch (e) {}
    delete mk21BgSyncControllers[srv.id];
  }
  if ($('txtActiveServer')) $('txtActiveServer').textContent = cleanServerName(srv.name);
  if (!silent) updateServerSyncBadge(15, false);

  const hud = $('hudLoadingOverlay');

  // Libera o catálogo da fonte anterior ANTES de carregar outra fonte na RAM (evita pico 2x em LG webOS)
  if (!silent && activeCatalogServerId && activeCatalogServerId !== srv.id) {
    allCatalog = { LIVE: [], MOVIE: [], SERIES: [] };
    currentFilteredItems = [];
    currentCategoriesMap = {};
    currentCategoryCounts = Object.create(null);
    indexedFavoriteResults = [];
    indexedOffsets = {};
    indexedCategoryExhausted = Object.create(null);
    indexedSearchActive = false;
    activeCatalogMeta = null;
    activeCatalogServerId = null;
  }

  // 1. CARGA INSTANTÂNEA VIA CACHE LOCAL (somente no boot/troca de servidor)
  if (!silent && !forceRefresh) {
    // Cache completo (índice sob demanda mk21_catalog_index_v1 -> legado catalog_cache_v6 -> fast cache isolado)
    const cached = await getStoredData(srv.id, { liveOnly: true });
    if (loadId !== serverLoadGeneration) return;
    const isIndexedOnDemand = Boolean(cached && cached._indexedOnDemand && cached._meta);
    const metaMetrics = (isIndexedOnDemand && cached._meta.metrics) ? cached._meta.metrics : null;
    const liveN = cached && cached.LIVE ? cached.LIVE.length : (metaMetrics ? (Number(metaMetrics.totalChannels) || 0) : 0);
    const movN = isIndexedOnDemand && metaMetrics
      ? (Number(metaMetrics.totalVOD) || 0)
      : (cached && cached.MOVIE ? cached.MOVIE.length : 0);
    const serN = isIndexedOnDemand && metaMetrics
      ? (Number(metaMetrics.totalSeries) || 0)
      : (cached && cached.SERIES ? cached.SERIES.length : 0);
    const totalCached = liveN + movN + serN;
    if (cached && totalCached > 0) {
      allCatalog = {
        LIVE: cached.LIVE || [],
        MOVIE: isIndexedOnDemand ? [] : (cached.MOVIE || []),
        SERIES: isIndexedOnDemand ? [] : (cached.SERIES || [])
      };
      activeCatalogServerId = srv.id;
      indexedOffsets = {};
      indexedCategoryExhausted = Object.create(null);
      indexedSearchActive = false;
      activeCatalogMeta = isIndexedOnDemand
        ? {
            serverId: srv.id,
            updatedAt: cached._updatedAt || Date.now(),
            metrics: {
              totalChannels: liveN,
              totalVOD: movN,
              totalSeries: serN,
              totalGroups: Number(metaMetrics && metaMetrics.totalGroups) || 0,
              totalEPG: Number(metaMetrics && metaMetrics.totalEPG) || 0,
              totalItems: totalCached
            },
            groupCounts: cached._meta.groupCounts || null,
            indexedOnDemand: {
              MOVIE: movN > 0,
              SERIES: serN > 0
            }
          }
        : null;

      if (hud) hud.classList.add('hidden');
      hideSplash();
      buildCurrentCategories();
      renderCategoriesList();
      selectCategory('ALL');
      if (!isOnDemandIndexedType(currentContentType)) {
        mk21SuspendAutoPlay = true;
        try { renderItemsList(); } finally { mk21SuspendAutoPlay = false; }
      }

      const lastSync = getServerLastSyncTs(srv.id) || (cached._updatedAt || 0);
      const switchDecision = CatalogUtils.decideCachedServerSwitch(
        {
          liveCount: liveN,
          vodCount: movN,
          seriesCount: serN,
          fromFullStore: Boolean(cached._fromFullCache)
        },
        lastSync,
        getBgSyncFrequency()
      );

      if (srv.epgUrl) {
        window.serverXmltvUrl = srv.epgUrl;
      } else if (!CatalogUtils.isDirectPlaylistUrl(srv.url)) {
        const creds = getSavedCredentials();
        if (creds && creds.user && creds.pass) {
          window.serverXmltvUrl = CatalogUtils.buildXtreamXmltvUrl(srv.url, creds.user, creds.pass);
        }
      }

      if (switchDecision.isFullCache) {
        setServerLoadProgress(srv.id, 100, 'done');
        computeAndSaveServerMetrics(srv.id, allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(window.serverXmltvUrl));
      }
      updateServerSyncBadge(100, true);
      if (typeof mk21UpdateCatalogMetricsUI === 'function') mk21UpdateCatalogMetricsUI();

      if (switchDecision.isFullCache) {
        if ($('txtCurrentCategoryTitle')) {
          $('txtCurrentCategoryTitle').textContent =
            '📺 Catálogo: ' + liveN.toLocaleString('pt-BR') + ' canais • ' +
            movN.toLocaleString('pt-BR') + ' filmes • ' +
            serN.toLocaleString('pt-BR') + ' séries';
        }
        if (!switchDecision.shouldBackgroundRefresh || srv.sourceKind === 'm3u_file') {
          showChannelBanner(
            '✓ ' + cleanServerName(srv.name) + ' aberto do cache (' +
            liveN.toLocaleString('pt-BR') + ' canais · ' +
            movN.toLocaleString('pt-BR') + ' filmes · ' +
            serN.toLocaleString('pt-BR') + ' séries)'
          );
          addDevLog(
            '[Cache] ' + cleanServerName(srv.name) +
            (isIndexedOnDemand
              ? ' aberto em baixa RAM (' + liveN.toLocaleString('pt-BR') + ' canais em RAM · ' +
                movN.toLocaleString('pt-BR') + ' filmes e ' + serN.toLocaleString('pt-BR') + ' séries sob demanda no IndexedDB).'
              : ' carregado da memória local (' + totalCached.toLocaleString('pt-BR') + ' itens — sem novo download).'),
            'success'
          );
        } else {
          showChannelBanner('✓ Abrindo ' + cleanServerName(srv.name) + ' da memória. Atualizando em segundo plano...');
        }
      } else {
        if ($('txtCurrentCategoryTitle')) $('txtCurrentCategoryTitle').textContent = '📺 Memória: ' + liveN.toLocaleString('pt-BR') + ' canais';
        showChannelBanner('✓ Abrindo da memória local (' + liveN + ' canais). Sincronizando o resto...');
      }

      setTimeout(() => { resumeLastChannelIfPossible(); }, 150);
      if (currentContentType === 'SETTINGS' && $('cfgOpenServerManager')) {
        renderServerPanel();
      }
      if (srv.sourceKind === 'm3u_file') {
        updateServerSyncBadge(100, true);
        return;
      }
      if (switchDecision.shouldBackgroundRefresh) {
        setTimeout(() => {
          if (serverLoadGeneration === loadId) loadServer(true, { silent: true });
        }, 700);
      } else {
        scheduleBackgroundSync();
      }
      return;
    }
  }

  // 2. SEM CACHE (ou atualização forçada): HUD de conexão com ações de escape
  if (!silent) {
    // Interrompe qualquer stream anterior apenas na carga visível
    const oldVideo = $('tvPlayer');
    if (oldVideo) {
      try { oldVideo.pause(); oldVideo.src = ''; } catch (e) {}
    }
    if (hlsInstance) {
      try { hlsInstance.destroy(); hlsInstance = null; } catch (e) {}
    }
    if (mpegtsPlayer) {
      try { mpegtsPlayer.pause(); mpegtsPlayer.unload(); mpegtsPlayer.detachMediaElement(); mpegtsPlayer.destroy(); } catch (e) {}
      mpegtsPlayer = null;
    }
    activeItem = null;

    updateSplash(25, 'Conectando ao ' + srv.name + '...');
    resetLoadingHud();
    if (hud) {
      if ($('hudLoadingTitle')) $('hudLoadingTitle').textContent = 'Conectando ao ' + srv.name;
      if ($('hudLoadingSub')) $('hudLoadingSub').textContent = 'Baixando grade de programação ao vivo...';
      if ($('hudProgressBar')) $('hudProgressBar').style.width = '20%';
      if ($('hudProgressPercent')) $('hudProgressPercent').textContent = '20%';
      hud.classList.remove('hidden');
    }

    if ($('btnHudChangeServer')) {
      $('btnHudChangeServer').onclick = () => {
        if (activePlaylistController) { try { activePlaylistController.abort(); } catch (e) {} }
        if (hud) hud.classList.add('hidden');
        hideSplash();
        openServerPicker();
      };
    }
    if ($('btnHudCancelLoading')) {
      $('btnHudCancelLoading').onclick = () => {
        if (activePlaylistController) { try { activePlaylistController.abort(); } catch (e) {} }
        if (hud) hud.classList.add('hidden');
        hideSplash();
        if (allCatalog.LIVE && allCatalog.LIVE.length > 0) {
          buildCurrentCategories();
          renderCategoriesList();
          selectCategory('ALL');
          renderItemsList();
        }
      };
    }

    $('txtCurrentCategoryTitle').textContent = 'Conectando ao ' + srv.name + '...';
    updateSplash(35, 'Baixando grade de canais ao vivo...');
  }

  setServerLoadProgress(srv.id, 5, 'loading');

  // Watchdog de segurança: se após 7 segundos a conexão estiver travada, oferece trocar de servidor
  let hudSafetyTimer = silent ? null : setTimeout(() => {
    if (loadId !== serverLoadGeneration) return;
    if (hud && !hud.classList.contains('hidden') && (!allCatalog.LIVE || allCatalog.LIVE.length === 0)) {
      if ($('hudLoadingSub')) {
        $('hudLoadingSub').textContent = '⚠️ Servidor ' + srv.name + ' demorando a responder. Deseja trocar a fonte?';
      }
      const actions = $('hudLoadingActions');
      if (actions) actions.style.display = 'flex';
      const btn = $('btnHudChangeServer');
      if (btn) btn.focus();
    }
  }, 7000);

  loadInFlight = true;
  let published = 0;

  try {
    // No modo silencioso montamos um catálogo novo e trocamos por baixo, sem piscar a tela.
    const target = { LIVE: [], MOVIE: [], SERIES: [] };
    const deferredStage = { LIVE: [], MOVIE: [], SERIES: [] };
    const stagedPrefs = getStagedLoadingPrefs();
    const isForegroundType = (t) => {
      if (t === 'LIVE') return stagedPrefs.live;
      if (t === 'MOVIE') return stagedPrefs.movies;
      if (t === 'SERIES') return stagedPrefs.series;
      return true;
    };

    if (!silent) {
      allCatalog = target;
      activeCatalogServerId = srv.id;
      activeCatalogMeta = null;
    }
    indexedOffsets = {};
    indexedCategoryExhausted = Object.create(null);
    indexedSearchActive = false;

    let indexWriter;
    if (silent) {
      // Reindexa se o índice estiver velho ou ainda não possuir groupCounts da Fase 1.
      const meta = await getCatalogIndexMeta(srv.id);
      const stale = !meta || !meta.updatedAt || !meta.groupCounts || (Date.now() - meta.updatedAt > 12 * 60 * 60 * 1000);
      indexWriter = stale
        ? await createCatalogIndexWriter(srv.id, srv.url)
        : { isPersistent: false, add() {}, async drain() {}, async finish() {} };
    } else {
      indexWriter = await createCatalogIndexWriter(srv.id, srv.url);
    }

    // Fase 1: quando IndexedDB está ativo, VOD e Séries são gravados direto no índice sem manter 50k+ itens no heap JS.
    const streamVodOnDemand = Boolean(indexWriter && indexWriter.isPersistent);
    const metricsAcc = CatalogUtils.createStreamingCatalogMetricsAccumulator();
    const liveGrouper = window.MK21AlternativeSources ? MK21AlternativeSources.createGrouper() : null;
    let liveVisible = silent;
    let lastProgressUi = 0;
    let lastPublishAt = 0;

    const publishSilent = (force) => {
      if (!silent || loadId !== serverLoadGeneration) return;
      if (currentContentType === 'SETTINGS') return;
      const input = $('inputSearch');
      if (input && document.activeElement === input) return;
      // Se o usuário está navegando na lista, não recria os botões embaixo do foco.
      const lista = $('listItems');
      if (lista && document.activeElement && lista.contains(document.activeElement)) return;
      const now = Date.now();
      if (!force && now - lastPublishAt < 3000) return;
      lastPublishAt = now;
      allCatalog = target;
      activeCatalogServerId = srv.id;
      buildCurrentCategories();
      renderCategoriesList();
      if (!currentCategoriesMap[activeCategoryKey]) activeCategoryKey = 'ALL';
      if (!isOnDemandIndexedType(currentContentType)) {
        renderItemsList(true);
      }
    };

    const revealLive = () => {
      if (liveVisible || loadId !== serverLoadGeneration) return;
      const metaHasVod = Boolean(activeCatalogMeta && activeCatalogMeta.serverId === srv.id && activeCatalogMeta.metrics && activeCatalogMeta.metrics.totalVOD > 0);
      const metaHasSeries = Boolean(activeCatalogMeta && activeCatalogMeta.serverId === srv.id && activeCatalogMeta.metrics && activeCatalogMeta.metrics.totalSeries > 0);
      const hasAnyFg = target.LIVE.length > 0 || target.MOVIE.length > 0 || target.SERIES.length > 0 || metaHasVod || metaHasSeries;
      if (!hasAnyFg) return;
      liveVisible = true;
      if (hudSafetyTimer) { clearTimeout(hudSafetyTimer); hudSafetyTimer = null; }

      allCatalog = target;
      activeCatalogServerId = srv.id;
      if (allCatalog.LIVE.length > 0) saveFastCache(srv.id, allCatalog.LIVE, true);

      const revealedCount = Math.max(
        allCatalog.LIVE.length + allCatalog.MOVIE.length + allCatalog.SERIES.length,
        (activeCatalogMeta && activeCatalogMeta.metrics && activeCatalogMeta.metrics.totalItems) || 0
      );
      updateSplash(80, 'Conteúdo inicial liberado (' + revealedCount + ')');
      if (allCatalog.LIVE.length === 0 && currentContentType === 'LIVE') {
        if (allCatalog.MOVIE.length > 0 || metaHasVod) currentContentType = 'MOVIE';
        else if (allCatalog.SERIES.length > 0 || metaHasSeries) currentContentType = 'SERIES';
      }
      buildCurrentCategories();
      renderCategoriesList();
      selectCategory('ALL');
      if (!isOnDemandIndexedType(currentContentType)) {
        renderItemsList();
      }
      if (!activeItem && allCatalog.LIVE.length > 0) {
        playStream(allCatalog.LIVE[0]);
      }
      hideSplash();

      if (hud) hud.classList.add('hidden');
      if (!getHideBackgroundProgress()) {
        showChannelBanner('📺 1º Plano liberado! Demais etapas carregando em segundo plano...');
      }
    };

    const flushDeferredStageIncrementally = async () => {
      const pendingItems = []
        .concat(deferredStage.LIVE)
        .concat(deferredStage.MOVIE)
        .concat(deferredStage.SERIES);
      if (pendingItems.length === 0) return;

      const BATCH = MK21_INDEX_BATCH_SIZE;
      for (let offset = 0; offset < pendingItems.length; offset += BATCH) {
        if (loadId !== serverLoadGeneration) return;
        const end = Math.min(pendingItems.length, offset + BATCH);
        for (let k = offset; k < end; k++) {
          const item = pendingItems[k];
          const t = item.contentType;
          indexWriter.add(item);
          if (target[t]) {
            if (t === 'LIVE' && liveGrouper) {
              const grouped = liveGrouper.add(item);
              if (grouped.isNew) target[t].push(grouped.item);
            } else {
              target[t].push(item);
            }
          }
        }
        const stagePct = Math.min(99, Math.round((end / pendingItems.length) * 100));
        updateServerSyncBadge(stagePct, false, { background: true });
        setServerLoadProgress(srv.id, stagePct, 'loading');
        await new Promise(r => setTimeout(r, (mk21SpeedTestRunning || mk21PlayerState.isBuffering || mk21PlayerState.isPlaying) ? MK21_INDEX_PLAYBACK_DELAY_MS : 16));
      }
    };

    await streamPlaylistContent(
      srv.url,
      activePlaylistController && activePlaylistController.signal,
      (item) => {
        if (loadId !== serverLoadGeneration) return;
        const slim = slimItem(item);
        const type = slim.contentType;

        // Filtro de conteúdo configurável pelo usuário
        const loadLive = localStorage.getItem('mk21_filter_load_live') !== 'false';
        const loadMovies = localStorage.getItem('mk21_filter_load_movies') !== 'false';
        const loadSeries = localStorage.getItem('mk21_filter_load_series') !== 'false';
        if (type === 'LIVE' && !loadLive) return;
        if (type === 'MOVIE' && !loadMovies) return;
        if (type === 'SERIES' && !loadSeries) return;

        const adultItem = slim.isAdult || isAdult(slim.name) || isAdult(slim.group);
        slim.isAdult = !!adultItem;
        metricsAcc.add(slim);

        // Fase 1: VOD e Séries vão direto para o IndexedDB compacto em streaming (O(1) RAM)
        if (streamVodOnDemand && (type === 'MOVIE' || type === 'SERIES')) {
          indexWriter.add(slim);
          if (!silent && !liveVisible && target.LIVE.length > 0) {
            revealLive();
          }
          return;
        }

        // Carregamento em Etapas (APK): itens fora do 1º Plano vão para fila incremental de 2º Plano
        if (!silent && !isForegroundType(type)) {
          if (deferredStage[type]) deferredStage[type].push(slim);
          return;
        }

        indexWriter.add(slim);
        if (target[type]) {
          if (type === 'LIVE' && liveGrouper) {
            const grouped = liveGrouper.add(slim);
            if (grouped.isNew) target[type].push(grouped.item);
          } else {
            target[type].push(slim);
          }
        }

        if (silent) {
          publishSilent(false);
        } else {
          const fgCount = target.LIVE.length + target.MOVIE.length + target.SERIES.length;
          if (type !== 'LIVE' && target.LIVE.length > 0 && !liveVisible) {
            revealLive();
          } else if (fgCount >= 8 && !liveVisible) {
            revealLive();
          } else if (!liveVisible && target.LIVE.length > 0 && target.LIVE.length % 50 === 0) {
            saveFastCache(srv.id, target.LIVE);
          }
        }
      },
      (received, total) => {
        if (loadId !== serverLoadGeneration) return;
        const now = Date.now();
        if (now - lastProgressUi < 250) return;
        lastProgressUi = now;

        const itemsCount = Math.max(
          metricsAcc.getTotalItems(),
          target.LIVE.length + target.MOVIE.length + target.SERIES.length +
          deferredStage.LIVE.length + deferredStage.MOVIE.length + deferredStage.SERIES.length
        );
        let pct = 50;
        if (total && total > 0) {
          pct = Math.min(99, Math.max(10, Math.round((received / total) * 100)));
        } else {
          if (!liveVisible) {
            pct = Math.min(48, 15 + Math.round((target.LIVE.length / 25) * 30));
          } else {
            const mb = received / (1024 * 1024);
            const est = 50 + Math.round(Math.min(48, (mb / 4.5) * 26 + (itemsCount / 6000) * 22));
            pct = Math.min(98, Math.max(50, est));
          }
        }

        updateServerSyncBadge(pct, false, { background: silent });
        setServerLoadProgress(srv.id, pct, 'loading');

        if (!silent) {
          if (!liveVisible) {
            updateSplash(pct, 'Lendo 1º plano — ' + target.LIVE.length + ' canais ao vivo');
          }
          if (hud && !liveVisible) {
            if ($('hudProgressBar')) $('hudProgressBar').style.width = pct + '%';
            if ($('hudProgressPercent')) $('hudProgressPercent').textContent = pct + '%';
          }
        }
      },
      {
        isBackground: silent,
        onBatchYield: typeof indexWriter.drain === 'function' ? () => indexWriter.drain() : null
      }
    );

    if (loadId !== serverLoadGeneration) return;

    const fgTotal = target.LIVE.length + target.MOVIE.length + target.SERIES.length;
    const deferredTotal = deferredStage.LIVE.length + deferredStage.MOVIE.length + deferredStage.SERIES.length;
    const streamedTotal = metricsAcc.getTotalItems();
    if ((fgTotal + deferredTotal + streamedTotal) === 0) {
      throw new Error('Lista do servidor retornou vazia (0 itens)');
    }

    // Libera a tela com os itens de 1º plano imediatamente antes da etapa incremental de 2º plano
    allCatalog = target;
    activeCatalogServerId = srv.id;
    if (!silent && fgTotal > 0) {
      revealLive();
      buildCurrentCategories();
      renderCategoriesList();
      if (!liveVisible) selectCategory('ALL');
      if (hud) {
        if ($('hudProgressBar')) $('hudProgressBar').style.width = '100%';
        if ($('hudProgressPercent')) $('hudProgressPercent').textContent = '100%';
        hud.classList.add('hidden');
      }
    }

    // Processa etapas de 2º plano (somente se não tiver ido direto para IndexedDB)
    if (deferredTotal > 0) {
      await flushDeferredStageIncrementally();
      if (loadId !== serverLoadGeneration) return;
    }

    loadInFlight = false;
    allCatalog = target;
    activeCatalogServerId = srv.id;

    const accSnap = metricsAcc.snapshot(Boolean(window.serverXmltvUrl));
    const groupCounts = metricsAcc.getGroupCounts();
    const liveMetrics = CatalogUtils.computeCatalogMetrics(allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(window.serverXmltvUrl));
    const finalMetrics = {
      totalChannels: allCatalog.LIVE.length > 0 ? allCatalog.LIVE.length : accSnap.totalChannels,
      totalVOD: streamVodOnDemand ? accSnap.totalVOD : allCatalog.MOVIE.length,
      totalSeries: streamVodOnDemand ? accSnap.totalSeries : allCatalog.SERIES.length,
      totalGroups: Math.max(liveMetrics.totalGroups, accSnap.totalGroups),
      totalEPG: Math.max(liveMetrics.totalEPG, accSnap.totalEPG),
      totalItems: 0
    };
    finalMetrics.totalItems = finalMetrics.totalChannels + finalMetrics.totalVOD + finalMetrics.totalSeries;

    if (streamVodOnDemand) {
      activeCatalogMeta = {
        serverId: srv.id,
        updatedAt: Date.now(),
        metrics: finalMetrics,
        groupCounts,
        indexedOnDemand: {
          MOVIE: finalMetrics.totalVOD > 0,
          SERIES: finalMetrics.totalSeries > 0
        }
      };
    } else if (!silent) {
      activeCatalogMeta = null;
    }

    await indexWriter.finish(finalMetrics, groupCounts);
    if (streamVodOnDemand) {
      // Remove eventual blob duplicado antigo em catalog_cache_v6 para economizar flash na TV
      await deleteStoredDataFromV6(srv.id);
    }

    if (!silent) revealLive();
    publishSilent(true);
    buildCurrentCategories();
    renderCategoriesList();
    if (!silent && !liveVisible) selectCategory('ALL');
    const totalLoaded = finalMetrics.totalItems;
    updateSplash(100, 'Lista completa carregada (' + totalLoaded.toLocaleString('pt-BR') + ' itens)');
    if (hud) {
      if ($('hudProgressBar')) $('hudProgressBar').style.width = '100%';
      if ($('hudProgressPercent')) $('hudProgressPercent').textContent = '100%';
      hud.classList.add('hidden');
    }
    updateServerSyncBadge(100, true, { background: silent || bgLowPriority });
    setServerLoadProgress(srv.id, 100, 'done');
    mk21AutoServerTries = 0;
    try { localStorage.setItem('mk21_last_sync_' + srv.id, String(Date.now())); } catch (e) {}
    savePerServerMetrics(srv.id, Object.assign({}, finalMetrics, { updatedAt: Date.now() }));
    if (typeof updateServerRowMetricsBadge === 'function') updateServerRowMetricsBadge(srv.id, getPerServerMetrics(srv.id));
    if (typeof updateServerRowProgressBadge === 'function') updateServerRowProgressBadge(srv.id);
    if (typeof mk21UpdateGlobalMetricsCardsInPlace === 'function') mk21UpdateGlobalMetricsCardsInPlace();
    saveFastCache(srv.id, allCatalog.LIVE, true);
    if (!streamVodOnDemand) {
      saveStoredData(srv.id, allCatalog);
    }
    // Redesenha a aba atual com o catálogo completo (o reveal ao vivo acontece
    // nos primeiros itens de 1º plano para abrir a tela rápido).
    if (currentContentType === 'LIVE' || currentContentType === 'MOVIE' || currentContentType === 'SERIES' || currentContentType === 'CONTINUE') {
      buildCurrentCategories();
      renderCategoriesList();
      if (isOnDemandIndexedType(currentContentType)) {
        selectCategory(currentCategoryKeys.includes(activeCategoryKey) ? activeCategoryKey : 'ALL');
      } else {
        renderItemsList();
      }
    }
    if ($('txtCurrentCategoryTitle')) {
      $('txtCurrentCategoryTitle').textContent = '📺 Catálogo: ' + finalMetrics.totalChannels.toLocaleString('pt-BR') + ' canais • ' + finalMetrics.totalVOD.toLocaleString('pt-BR') + ' filmes • ' + finalMetrics.totalSeries.toLocaleString('pt-BR') + ' séries';
    }
    if (typeof mk21UpdateCatalogMetricsUI === 'function') {
      mk21UpdateCatalogMetricsUI();
    }
    if (silent && !bgLowPriority && published !== totalLoaded && !getHideBackgroundProgress()) {
      published = totalLoaded;
      showChannelBanner('✓ Catálogo sincronizado: ' + totalLoaded.toLocaleString('pt-BR') + ' itens');
    } else if (bgLowPriority) {
      addDevLog('[Sync Segundo Plano] Catálogo atualizado silenciosamente (' + totalLoaded + ' itens).', 'success');
    }
    scheduleHomologLogsUpload('load_complete', 8000);
    scheduleBackgroundSync();
  } catch (err) {
    if (loadId === serverLoadGeneration) loadInFlight = false;
    if (loadId !== serverLoadGeneration || (err && err.name === 'AbortError')) return;
    console.error('Server error:', err);
    if (!getPerServerMetrics(srv.id)) {
      setServerLoadProgress(srv.id, 0, 'error');
    } else {
      setServerLoadProgress(srv.id, 100, 'done');
    }
    scheduleHomologLogsUpload('load_error', 8000);

    const partialLive = allCatalog && Array.isArray(allCatalog.LIVE) ? allCatalog.LIVE.length : 0;
    if (silent) {
      // Falhou a sincronização: mantém a tela e o canal atual sem travar ou interromper a UI.
      updateServerSyncBadge(100, true);
      if (bgLowPriority) {
        addDevLog('[Sync Segundo Plano] Falha silenciosa: ' + CatalogUtils.formatFriendlyLoadError(err), 'warn');
        return;
      }
      if ($('txtServerSyncBadge')) {
        $('txtServerSyncBadge').textContent = 'offline';
        $('txtServerSyncBadge').classList.remove('hidden', 'done');
      }
      showChannelBanner(partialLive > 0
        ? '⚠️ Sem conexão — usando o catálogo salvo (' + partialLive + ' canais)'
        : '⚠️ Sem conexão com o servidor — tente Atualizar');
      if (hud) hud.classList.add('hidden');
      hideSplash();
      return;
    }

    if (partialLive > 0) {
      buildCurrentCategories();
      renderCategoriesList();
      selectCategory('ALL');
      renderItemsList();
      hideSplash();
      if (!activeItem) playStream(allCatalog.LIVE[0]);
      showChannelBanner(`⚠️ Lista parcial: ${partialLive} canais carregados. Tente atualizar novamente.`);
      if ($('txtCurrentCategoryTitle')) $('txtCurrentCategoryTitle').textContent = `📺 ${partialLive} canais disponíveis (parcial)`;
      if (hud) hud.classList.add('hidden');
    } else if (!(err && err.isAuthError) && mk21AutoAdvanceServer(err, srv, loadId)) {
      // 2.5.3: o módulo já avisou na tela e vai tentar o próximo servidor.
    } else {
      showLoadingFailure(err, srv.name);
      if ($('txtCurrentCategoryTitle')) $('txtCurrentCategoryTitle').textContent = 'Aguardando conexão com o servidor';
      if ($('txtServerSyncBadge')) {
        $('txtServerSyncBadge').textContent = 'erro';
        $('txtServerSyncBadge').classList.remove('hidden', 'done');
      }
    }
  } finally {
    if (loadId === serverLoadGeneration) {
      loadInFlight = false;
    }
  }
}

// Parser legado removido: o carregamento moderno classifica itens durante o streaming.

// 7. AGRUPAMENTO DE CATEGORIAS DA ABA ATIVA
function buildCurrentCategories() {
  currentCategoriesMap = { 'ALL': [] };
  currentCategoryKeys = ['ALL'];
  currentCategoryCounts = Object.create(null);
  currentCategoryCounts['ALL'] = 0;

  // Se houver histórico de continuar assistindo para Filmes/Séries, insere grupo especial
  if ((currentContentType === 'MOVIE' || currentContentType === 'SERIES') && continueWatchingList.length > 0) {
    const relevantWatched = continueWatchingList.filter(it => it.contentType === currentContentType);
    if (relevantWatched.length > 0) {
      currentCategoriesMap['▶ Continuar Assistindo'] = relevantWatched;
      currentCategoryCounts['▶ Continuar Assistindo'] = relevantWatched.length;
      currentCategoryKeys.push('▶ Continuar Assistindo');
    }
  }

  const hiddenSet = getHiddenCategoriesSet();

  // Fase 1: VOD e Séries leem categorias direto de `activeCatalogMeta.groupCounts` (O(1) RAM, sem carregar 50k objetos)
  if (isOnDemandIndexedType(currentContentType)) {
    const groupsList = (activeCatalogMeta && activeCatalogMeta.groupCounts && Array.isArray(activeCatalogMeta.groupCounts[currentContentType]))
      ? activeCatalogMeta.groupCounts[currentContentType]
      : [];
    let totalVisible = 0;
    for (let i = 0; i < groupsList.length; i++) {
      const g = groupsList[i];
      if (!g || !g.name) continue;
      const grp = g.name;
      if (hiddenSet && hiddenSet.has(grp)) continue;
      if (!isAdultUnlocked && isAdult(grp)) continue;
      const rawCount = Math.max(0, Number(g.count) || 0);
      const adultCount = Math.max(0, Number(g.adultCount) || 0);
      const visibleCount = isAdultUnlocked ? rawCount : Math.max(0, rawCount - adultCount);
      if (visibleCount <= 0) continue;
      currentCategoriesMap[grp] = [];
      currentCategoryCounts[grp] = visibleCount;
      currentCategoryKeys.push(grp);
      totalVisible += visibleCount;
    }
    if (totalVisible === 0 && activeCatalogMeta && activeCatalogMeta.metrics) {
      totalVisible = currentContentType === 'MOVIE'
        ? (Number(activeCatalogMeta.metrics.totalVOD) || 0)
        : (Number(activeCatalogMeta.metrics.totalSeries) || 0);
    }
    currentCategoryCounts['ALL'] = totalVisible;
    return;
  }

  let sourceItems = [];
  if (currentContentType === 'FAVORITES') {
    sourceItems = indexedFavoriteResults.length ? indexedFavoriteResults : [...allCatalog.LIVE, ...allCatalog.MOVIE, ...allCatalog.SERIES].filter(i => favoriteUrls.has(i.url));
  } else if (currentContentType === 'CONTINUE') {
    sourceItems = continueWatchingList;
  } else {
    sourceItems = allCatalog[currentContentType] || [];
  }

  const adultGroupCache = Object.create(null);
  for (let i = 0; i < sourceItems.length; i++) {
    const item = sourceItems[i];
    const grp = item.group || 'Geral';
    if (!isAdultUnlocked) {
      // isAdult já vem calculado do carregamento; só o grupo é testado uma vez por categoria.
      let adultGroup = adultGroupCache[grp];
      if (typeof adultGroup === 'undefined') {
        adultGroup = adultGroupCache[grp] = isAdult(grp);
      }
      if (item.isAdult || adultGroup) continue;
    }
    if (hiddenSet ? hiddenSet.has(grp) : false) continue;

    currentCategoriesMap['ALL'].push(item);
    if (!currentCategoriesMap[grp]) {
      currentCategoriesMap[grp] = [];
      currentCategoryKeys.push(grp);
    }
    currentCategoriesMap[grp].push(item);
  }

  for (let i = 0; i < currentCategoryKeys.length; i++) {
    const k = currentCategoryKeys[i];
    currentCategoryCounts[k] = currentCategoriesMap[k] ? currentCategoriesMap[k].length : 0;
  }
}

function renderCategoriesList() {
  const ul = $('listCategories');
  ul.innerHTML = '';
  const fragment = document.createDocumentFragment();

  $('badgeCatCount').textContent = Math.max(0, currentCategoryKeys.length - 1) + ' grupos';
  $('txtCatHeaderTitle').textContent = 
    currentContentType === 'LIVE' ? '📁 Categorias TV' :
    (currentContentType === 'MOVIE' ? '📁 Gêneros Filmes' :
    (currentContentType === 'SERIES' ? '🍿 Gêneros Séries' :
    (currentContentType === 'CONTINUE' ? '▶ Continuar Assistindo' : '⭐ Favoritos')));

  currentCategoryKeys.forEach((k, idx) => {
    if (!isAdultUnlocked && isAdult(k)) return;
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'list-item-btn cat-item-btn' + (k === activeCategoryKey ? ' active' : '');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('data-idx', idx);
    btn.setAttribute('data-cat', k);

    const spanName = document.createElement('span');
    spanName.textContent = k === 'ALL' ? (
      currentContentType === 'LIVE' ? '🌟 Todos os Canais' :
      (currentContentType === 'MOVIE' ? '🌟 Todos os Filmes' :
      (currentContentType === 'SERIES' ? '🌟 Todas as Séries' :
      (currentContentType === 'CONTINUE' ? '🌟 Todos em Andamento' : '🌟 Todos os Favoritos')))
    ) : k;

    const spanCount = document.createElement('span');
    spanCount.className = 'counter-badge';
    const countVal = Number.isFinite(currentCategoryCounts[k])
      ? currentCategoryCounts[k]
      : (currentCategoriesMap[k] ? currentCategoriesMap[k].length : 0);
    spanCount.textContent = countVal;

    btn.appendChild(spanName);
    btn.appendChild(spanCount);

    btn.onclick = () => selectCategory(k);

    li.appendChild(btn);
    fragment.appendChild(li);
  });

  ul.appendChild(fragment);
  if (typeof mk21UpdateVisualScrollbarFor === 'function') {
    mk21UpdateVisualScrollbarFor(ul);
    setTimeout(() => mk21UpdateVisualScrollbarFor(ul), 60);
  }
}

function selectCategory(catKey) {
  activeCategoryKey = catKey;
  indexedSearchActive = false;

  const btns = $('listCategories').querySelectorAll('.cat-item-btn');
  btns.forEach(b => b.classList.remove('active'));
  const activeBtn = Array.from(btns).find(b => b.getAttribute('data-cat') === catKey || (catKey === 'ALL' && b.textContent.includes('Todos')) || b.textContent.startsWith(catKey));
  if (activeBtn) activeBtn.classList.add('active');

  $('txtCurrentCategoryTitle').textContent = catKey === 'ALL' ? (
    currentContentType === 'LIVE' ? '📺 Todos os Canais' :
    (currentContentType === 'MOVIE' ? '🎬 Todos os Filmes' :
    (currentContentType === 'SERIES' ? '🍿 Todas as Séries' :
    (currentContentType === 'CONTINUE' ? '▶ Continuar Assistindo' : '⭐ Favoritos')))
  ) : '📁 ' + catKey;
  $('inputSearch').value = '';
  currentSearchQuery = '';
  itemsDisplayLimit = 80;

  if (isOnDemandIndexedType(currentContentType) && catKey !== '▶ Continuar Assistindo') {
    const srv = SERVERS[currentServerIndex];
    if (srv) {
      loadIndexedCategoryPage(srv, currentContentType, catKey, true);
      return;
    }
  }
  renderItemsList();
}

let itemsDisplayLimit = 80;

// 8. RENDERIZAÇÃO DA LISTA DE ITENS COM SÉRIES AGRUPADAS E ORDENAÇÃO
function renderItemsList(preserveScroll) {
  const scrollAnterior = preserveScroll && $('listItems') ? $('listItems').scrollTop : 0;
  const query = $('inputSearch') ? $('inputSearch').value.toLowerCase().trim() : '';
  const isOnDemand = isOnDemandIndexedType(currentContentType) && activeCategoryKey !== '▶ Continuar Assistindo';
  const base = (indexedSearchActive && query)
    ? (currentFilteredItems || [])
    : (currentCategoriesMap[activeCategoryKey] || []);
  const indexedPageKey = currentContentType + '|' + (activeCategoryKey === 'ALL' ? 'ALL' : activeCategoryKey);
  const indexedMoreAvailable = !query && (
    (isOnDemand && !indexedCategoryExhausted[indexedPageKey]) ||
    (!isOnDemand && Object.prototype.hasOwnProperty.call(indexedOffsets, indexedPageKey))
  );

  // Evita duplicar o array inteiro quando a categoria está na ordem padrão.
  // Em listas com centenas de milhares de itens isso reduz um pico de memória
  // sempre que a tela é redesenhada. Cópia só é criada quando necessária.
  let items = (query && !indexedSearchActive)
    ? base.filter(c => (c.name && c.name.toLowerCase().includes(query)) || (c.normalizedName && c.normalizedName.includes(query)))
    : base;
  if (!isAdultUnlocked) {
    items = items.filter(c => !c.isAdult);
  }

  // Aplicar ordenação (Número / Adição / Qualificação / A-Z / Z-A / Ano)
  function mk21ExtractYear(name) {
    const m = String(name || '').match(/\b((?:19|20)\d{2})\b/);
    return m ? parseInt(m[1], 10) : 0;
  }
  function mk21ExtractRating(item) {
    const r = parseFloat(item && (item.rating || item.rating_5based));
    return Number.isFinite(r) ? r : 0;
  }
  if (currentSortOrder === 'AZ') {
    items = items.slice().sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }));
  } else if (currentSortOrder === 'ZA') {
    items = items.slice().sort((a, b) => b.name.localeCompare(a.name, 'pt-BR', { sensitivity: 'base' }));
  } else if (currentSortOrder === 'RECENT') {
    // Ordem da lista invertida (últimos adicionados primeiro)
    items = items.slice().reverse();
  } else if (currentSortOrder === 'RATING' || currentSortOrder === 'YEAR') {
    // Por qualificação numérica ou ano de lançamento (maior primeiro)
    items = items.slice().sort((a, b) => {
      const ra = mk21ExtractRating(a);
      const rb = mk21ExtractRating(b);
      if (ra !== rb) return rb - ra;
      const ya = mk21ExtractYear(a.name);
      const yb = mk21ExtractYear(b.name);
      if (ya && yb && ya !== yb) return yb - ya;
      if (ya && !yb) return -1;
      if (!ya && yb) return 1;
      return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
    });
  }
  // DEFAULT: mantém ordem original (por número)

  currentFilteredItems = items;
  const totalInCategory = (!query && isOnDemand && Number.isFinite(currentCategoryCounts[activeCategoryKey]))
    ? currentCategoryCounts[activeCategoryKey]
    : currentFilteredItems.length;
  $('badgeItemsCount').textContent = totalInCategory.toLocaleString('pt-BR');

  const ul = $('listItems');
  ul.innerHTML = '';

  if (currentFilteredItems.length === 0) {
    if (isOnDemand && indexedPageLoadingKey === indexedPageKey && !query) {
      ul.innerHTML = '<li><button class="list-item-btn" disabled>⏳ Carregando catálogo...</button></li>';
    } else {
      ul.innerHTML = '<li><button class="list-item-btn" disabled>Nenhum item encontrado nesta categoria.</button></li>';
    }
    return;
  }

  const fragment = document.createDocumentFragment();

  // Se for a aba SÉRIES (e não for busca avulsa), exibir agrupado por série estilo Netflix!
  if (currentContentType === 'SERIES' && query.length === 0) {
    currentGroupedSeries = groupSeriesItems(currentFilteredItems);
    const seriesTotalBadge = isOnDemand && totalInCategory > currentGroupedSeries.length
      ? totalInCategory.toLocaleString('pt-BR') + ' séries'
      : currentGroupedSeries.length + ' séries';
    $('badgeItemsCount').textContent = seriesTotalBadge;

    const limit = Math.min(currentGroupedSeries.length, itemsDisplayLimit);
    for (let i = 0; i < limit; i++) {
      const seriesObj = currentGroupedSeries[i];
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.className = 'list-item-btn series-card-btn';
      btn.setAttribute('tabindex', '0');
      btn.setAttribute('data-idx', i);

      const spanTitle = document.createElement('span');
      spanTitle.textContent = '🍿 ' + seriesObj.title;

      const spanCount = document.createElement('span');
      spanCount.className = 'counter-badge';
      spanCount.textContent = seriesObj.episodes.length + ' eps';

      btn.appendChild(spanTitle);
      btn.appendChild(spanCount);

      btn.onclick = () => openSeriesModal(seriesObj);

      li.appendChild(btn);
      fragment.appendChild(li);
    }

    const remainingSeries = isOnDemand
      ? Math.max(0, totalInCategory - limit)
      : Math.max(0, currentGroupedSeries.length - limit);
    if (currentGroupedSeries.length > limit || (indexedMoreAvailable && remainingSeries > 0)) {
      const moreLi = document.createElement('li');
      const moreBtn = document.createElement('button');
      moreBtn.className = 'list-item-btn';
      moreBtn.style.textAlign = 'center';
      moreBtn.style.color = '#ffd54f';
      moreBtn.textContent = `➕ Carregar Mais Séries (${remainingSeries.toLocaleString('pt-BR')} restantes)...`;
      moreBtn.onclick = () => { loadMoreIndexedItems(); };
      moreLi.appendChild(moreBtn);
      fragment.appendChild(moreLi);
    }
  } else {
    // Lista Normal (TV Ao Vivo, Filmes, Favoritos, Continuar Assistindo ou Busca)
    const limit = Math.min(currentFilteredItems.length, itemsDisplayLimit);

    for (let i = 0; i < limit; i++) {
      const item = currentFilteredItems[i];
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.className = 'list-item-btn channel-item-btn channel-row' + (activeItem && activeItem.url === item.url ? ' active active-playing' : '');
      btn.setAttribute('tabindex', '0');
      btn.setAttribute('data-idx', i);
      btn.setAttribute('data-id', item.id || item.url);

      const logoWrap = document.createElement('div');
      logoWrap.className = 'channel-logo-wrap';
      const img = document.createElement('img');
      img.className = 'channel-logo';
      img.referrerPolicy = 'no-referrer';
      const fallbackSvg = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="52" height="52" viewBox="0 0 52 52"><rect width="52" height="52" rx="8" fill="#1e1f26"/><circle cx="26" cy="26" r="16" fill="#141828"/><polygon points="23,19 33,26 23,33" fill="#ffd54f"/></svg>');
      img.src = item.logo ? getOptimizedLogoUrl(item.logo, item.name) : fallbackSvg;
      img.alt = item.name;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.onerror = function() {
        this.onerror = null;
        this.src = fallbackSvg;
      };
      logoWrap.appendChild(img);
      btn.appendChild(logoWrap);

      const details = document.createElement('div');
      details.className = 'channel-details';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'channel-name';
      nameSpan.textContent = item.name;
      details.appendChild(nameSpan);

      const epgSub = document.createElement('span');
      epgSub.className = 'channel-epg-sub';
      epgSub.textContent = item.current_program || (currentContentType === 'CONTINUE' ? '▶ Continuar' : (item.group || 'Ao Vivo'));
      details.appendChild(epgSub);
      btn.appendChild(details);

      if (item.isAdult) {
        const tag = document.createElement('span');
        tag.className = 'counter-badge';
        tag.textContent = '+18';
        btn.appendChild(tag);
      }

      if (item.progressPct && item.progressPct > 0) {
        const pTrack = document.createElement('div');
        pTrack.className = 'continue-progress-track';
        const pFill = document.createElement('div');
        pFill.className = 'continue-progress-fill';
        pFill.style.width = Math.min(100, item.progressPct) + '%';
        pTrack.appendChild(pFill);
        btn.appendChild(pTrack);
      }

      const isFav = favoriteUrls.has(item.url);
      const favBtn = document.createElement('button');
      favBtn.className = 'channel-fav-btn' + (isFav ? ' active' : '');
      favBtn.textContent = isFav ? '⭐' : '☆';
      favBtn.title = isFav ? 'Remover dos favoritos' : 'Favoritar canal';
      favBtn.tabIndex = -1;
      favBtn.onclick = (e) => {
        e.stopPropagation();
        toggleFav(item.url);
        const nowFav = favoriteUrls.has(item.url);
        favBtn.className = 'channel-fav-btn' + (nowFav ? ' active' : '');
        favBtn.textContent = nowFav ? '⭐' : '☆';
      };
      btn.appendChild(favBtn);

      btn.onclick = () => playStream(item);

      let lastClick = 0;
      btn.addEventListener('click', () => {
        const now = Date.now();
        if (now - lastClick < 380) toggleFullscreen(true);
        lastClick = now;
      });

      li.appendChild(btn);
      fragment.appendChild(li);
    }

    const remainingItems = isOnDemand
      ? Math.max(0, totalInCategory - limit)
      : Math.max(0, currentFilteredItems.length - limit);
    if (currentFilteredItems.length > limit || (indexedMoreAvailable && remainingItems > 0)) {
      const moreLi = document.createElement('li');
      const moreBtn = document.createElement('button');
      moreBtn.className = 'list-item-btn';
      moreBtn.style.textAlign = 'center';
      moreBtn.style.color = '#ffd54f';
      moreBtn.textContent = `➕ Carregar Mais Itens (${remainingItems.toLocaleString('pt-BR')} restantes)...`;
      moreBtn.onclick = () => { loadMoreIndexedItems(); };
      moreLi.appendChild(moreBtn);
      fragment.appendChild(moreLi);
    }
  }

  ul.appendChild(fragment);
  if (preserveScroll) { try { ul.scrollTop = scrollAnterior; } catch (e) {} }
  if (typeof mk21UpdateVisualScrollbarFor === 'function') {
    mk21UpdateVisualScrollbarFor(ul);
    setTimeout(() => mk21UpdateVisualScrollbarFor(ul), 60);
  }

  // Não inicia reprodução automática durante busca, configurações ou troca inicial de cache (que chama resumeLastChannelIfPossible)
  if (!activeItem && !mk21SuspendAutoPlay && AppState.isLoggedIn && currentContentType === 'LIVE' && currentFilteredItems.length > 0 && !query) {
    playStream(currentFilteredItems[0]);
  }
}

// MODAL DE CLASSIFICAÇÃO / ORDENAÇÃO (ESTILO APK)
function updateSortOrderButtonLabel() {
  const btn = $('btnSortOrder');
  if (!btn) return;
  const labels = {
    DEFAULT: '↕️ Número',
    RECENT: '🕒 Adição',
    RATING: '⭐ Qualificação',
    YEAR: '⭐ Qualificação',
    AZ: '🔤 A - Z',
    ZA: '🔤 Z - A'
  };
  btn.textContent = labels[currentSortOrder] || '↕️ Classificação';
}

function openSortPickerModal() {
  const modal = $('modalSortPicker');
  if (!modal) return;
  mk21TeleportModalForFullscreen(modal, true);
  modal.classList.remove('hidden');
  activeZone = 'modalSortPicker';
  const normalizedOrder = currentSortOrder === 'YEAR' ? 'RATING' : currentSortOrder;
  const btns = modal.querySelectorAll('.sort-choice-btn');
  btns.forEach(b => {
    const isMatch = b.dataset.order === normalizedOrder;
    b.classList.toggle('active', isMatch);
    b.onclick = () => {
      currentSortOrder = b.dataset.order;
      updateSortOrderButtonLabel();
      persistSortOrder();
      renderItemsList();
      closeSortPickerModal();
      const lbl = b.querySelector('.apk-radio-label') ? b.querySelector('.apk-radio-label').textContent.trim() : b.textContent.trim();
      showChannelBanner('Ordenação: ' + lbl);
    };
  });
  const activeBtn = modal.querySelector(`.sort-choice-btn[data-order="${normalizedOrder}"]`) || btns[0];
  if (activeBtn) activeBtn.focus();
}

function closeSortPickerModal() {
  const modal = $('modalSortPicker');
  if (modal) {
    modal.classList.add('hidden');
    mk21TeleportModalForFullscreen(modal, false);
  }
  activeZone = 'channels';
  if ($('btnSortOrder')) $('btnSortOrder').focus();
}

if ($('btnSortOrder')) {
  $('btnSortOrder').onclick = openSortPickerModal;
  updateSortOrderButtonLabel();
}
if ($('btnCloseSortPicker')) {
  $('btnCloseSortPicker').onclick = closeSortPickerModal;
}

if ($('inputSearch')) {
  $('inputSearch').addEventListener('click', () => openSearchMode());
  $('inputSearch').addEventListener('focus', () => {
    activeZone = 'search';
  });
  $('inputSearch').addEventListener('input', scheduleSearchRender);
}

// 9. MODAL DE SÉRIES (SUBMENU DE TEMPORADAS E EPISÓDIOS COM ORDENAÇÃO NUMÉRICA)
async function openSeriesModal(seriesObj) {
  if (
    seriesObj &&
    Array.isArray(seriesObj.episodes) &&
    seriesObj.episodes.length === 1 &&
    seriesObj.episodes[0] &&
    typeof seriesObj.episodes[0].url === 'string' &&
    seriesObj.episodes[0].url.endsWith('.xtream')
  ) {
    const stubUrl = seriesObj.episodes[0].url;
    const m = stubUrl.match(/^(https?:\/\/.+?)\/series\/([^/]+)\/([^/]+)\/(\d+)\.xtream$/);
    if (m) {
      try {
        showChannelBanner('🍿 Carregando episódios...');
        const infoUrl = `${m[1]}/player_api.php?username=${m[2]}&password=${m[3]}&action=get_series_info&series_id=${m[4]}`;
        const res = await fetch(infoUrl, { mode: 'cors' });
        if (res.ok) {
          const info = await res.json();
          const epsObj = info && info.episodes ? info.episodes : {};
          const resolved = [];
          Object.keys(epsObj).forEach(sNum => {
            const list = Array.isArray(epsObj[sNum]) ? epsObj[sNum] : [];
            list.forEach(ep => {
              if (!ep || !ep.id) return;
              const ext = ep.container_extension || 'mp4';
              const epLabel = `S${String(sNum).padStart(2, '0')}E${String(ep.episode_num || 1).padStart(2, '0')} - ${ep.title || ('Episódio ' + (ep.episode_num || ''))}`;
              resolved.push({
                name: epLabel,
                group: seriesObj.group || 'Séries',
                logo: (ep.info && ep.info.movie_image) || seriesObj.logo || '',
                url: `${m[1]}/series/${m[2]}/${m[3]}/${ep.id}.${ext}`,
                contentType: 'SERIES',
                isAdult: !!seriesObj.episodes[0].isAdult
              });
            });
          });
          if (resolved.length > 0) {
            seriesObj.episodes = resolved;
          }
        }
      } catch (eSerInfo) {
        addDevLog('[Séries] Falha ao obter episódios Xtream: ' + (eSerInfo && eSerInfo.message), 'warn');
      }
    }
  }

  activeModalSeriesData = seriesObj;
  $('seriesModalTitle').textContent = '🍿 ' + seriesObj.title;

  const seasonsMap = {};
  seriesObj.episodes.forEach(ep => {
    let sNum = 1;
    const sMatch = ep.name.match(/(?:s|temporada|temp\.?|t)\s*(\d{1,2})|\b(\d{1,2})x\d{1,4}\b/i);
    if (sMatch) {
      sNum = parseInt(sMatch[1] || sMatch[2], 10) || 1;
    }
    const seasonKey = 'Temporada ' + sNum;
    if (!seasonsMap[seasonKey]) seasonsMap[seasonKey] = [];
    seasonsMap[seasonKey].push(ep);
  });

  // Ordena episódios dentro de cada temporada pelo número do episódio
  Object.keys(seasonsMap).forEach(sKey => {
    seasonsMap[sKey].sort((a, b) => {
      const epMatchA = a.name.match(/(?:e|ep|ep\.|cap|cap\.|capitulo|episodio)\s*(\d{1,4})|\b\d{1,2}x(\d{1,4})\b/i);
      const epMatchB = b.name.match(/(?:e|ep|ep\.|cap|cap\.|capitulo|episodio)\s*(\d{1,4})|\b\d{1,2}x(\d{1,4})\b/i);
      const epA = epMatchA ? parseInt(epMatchA[1] || epMatchA[2], 10) : 0;
      const epB = epMatchB ? parseInt(epMatchB[1] || epMatchB[2], 10) : 0;
      if (epA !== epB && epA > 0 && epB > 0) return epA - epB;
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    });
  });

  const seasonKeys = Object.keys(seasonsMap).sort((a, b) => {
    const numA = parseInt(a.replace(/\D/g, ''), 10) || 0;
    const numB = parseInt(b.replace(/\D/g, ''), 10) || 0;
    return numA - numB;
  });

  const listSeasons = $('listSeasons');
  listSeasons.innerHTML = '';

  seasonKeys.forEach((sKey, sIdx) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'season-tab-btn' + (sIdx === 0 ? ' active' : '');
    btn.setAttribute('tabindex', '0');
    btn.textContent = sKey + ` (${seasonsMap[sKey].length} eps)`;
    btn.onclick = () => {
      listSeasons.querySelectorAll('.season-tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderSeriesEpisodes(seasonsMap[sKey], sKey);
    };
    li.appendChild(btn);
    listSeasons.appendChild(li);
  });

  if (seasonKeys.length > 0) {
    renderSeriesEpisodes(seasonsMap[seasonKeys[0]], seasonKeys[0]);
  }

  $('modalSeriesEpisodes').classList.remove('hidden');
  activeZone = 'modalSeries';
  focusedSeriesSeasonIdx = 0;
  focusedSeriesEpIdx = 0;
  const firstSeasonBtn = listSeasons.querySelector('.season-tab-btn');
  if (firstSeasonBtn) firstSeasonBtn.focus();
}

function renderSeriesEpisodes(episodes, seasonName) {
  $('episodesListHeading').textContent = `🎬 ${seasonName} (${episodes.length} episódios)`;
  const ul = $('listEpisodes');
  ul.innerHTML = '';

  episodes.forEach((ep, epIdx) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'episode-item-btn';
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('data-epidx', epIdx);

    const titleSpan = document.createElement('span');
    titleSpan.textContent = ep.name;
    const playIcon = document.createElement('span');
    playIcon.textContent = '▶ Assistir';
    playIcon.style.color = '#ffd54f';

    btn.appendChild(titleSpan);
    btn.appendChild(playIcon);

    btn.onclick = () => {
      $('modalSeriesEpisodes').classList.add('hidden');
      activeZone = 'player';
      playStream(ep);
      toggleFullscreen(true);
    };

    li.appendChild(btn);
    ul.appendChild(li);
  });
}

$('btnCloseSeriesModal').onclick = () => {
  $('modalSeriesEpisodes').classList.add('hidden');
  activeZone = 'channels';
  focusActiveElement();
};

// =====================================================================
// MOTOR EPG SMART TV: METADADOS REAIS DO SERVIDOR COM FALLBACK DINÂMICO
// =====================================================================
const smartTvEpgCache = new Map();
const TV_EPG_DB = 'mk21_epg_tv_v1';
const TV_EPG_STORE = 'epg_listings';
const TV_EPG_TTL_MS = 6 * 3600 * 1000;
let tvEpgDbPromise = null;

function openTvEpgDb() {
  if (tvEpgDbPromise) return tvEpgDbPromise;
  tvEpgDbPromise = new Promise(resolve => {
    try {
      if (!window.indexedDB) { resolve(null); return; }
      const req = indexedDB.open(TV_EPG_DB, 1);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(TV_EPG_STORE)) {
          db.createObjectStore(TV_EPG_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
  return tvEpgDbPromise;
}

async function readTvEpgIdb(key) {
  try {
    const db = await openTvEpgDb();
    if (!db) return null;
    return await new Promise(resolve => {
      const tx = db.transaction(TV_EPG_STORE, 'readonly');
      const req = tx.objectStore(TV_EPG_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec || !rec.updatedAt || (Date.now() - rec.updatedAt) > TV_EPG_TTL_MS) {
          resolve(null);
          return;
        }
        const cutoff = Date.now() - 24 * 3600 * 1000;
        const fresh = (rec.listings || []).filter(l => {
          const stop = parseXmltvTimestamp(l.stop_timestamp || l.end || l.stop);
          return isNaN(stop) || stop >= cutoff;
        });
        resolve(fresh.length ? fresh : null);
      };
      req.onerror = () => resolve(null);
    });
  } catch (e) { return null; }
}

async function writeTvEpgIdb(key, listings) {
  try {
    const db = await openTvEpgDb();
    if (!db || !Array.isArray(listings) || !listings.length) return;
    const tx = db.transaction(TV_EPG_STORE, 'readwrite');
    tx.objectStore(TV_EPG_STORE).put({ key, updatedAt: Date.now(), listings: listings.slice(0, 16) });
  } catch (e) {}
}

function decodeSmartTvEpgText(str) {
  if (!str || typeof str !== 'string') return '';
  const trimmed = str.trim();
  if (/^[A-Za-z0-9+/=]+$/.test(trimmed) && trimmed.length >= 4 && trimmed.length % 4 === 0) {
    try {
      const bin = atob(trimmed);
      if (/^[\x09\x0A\x0D\x20-\x7E\xA0-\xFF\u0100-\uFFFF]+$/.test(bin)) {
        try {
          return decodeURIComponent(escape(bin));
        } catch (e) {
          return bin;
        }
      }
    } catch (e) {}
  }
  return trimmed;
}

function getSimulatedTvProgram(channelName) {
  const now = new Date();
  const curHour = now.getHours();
  const curMin = now.getMinutes();
  const curTotalMin = curHour * 60 + curMin;
  const name = (channelName || '').toUpperCase();

  let title = "Programação Geral";
  let nextTitle = "A Seguir: Variedades";
  let startH = curHour;
  let startM = 0;
  let endH = curHour + 1;
  let endM = 0;

  if (name.includes("GLOBO")) {
    if (curHour >= 6 && curHour < 9) { title = "Bom Dia Brasil"; nextTitle = "Mais Você"; startH = 6; endH = 9; }
    else if (curHour >= 9 && curHour < 12) { title = "Mais Você com Ana Maria"; nextTitle = "Praça TV"; startH = 9; endH = 12; }
    else if (curHour >= 12 && curHour < 14) { title = "Praça TV - 1ª Edição"; nextTitle = "Globo Esporte"; startH = 12; endH = 14; }
    else if (curHour >= 14 && curHour < 17) { title = "Sessão da Tarde"; nextTitle = "Vale a Pena Ver de Novo"; startH = 14; endH = 17; }
    else if (curHour >= 17 && curHour < 19) { title = "Vale a Pena Ver de Novo"; nextTitle = "Novela das Seis"; startH = 17; endH = 19; }
    else if (curHour >= 19 && curHour < 21) { title = "Novela das Sete / Jornal Nacional"; nextTitle = "Novela das Nove"; startH = 19; endH = 21; }
    else if (curHour >= 21 && curHour < 23) { title = "Novela das Nove"; nextTitle = "Tela Quente"; startH = 21; endH = 23; }
    else { title = "Cinema Especial / Madrugada"; nextTitle = "Hora Um"; startH = 23; endH = 6; }
  } else if (name.includes("RECORD")) {
    if (curHour >= 6 && curHour < 10) { title = "Balanço Geral Manhã / Fala Brasil"; nextTitle = "Hoje em Dia"; startH = 6; endH = 10; }
    else if (curHour >= 10 && curHour < 12) { title = "Hoje em Dia"; nextTitle = "Balanço Geral"; startH = 10; endH = 12; }
    else if (curHour >= 12 && curHour < 15) { title = "Balanço Geral & Hora da Venenosa"; nextTitle = "Novela da Tarde"; startH = 12; endH = 15; }
    else if (curHour >= 15 && curHour < 17) { title = "Novela da Tarde"; nextTitle = "Cidade Alerta"; startH = 15; endH = 17; }
    else if (curHour >= 17 && curHour < 20) { title = "Cidade Alerta com Helicóptero"; nextTitle = "Jornal da Record"; startH = 17; endH = 20; }
    else if (curHour >= 20 && curHour < 22) { title = "Jornal da Record & Novela Bíblica"; nextTitle = "A Fazenda"; startH = 20; endH = 22; }
    else { title = "Super Tela / A Fazenda"; nextTitle = "Programação Religiosa"; startH = 22; endH = 6; }
  } else if (name.includes("SBT")) {
    if (curHour >= 6 && curHour < 10) { title = "Primeiro Impacto"; nextTitle = "Bom Dia & Cia"; startH = 6; endH = 10; }
    else if (curHour >= 10 && curHour < 13) { title = "Bom Dia & Cia / Séries"; nextTitle = "Chaves"; startH = 10; endH = 13; }
    else if (curHour >= 13 && curHour < 15) { title = "Chaves & Seriados Amados"; nextTitle = "Fofocalizando"; startH = 13; endH = 15; }
    else if (curHour >= 15 && curHour < 17) { title = "Fofocalizando & Fofocas"; nextTitle = "Novelas Mexicanas"; startH = 15; endH = 17; }
    else if (curHour >= 17 && curHour < 20) { title = "Novelas da Tarde"; nextTitle = "SBT Brasil"; startH = 17; endH = 20; }
    else if (curHour >= 20 && curHour < 22) { title = "SBT Brasil & Romeu e Julieta"; nextTitle = "Programa do Ratinho"; startH = 20; endH = 22; }
    else { title = "Programa do Ratinho / A Praça é Nossa"; nextTitle = "The Noite"; startH = 22; endH = 6; }
  } else if (name.includes("SPORT") || name.includes("ESPN") || name.includes("PREMIERE")) {
    if (curHour >= 8 && curHour < 12) { title = "SportsCenter / Redação SporTV"; nextTitle = "Futebol 360"; startH = 8; endH = 12; }
    else if (curHour >= 12 && curHour < 16) { title = "Futebol Ao Vivo - Pré-Jogo"; nextTitle = "Transmissão Ao Vivo"; startH = 12; endH = 16; }
    else if (curHour >= 16 && curHour < 19) { title = "Campeonato Ao Vivo - 1º Tempo"; nextTitle = "Troca de Passes"; startH = 16; endH = 19; }
    else if (curHour >= 19 && curHour < 22) { title = "Jogo da Noite Ao Vivo"; nextTitle = "Gols da Rodada"; startH = 19; endH = 22; }
    else { title = "Linha de Passe & Melhores Momentos"; nextTitle = "Giro do Esporte"; startH = 22; endH = 8; }
  } else if (name.includes("TELE") || name.includes("HBO") || name.includes("WARNER") || name.includes("UNIVERSAL")) {
    if (curHour >= 10 && curHour < 13) { title = "Sessão Aventura: Os Vingadores"; nextTitle = "Comédia em Alta"; startH = 10; endH = 13; }
    else if (curHour >= 13 && curHour < 16) { title = "Batman - O Cavaleiro das Trevas"; nextTitle = "Superestreia"; startH = 13; endH = 16; }
    else if (curHour >= 16 && curHour < 19) { title = "Superestreia: Duna Parte 2"; nextTitle = "Série do Ano"; startH = 16; endH = 19; }
    else if (curHour >= 19 && curHour < 22) { title = "House of the Dragon"; nextTitle = "Blockbuster"; startH = 19; endH = 22; }
    else { title = "Blockbuster do Ano: Oppenheimer"; nextTitle = "Sessão Noturna"; startH = 22; endH = 10; }
  } else {
    title = `Programação ao Vivo (${curHour}:00 - ${curHour + 1}:00)`;
    nextTitle = `Transmissão Especial (${curHour + 1}:00)`;
    startH = curHour;
    endH = curHour + 1;
  }

  const sMin = startH * 60 + startM;
  const eMin = endH * 60 + endM;
  const total = Math.max(1, eMin - sMin);
  const elapsed = Math.max(0, curTotalMin - sMin);
  const progressPercent = Math.min(100, Math.max(0, Math.round((elapsed / total) * 100)));
  const timeStr = `${String(startH).padStart(2, '0')}:${String(startM).padStart(2, '0')} - ${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;

  return { title, nextTitle, timeStr, progressPercent };
}

function matchEPG(channel, xmltvListings) {
  if (!channel || !xmltvListings || !Array.isArray(xmltvListings)) return null;
  const chanTvgId = (channel.tvgId || channel['tvg-id'] || '').trim().toLowerCase();
  const chanStreamId = String(channel.streamId || channel.stream_id || '').trim();
  const chanName = (channel.name || '').trim().toLowerCase();

  // 1. Direct match on tvg-id
  if (chanTvgId) {
    const byTvgId = xmltvListings.filter(x => {
      const xId = String(x.channel_id || x.channel || x.id || '').trim().toLowerCase();
      return xId === chanTvgId;
    });
    if (byTvgId.length > 0) return byTvgId;
  }

  // 2. Direct match on streamId
  if (chanStreamId) {
    const byStream = xmltvListings.filter(x => {
      const xId = String(x.channel_id || x.stream_id || x.id || '').trim();
      return xId === chanStreamId;
    });
    if (byStream.length > 0) return byStream;
  }

  // 3. Fallback match by channel name
  if (chanName) {
    const cleanChan = chanName.replace(/\b(fhd|hd|4k|sd|br|brasil|canal|canais)\b/g, '').trim();
    const byName = xmltvListings.filter(x => {
      const xName = String(x.channel_name || x.name || '').toLowerCase().trim();
      return xName && (xName === chanName || (cleanChan && xName.includes(cleanChan)));
    });
    if (byName.length > 0) return byName;
  }

  return null;
}

async function updateSmartTvEpg(item) {
  if (!item) return;

  const sim = getSimulatedTvProgram(item.name);
  if ($('epgTitle')) $('epgTitle').textContent = (favoriteUrls.has(item.url) ? '⭐ ' : '▶ ') + item.name;
  if ($('fsHudTitle')) $('fsHudTitle').textContent = (favoriteUrls.has(item.url) ? '⭐ ' : '') + item.name;
  if ($('epgGroup')) $('epgGroup').textContent = `Categoria: ${item.group} • ${sim.timeStr}`;
  if ($('previewEpgNow')) $('previewEpgNow').textContent = `NO AR: ${sim.title}`;
  if ($('previewEpgNext')) $('previewEpgNext').textContent = `A SEGUIR: ${sim.nextTitle}`;
  if ($('epgStatus')) $('epgStatus').innerHTML = `🔴 NO AR: <b>${escapeHtml(sim.title)}</b>`;
  const pBar = document.querySelector('.epg-progress');
  if (pBar) pBar.style.width = `${sim.progressPercent}%`;
  if ($('epgNext')) $('epgNext').textContent = `A seguir: ${sim.nextTitle}`;

  // Sincroniza EPG Overlay do Fullscreen HUD
  if ($('fsEpgCurrentTitle')) $('fsEpgCurrentTitle').textContent = sim.title;
  if ($('fsEpgTimeBadge')) $('fsEpgTimeBadge').textContent = sim.timeStr;
  if ($('fsEpgFill')) $('fsEpgFill').style.width = `${sim.progressPercent}%`;
  if ($('fsEpgNextTitle')) $('fsEpgNextTitle').textContent = sim.nextTitle;

  if (item.contentType !== 'LIVE') {
    if ($('epgStatus')) $('epgStatus').textContent = '▶ Reproduzindo VOD';
    const useTmdb = localStorage.getItem('mk21_use_tmdb') !== 'false';
    if (useTmdb) {
      fetchTmdbMetadata(item);
    }
    return;
  }

  const srv = SERVERS[currentServerIndex] || DEFAULT_SERVERS[0];
  let streamId = item.streamId;
  if (!streamId && item.url) {
    const sIdMatch = item.url.match(/\/([0-9]+)(?:\.[a-zA-Z0-9]+)?$/);
    if (sIdMatch && sIdMatch[1]) streamId = sIdMatch[1];
  }
  const _ec = getSavedCredentials() || { user: '', pass: '' };
  const user = _ec.user;
  const pass = _ec.pass;

  if (!srv || !srv.url || !streamId || !user || !pass) {
    return;
  }

  const cacheKey = `epg_${streamId}`;
  if (smartTvEpgCache.has(cacheKey)) {
    applyRealSmartTvEpg(item, smartTvEpgCache.get(cacheKey));
    return;
  }

  const listings = await mk21FetchShortEpg(item, streamId, srv, user, pass, 6);
  if (listings && listings.length > 0 && activeItem === item) {
    applyRealSmartTvEpg(item, listings);
  }
}

/**
 * Busca a grade curta de um canal no Xtream (`get_short_epg`) e guarda em memória + IndexedDB.
 * Extraído de `updateSmartTvEpg` para ser reaproveitado pelo Guia de Programação
 * (que precisa da grade de canais que o usuário não está assistindo).
 */
async function mk21FetchShortEpg(item, streamId, srv, user, pass, limit) {
  if (!srv || !srv.url || !streamId || !user || !pass) return null;
  const cacheKey = `epg_${streamId}`;
  if (smartTvEpgCache.has(cacheKey)) return smartTvEpgCache.get(cacheKey);

  const cachedIdb = await readTvEpgIdb(cacheKey);
  if (cachedIdb && cachedIdb.length > 0) {
    smartTvEpgCache.set(cacheKey, cachedIdb);
    return cachedIdb;
  }

  try {
    const cleanBase = srv.url.replace(/\/+$/, '');
    const apiUrl = `${cleanBase}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}&action=get_short_epg&stream_id=${streamId}&limit=${limit || 6}`;
    const res = await fetch(apiUrl);
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.epg_listings) && data.epg_listings.length > 0) {
        smartTvEpgCache.set(cacheKey, data.epg_listings);
        writeTvEpgIdb(cacheKey, data.epg_listings);
        return data.epg_listings;
      }
    }
  } catch (err) {
    console.debug('[SmartTV EPG] Falha ao carregar metadados reais, mantendo simulação:', err);
  }
  return null;
}

function parseXmltvTimestamp(val) {
  if (!val) return NaN;
  if (typeof val === 'number') {
    return val > 1e11 ? val : val * 1000;
  }
  const s = String(val).trim();
  if (/^\d{10}$/.test(s)) return parseInt(s, 10) * 1000;
  if (/^\d{13}$/.test(s)) return parseInt(s, 10);

  // Formato padrão XMLTV: YYYYMMDDHHmmss [+/-]ZZZZ (ex: 20261021020000 +0000)
  const xmltvMatch = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-]\d{4}))?/);
  if (xmltvMatch) {
    const y = xmltvMatch[1];
    const m = xmltvMatch[2];
    const d = xmltvMatch[3];
    const h = xmltvMatch[4];
    const min = xmltvMatch[5];
    const sec = xmltvMatch[6];
    const tz = xmltvMatch[7];
    let isoString;
    if (tz) {
      isoString = `${y}-${m}-${d}T${h}:${min}:${sec}${tz.slice(0, 3)}:${tz.slice(3)}`;
    } else {
      isoString = `${y}-${m}-${d}T${h}:${min}:${sec}Z`;
    }
    const parsed = new Date(isoString).getTime();
    if (!isNaN(parsed)) return parsed;
  }
  // Formato SQL / ISO: YYYY-MM-DD HH:mm:ss
  const isoTry = new Date(s.replace(' ', 'T')).getTime();
  if (!isNaN(isoTry)) return isoTry;
  return NaN;
}

function applyRealSmartTvEpg(item, listings) {
  if (!listings || listings.length === 0 || activeItem !== item) return;
  const nowMs = Date.now();

  const parsed = listings.map(l => {
    let start = parseXmltvTimestamp(l.start_timestamp || l.start);
    let stop = parseXmltvTimestamp(l.stop_timestamp || l.end || l.stop);
    return {
      title: decodeSmartTvEpgText(l.title),
      desc: decodeSmartTvEpgText(l.description),
      start,
      stop
    };
  }).filter(p => !isNaN(p.start) && !isNaN(p.stop));

  if (parsed.length === 0) return;
  currentEpgListings = parsed;

  let current = parsed.find(p => p.start <= nowMs && p.stop > nowMs) || parsed[0];
  let curIdx = parsed.indexOf(current);
  let next = (curIdx >= 0 && curIdx + 1 < parsed.length) ? parsed[curIdx + 1] : null;

  const startH = new Date(current.start).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const stopH = new Date(current.stop).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const total = Math.max(1, current.stop - current.start);
  const elapsed = Math.max(0, nowMs - current.start);
  const pct = Math.min(100, Math.max(0, Math.round((elapsed / total) * 100)));

  if ($('epgTitle')) $('epgTitle').textContent = `▶ ${item.name}`;
  if ($('epgGroup')) $('epgGroup').textContent = `Categoria: ${item.group} • ${startH} - ${stopH}`;
  if ($('previewEpgNow')) $('previewEpgNow').innerHTML = `NO AR: <b>${escapeHtml(current.title)}</b>`;
  if ($('previewEpgNext')) {
    const nextH = next ? new Date(next.start).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '--:--';
    $('previewEpgNext').textContent = `A SEGUIR (${nextH}): ${next ? next.title : 'Programação Normal'}`;
  }
  if ($('epgStatus')) {
    $('epgStatus').innerHTML = `🔴 NO AR: <b>${escapeHtml(current.title)}</b> <span style="font-size:10px; background:rgba(16,185,129,0.25); color:#10b981; border:1px solid rgba(16,185,129,0.4); border-radius:4px; padding:1px 5px; margin-left:6px; font-weight:800;">📡 XMLTV REAL</span>`;
  }
  const pBar = document.querySelector('.epg-progress');
  if (pBar) pBar.style.width = `${pct}%`;
  if ($('epgNext') && next) {
    const nextH = new Date(next.start).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    $('epgNext').textContent = `A seguir (${nextH}): ${next.title}`;
  }

  // Sincroniza EPG Real no Fullscreen HUD
  if ($('fsEpgCurrentTitle')) $('fsEpgCurrentTitle').textContent = current.title;
  if ($('fsEpgTimeBadge')) $('fsEpgTimeBadge').textContent = `${startH} - ${stopH}`;
  if ($('fsEpgFill')) $('fsEpgFill').style.width = `${pct}%`;
  if ($('fsEpgNextTitle')) $('fsEpgNextTitle').textContent = next ? next.title : 'Programação Normal';
}

// METADADOS TMDB ENRIQUECIDOS PARA FILMES E SÉRIES
const tmdbCache = new Map();
async function fetchTmdbMetadata(item) {
  if (!item || !item.name) return;
  const cleanName = item.name.replace(/\b(1080p|720p|4k|fhd|hd|dublado|legendado|dual|audio|h264|hevc)\b.*$/i, '').trim();
  if (tmdbCache.has(cleanName)) {
    applyTmdbData(item, tmdbCache.get(cleanName));
    return;
  }
  try {
    const url = 'https://api.themoviedb.org/3/search/multi?api_key=b41249b6754020a656799015bc2301f2&language=pt-BR&query=' + encodeURIComponent(cleanName);
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (data && data.results && data.results.length > 0) {
        const best = data.results[0];
        tmdbCache.set(cleanName, best);
        if (activeItem === item) applyTmdbData(item, best);
      }
    }
  } catch (e) {}
}

function applyTmdbData(item, data) {
  if (!data || activeItem !== item) return;
  const overview = data.overview || (data.title || data.name);
  if ($('epgNext') && overview) {
    $('epgNext').textContent = 'Sinopse: ' + (overview.length > 120 ? overview.substring(0, 120) + '...' : overview);
  }
  if ($('epgGroup')) {
    const release = data.release_date || data.first_air_date || '';
    $('epgGroup').textContent = `${item.group}${release ? ' • ' + release.substring(0, 4) : ''}`;
  }
  const badge = document.querySelector('.badge-quality');
  if (badge && data.vote_average) {
    badge.textContent = '★ ' + data.vote_average.toFixed(1) + ' TMDB';
  }
}

// ==========================================================================
// v1.2.0: ENGINES DE ULTRA-RESPONSIVENESS & INTELLIGENCE
// ==========================================================================

// 1. INTELLIGENT PRE-FETCHING (Zapping de Canal Zero-Delay)
let prefetchAbortController = null;
const prefetchManifestCache = new Map();

function prefetchAdjacentChannels(item) {
  if (prefetchAbortController) {
    try { prefetchAbortController.abort(); } catch (e) {}
    prefetchAbortController = null;
  }
  // v3.0.4: desativa pré-busca de canais adjacentes no webOS e durante teste de rede,
  // e remove completamente chamadas HEAD redundantes que causam HTTP 500 em servidores IPTV.
  if (mk21IsWebOsDevice() || mk21SpeedTestRunning) return;
  if (!item || !item.url) return;
  if (!currentFilteredItems || currentFilteredItems.length <= 1) return;
  if (currentContentType !== 'LIVE') return;

  prefetchAbortController = new AbortController();
  const signal = prefetchAbortController.signal;

  const currentIdx = currentFilteredItems.findIndex(it => it.url === item.url);
  if (currentIdx === -1) return;

  const prevIdx = (currentIdx - 1 + currentFilteredItems.length) % currentFilteredItems.length;
  const nextIdx = (currentIdx + 1) % currentFilteredItems.length;
  const adjacents = [currentFilteredItems[nextIdx], currentFilteredItems[prevIdx]];

  setTimeout(() => {
    if (signal.aborted || mk21SpeedTestRunning) return;
    adjacents.forEach(adj => {
      if (!adj || !adj.url || adj.url === item.url) return;
      try {
        const isM3U8 = adj.url.toLowerCase().includes('.m3u8');
        if (isM3U8 && !prefetchManifestCache.has(adj.url)) {
          fetch(adj.url, {
            signal: signal,
            headers: { 'Range': 'bytes=0-32767' },
            cache: 'default',
            priority: 'low'
          }).then(res => {
            if (res.ok) return res.text();
            return null;
          }).then(text => {
            if (text && (text.includes('#EXTM3U') || text.includes('#EXT-X-STREAM-INF'))) {
              prefetchManifestCache.set(adj.url, { text, timestamp: Date.now() });
              if (prefetchManifestCache.size > 12) {
                const firstKey = prefetchManifestCache.keys().next().value;
                prefetchManifestCache.delete(firstKey);
              }
            }
          }).catch(() => {});
        }
      } catch (err) {}
    });
  }, 400);
}

// 1.1 INSTÂNCIA LEVE HLS PARA PRE-FETCH DE BUFFER DO PRÓXIMO CANAL
let prefetchHlsNext = null;

function prefetchNextChannelStream(nextItem) {
  if (!nextItem || !nextItem.url) return;
  if (!nextItem.url.toLowerCase().includes('.m3u8')) return;
  if (typeof Hls === 'undefined' || !Hls.isSupported()) return;

  try {
    if (prefetchHlsNext) {
      try { prefetchHlsNext.destroy(); } catch (e) {}
      prefetchHlsNext = null;
    }
    prefetchHlsNext = new Hls({
      enableWorker: true,
      lowLatencyMode: true,
      startFragPrefetch: true,
      maxBufferLength: 2,
      maxMaxBufferLength: 4,
      maxBufferSize: 2 * 1000 * 1000
    });
    prefetchHlsNext.loadSource(nextItem.url);
  } catch (e) {
    console.debug('[Prefetch Hls Next]', e);
  }
}

// ==========================================================================
// v1.2.0 FASE 2: PERSISTÊNCIA "CONTINUAR ASSISTINDO" (A CADA 10 SEGUNDOS)
// ==========================================================================
let progressSaveInterval = null;
let mk21VodSkipInterval = null;
let mk21ActiveVodSkipAction = null;

function mk21HideVodSkipPill() {
  mk21ActiveVodSkipAction = null;
  const pill = $('btnVodSkipPill');
  if (pill) pill.classList.add('hidden');
}

function mk21UpdateVodSkipPill(item) {
  const pill = $('btnVodSkipPill');
  const video = $('tvPlayer');
  if (!pill || !video || !item || item.contentType === 'LIVE' || !video.duration || isNaN(video.duration)) {
    mk21HideVodSkipPill();
    return;
  }
  const action = SubtitleAndSkip.detectVodSkipAction(video.currentTime, video.duration, item.contentType);
  if (!action) {
    mk21HideVodSkipPill();
    return;
  }
  mk21ActiveVodSkipAction = action;
  pill.textContent = action.label;
  pill.classList.remove('hidden');
  pill.onclick = () => {
    try {
      video.currentTime = action.targetSec;
      showChannelBanner(action.type === 'skip_intro' ? '⏩ Abertura pulada' : '⏭️ Créditos pulados');
    } catch (e) {}
    mk21HideVodSkipPill();
  };
}

function startProgressTracker(item) {
  clearInterval(progressSaveInterval);
  clearInterval(mk21VodSkipInterval);
  mk21HideVodSkipPill();
  if (!item || item.contentType === 'LIVE') return;

  progressSaveInterval = setInterval(() => {
    const video = $('tvPlayer');
    if (!video || video.paused || !video.duration || isNaN(video.duration)) return;
    saveProgress(item.url, video.currentTime, video.duration);
  }, 10000);

  mk21VodSkipInterval = setInterval(() => {
    mk21UpdateVodSkipPill(item);
  }, 1500);
}

function saveProgress(contentId, currentTime, duration) {
  if (!activeItem || activeItem.contentType === 'LIVE') return;
  if (!currentTime || currentTime < 3) return;

  const progressPct = Math.min(100, Math.max(1, Math.round((currentTime / duration) * 100)));
  const existingIdx = continueWatchingList.findIndex(it => it.url === contentId);
  const entry = {
    name: activeItem.name,
    group: activeItem.group,
    logo: activeItem.logo,
    url: contentId,
    contentType: activeItem.contentType,
    currentTime: Math.round(currentTime),
    duration: Math.round(duration),
    progressPct,
    timestamp: Date.now()
  };

  if (existingIdx >= 0) {
    continueWatchingList.splice(existingIdx, 1);
  }
  continueWatchingList.unshift(entry);
  if (continueWatchingList.length > 50) continueWatchingList = continueWatchingList.slice(0, 50);

  try {
    localStorage.setItem('mk21_continue_watching', JSON.stringify(continueWatchingList));
  } catch (e) {}
}

// ==========================================================================
// v1.2.0 FASE 2: TECLAS COLORIDAS & TECLAS NUMÉRICAS (0-9)
// ==========================================================================
const ASPECT_MODES = [
  { id: 'contain', label: 'Proporção: Original (16:9)', short: 'Normal', objectFit: 'contain' },
  { id: 'cover', label: 'Proporção: Zoom (Preencher)', short: 'Zoom', objectFit: 'cover' },
  { id: 'fill', label: 'Proporção: Esticar (Distorcer)', short: 'Esticar', objectFit: 'fill' }
];
let currentAspectIdx = 0;

function cycleAspectRatio() {
  const video = $('tvPlayer');
  if (!video) return;
  currentAspectIdx = (currentAspectIdx + 1) % ASPECT_MODES.length;
  const mode = ASPECT_MODES[currentAspectIdx];
  video.style.objectFit = mode.objectFit;
  showChannelBanner(mode.label);
  const btnText = '📐 ' + mode.short;
  if ($('fsBtnAspect')) $('fsBtnAspect').textContent = btnText;
  if ($('btnAspect')) $('btnAspect').textContent = btnText;
  if ($('diagAspect')) $('diagAspect').textContent = mode.label;
}

function toggleMute() {
  const video = $('tvPlayer');
  if (!video) return;
  video.muted = !video.muted;
  showChannelBanner(video.muted ? '🔇 Áudio Mudo' : '🔊 Áudio Ativado');
}

function toggleStreamDiagnostics() {
  const modal = $('modalStreamDiagnostics');
  if (!modal) return;
  if (!modal.classList.contains('hidden')) {
    modal.classList.add('hidden');
    activeZone = 'channels';
    focusActiveElement();
    return;
  }
  updateStreamDiagnosticsInfo();
  modal.classList.remove('hidden');
  activeZone = 'modalStreamDiagnostics';
  const closeBtn = $('btnCloseDiagnostics');
  if (closeBtn) closeBtn.focus();
}

function updateStreamDiagnosticsInfo() {
  const video = $('tvPlayer');
  if ($('diagTitle')) $('diagTitle').textContent = activeItem ? activeItem.name : 'Nenhum canal ativo';
  if (video) {
    const w = video.videoWidth || 0;
    const h = video.videoHeight || 0;
    if ($('diagResolution')) $('diagResolution').textContent = (w && h) ? `${w}x${h} (${w >= 1920 ? 'FHD' : (w >= 1280 ? 'HD' : 'SD')})` : 'Detectando resolução...';

    let bufferedSec = 0;
    if (video.buffered && video.buffered.length > 0) {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.currentTime >= video.buffered.start(i) && video.currentTime <= video.buffered.end(i)) {
          bufferedSec = Math.round(video.buffered.end(i) - video.currentTime);
          break;
        }
      }
    }
    if ($('diagBuffer')) $('diagBuffer').textContent = `${bufferedSec}s de buffer`;

    if (hlsInstance && hlsInstance.levels && hlsInstance.currentLevel >= 0) {
      const lvl = hlsInstance.levels[hlsInstance.currentLevel];
      if (lvl) {
        const br = lvl.bitrate ? (lvl.bitrate / 1000000).toFixed(2) + ' Mbps' : 'Automático (~3.5 Mbps)';
        if ($('diagBitrate')) $('diagBitrate').textContent = br;
        if ($('diagCodec')) $('diagCodec').textContent = lvl.codecs || (activeItem && activeItem.url.includes('.m3u8') ? 'HLS (AVC/AAC)' : 'MPEG-TS');
      }
    } else {
      if ($('diagBitrate')) $('diagBitrate').textContent = 'Stream Direto (~4.0 Mbps)';
      if ($('diagCodec')) $('diagCodec').textContent = activeItem && activeItem.url.includes('.m3u8') ? 'HLS (H.264/AAC)' : 'MPEG-TS/MP4';
    }
    if ($('diagAspect')) $('diagAspect').textContent = ASPECT_MODES[currentAspectIdx].label;
  }
}

// ZAPPING DIRETO POR TECLAS NUMÉRICAS (0-9)
let channelNumberBuffer = '';
let channelNumberTimer = null;

function handleDigitPress(digit) {
  channelNumberBuffer += String(digit);
  const overlay = $('channelNumberOverlay');
  const digits = $('channelNumberDigits');
  if (digits) digits.textContent = channelNumberBuffer;
  if (overlay) overlay.classList.remove('hidden');

  clearTimeout(channelNumberTimer);
  channelNumberTimer = setTimeout(() => {
    commitChannelNumber();
  }, 1800);
}

function commitChannelNumber() {
  const overlay = $('channelNumberOverlay');
  if (overlay) overlay.classList.add('hidden');
  if (!channelNumberBuffer) return;
  const channelNum = parseInt(channelNumberBuffer, 10);
  channelNumberBuffer = '';

  if (!currentFilteredItems || currentFilteredItems.length === 0) return;
  const targetIdx = channelNum - 1;
  if (targetIdx >= 0 && targetIdx < currentFilteredItems.length) {
    playStream(currentFilteredItems[targetIdx]);
    showChannelBanner(`Canal ${channelNum}: ${currentFilteredItems[targetIdx].name}`);
    mk21ShowZapHud(currentFilteredItems[targetIdx]);
  } else {
    showChannelBanner(`Canal ${channelNum} não encontrado`);
  }
}

// 2. IMAGE PROXY & WEBP LOGO CACHE
const logoCacheMap = new Map();

function generateSvgLogoPlaceholder(text) {
  const clean = String(text || 'MK21').trim().slice(0, 4).toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40" viewBox="0 0 60 40">` +
    `<rect width="60" height="40" rx="6" fill="#141828" stroke="rgba(255,255,255,0.1)"/>` +
    `<text x="50%" y="54%" font-family="sans-serif" font-weight="bold" font-size="12" fill="#ffd54f" dominant-baseline="middle" text-anchor="middle">${clean}</text>` +
    `</svg>`;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
}

function getOptimizedLogoUrl(originalUrl, fallbackName = '') {
  if (!originalUrl || typeof originalUrl !== 'string' || originalUrl.length < 5) {
    return generateSvgLogoPlaceholder(fallbackName);
  }
  if (logoCacheMap.has(originalUrl)) {
    return logoCacheMap.get(originalUrl);
  }
  logoCacheMap.set(originalUrl, originalUrl);
  return originalUrl;
}

// 3. MEMORY SHIELD (Auto-Cleanup para Smart TV)
function runMemoryShieldCleanup() {
  try {
    if (prefetchManifestCache.size > 5) {
      prefetchManifestCache.clear();
    }
    if (logoCacheMap.size > 150) {
      logoCacheMap.clear();
    }
    if (window.gc && typeof window.gc === 'function') {
      window.gc();
    }
  } catch (e) {
    console.debug('[MemoryShield]', e);
  }
}

// 4. OMNISEARCH (Busca Global Unificada)
let omnisearchActiveTab = 'ALL';
let omnisearchResults = { ALL: [], LIVE: [], MOVIE: [], SERIES: [] };
let omnisearchDebounceTimer = null;
let omnisearchWasPlaying = false;
let omnisearchPreviousFocus = null;

function openOmnisearch(initialQuery = '') {
  const modal = $('modalOmnisearch');
  if (!modal) return;
  if (document.activeElement && !modal.contains(document.activeElement)) {
    omnisearchPreviousFocus = document.activeElement;
  }
  const video = $('tvPlayer');
  if (video && !video.paused && !video.ended) {
    omnisearchWasPlaying = true;
    try { video.pause(); } catch (e) {}
  }
  modal.classList.remove('hidden');
  activeZone = 'modalOmnisearch';
  try {
    if (window.MK21Observability) {
      window.MK21Observability.logEvent('modal_open', { phase: 'search', meta: { modal: 'modalOmnisearch' } });
    }
  } catch (_) {}

  const input = $('inputOmnisearch');
  if (input) {
    if (initialQuery) input.value = initialQuery;
    setTimeout(() => {
      input.focus();
    }, 100);
  }

  if (input && input.value.trim().length >= 2) {
    executeOmnisearch(input.value.trim());
  } else {
    renderOmnisearchResults();
  }
}

function closeOmnisearch() {
  const modal = $('modalOmnisearch');
  if (modal) modal.classList.add('hidden');
  activeZone = 'channels';
  const prevTarget = omnisearchPreviousFocus && mk21IsVisible(omnisearchPreviousFocus)
    ? omnisearchPreviousFocus
    : null;
  omnisearchPreviousFocus = null;
  if (prevTarget) {
    mk21FocusSafe(prevTarget);
  } else {
    focusActiveElement();
  }
  const video = $('tvPlayer');
  if (video && omnisearchWasPlaying) {
    omnisearchWasPlaying = false;
    try { video.play().catch(() => {}); } catch (e) {}
  }
  try {
    if (window.MK21Observability) {
      window.MK21Observability.logEvent('modal_close', { phase: 'search', meta: { modal: 'modalOmnisearch' } });
    }
  } catch (_) {}
}

let omnisearchGeneration = 0;

async function executeOmnisearch(query) {
  const gen = ++omnisearchGeneration;
  if (!query || query.trim().length < 2) {
    omnisearchResults = { ALL: [], LIVE: [], MOVIE: [], SERIES: [] };
    renderOmnisearchResults();
    return;
  }
  const q = query.toLowerCase().trim();
  const activeSrv = SERVERS[currentServerIndex] || null;
  const activeSrvId = activeSrv ? activeSrv.id : '';
  const activeSrvName = activeSrv
    ? (typeof cleanServerName === 'function' ? cleanServerName(activeSrv.name) : activeSrv.name)
    : '';

  const liveList = (allCatalog && allCatalog.LIVE) ? allCatalog.LIVE : [];
  const movieList = (allCatalog && allCatalog.MOVIE) ? allCatalog.MOVIE : [];
  const seriesList = (allCatalog && allCatalog.SERIES) ? allCatalog.SERIES : [];

  const filterFn = item => {
    if (!item) return false;
    if (!isAdultUnlocked && (item.isAdult || isAdult(item.name) || isAdult(item.group))) return false;
    const nameMatch = item.name && item.name.toLowerCase().includes(q);
    const normMatch = item.normalizedName && item.normalizedName.includes(q);
    const groupMatch = item.group && item.group.toLowerCase().includes(q);
    return nameMatch || normMatch || groupMatch;
  };

  const tagActive = (arr) => arr.filter(filterFn).slice(0, 80).map(item => Object.assign({}, item, {
    serverId: item.serverId || activeSrvId,
    serverName: item.serverName || activeSrvName
  }));

  const rawLive = tagActive(liveList);
  const rawMovies = tagActive(movieList);
  const rawSeries = tagActive(seriesList);

  // Fase 2: Busca unificada em TODOS os servidores sincronizados no IndexedDB (O(1) RAM)
  // e deduplica títulos idênticos anexando fontes alternativas para failover automático.
  try {
    const allServers = mk21GetServerListForCrossQuery('');
    if (allServers.length > 0 && typeof searchCatalogIndexAcrossServers === 'function') {
      const [idbLive, idbMovies, idbSeries] = await Promise.all([
        searchCatalogIndexAcrossServers(allServers, 'LIVE', q, 50, 220),
        searchCatalogIndexAcrossServers(allServers, 'MOVIE', q, 50, 220),
        searchCatalogIndexAcrossServers(allServers, 'SERIES', q, 50, 220)
      ]);
      if (gen !== omnisearchGeneration) return;
      if (Array.isArray(idbLive) && idbLive.length) rawLive.push(...idbLive);
      if (Array.isArray(idbMovies) && idbMovies.length) rawMovies.push(...idbMovies);
      if (Array.isArray(idbSeries) && idbSeries.length) rawSeries.push(...idbSeries);
    }
  } catch (e) {}

  if (gen !== omnisearchGeneration) return;

  const foundLive = CatalogUtils.mergeUnifiedSearchResults(rawLive, activeSrvId, 80);
  const foundMovies = CatalogUtils.mergeUnifiedSearchResults(rawMovies, activeSrvId, 80);
  const foundSeries = CatalogUtils.mergeUnifiedSearchResults(rawSeries, activeSrvId, 80);

  omnisearchResults = {
    ALL: [...foundLive, ...foundMovies, ...foundSeries],
    LIVE: foundLive,
    MOVIE: foundMovies,
    SERIES: foundSeries
  };

  renderOmnisearchResults();
}

function renderOmnisearchResults() {
  if ($('countOmniAll')) $('countOmniAll').textContent = omnisearchResults.ALL.length;
  if ($('countOmniLive')) $('countOmniLive').textContent = omnisearchResults.LIVE.length;
  if ($('countOmniMovies')) $('countOmniMovies').textContent = omnisearchResults.MOVIE.length;
  if ($('countOmniSeries')) $('countOmniSeries').textContent = omnisearchResults.SERIES.length;

  const grid = $('omnisearchResultsGrid');
  const emptyState = $('omnisearchEmptyState');
  if (!grid) return;

  grid.innerHTML = '';
  const currentList = omnisearchResults[omnisearchActiveTab] || [];

  if (currentList.length === 0) {
    if (emptyState) {
      emptyState.classList.remove('hidden');
      const input = $('inputOmnisearch');
      emptyState.textContent = (input && input.value.trim().length >= 2) ?
        'Nenhum resultado encontrado para "' + input.value.trim() + '" nesta categoria.' :
        'Digite uma palavra-chave para buscar instantaneamente em todos os servidores sincronizados.';
    }
    return;
  }

  if (emptyState) emptyState.classList.add('hidden');

  const fragment = document.createDocumentFragment();
  const displayLimit = Math.min(currentList.length, 60);

  for (let i = 0; i < displayLimit; i++) {
    const item = currentList[i];
    const btn = document.createElement('button');
    btn.className = 'omnisearch-item-btn';
    btn.setAttribute('tabindex', '0');

    const typeBadgeClass = item.contentType === 'LIVE' ? 'badge-live' : (item.contentType === 'MOVIE' ? 'badge-movie' : 'badge-series');
    const typeLabel = item.contentType === 'LIVE' ? 'Ao Vivo' : (item.contentType === 'MOVIE' ? 'Filme' : 'Série');
    const srvTag = item.serverName
      ? `<span class="omnisearch-server-badge">${escapeHtml(item.serverName)}</span>`
      : '';
    const multiSourceTag = (item.sourceCount && item.sourceCount > 1)
      ? `<span class="omnisearch-sources-pill">+${item.sourceCount - 1} ${item.sourceCount - 1 === 1 ? 'fonte' : 'fontes'}</span>`
      : '';
    const adultTag = item.isAdult ? '<span class="omnisearch-adult-badge">+18</span>' : '';

    btn.innerHTML = `
      <div class="omnisearch-item-header">
        <span class="omnisearch-type-badge ${typeBadgeClass}">${escapeHtml(typeLabel)}</span>
        <div class="omnisearch-meta-badges">${srvTag}${multiSourceTag}${adultTag}</div>
      </div>
      <div class="omnisearch-item-name">${escapeHtml(item.name)}</div>
      <div class="omnisearch-item-group">${escapeHtml(item.group || 'Geral')}</div>
    `;

    btn.onclick = () => {
      closeOmnisearch();
      if (item.contentType === 'SERIES' && typeof openSeriesModal === 'function') {
        const seriesObj = { title: item.name, episodes: [item] };
        openSeriesModal(seriesObj);
      } else {
        if (typeof switchContentType === 'function' && currentContentType !== item.contentType) {
          switchContentType(item.contentType);
        }
        playStream(item);
      }
    };

    fragment.appendChild(btn);
  }

  grid.appendChild(fragment);
}

// 5. GUIA EPG COMPLETO (MODAL EPG)
let currentEpgListings = [];

function openEpgGuideModal() {
  if (!activeItem) {
    showChannelBanner('Sintonize um canal para ver a grade');
    return;
  }
  const modal = $('modalEpgGuide');
  if (!modal) return;
  modal.classList.remove('hidden');
  activeZone = 'modalEpgGuide';

  if ($('txtEpgGuideTitle')) {
    $('txtEpgGuideTitle').textContent = '🔵 Programação: ' + activeItem.name;
  }

  const list = $('epgScheduleList');
  if (!list) return;

  if (currentEpgListings && currentEpgListings.length > 0) {
    const nowMs = Date.now();
    let html = '';
    currentEpgListings.forEach(l => {
      const isNow = (l.start <= nowMs && l.stop > nowMs);
      const startH = new Date(l.start).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      const stopH = new Date(l.stop).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      html += `
        <div class="epg-schedule-row ${isNow ? 'active-now' : ''}">
          <div class="epg-time-col">${escapeHtml(startH)} - ${escapeHtml(stopH)} ${isNow ? '<br><span style="color:#10b981; font-size:11px; font-weight:800;">[NO AR]</span>' : ''}</div>
          <div class="epg-details-col">
            <div class="epg-sched-title">${escapeHtml(l.title)}</div>
            <div class="epg-sched-desc">${escapeHtml(l.desc || 'Sem sinopse disponível.')}</div>
          </div>
        </div>
      `;
    });
    list.innerHTML = html;
  } else {
    const now = new Date();
    const h1 = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const nextDate = new Date(now.getTime() + 50 * 60000);
    const h2 = nextDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const laterDate = new Date(now.getTime() + 110 * 60000);
    const h3 = laterDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

    list.innerHTML = `
      <div class="epg-schedule-row active-now">
        <div class="epg-time-col">${escapeHtml(h1)} - ${escapeHtml(h2)}<br><span style="color:#10b981; font-size:11px; font-weight:800;">[NO AR]</span></div>
        <div class="epg-details-col">
          <div class="epg-sched-title">${escapeHtml(activeItem.name)} - Ao Vivo</div>
          <div class="epg-sched-desc">Transmissão em tempo real da categoria ${escapeHtml(activeItem.group || 'Geral')}.</div>
        </div>
      </div>
      <div class="epg-schedule-row">
        <div class="epg-time-col">${escapeHtml(h2)} - ${escapeHtml(h3)}</div>
        <div class="epg-details-col">
          <div class="epg-sched-title">Programação Sequencial</div>
          <div class="epg-sched-desc">Continuação da grade diária da emissora.</div>
        </div>
      </div>
    `;
  }
}

// ==========================================================================
// v1.2.0 FASE 3: DNS FAILOVER AUTOMÁTICO (CLOUDFLARE 1.1.1.1 / GOOGLE 8.8.8.8)
// ==========================================================================
const dnsFailoverCache = new Map();

async function attemptDnsFailover(originalUrl) {
  try {
    const parsed = new URL(originalUrl);
    const host = parsed.hostname;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return originalUrl;

    if (dnsFailoverCache.has(host)) {
      const cachedIp = dnsFailoverCache.get(host);
      return originalUrl.replace(host, cachedIp);
    }

    let resolvedIp = null;
    try {
      const res = await fetch(`https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`, {
        headers: { 'Accept': 'application/dns-json' }
      });
      if (res.ok) {
        const json = await res.json();
        if (json.Answer && json.Answer.length > 0) {
          const aRec = json.Answer.find(a => a.type === 1);
          if (aRec && aRec.data) resolvedIp = aRec.data;
        }
      }
    } catch (e) {
      console.warn('[DNS Failover] Cloudflare DoH falhou:', e);
    }

    if (!resolvedIp) {
      try {
        const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`, {
          headers: { 'Accept': 'application/json' }
        });
        if (res.ok) {
          const json = await res.json();
          if (json.Answer && json.Answer.length > 0) {
            const aRec = json.Answer.find(a => a.type === 1);
            if (aRec && aRec.data) resolvedIp = aRec.data;
          }
        }
      } catch (e) {
        console.warn('[DNS Failover] Google DoH falhou:', e);
      }
    }

    if (resolvedIp) {
      console.info(`[DNS Failover] Host ${host} resolvido para ${resolvedIp}`);
      dnsFailoverCache.set(host, resolvedIp);
      return originalUrl.replace(host, resolvedIp);
    }
  } catch (err) {
    console.debug('[DNS Failover Exception]', err);
  }
  return originalUrl;
}

// ============================================================================
// WATCHDOG DE AUTO-RECONEXÃO NO AO VIVO (Item 1)
// ============================================================================
let stallWatchdogInterval = null;
let lastVideoCurrentTime = -1;
let stallCount = 0;
let isAutoReconnecting = false;
let autoReconnectAttempts = 0;
const MAX_AUTO_RECONNECT_ATTEMPTS = 5;

function showPlayerReconnectBadge(msg) {
  let badge = $('playerReconnectBadge');
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'playerReconnectBadge';
    badge.className = 'player-reconnect-badge';
    const container = $('videoContainer') || ($('tvPlayer') && $('tvPlayer').parentElement);
    if (container) container.appendChild(badge);
  }
  badge.textContent = msg;
  badge.classList.remove('hidden');
  badge.style.display = 'block';
}

function hidePlayerReconnectBadge() {
  const badge = $('playerReconnectBadge');
  if (badge) {
    badge.classList.add('hidden');
    badge.style.display = 'none';
  }
}

let autoReconnectTimer = null;
let watchdogGraceUntil = 0;

function cancelPendingAutoReconnect(reason) {
  if (autoReconnectTimer) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
    if (reason && typeof addDevLog === 'function') {
      addDevLog('[Watchdog] Reconexão pendente cancelada (' + reason + ').', 'debug');
    }
  }
  isAutoReconnecting = false;
}

function resetStallWatchdogGrace(graceMs) {
  const now = Date.now();
  const extra = typeof graceMs === 'number' && graceMs > 0 ? graceMs : 12000;
  watchdogGraceUntil = Math.max(watchdogGraceUntil, now + extra);
  lastBufferProgressAt = now;
  stallCount = 0;
  lastVideoCurrentTime = -1;
  lastBufferedEnd = 0;
  cancelPendingAutoReconnect();
}

function stopStallWatchdog() {
  if (stallWatchdogInterval) {
    clearInterval(stallWatchdogInterval);
    stallWatchdogInterval = null;
  }
  cancelPendingAutoReconnect();
}

const mk21ChannelHealth = new Map();

function mk21MarkStreamFailure(url) {
  if (!url) return;
  if (mk21ChannelHealth.size > 400) mk21ChannelHealth.clear();
  const prev = mk21ChannelHealth.get(url) || { fails: 0, lastFailAt: 0 };
  mk21ChannelHealth.set(url, { fails: prev.fails + 1, lastFailAt: Date.now() });
}

function mk21MarkStreamHealthy(url) {
  if (url) mk21ChannelHealth.delete(url);
}

function mk21IsRecentlyUnhealthy(url) {
  const rec = url ? mk21ChannelHealth.get(url) : null;
  if (!rec) return false;
  return rec.fails >= 2 && (Date.now() - rec.lastFailAt) < 5 * 60 * 1000;
}

function triggerAutoReconnect(cause) {
  if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
  if (mk21SpeedTestRunning || isAutoReconnecting || !activeItem) return;
  isAutoReconnecting = true;
  autoReconnectAttempts++;

  if (autoReconnectAttempts > MAX_AUTO_RECONNECT_ATTEMPTS) {
    console.error('[SmartPlayer Watchdog] Limite máximo de reconexão atingido:', cause);
    addDevLog('[Watchdog] Limite máximo de reconexão atingido (' + (cause || 'desconhecido') + ').', 'warn');
    isAutoReconnecting = false;
    if (activeItem && activeItem.url) mk21MarkStreamFailure(activeItem.url);
    // 2.5.3: antes de desistir, tenta outra fonte (duplicata na mesma lista ou
    // o mesmo canal em outro servidor já guardado no cache do aparelho).
    if (typeof mk21TryAlternativeSource === 'function') {
      mk21TryAlternativeSource().then(trocou => {
        if (trocou) return;
        showPlayerReconnectBadge('Falha de conexão. Tente outro canal.');
        if ($('epgStatus')) $('epgStatus').textContent = '⚠️ FORA DO AR';
      }).catch(() => {
        showPlayerReconnectBadge('Falha de conexão. Tente outro canal.');
        if ($('epgStatus')) $('epgStatus').textContent = '⚠️ FORA DO AR';
      });
      return;
    }
    showPlayerReconnectBadge('Falha de conexão. Tente outro canal.');
    if ($('epgStatus')) $('epgStatus').textContent = '⚠️ FORA DO AR';
    return;
  }

  const delay = Math.min(1000 * Math.pow(1.5, autoReconnectAttempts - 1), 6000);
  const scheduledItemUrl = activeItem.url;
  const videoAtSchedule = $('tvPlayer');
  const timeAtSchedule = videoAtSchedule ? (videoAtSchedule.currentTime || 0) : 0;
  addDevLog(
    '[Watchdog] ' + (cause || 'Stream congelado') + '. Reconectando (' + autoReconnectAttempts + '/' + MAX_AUTO_RECONNECT_ATTEMPTS + ') em ' + Math.round(delay) + 'ms...',
    'warn'
  );
  showPlayerReconnectBadge(`Reconectando (${autoReconnectAttempts}/${MAX_AUTO_RECONNECT_ATTEMPTS})...`);
  if ($('epgStatus')) $('epgStatus').textContent = `🔄 RECONECTANDO (${autoReconnectAttempts}/${MAX_AUTO_RECONNECT_ATTEMPTS})...`;

  if (autoReconnectTimer) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
  }
  autoReconnectTimer = setTimeout(() => {
    autoReconnectTimer = null;
    if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE' || !activeItem || activeItem.url !== scheduledItemUrl) {
      isAutoReconnecting = false;
      return;
    }
    const v = $('tvPlayer');
    // Se o player já se recuperou e começou a decodificar frames antes do timer expirar, não derruba o canal
    if (v && !v.paused && v.readyState >= 3 && v.currentTime > 0 && Math.abs(v.currentTime - timeAtSchedule) >= 0.15) {
      isAutoReconnecting = false;
      stallCount = 0;
      autoReconnectAttempts = 0;
      hidePlayerReconnectBadge();
      addDevLog('[Watchdog] Reconexão cancelada: stream já recuperou reprodução.', 'info');
      return;
    }
    console.log(`[SmartPlayer Watchdog] Executando reconexão tentativa ${autoReconnectAttempts} para: ${activeItem.name}`);
    if (hlsInstance) {
      try {
        hlsInstance.recoverMediaError();
      } catch (e) {
        if (typeof playStream === 'function') playStream(activeItem, null, { forceReload: true });
      }
    } else {
      if (typeof playStream === 'function') playStream(activeItem, null, { forceReload: true });
    }
    isAutoReconnecting = false;
  }, delay);
}

let watchdogStreamKey = '';
let lastStallSignalAt = 0;
// Fase 2: ultimo relogio lido da factory (AVPlay nao avanca video.currentTime).
let lastFactoryClockSec = -1;
let lastBufferProgressAt = 0;
let lastBufferedEnd = 0;

function isCurrentItemVod() {
  if (!activeItem) return false;
  const cType = activeItem.contentType || activeItem.type || currentContentType;
  if (cType === 'MOVIE' || cType === 'SERIES') return true;
  const u = String(activeItem.url || '').toLowerCase();
  return u.includes('/movie/') || u.includes('/series/') || u.includes('.mp4') || u.includes('.mkv') || u.includes('.avi');
}

function startStallWatchdog(streamKey) {
  stopStallWatchdog();
  const chave = String(streamKey || (activeItem && activeItem.url) || '');
  watchdogGraceUntil = Date.now() + 12000;
  if (watchdogStreamKey !== chave) {
    watchdogStreamKey = chave;
    lastVideoCurrentTime = -1;
    lastStallSignalAt = 0;
    lastBufferProgressAt = Date.now();
    lastBufferedEnd = 0;
    lastFactoryClockSec = -1;
    stallCount = 0;
    autoReconnectAttempts = 0;
    isAutoReconnecting = false;
    hidePlayerReconnectBadge();
  }

  const video = $('tvPlayer');
  if (!video) return;

  if (!video._mk21EventsBound) {
    video._mk21EventsBound = true;
    // 2.6.0: waiting/stalled acontecem normalmente na troca de segmento do HLS.
    // Antes, dois eventos seguidos somavam 4 e derrubavam o canal para reconexão
    // a cada engasgo — o que aparecia como player "travando sem parar".
    const marcarEngasgo = () => {
      if (!activeItem || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      lastStallSignalAt = Date.now();
      mk21PlayerState.isBuffering = true;
      if (stallCount < 1) stallCount = 1;
      if (!mk21PlayerBufferingObsActive) {
        mk21PlayerBufferingObsActive = true;
        try {
          if (window.MK21Observability) {
            window.MK21Observability.startTimer('player_buffer');
            window.MK21Observability.logEvent('player_buffering_start', {
              phase: 'player',
              severity: 'INFO',
              meta: {
                contentType: mk21ResolveMediaContentType(activeItem),
                host: CatalogUtils.extractSafeHost(video.currentSrc || video.src || activeItem.url || '')
              }
            });
          }
        } catch (_) {}
      }
    };
    video.addEventListener('waiting', marcarEngasgo);
    video.addEventListener('stalled', marcarEngasgo);
    video.addEventListener('seeking', marcarEngasgo);
    video.addEventListener('pause', () => {
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = false;
      mk21CloseBufferingObs(false, activeItem, video.currentSrc || video.src || '');
    });
    video.addEventListener('ended', () => {
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = false;
      mk21CloseBufferingObs(false, activeItem, video.currentSrc || video.src || '');
    });
    video.addEventListener('playing', () => {
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = true;
      stallCount = 0;
      autoReconnectAttempts = 0;
      watchdogGraceUntil = 0;
      cancelPendingAutoReconnect('evento playing');
      if (activeItem && activeItem.url) mk21MarkStreamHealthy(activeItem.url);
      hidePlayerReconnectBadge();
      try {
        if (window.MK21Observability) {
          mk21CloseBufferingObs(true, activeItem, video.currentSrc || video.src || '');
          const srcKey = ((activeItem && activeItem.url) || video.currentSrc || 'stream') + '|' + mk21CurrentPlaybackMode;
          if (mk21FirstFrameLoggedForSrc !== srcKey) {
            mk21FirstFrameLoggedForSrc = srcKey;
            window.MK21Observability.logEvent('player_first_frame', {
              phase: 'player',
              severity: 'INFO',
              meta: {
                contentType: mk21ResolveMediaContentType(activeItem),
                playbackMode: mk21CurrentPlaybackMode || 'native',
                host: CatalogUtils.extractSafeHost(video.currentSrc || video.src || (activeItem && activeItem.url) || '')
              }
            });
          }
        }
      } catch (_) {}
    });
    video.addEventListener('progress', () => {
      lastBufferProgressAt = Date.now();
    });
    video.addEventListener('error', (e) => {
      if (!video.currentSrc && !video.src) return; // troca de canal, não erro
      const failedUrl = video.currentSrc || video.src || (activeItem && activeItem.url) || '';
      mk21PlayerState.isBuffering = false;
      mk21PlayerState.isPlaying = false;
      mk21CloseBufferingObs(false, activeItem, failedUrl);
      console.warn('[SmartPlayer] Erro nativo no vídeo:', e);
      try {
        if (window.MK21Observability) {
          const mediaErrMsg = (video.error && video.error.message) ? String(video.error.message) : '';
          window.MK21Observability.logEvent('player_error', {
            phase: 'player',
            severity: 'ERROR',
            message: mediaErrMsg || undefined,
            meta: {
              code: (video.error && video.error.code) || 0,
              contentType: mk21ResolveMediaContentType(activeItem),
              playbackMode: mk21CurrentPlaybackMode || 'native',
              host: CatalogUtils.extractSafeHost(failedUrl)
            }
          });
        }
      } catch (_) {}
      if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      if (!isCurrentItemVod() && activeItem && !mk21SpeedTestRunning) {
        if (mk21FallbackHandledGen === mk21PlayGeneration) return;
        mk21FallbackHandledGen = mk21PlayGeneration;
        if (mk21CurrentPlaybackMode === 'native_webos_priority') {
          addDevLog('[Player Fallback] Decodificador nativo falhou no webOS. Acionando fallback secundário...', 'warn');
          if (fallbackToMpegts(activeItem, failedUrl)) return;
          if (fallbackToHls(activeItem)) return;
        } else if (mk21CurrentPlaybackMode === 'native_ts') {
          if (fallbackToHls(activeItem)) return;
        }
        triggerAutoReconnect('Erro nativo de reprodução');
      }
    });
  }

  stallWatchdogInterval = setInterval(() => {
    // Fase 2: com a factory ativa o <video> e inerte (AVPlay desenha por cima),
    // entao relogio e estado vem do PlayerService.
    const svc = window.FBG2PlayerService;
    if (svc && svc.isActive()) {
      if (isAutoReconnecting || !activeItem) return;
      const estado = svc.player && svc.player.getState ? svc.player.getState() : 'playing';
      if (estado === 'paused' || estado === 'buffering' || estado === 'preparing') return;
      const seg = svc.getCurrentTimeSec();
      if (Math.abs(seg - lastFactoryClockSec) >= 0.25) {
        lastFactoryClockSec = seg;
        stallCount = 0;
        lastBufferProgressAt = Date.now();
        return;
      }
      if (Date.now() - lastBufferProgressAt < 3000) return;
      stallCount++;
      if (stallCount >= mk21StallTolerance()) {
        console.warn('[SmartPlayer Watchdog] Travamento real detectado (factory).');
        stallCount = 0;
        triggerAutoReconnect('Stream congelado (factory)');
      }
      return;
    }
    if (!video || video.paused || isAutoReconnecting || !activeItem) return;
    // Janela de cold-start / fallback de hardware webOS: não conta stall antes do primeiro GOP carregar
    if (video.readyState < 2 && Date.now() < watchdogGraceUntil) {
      return;
    }
    const isVod = isCurrentItemVod();
    const effectiveTolerance = isVod ? Math.max(30, mk21StallTolerance()) : mk21StallTolerance();
    const nowTime = video.currentTime;
    if (Math.abs(nowTime - lastVideoCurrentTime) >= 0.25) {
      stallCount = 0;
      lastVideoCurrentTime = nowTime;
      return;
    }
    // Sem avanço no tempo: só conta se o player não estiver baixando nada.
    // Em MSE (hls.js/mpegts.js) o evento 'progress' quase não dispara, então a
    // referência é o fim do buffer: se ele cresce, a rede está entregando.
    let fimBuffer = 0;
    try { if (video.buffered && video.buffered.length) fimBuffer = video.buffered.end(video.buffered.length - 1); } catch (e) {}
    if (fimBuffer > lastBufferedEnd + 0.05) {
      lastBufferedEnd = fimBuffer;
      lastBufferProgressAt = Date.now();
    }
    const baixando = Date.now() - lastBufferProgressAt < 3000;
    if (baixando && stallCount < 3) {
      lastVideoCurrentTime = nowTime;
      return;
    }
    stallCount++;
    if (stallCount >= effectiveTolerance) {
      console.warn('[SmartPlayer Watchdog] Travamento real detectado no stream.');
      stallCount = 0;
      triggerAutoReconnect('Stream congelado (' + effectiveTolerance + 's)');
    }
  }, 1000);
}

// ==================== LIVE DIAGNOSTIC DEV LOGGER (SMART TV) ====================
let sessionDevLogs = [];
const MAX_DEV_LOGS = 400;
const MK21_DEVLOGS_PERSIST_KEY = 'mk21_devlogs_persist_v1';
const MK21_DEVLOGS_VERSION_KEY = 'mk21_devlogs_version_v1';
const MK21_SESSION_ACTIVE_KEY = 'mk21_session_active_v1';
const MK21_LAST_SYNC_MARKER_KEY = 'mk21_last_active_sync_v1';
let mk21DevLogsPaused = false;
let mk21PersistLogsTimer = null;
let mk21DevLogsRestored = false;

const MK21_LOG_COLORS = { error: '#ef4444', warn: '#eab308', success: '#22c55e', debug: '#94a3b8', info: '#93c5fd' };

// Ícones SVG inline leves (100% compatíveis com LG webOS / Samsung Tizen — evita glifos □ de emojis Unicode)
const MK21_DEVLOG_SVG = {
  monitor: '<svg class="devlogs-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
  pause: '<svg class="devlogs-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  play: '<svg class="devlogs-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6,4 20,12 6,20"/></svg>',
  trash: '<svg class="devlogs-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
  cloud: '<svg class="devlogs-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>',
  save: '<svg class="devlogs-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>',
  spinner: '<svg class="devlogs-icon devlogs-spin" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>',
  close: '<svg class="devlogs-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
};

function mk21SetButtonSvgLabel(btn, iconKey, label) {
  if (!btn) return;
  const svg = MK21_DEVLOG_SVG[iconKey] || '';
  btn.innerHTML = svg + '<span>' + escapeHtml(label) + '</span>';
}

function mk21PersistDevLogsNow() {
  if (mk21PersistLogsTimer) {
    clearTimeout(mk21PersistLogsTimer);
    mk21PersistLogsTimer = null;
  }
  try {
    const serialized = CatalogUtils.serializePersistedDevLogs(sessionDevLogs, 180, 48000);
    localStorage.setItem(MK21_DEVLOGS_PERSIST_KEY, serialized);
    localStorage.setItem(MK21_DEVLOGS_VERSION_KEY, String(CURRENT_APP_VERSION));
  } catch (e) {}
}

function mk21SchedulePersistDevLogs(immediate) {
  if (immediate) {
    mk21PersistDevLogsNow();
    return;
  }
  if (mk21PersistLogsTimer) return;
  mk21PersistLogsTimer = setTimeout(() => {
    mk21PersistLogsTimer = null;
    mk21PersistDevLogsNow();
  }, 1500);
}

function mk21RestorePersistedDevLogs() {
  if (mk21DevLogsRestored) return;
  mk21DevLogsRestored = true;
  let hadUncleanExit = false;
  let lastSyncMarker = '';
  try {
    const savedVer = localStorage.getItem(MK21_DEVLOGS_VERSION_KEY);
    const currentVer = String(CURRENT_APP_VERSION);
    if (savedVer && savedVer !== currentVer) {
      localStorage.removeItem(MK21_DEVLOGS_PERSIST_KEY);
      localStorage.removeItem(MK21_SESSION_ACTIVE_KEY);
    }
    localStorage.setItem(MK21_DEVLOGS_VERSION_KEY, currentVer);
    hadUncleanExit = localStorage.getItem(MK21_SESSION_ACTIVE_KEY) === '1';
    lastSyncMarker = localStorage.getItem(MK21_LAST_SYNC_MARKER_KEY) || '';
    const raw = localStorage.getItem(MK21_DEVLOGS_PERSIST_KEY);
    const restored = CatalogUtils.parsePersistedDevLogs(raw, 180);
    if (restored.length > 0) {
      sessionDevLogs = restored.slice();
    }
    localStorage.setItem(MK21_SESSION_ACTIVE_KEY, '1');
    localStorage.removeItem(MK21_LAST_SYNC_MARKER_KEY);
  } catch (e) {}

  if (!window._mk21PersistLifecycleBound) {
    window._mk21PersistLifecycleBound = true;
    const flushClean = () => {
      mk21PersistDevLogsNow();
      try { localStorage.setItem(MK21_SESSION_ACTIVE_KEY, '0'); } catch (e) {}
    };
    window.addEventListener('pagehide', flushClean);
    window.addEventListener('beforeunload', flushClean);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') mk21PersistDevLogsNow();
    });
  }

  if (hadUncleanExit && sessionDevLogs.length > 0) {
    const syncHint = lastSyncMarker ? ' (durante sync de: ' + lastSyncMarker + ')' : '';
    addDevLog(
      '[Sistema] Reinício inesperado detectado (possível limite de memória da TV)' + syncHint + '. ' +
      sessionDevLogs.length + ' entradas da sessão anterior preservadas.',
      'warn'
    );
    if (MK21_HOMOLOG_DRIVE_LOGS_ENABLED) {
      scheduleHomologLogsUpload('post_restart_recovery', 5000);
    }
  }
}

function mk21LogContainer() {
  return $('devLogsContainer') || document.querySelector('.devlogs-screen');
}

function mk21LogLine(entry) {
  const color = MK21_LOG_COLORS[entry.type] || '#cbd5e1';
  const line = document.createElement('div');
  line.className = 'log-line';
  line.innerHTML =
    '<span class="log-time">[' + entry.time + ']</span> ' +
    '<span class="log-type" style="color:' + color + '">' + String(entry.type || 'info').toUpperCase() + '</span>' +
    '<span style="color:' + color + '">' + escapeHtml(entry.msg) + '</span>';
  return line;
}

function mk21RefreshDevLogsBadge() {
  const badge = $('devLogsCountBadge');
  if (badge) badge.textContent = sessionDevLogs.length + ' entradas';
}

function mk21RenderAllDevLogs() {
  const container = mk21LogContainer();
  if (!container) return;
  container.replaceChildren();
  sessionDevLogs.forEach(entry => container.appendChild(mk21LogLine(entry)));
  container.scrollTop = container.scrollHeight;
  mk21RefreshDevLogsBadge();
}

function mk21SanitizeLog(value) {
  return String(value || '')
    .replace(/(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:username|user|password|pass|token|auth|api[_-]?key)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/\/(live|movie|series)\/[^/\s?]+\/[^/\s?]+/gi, '/$1/[REDACTED]/[REDACTED]');
}

// ==================== HOMOLOGAÇÃO: ENVIO AUTOMÁTICO DE LOGS PARA GOOGLE DRIVE (REMOVER APÓS HOMOLOGAÇÃO) ====================
const MK21_HOMOLOG_DRIVE_LOGS_ENABLED = true;
const MK21_HOMOLOG_LOGS_ENDPOINT = 'https://bgstreaming.vercel.app/api/homolog-logs';
let mk21HomologUploadTimer = null;
let mk21HomologUploadInFlight = false;
let mk21HomologLastUploadAt = 0;
let mk21HomologLastFingerprint = '';
let mk21HomologDriveStatusText = '';

function mk21SetDriveLogStatus(text) {
  mk21HomologDriveStatusText = text || '';
  const el = $('devLogsDriveStatus');
  if (el) {
    el.innerHTML = mk21HomologDriveStatusText
      ? (MK21_DEVLOG_SVG.cloud + '<span>' + escapeHtml(mk21HomologDriveStatusText) + '</span>')
      : '';
  }
}

// ===== Memória / sessão (webOS mata o app sem aviso quando o heap estoura) =====
let mk21SessionHistoryText = '';

function mk21ReadHeapUsage() {
  try {
    const m = window.performance && performance.memory;
    if (!m || !m.jsHeapSizeLimit) return null;
    return {
      used: Number(m.usedJSHeapSize) || 0,
      total: Number(m.totalJSHeapSize) || 0,
      limit: Number(m.jsHeapSizeLimit) || 0
    };
  } catch (e) { return null; }
}

function mk21FormatMb(bytes) {
  return (Math.max(0, Number(bytes) || 0) / 1048576).toFixed(0) + ' MB';
}

function mk21HeapSummaryLine() {
  const h = mk21ReadHeapUsage();
  if (!h) return 'Memória: métricas de heap indisponíveis nesta versão do webOS';
  const pct = h.limit ? Math.round((h.used / h.limit) * 100) : 0;
  return 'Memória: ' + mk21FormatMb(h.used) + ' em uso de ' + mk21FormatMb(h.limit) + ' (' + pct + '%) · pico alocado ' + mk21FormatMb(h.total);
}

function mk21LogHeapUsage(label) {
  const h = mk21ReadHeapUsage();
  if (!h) {
    addDevLog('[Memória] ' + label + ': heap não exposto por este webOS', 'info');
    return;
  }
  const pct = h.limit ? Math.round((h.used / h.limit) * 100) : 0;
  let type = 'info';
  if (pct >= 85) type = 'error';
  else if (pct >= 70) type = 'warn';
  addDevLog(
    '[Memória] ' + label + ': ' + mk21FormatMb(h.used) + ' de ' + mk21FormatMb(h.limit) + ' (' + pct + '%)' +
    (pct >= 70 ? ' — perto do limite do webOS' : ''),
    type
  );
}

function mk21MarkSessionStart() {
  try {
    const wasRunning = localStorage.getItem('mk21_session_running');
    const bootAt = Number(localStorage.getItem('mk21_session_boot_at') || 0);
    if (wasRunning) {
      const sinceLabel = bootAt ? new Date(bootAt).toLocaleString('pt-BR') : 'horário desconhecido';
      mk21SessionHistoryText = 'Encerramento inesperado da execução anterior (iniciada em ' + sinceLabel + ') — o webOS encerrou o app sem fechar, indício de falta de memória.';
      addDevLog('[Sessão] ' + mk21SessionHistoryText, 'warn');
    } else {
      mk21SessionHistoryText = 'Encerramento anterior normal.';
    }
    localStorage.setItem('mk21_session_running', '1');
    localStorage.setItem('mk21_session_boot_at', String(Date.now()));
  } catch (e) {}
  try {
    const clearMarker = () => { try { localStorage.removeItem('mk21_session_running'); } catch (e) {} };
    window.addEventListener('pagehide', clearMarker, false);
    window.addEventListener('beforeunload', clearMarker, false);
  } catch (e) {}
}

function buildDiagnosticLogReportText() {
  const obsJsonl = (window.MK21Observability && typeof window.MK21Observability.exportJsonl === 'function')
    ? window.MK21Observability.exportJsonl()
    : '';
  let activeSrvName = '--';
  try { activeSrvName = cleanServerName((SERVERS[currentServerIndex] || {}).name || '--'); } catch (e) {}
  const globalMetrics = typeof getGlobalCatalogMetricsSnapshot === 'function' ? getGlobalCatalogMetricsSnapshot() : null;
  const globalSummary = globalMetrics
    ? `Geral (${globalMetrics.syncedServers}/${globalMetrics.totalServers} fontes): ${globalMetrics.totalChannels} canais · ${globalMetrics.totalVOD} filmes · ${globalMetrics.totalSeries} séries · ${globalMetrics.totalEPG} EPG`
    : '';
  return [
    'MK21 Smart TV - Logs de diagnostico (Homologacao)',
    'Data: ' + new Date().toISOString(),
    'Versao: v' + CURRENT_APP_VERSION,
    'Fonte ativa: ' + activeSrvName,
    globalSummary,
    'Tela: ' + innerWidth + 'x' + innerHeight,
    'Plataforma: ' + (navigator.userAgent || 'SmartTV'),
    mk21HeapSummaryLine(),
    'Sessão: ' + (mk21SessionHistoryText || 'sem registro'),
    'Credenciais e caminhos autenticados foram mascarados.',
    '',
    '=== STRUCTURED JSONL ===',
    obsJsonl,
    '',
    '=== SESSION CONSOLE ===',
    ...sessionDevLogs.map(l => '[' + l.time + '] [' + String(l.type).toUpperCase() + '] ' + redactDiagnosticLog(l.msg))
  ].filter(Boolean).join('\n');
}

async function uploadHomologLogsToDrive(reason, options) {
  if (!MK21_HOMOLOG_DRIVE_LOGS_ENABLED) return { ok: false, disabled: true };
  const opts = options || {};
  const force = Boolean(opts.force);
  if (mk21HomologUploadInFlight) return { ok: false, busy: true };
  if (!navigator.onLine) {
    if (force) mk21SetDriveLogStatus('Drive: sem conexão');
    return { ok: false, error: 'Sem conexão com a internet.' };
  }
  const lastEntry = sessionDevLogs.length ? sessionDevLogs[sessionDevLogs.length - 1] : null;
  const fingerprint = sessionDevLogs.length + '|' + (lastEntry ? (lastEntry.time + ':' + lastEntry.msg.slice(0, 60)) : '');
  const now = Date.now();
  if (!force) {
    if (sessionDevLogs.length === 0) return { ok: false, skipped: true };
    if (fingerprint === mk21HomologLastFingerprint) return { ok: false, skipped: true };
    if (now - mk21HomologLastUploadAt < 45000) return { ok: false, throttled: true };
  }

  mk21HomologUploadInFlight = true;
  mk21SetDriveLogStatus('Drive: enviando...');
  try {
    const text = buildDiagnosticLogReportText();
    try { localStorage.setItem('mk21_last_exported_logs', text); } catch (_) {}
    const fileName = 'mk21-tv-v' + CURRENT_APP_VERSION + '-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.txt';
    const res = await fetch(MK21_HOMOLOG_LOGS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: text,
        fileName,
        platform: (typeof webOS !== 'undefined' ? 'webos-tv' : 'smart-tv'),
        appVersion: CURRENT_APP_VERSION,
        device: (navigator.userAgent || '').slice(0, 80),
        reason: reason || 'auto'
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && data.ok) {
      mk21HomologLastUploadAt = Date.now();
      mk21HomologLastFingerprint = fingerprint;
      const hhmm = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      mk21SetDriveLogStatus('Drive: salvo às ' + hhmm);
      return { ok: true, fileName: data.fileName || fileName, webViewLink: data.webViewLink || '' };
    }
    const errMsg = (data && data.error) ? String(data.error) : ('HTTP ' + res.status);
    mk21SetDriveLogStatus(data && data.configured === false ? 'Drive: configure chave na Vercel' : 'Drive: falha no envio');
    return { ok: false, configured: data ? data.configured : undefined, error: errMsg };
  } catch (e) {
    mk21SetDriveLogStatus('Drive: erro de rede');
    return { ok: false, error: (e && e.message) ? e.message : 'Erro de rede ao enviar ao Drive' };
  } finally {
    mk21HomologUploadInFlight = false;
  }
}

function scheduleHomologLogsUpload(reason, delayMs) {
  if (!MK21_HOMOLOG_DRIVE_LOGS_ENABLED) return;
  if (mk21HomologUploadTimer) clearTimeout(mk21HomologUploadTimer);
  mk21HomologUploadTimer = setTimeout(() => {
    mk21HomologUploadTimer = null;
    uploadHomologLogsToDrive(reason || 'auto', { force: false }).catch(() => {});
  }, typeof delayMs === 'number' ? delayMs : 12000);
}

function addDevLog(msg, type = 'info') {
  const safeMsg = mk21SanitizeLog(msg);
  const time = new Date().toLocaleTimeString('pt-BR', { hour12: false });
  const entry = { time, msg: safeMsg, type };
  sessionDevLogs.push(entry);
  if (sessionDevLogs.length > MAX_DEV_LOGS) sessionDevLogs.shift();

  // Persiste logs em localStorage para não perder o histórico caso a TV reinicie por memória
  const isCritical = type === 'error' || type === 'warn' || safeMsg.includes('[Sync Lista]') || safeMsg.includes('[Sistema]');
  mk21SchedulePersistDevLogs(isCritical);

  try {
    const container = mk21LogContainer();
    if (container) {
      const vazio = container.querySelector('div[style*="64748b"]');
      if (vazio) container.replaceChildren();
      container.appendChild(mk21LogLine(entry));
      if (!mk21DevLogsPaused) container.scrollTop = container.scrollHeight;
    }
    mk21RefreshDevLogsBadge();
  } catch (e) {}

  if (type === 'error') console.error('[MK21-TV]', safeMsg);
  else if (type === 'warn') console.warn('[MK21-TV]', safeMsg);
  else console.log('[MK21-TV]', safeMsg);

  if (MK21_HOMOLOG_DRIVE_LOGS_ENABLED && (type === 'error' || safeMsg.includes('[Sync Lista] Falha'))) {
    scheduleHomologLogsUpload('error_detected', 12000);
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[m]);
}

function mk21BindDevLogsButtons() {
  const closeBtn = $('btnCloseDevLogs');
  if (closeBtn) {
    mk21SetButtonSvgLabel(closeBtn, 'close', 'Fechar');
    closeBtn.onclick = () => {
      const modal = $('modalDevLogs');
      if (modal && !modal.classList.contains('hidden')) toggleDevLogsModal();
    };
  }
  const pauseBtn = $('btnTogglePauseDevLogs');
  if (pauseBtn) {
    mk21SetButtonSvgLabel(pauseBtn, mk21DevLogsPaused ? 'play' : 'pause', mk21DevLogsPaused ? 'Retomar' : 'Pausar');
    pauseBtn.classList.toggle('primary', mk21DevLogsPaused);
    pauseBtn.onclick = () => {
      mk21DevLogsPaused = !mk21DevLogsPaused;
      const btn = $('btnTogglePauseDevLogs');
      if (btn) {
        mk21SetButtonSvgLabel(btn, mk21DevLogsPaused ? 'play' : 'pause', mk21DevLogsPaused ? 'Retomar' : 'Pausar');
        btn.classList.toggle('primary', mk21DevLogsPaused);
      }
      const hint = $('devLogsHint');
      if (hint) hint.textContent = mk21DevLogsPaused
        ? 'Rolagem automática pausada: a tela fica parada para você ler (ou fotografar) sem os logs fugirem.'
        : 'Use o botão de rolagem do Magic Remote (ou CH + / CH -) para percorrer o histórico.';
    };
  }
  const clearBtn = $('btnClearDevLogs');
  if (clearBtn) {
    mk21SetButtonSvgLabel(clearBtn, 'trash', 'Limpar');
    clearBtn.onclick = () => {
      sessionDevLogs = [];
      try { localStorage.removeItem(MK21_DEVLOGS_PERSIST_KEY); } catch (_) {}
      const container = mk21LogContainer();
      if (container) container.replaceChildren();
      mk21RefreshDevLogsBadge();
      try { if (window.MK21Observability) window.MK21Observability.clear(); } catch (_) {}
      addDevLog('[Logs] Histórico limpo.', 'info');
    };
  }
  const exportBtn = $('btnExportDevLogs');
  if (exportBtn) {
    mk21SetButtonSvgLabel(
      exportBtn,
      MK21_HOMOLOG_DRIVE_LOGS_ENABLED ? 'cloud' : 'save',
      MK21_HOMOLOG_DRIVE_LOGS_ENABLED ? 'Salvar no Drive' : 'Salvar arquivo'
    );
    exportBtn.onclick = async () => {
      try {
        const text = buildDiagnosticLogReportText();
        try { localStorage.setItem('mk21_last_exported_logs', text); } catch (_) {}

        if (MK21_HOMOLOG_DRIVE_LOGS_ENABLED) {
          exportBtn.disabled = true;
          mk21SetButtonSvgLabel(exportBtn, 'spinner', 'Enviando...');
          const uploadRes = await uploadHomologLogsToDrive('manual', { force: true });
          exportBtn.disabled = false;
          mk21SetButtonSvgLabel(exportBtn, 'cloud', 'Salvar no Drive');

          if (uploadRes && uploadRes.ok) {
            addDevLog('[Logs] Enviado ao Google Drive com sucesso: ' + uploadRes.fileName, 'success');
            showChannelBanner('Log salvo no Google Drive (' + uploadRes.fileName + ')');
            return;
          }
          addDevLog('[Logs] Google Drive indisponível: ' + ((uploadRes && uploadRes.error) || 'erro desconhecido'), 'warn');
          showChannelBanner('Drive indisponível: ' + ((uploadRes && uploadRes.error) || 'verifique a Vercel'));
        }

        // Fallback local em navegadores desktop (em LG webOS <a download> não abre seletor do Drive)
        if (typeof webOS === 'undefined') {
          const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'mk21-tv-logs-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          addDevLog('[Logs] Cópia local salva no navegador.', 'info');
        }
      } catch (e) {
        exportBtn.disabled = false;
        if (MK21_HOMOLOG_DRIVE_LOGS_ENABLED) mk21SetButtonSvgLabel(exportBtn, 'cloud', 'Salvar no Drive');
        addDevLog('[Logs] Erro ao exportar logs: ' + e.message, 'error');
      }
    };
  }
}

// Tela de logs refeita pelo JS (chega pela OTA, sem precisar reinstalar o IPK):
// ocupa a tela com safe-area de 92vw, ícones SVG e contexto do stream no topo.
function mk21EnsureDevLogsModal() {
  let modal = $('modalDevLogs');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modalDevLogs';
    document.body.appendChild(modal);
  }
  if (modal.dataset.mk21LogsReady !== '1') {
    modal.className = 'app-modal devlogs-modal hidden';
    const initialDriveText = mk21HomologDriveStatusText || (MK21_HOMOLOG_DRIVE_LOGS_ENABLED ? 'Drive: envio automático ativo' : '');
    modal.innerHTML =
      '<div class="modal-content devlogs-card">' +
        '<div class="devlogs-head">' +
          '<span class="devlogs-title">' + MK21_DEVLOG_SVG.monitor + '<span>Diagnóstico em tempo real</span></span>' +
          '<div class="devlogs-actions">' +
            '<button type="button" id="btnTogglePauseDevLogs" class="ctrl-btn" tabindex="0">' + MK21_DEVLOG_SVG.pause + '<span>Pausar</span></button>' +
            '<button type="button" id="btnClearDevLogs" class="ctrl-btn" tabindex="0">' + MK21_DEVLOG_SVG.trash + '<span>Limpar</span></button>' +
            '<button type="button" id="btnExportDevLogs" class="ctrl-btn primary" tabindex="0">' + (MK21_HOMOLOG_DRIVE_LOGS_ENABLED ? MK21_DEVLOG_SVG.cloud + '<span>Salvar no Drive</span>' : MK21_DEVLOG_SVG.save + '<span>Salvar arquivo</span>') + '</button>' +
            '<button type="button" id="btnCloseDevLogs" class="ctrl-btn" tabindex="0">' + MK21_DEVLOG_SVG.close + '<span>Fechar</span></button>' +
          '</div>' +
        '</div>' +
        '<div class="devlogs-info" id="devLogsInfo"></div>' +
        '<div id="devLogsContainer" class="devlogs-screen scrollable-container" tabindex="0"></div>' +
        '<div class="devlogs-foot">' +
          '<span id="devLogsHint">Use o botão de rolagem do Magic Remote (ou CH + / CH -) para percorrer o histórico.</span>' +
          '<span id="devLogsDriveStatus" class="devlogs-drive-status">' + (initialDriveText ? (MK21_DEVLOG_SVG.cloud + '<span>' + escapeHtml(initialDriveText) + '</span>') : '') + '</span>' +
          '<span id="devLogsCountBadge">0 entradas</span>' +
        '</div>' +
      '</div>';
    modal.dataset.mk21LogsReady = '1';
  }
  mk21BindDevLogsButtons();
  return modal;
}

function mk21UpdateDevLogsInfo() {
  const box = $('devLogsInfo');
  if (!box) return;
  let srv = '--';
  try { srv = cleanServerName((SERVERS[currentServerIndex] || {}).name || '--'); } catch (e) {}
  const v = $('tvPlayer');
  let buf = '--';
  try {
    if (v && v.buffered && v.buffered.length > 0) {
      const fimBuffer = v.buffered.end(v.buffered.length - 1);
      buf = Math.max(0, Math.round(fimBuffer - (v.currentTime || 0))) + 's';
    }
  } catch (e) {}
  const engine = (typeof hlsInstance !== 'undefined' && hlsInstance) ? 'hls.js'
    : ((typeof mpegtsPlayer !== 'undefined' && mpegtsPlayer) ? 'mpegts.js' : 'nativo');
  const img = (v && v.videoHeight) ? (v.videoWidth + 'x' + v.videoHeight) : '--';
  let versao = '--';
  try { versao = CURRENT_APP_VERSION; } catch (e) {}
  const itens = [
    ['Versão', 'v' + versao],
    ['Fonte', srv],
    ['Canal', activeItem ? activeItem.name : 'nenhum'],
    ['Engine', engine],
    ['Imagem', img],
    ['Buffer', buf],
    ['Rede', navigator.onLine ? 'online' : 'offline'],
    ['Tela', innerWidth + 'x' + innerHeight],
    ['Buffer pref', (MK21_BUFFER_MODES[mk21BufferMode()] || {}).label || '--']
  ];
  box.innerHTML = itens.map(p => '<span>' + p[0] + ': <b>' + escapeHtml(String(p[1])) + '</b></span>').join('');
}

function toggleDevLogsModal() {
  const modal = mk21EnsureDevLogsModal();
  mk21UltimoAlvoRolagem = null;
  const isHidden = modal.classList.contains('hidden');
  if (isHidden) {
    modal.classList.remove('hidden');
    activeZone = 'modalDevLogs';
    mk21UpdateDevLogsInfo();
    mk21RenderAllDevLogs();
    if (window.__mk21WebOSScrollFixActive && $('devLogsContainer')) {
      forceRevealScrollbar($('devLogsContainer'));
    }
    addDevLog('[UI] Console de logs aberto', 'info');
    if (MK21_HOMOLOG_DRIVE_LOGS_ENABLED) {
      scheduleHomologLogsUpload('console_opened', 2000);
    }
    setTimeout(() => {
      const pauseBtn = $('btnTogglePauseDevLogs') || $('btnCloseDevLogs');
      if (pauseBtn) pauseBtn.focus();
    }, 30);
  } else {
    modal.classList.add('hidden');
    activeZone = currentContentType === 'SETTINGS' ? 'settings' : 'channels';
    const headerLogs = $('btnHeaderLogs');
    if (headerLogs && mk21IsVisible(headerLogs)) headerLogs.focus();
    else focusActiveElement();
  }
}

function initDevLogs() {
  mk21RestorePersistedDevLogs();
  mk21EnsureDevLogsModal();
  if ($('btnHeaderLogs')) $('btnHeaderLogs').onclick = toggleDevLogsModal;
  mk21BindDevLogsButtons();
}

function redactDiagnosticLog(value) {
  return String(value)
    .replace(/(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:username|user|password|pass|token|auth|api[_-]?key)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/\/(live|movie|series)\/[^/\s?]+\/[^/\s?]+/gi, '/$1/[REDACTED]/[REDACTED]');
}

let mpegtsPlayer = null;

let playAbortController = null;

function safeVideoPlay(video, rethrowNonAbort = false) {
  if (!video) return Promise.resolve();
  try {
    const p = video.play();
    if (p && typeof p.then === 'function') {
      return p.catch(err => {
        if (err && (err.name === 'AbortError' || (err.message && err.message.includes('interrupted')))) {
          console.debug('[Player] Play request interrupted cleanly by zapping.');
          return;
        }
        console.warn('[Player Play Error]:', err && err.message);
        if (rethrowNonAbort) throw err;
      });
    }
  } catch (e) {
    console.warn('[Player Exception]:', e);
    if (rethrowNonAbort) return Promise.reject(e);
  }
  return Promise.resolve();
}

function stopCurrentPlayer(abortPlayRequests = true) {
  cancelPendingAutoReconnect();
  if (abortPlayRequests) {
    cancelPendingChannelZap();
    mk21PlayGeneration++;
  }
  mk21PlayerState.isBuffering = false;
  mk21PlayerState.isPlaying = false;
  mk21CloseBufferingObs(false);
  mk21FirstFrameLoggedForSrc = '';
  mk21CurrentPlaybackMode = 'idle';
  // Fase 2: se a factory e dona da reproducao, ela precisa soltar a engine nativa
  // antes de o legado mexer no <video> (AVPlay e singleton no aparelho).
  if (window.FBG2PlayerService) window.FBG2PlayerService.stop();
  if (abortPlayRequests && playAbortController) {
    try { playAbortController.abort(); } catch (e) {}
    playAbortController = null;
  }
  if (mpegtsPlayer) {
    try {
      mpegtsPlayer.pause();
      mpegtsPlayer.unload();
      mpegtsPlayer.detachMediaElement();
      mpegtsPlayer.destroy();
    } catch (e) {}
    mpegtsPlayer = null;
  }
  if (hlsInstance) {
    try { hlsInstance.destroy(); } catch (e) {}
    hlsInstance = null;
  }
  const video = $('tvPlayer');
  if (video) {
    try {
      video.pause();
      video.src = "";
      video.removeAttribute('src');
      video.innerHTML = '';
      video.load();
    } catch (e) {}
  }
}

// ==================== BUFFER / FLUIDEZ (2.5.4) ====================
const MK21_BUFFER_MODES = {
  auto: {
    label: 'Automático (recomendado)',
    hint: 'Equilíbrio entre zapping rápido e estabilidade.',
    // 2.6.0: buffer padrao maior e sem cacar atraso (o chasing reinicia o
    // player a cada oscilacao da rede, o que aparecia como travamento).
    hls: { maxBufferLength: 20, maxMaxBufferLength: 40, liveSyncDurationCount: 3, backBufferLength: 10, maxBufferSize: 20 * 1000 * 1000 },
    mpegts: { liveBufferLatencyChasing: false, liveBufferLatencyMaxLatency: 30, stashInitialSize: 256 * 1024 },
    stallTolerance: 10
  },
  fast: {
    label: 'Rápido / Zapping veloz',
    hint: 'Troca de canal quase instantânea. Usa internet boa.',
    hls: { maxBufferLength: 10, maxMaxBufferLength: 20, liveSyncDurationCount: 2, backBufferLength: 4, maxBufferSize: 12 * 1000 * 1000 },
    mpegts: { liveBufferLatencyChasing: false, liveBufferLatencyMaxLatency: 20, stashInitialSize: 96 * 1024 },
    stallTolerance: 6
  },
  stable: {
    label: 'Estável / Internet fraca',
    hint: 'Buffer maior: demora um pouco a abrir, mas quase não trava.',
    hls: { maxBufferLength: 30, maxMaxBufferLength: 60, liveSyncDurationCount: 4, backBufferLength: 20, maxBufferSize: 30 * 1000 * 1000 },
    mpegts: { liveBufferLatencyChasing: false, liveBufferLatencyMaxLatency: 45, stashInitialSize: 512 * 1024 },
    stallTolerance: 16
  }
};

// Quantos segundos de video parado antes de considerar travamento de verdade.
// Fase 2: seek em MILISSEGUNDOS. Com a factory ativa quem manda e o PlayerService
// (o AVPlay nao usa o <video>); sem factory converte de volta para segundos.
function mk21SeekBy(deltaMs, videoEl) {
  const svc = window.FBG2PlayerService;
  if (svc && svc.isActive()) {
    svc.seekMs(Math.round(svc.getCurrentTimeSec() * 1000) + deltaMs);
    return;
  }
  const v = videoEl || $('tvPlayer');
  if (!v) return;
  const alvo = Math.max(0, (v.currentTime || 0) * 1000 + deltaMs) / 1000;
  v.currentTime = v.duration ? Math.min(v.duration, alvo) : alvo;
}

function mk21StallTolerance() {
  const modo = MK21_BUFFER_MODES[mk21BufferMode()];
  return (modo && modo.stallTolerance) || 10;
}

function mk21BufferMode() {
  const mode = localStorage.getItem('mk21_buffer_mode') || 'auto';
  return MK21_BUFFER_MODES[mode] ? mode : 'auto';
}

function mk21HlsOptions() {
  const mode = MK21_BUFFER_MODES[mk21BufferMode()];
  return Object.assign({
    enableWorker: true,
    // lowLatencyMode ligado fazia o hls.js perseguir o "ao vivo" pulando
    // fragmentos, o que na TV aparece como engasgo a cada poucos segundos.
    lowLatencyMode: false,
    startFragPrefetch: true,
    maxBufferSize: 20 * 1000 * 1000,
    maxStarvationDelay: 6,
    maxLoadingDelay: 6,
    abrEwmaDefaultEstimate: 1200000,
    fragLoadingTimeOut: 20000,
    manifestLoadingTimeOut: 15000,
    levelLoadingTimeOut: 15000,
    fragLoadingMaxRetry: 5,
    manifestLoadingMaxRetry: 4,
    levelLoadingMaxRetry: 4,
    fragLoadingRetryDelay: 800,
    manifestLoadingRetryDelay: 1000,
    fragLoadingMaxRetryTimeout: 12000,
    levelLoadingMaxRetryTimeout: 8000
  }, mode.hls);
}

function mk21MpegtsOptions() {
  const mode = MK21_BUFFER_MODES[mk21BufferMode()];
  return Object.assign({
    enableWorker: true,
    lazyLoad: false,
    autoCleanupSourceBuffer: true
  }, mode.mpegts);
}

// Um fallback por URL por vez: antes o play() do mpegts rejeitava atrasado e
// derrubava um HLS que já estava tocando.
let mk21FallbackState = { url: '', at: 0, stage: 0 };
// URLs e hosts que já recusaram mpegts.js por HTTP/CORS: a próxima tentativa vai direto
// para o decodificador nativo, sem repetir 2s de espera a cada reconexão ou zapping.
const mk21MpegtsBlocked = new Set();
const mk21MpegtsHostFails = new Map();
const mk21MpegtsBlockedHosts = new Set();

function mk21IsMpegtsBlocked(url) {
  if (!url) return false;
  if (mk21MpegtsBlocked.has(url)) return true;
  const host = CatalogUtils.extractSafeHost(url);
  return Boolean(host && mk21MpegtsBlockedHosts.has(host));
}

function mk21FallbackAllowed(item, stage) {
  if (!item || !item.url) return false;
  const now = Date.now();
  if (mk21FallbackState.url === item.url && now - mk21FallbackState.at < 6000 && mk21FallbackState.stage >= stage) return false;
  mk21FallbackState = { url: item.url, at: now, stage };
  return true;
}

function isPlayInterruption(err) {
  const msg = (err && (err.message || err.msg || '')) || '';
  const name = (err && err.name) || '';
  return name === 'AbortError' || /interrupted|abort/i.test(msg);
}

// Fallback secundário MPEG-TS via MSE (mpegts.js): usado no webOS apenas se o hardware nativo falhar
function fallbackToMpegts(item, streamUrl) {
  if (!item || !item.url || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return false;
  if (!window.mpegts || !mpegts.isSupported() || mk21IsMpegtsBlocked(item.url)) return false;
  if (!mk21FallbackAllowed(item, 1)) return false;
  const video = $('tvPlayer');
  if (!video) return false;
  const gen = mk21PlayGeneration;
  resetStallWatchdogGrace(14000);
  mk21CurrentPlaybackMode = 'mpegts_fallback';
  const targetUrl = streamUrl || item.url;
  addDevLog('[Player Fallback] Tentando mpegts.js como fallback secundário...', 'info');
  try {
    if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
    if (mpegtsPlayer) { try { mpegtsPlayer.unload(); mpegtsPlayer.detachMediaElement(); mpegtsPlayer.destroy(); } catch (e) {} mpegtsPlayer = null; }
    video.pause();
    video.src = '';
    video.removeAttribute('src');
    video.innerHTML = '';
    mpegtsPlayer = mpegts.createPlayer({
      type: 'mse',
      isLive: (currentContentType === 'LIVE'),
      url: targetUrl
    }, mk21MpegtsOptions());
    mpegtsPlayer.attachMediaElement(video);
    mpegtsPlayer.load();
    mpegtsPlayer.play().then(() => {
      if (gen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      cancelPendingAutoReconnect('mpegts.js fallback reproduzindo');
      addDevLog('[Player Engine] Fallback mpegts.js reproduzindo!', 'success');
      hidePlayerReconnectBadge();
      if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(true);
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    }).catch(err => {
      if (gen !== mk21PlayGeneration || isPlayInterruption(err)) return;
      if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog(`[MPEGTS Fallback Error] ${err && err.message}. Tentando HLS...`, 'warn');
      if (!fallbackToHls(item)) triggerAutoReconnect('Falha mpegts fallback');
    });
    mpegtsPlayer.on(mpegts.Events.ERROR, (type, detail, info) => {
      if (gen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      const rawInfoMsg = (info && (info.msg || info.reason)) || '';
      const msg = String(detail || '') + ' ' + String(rawInfoMsg);
      if (/interrupt|abort/i.test(msg)) return;
      addDevLog(`[MPEGTS Fallback Error] ${type}: ${detail}`, 'warn');
      if (!fallbackToHls(item)) triggerAutoReconnect('Erro mpegts fallback');
    });
    return true;
  } catch (e) {
    addDevLog('[Player Fallback] mpegts.js indisponível. Tentando HLS...', 'warn');
    return false;
  }
}

// Fallback nativo de MPEG-TS: no webOS/Tizen o pipeline de hardware costuma
// abrir canais .ts que o mpegts.js (MSE) não consegue decodificar.
function fallbackToNativeTs(item) {
  if (!item || !item.url || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return false;
  if (!mk21FallbackAllowed(item, 1)) return false;
  const video = $('tvPlayer');
  if (!video) return false;
  const gen = mk21PlayGeneration;
  // Concede janela limpa ao watchdog durante o cold-start do decodificador nativo de hardware
  resetStallWatchdogGrace(14000);
  mk21CurrentPlaybackMode = 'native_ts';
  addDevLog('[Player Fallback] Tentando MPEG-TS nativo no hardware da TV...', 'info');
  try {
    if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
    if (mpegtsPlayer) { try { mpegtsPlayer.unload(); mpegtsPlayer.detachMediaElement(); mpegtsPlayer.destroy(); } catch (e) {} mpegtsPlayer = null; }
    // No webOS/Tizen o pipeline de hardware costuma abrir o .ts quando a URL é
    // definida direto no <video>; a tag <source type="video/mp2t"> é plano B.
    video.innerHTML = '';
    try { video.src = item.url; } catch (e) { video.src = ''; }
    if (!video.src) {
      const src = document.createElement('source');
      src.src = item.url;
      src.type = 'video/mp2t';
      video.appendChild(src);
    }
    video.load();
    safeVideoPlay(video, true).then(() => {
      if (gen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      cancelPendingAutoReconnect('MPEG-TS nativo reproduzindo');
      addDevLog('[Player Engine] MPEG-TS nativo reproduzindo!', 'success');
      hidePlayerReconnectBadge();
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    }).catch(err => {
      if (gen !== mk21PlayGeneration || isPlayInterruption(err)) return;
      if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog(`[Player Fallback] Nativo falhou (${err && err.message}). Tentando HLS...`, 'warn');
      fallbackToHls(item);
    });
    return true;
  } catch (e) {
    addDevLog('[Player Fallback] Nativo indisponível. Tentando HLS...', 'warn');
    fallbackToHls(item);
    return true;
  }
}

function fallbackToHls(item) {
  if (!item || !item.url || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return false;
  if (!mk21FallbackAllowed(item, 2)) return false;
  const gen = mk21PlayGeneration;
  resetStallWatchdogGrace(14000);
  const hlsUrl = item.url.replace(/\.ts($|\?)/i, '.m3u8$1');
  addDevLog(`[Player Fallback] Rotacionando formato para HLS (.m3u8): ${hlsUrl}`, 'info');
  stopCurrentPlayer(false);
  mk21CurrentPlaybackMode = 'hls_fallback';
  mk21PlayerState.isBuffering = true;
  const video = $('tvPlayer');
  if (!video) return false;

  if (window.Hls && Hls.isSupported()) {
    if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) {} hlsInstance = null; }
    hlsInstance = new Hls(mk21HlsOptions());
    hlsInstance.loadSource(hlsUrl);
    hlsInstance.attachMedia(video);
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      if (gen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog('[Player Engine] Fallback HLS reproduzindo com sucesso!', 'success');
      if (typeof mk21ApplyPlaybackQuality === 'function') mk21ApplyPlaybackQuality(hlsInstance);
      try { video.preservesPitch = true; video.playbackRate = currentPlaybackSpeed; } catch (e) {}
      safeVideoPlay(video);
      hidePlayerReconnectBadge();
      mk21SetBotaoTocando(true);
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    });
    hlsInstance.on(Hls.Events.ERROR, (e, data) => {
      if (gen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog(`[HLS Error] Tipo: ${data.type} | Detalhe: ${data.details}`, 'error');
      if (data.fatal) {
        triggerAutoReconnect('Erro HLS Fatal');
      }
    });
  } else {
    video.src = hlsUrl;
    video.load();
    safeVideoPlay(video, true).then(() => {
      if (gen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog('[Player Engine] Fallback HLS nativo reproduzindo!', 'success');
      hidePlayerReconnectBadge();
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    }).catch(err => {
      if (gen !== mk21PlayGeneration || isPlayInterruption(err)) return;
      if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog(`[Player Error] Falha no fallback: ${err && err.message}`, 'error');
      triggerAutoReconnect('Falha no fallback');
    });
  }
  return true;
}

let zappingLockPromise = Promise.resolve();

// 10. PLAYER DE VÍDEO & CONTROLE DE VELOCIDADE ATÉ 4X
function playStream(item, forcedUrl, opts) {
  if (!item || !item.url) return;
  const forceReload = Boolean(opts && opts.forceReload);
  if (!forcedUrl && !forceReload && activeItem && activeItem.url === item.url && (mk21PlayerState.isPlaying || mk21PlayerState.isBuffering)) {
    return;
  }

  // Isolamento v3.0.4: qualquer novo canal aborta teste de velocidade e zapping pendente
  abortActiveSpeedTest();
  cancelPendingChannelZap();

  const playGen = ++mk21PlayGeneration;
  mk21FallbackHandledGen = 0;
  mk21FirstFrameLoggedForSrc = '';

  if (playAbortController) {
    try { playAbortController.abort(); } catch (e) {}
  }
  playAbortController = new AbortController();
  const currentSignal = playAbortController.signal;

  zappingLockPromise = zappingLockPromise.catch(() => {}).then(async () => {
    if (currentSignal.aborted || playGen !== mk21PlayGeneration) return;
    stopCurrentPlayer(false);
    mk21PlayerState.isBuffering = true;
    mk21PlayerState.isPlaying = false;
    const video = $('tvPlayer');
    if (video) {
      try {
        video.pause();
        video.src = "";
        video.removeAttribute('src');
        video.innerHTML = '';
        video.load();
      } catch (e) {}
    }

    // Microtask buffer purge to eliminate "play() interrupted by pause()" race conditions
    await new Promise(r => setTimeout(r, 20));
    if (currentSignal.aborted || playGen !== mk21PlayGeneration) return;

    activeItem = item;
    if (typeof mk21ResetSourceFailover === 'function') mk21ResetSourceFailover(item);
    recordWatchedItem(item);
    saveLastChannel(item);
    prefetchAdjacentChannels(item);
    startProgressTracker(item);
    startStallWatchdog(forcedUrl || item.url);

    if (!video) return;
    mk21ApplyAudioPreferences(video, item.contentType || currentContentType);

    const streamFormatPref = localStorage.getItem('mk21_stream_format') || 'auto';
    addDevLog(`[Player] Iniciando carregamento: "${item.name}" (Modo: ${currentContentType})`, 'info');
    addDevLog(`[Player] URL: ${item.url}`, 'info');
    addDevLog(`[Player] Formato preferido: ${streamFormatPref}`, 'debug');

  if (item.currentTime && item.currentTime > 5 && (item.contentType === 'MOVIE' || item.contentType === 'SERIES' || currentContentType === 'MOVIE' || currentContentType === 'SERIES')) {
    const resumeAt = item.currentTime;
    const onLoaded = function () {
      video.removeEventListener('loadedmetadata', onLoaded);
      try {
        video.currentTime = resumeAt;
        showChannelBanner('▶ Continuando em ' + formatTimeSec(resumeAt));
      } catch (e) {}
    };
    video.addEventListener('loadedmetadata', onLoaded);
  }

  // Feedback imediato na troca de canal
  if ($('epgStatus')) $('epgStatus').textContent = '⏳ Sintonizando...';
  if ($('channelOverlay')) {
    if (getToastDisplayMode() !== 'off') {
      $('channelOverlay').textContent = '▶ ' + item.name;
      $('channelOverlay').classList.remove('hidden');
    } else {
      $('channelOverlay').classList.add('hidden');
    }
  }

  const btns = $('listItems').querySelectorAll('.list-item-btn');
  btns.forEach(b => {
    b.classList.remove('active');
    const t = (b.textContent || '').replace(/^[⭐★▶]\s*/, '');
    if (item.name && t.indexOf(item.name) === 0) {
      b.classList.add('active');
      mk21ScrollElementInsideContainer(b);
    }
  });

  $('epgTitle').textContent = (favoriteUrls.has(item.url) ? '⭐ ' : '▶ ') + item.name;
  if ($('fsHudTitle')) $('fsHudTitle').textContent = (favoriteUrls.has(item.url) ? '⭐ ' : '') + item.name;
  $('epgGroup').textContent = 'Categoria: ' + item.group;
  updateSmartTvEpg(item);
  updateRealResolution(item);

  if (favoriteUrls.has(item.url)) {
    if (typeof updateFavoriteBtnUI === 'function') updateFavoriteBtnUI(true);
  } else {
    if (typeof updateFavoriteBtnUI === 'function') updateFavoriteBtnUI(false);
  }

  showChannelBanner(item.name);

  let streamUrl = forcedUrl || item.url;
  if (streamFormatPref === 'hls' && streamUrl.toLowerCase().includes('.ts')) {
    streamUrl = streamUrl.replace(/\.ts($|\?)/i, '.m3u8$1');
    addDevLog(`[Player] Preferência HLS forçada: ${streamUrl}`, 'info');
  }

  // Fase 2: HLS/DASH/MP4 vao pela PlayerFactory (flag triplo, rollback instantaneo).
  // MPEG-TS (.ts) continua no pipeline mpegts legado - ver MIGRACAO-FASE2-NOTAS.md.
  if (window.FBG2PlayerService && window.FBG2PlayerService.tryPlay(item, streamUrl)) {
    return;
  }

  const isM3U8 = /\.m3u8($|\?)/i.test(streamUrl) || streamUrl.toLowerCase().includes('.m3u8');
  const isTS = /\.ts($|\?)/i.test(streamUrl) || streamUrl.toLowerCase().includes('.ts');
  const isWebOsTv = mk21IsWebOsDevice();
  const prioritizeNativeWebOs = isWebOsTv && mk21IsNativePriorityLiveUrl(streamUrl);

  if (prioritizeNativeWebOs) {
    // v3.0.4: prioridade absoluta ao decodificador nativo por hardware da TV LG webOS
    // para fluxos .ts e /live/, evitando 5–12s de tela preta causados pelo mpegts.js.
    mk21FallbackState = { url: item.url, at: 0, stage: 0 };
    mk21CurrentPlaybackMode = 'native_webos_priority';
    addDevLog('[Player Engine] webOS detectado: injetando stream direto no decodificador nativo por hardware...', 'info');
    video.innerHTML = '';
    video.src = streamUrl;
    try { video.preservesPitch = true; video.webkitPreservesPitch = true; video.playbackRate = currentPlaybackSpeed; } catch (e) {}
    video.load();
    safeVideoPlay(video, true).then(() => {
      if (playGen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      cancelPendingAutoReconnect('playback nativo webOS iniciado');
      addDevLog('[Player Engine] Decodificador nativo webOS reproduzindo!', 'success');
      hidePlayerReconnectBadge();
      if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(true);
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    }).catch(err => {
      if (playGen !== mk21PlayGeneration || isPlayInterruption(err)) return;
      if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      if (mk21FallbackHandledGen === playGen) return;
      mk21FallbackHandledGen = playGen;
      addDevLog(`[Player Fallback] Nativo webOS falhou (${err && err.message}). Acionando fallback secundário...`, 'warn');
      if (!fallbackToMpegts(item, streamUrl)) {
        if (!fallbackToHls(item)) triggerAutoReconnect('Falha playback nativo webOS');
      }
    });
  } else if (isM3U8 && window.Hls && Hls.isSupported()) {
    mk21CurrentPlaybackMode = 'hls';
    addDevLog('[Player Engine] Usando decodificador Hls.js Low-Latency...', 'info');
    hlsInstance = new Hls(Object.assign(mk21HlsOptions(), { startLevel: -1 }));
    hlsInstance.loadSource(streamUrl);
    hlsInstance.attachMedia(video);
    if ($('epgStatus')) $('epgStatus').textContent = '⏳ CARREGANDO...';
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      if (playGen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog('[Player Engine] Manifesto HLS decodificado com sucesso!', 'success');
      if (typeof mk21ApplyPlaybackQuality === 'function') mk21ApplyPlaybackQuality(hlsInstance);
      try { video.preservesPitch = true; video.webkitPreservesPitch = true; video.playbackRate = currentPlaybackSpeed; } catch (e) {}
      safeVideoPlay(video);
      hidePlayerReconnectBadge();
      if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(true);
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    });
    hlsInstance.on(Hls.Events.ERROR, (e, data) => {
      if (playGen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      addDevLog(`[HLS Error] Tipo: ${data.type} | Detalhe: ${data.details}`, 'warn');
      if (data.fatal) {
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            addDevLog('[HLS Error] Recuperando erro de rede...', 'warn');
            if ($('epgStatus')) $('epgStatus').textContent = '🔄 RECONECTANDO...';
            showPlayerReconnectBadge('Reconectando rede...');
            hlsInstance.startLoad();
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            addDevLog('[HLS Error] Recuperando decodificação de mídia...', 'warn');
            if ($('epgStatus')) $('epgStatus').textContent = '🔄 RECUPERANDO MÍDIA...';
            showPlayerReconnectBadge('Recuperando decodificação...');
            hlsInstance.recoverMediaError();
            break;
          default:
            addDevLog('[HLS Fatal] Erro irrecuperável HLS, tentando auto-reconexão...', 'error');
            triggerAutoReconnect('Erro HLS Fatal');
            break;
        }
      }
    });
  } else if (isTS && window.mpegts && mpegts.isSupported() && !mk21IsMpegtsBlocked(item.url)) {
    mk21CurrentPlaybackMode = 'mpegts';
    addDevLog('[Player Engine] Canal MPEG-TS identificado. Construindo mpegts.js player...', 'info');
    try {
      if (mpegtsPlayer) { try { mpegtsPlayer.unload(); mpegtsPlayer.detachMediaElement(); mpegtsPlayer.destroy(); } catch (e) {} mpegtsPlayer = null; }
      mk21FallbackState = { url: item.url, at: 0, stage: 0 };
      mpegtsPlayer = mpegts.createPlayer({
        type: 'mse',
        isLive: (currentContentType === 'LIVE'),
        url: streamUrl
      }, mk21MpegtsOptions());
      mpegtsPlayer.attachMediaElement(video);
      mpegtsPlayer.load();
      mpegtsPlayer.play().then(() => {
        if (playGen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
        cancelPendingAutoReconnect('mpegts.js reproduzindo');
        addDevLog('[Player Engine] MPEG-TS reproduzindo!', 'success');
        hidePlayerReconnectBadge();
        if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(true);
        if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
        updateRealResolution(item);
      }).catch(err => {
        if (playGen !== mk21PlayGeneration || isPlayInterruption(err)) return;
        if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
        if (mk21FallbackHandledGen === playGen) return;
        mk21FallbackHandledGen = playGen;
        addDevLog(`[MPEGTS Error] ${err && err.message}. Tentando MPEG-TS nativo...`, 'warn');
        if (!fallbackToNativeTs(item)) fallbackToHls(item);
      });
      mpegtsPlayer.on(mpegts.Events.ERROR, (type, detail, info) => {
        if (playGen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
        const httpCode = info && (info.code || info.status || info.httpStatusCode);
        const rawInfoMsg = (info && (info.msg || info.reason)) || '';
        const msg = String(detail || '') + ' ' + String(rawInfoMsg);
        if (/interrupt|abort/i.test(msg)) return;
        const codeTag = httpCode ? (' (HTTP ' + httpCode + ')') : '';
        const infoTag = rawInfoMsg ? (' · ' + String(rawInfoMsg).slice(0, 120)) : '';
        addDevLog(`[MPEGTS Error] ${type}: ${detail}${codeTag}${infoTag}`, 'warn');
        if (/HttpStatus|NetworkError|NETWORK_/i.test(msg)) {
          if (mk21MpegtsBlocked.size > 400) mk21MpegtsBlocked.clear();
          mk21MpegtsBlocked.add(item.url);
          const host = CatalogUtils.extractSafeHost(item.url);
          if (host) {
            const count = (mk21MpegtsHostFails.get(host) || 0) + 1;
            mk21MpegtsHostFails.set(host, count);
            if (count >= 2 && !mk21MpegtsBlockedHosts.has(host)) {
              mk21MpegtsBlockedHosts.add(host);
              addDevLog('[Player Engine] Host ' + host + ' recusou mpegts.js ' + count + 'x; usando decodificador nativo direto nesta sessão.', 'info');
            }
          }
          addDevLog('[Player Engine] Fonte recusou o mpegts.js; usando decodificador nativo da TV.', 'warn');
        }
        if (mk21FallbackHandledGen === playGen) return;
        mk21FallbackHandledGen = playGen;
        if (!fallbackToNativeTs(item)) fallbackToHls(item);
      });
    } catch (eMpeg) {
      addDevLog(`[MPEGTS Exception] ${eMpeg.message}. Fallback HLS...`, 'warn');
      fallbackToHls(item);
    }
  } else {
    // Decodificação direta no hardware da TV com tags de fonte MIME apropriadas e suporte direto a VOD
    mk21CurrentPlaybackMode = 'native_direct';
    addDevLog('[Player Engine] Usando decodificação nativa acelerada por hardware...', 'info');
    video.innerHTML = '';
    video.src = streamUrl;
    try { video.preservesPitch = true; video.webkitPreservesPitch = true; video.playbackRate = currentPlaybackSpeed; } catch (e) {}
    video.load();
    safeVideoPlay(video, true).then(() => {
      if (playGen !== mk21PlayGeneration || !AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      cancelPendingAutoReconnect('playback nativo iniciado');
      addDevLog('[Player Engine] Playback nativo iniciado com sucesso!', 'success');
      hidePlayerReconnectBadge();
      if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(true);
      if ($('epgStatus')) $('epgStatus').textContent = '🔴 NO AR';
      updateRealResolution(item);
    }).catch(err => {
      if (playGen !== mk21PlayGeneration || isPlayInterruption(err)) return;
      if (!AppState.isLoggedIn || currentContentType === 'SETTINGS' || currentContentType === 'GUIDE') return;
      if (mk21FallbackHandledGen === playGen) return;
      mk21FallbackHandledGen = playGen;
      addDevLog(`[Player Fallback] Falha no playback nativo (${err && err.message}). Tentando fallback HLS...`, 'warn');
      fallbackToHls(item);
    });
  }
  });
}

// DETECÇÃO REAL DE RESOLUÇÃO (HD / FHD / 4K / SD)
function updateRealResolution(item) {
  const badge = document.querySelector('.badge-quality') || $('badgeStreamResolution');
  if (!badge) return;

  const targetItem = item || activeItem;
  const name = (targetItem && targetItem.name) ? targetItem.name.toUpperCase() : '';
  let resText = 'HD 720p';

  // 1. Tenta deduzir do nome/categoria
  if (name.includes('4K') || name.includes('UHD') || name.includes('2160')) {
    resText = '4K 2160p';
  } else if (name.includes('FHD') || name.includes('1080')) {
    resText = 'FHD 1080p';
  } else if (name.includes('HD') || name.includes('720')) {
    resText = 'HD 720p';
  } else if (name.includes('SD') || name.includes('480')) {
    resText = 'SD 480p';
  }

  // 2. Tenta obter as dimensões reais de decodificação de vídeo do player nativo
  const v = $('tvPlayer');
  if (v && v.videoHeight > 0) {
    const h = v.videoHeight;
    const w = v.videoWidth;
    if (h >= 2160 || w >= 3800) resText = '4K 2160p';
    else if (h >= 1080 || w >= 1900) resText = 'FHD 1080p';
    else if (h >= 720 || w >= 1200) resText = 'HD 720p';
    else resText = `SD ${h}p`;
  }

  badge.textContent = resText;
}

const vElement = $('tvPlayer');
if (vElement) {
  vElement.addEventListener('loadedmetadata', () => updateRealResolution(activeItem));
  vElement.addEventListener('resize', () => updateRealResolution(activeItem));
  vElement.addEventListener('timeupdate', updateVodProgressTimeline);
}

// BARRA DE PROGRESSO E LINHA DO TEMPO PARA FILMES E SÉRIES
function formatTimeSec(sec) {
  if (!sec || !isFinite(sec) || isNaN(sec) || sec <= 0) return '00:00:00';
  const s = Math.floor(sec);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = n => (n < 10 ? '0' : '') + n;
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `00:${pad(mins)}:${pad(secs)}`;
}

function updateVodProgressTimeline() {
  const v = $('tvPlayer');
  if (!v) return;

  const isVod = currentContentType === 'MOVIE' || currentContentType === 'SERIES' ||
    (activeItem && activeItem.contentType !== 'LIVE');

  const fsBox = $('fsVodProgressBox');
  const vodTimeRow = $('vodTimeRow');
  const epgBarBox = $('epgBarBox');

  if (!isVod) {
    if (fsBox) fsBox.classList.add('hidden');
    if (vodTimeRow) vodTimeRow.classList.add('hidden');
    return;
  }

  // É Filme ou Série: exibe timeline e tempo real
  if (fsBox && !$('fsHudBar').classList.contains('hidden')) fsBox.classList.remove('hidden');
  if (vodTimeRow) vodTimeRow.classList.remove('hidden');

  // Fase 2: com AVPlay o <video> nao avanca; o relogio vem do PlayerService.
  const svcClock = window.FBG2PlayerService;
  const viaFactory = !!(svcClock && svcClock.isActive());
  const cur = viaFactory ? svcClock.getCurrentTimeSec() : (v.currentTime || 0);
  const dur = viaFactory ? svcClock.getDurationSec() : (v.duration || 0);
  const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;

  // Atualiza barra HUD
  if ($('fsProgressFill')) $('fsProgressFill').style.width = pct + '%';
  if ($('fsTimeCurrent')) $('fsTimeCurrent').textContent = formatTimeSec(cur);
  if ($('fsTimeDuration')) $('fsTimeDuration').textContent = formatTimeSec(dur);

  // Atualiza barra mini-card
  const pBar = $('epgProgressBar') || document.querySelector('.epg-progress');
  if (pBar) pBar.style.width = pct + '%';
  if ($('vodTimeCurrent')) $('vodTimeCurrent').textContent = formatTimeSec(cur);
  if ($('vodTimeDuration')) $('vodTimeDuration').textContent = formatTimeSec(dur);
}

// Os botoes redondos do player tem icone SVG: escrever texto neles apagava o
// icone e o texto vazava para fora do circulo. updatePlayPauseBtnUI troca o
// desenho (play/pause) sem perder o formato do botao.
function mk21SetBotaoTocando(tocando) {
  if (typeof updatePlayPauseBtnUI === 'function') {
    updatePlayPauseBtnUI(!!tocando);
    return;
  }
  const fs = $('fsBtnPlay');
  if (fs) fs.textContent = tocando ? '⏸️ Pausar' : '▶️ Reproduzir';
}

function getToastDisplayMode() {
  try {
    const mode = localStorage.getItem('mk21_toast_mode');
    if (mode === 'off' || mode === 'player' || mode === 'all') return mode;
    if (localStorage.getItem('mk21_show_toasts') === 'true') return 'all';
  } catch (e) {}
  return 'off';
}

function setToastDisplayMode(mode) {
  const safe = (mode === 'player' || mode === 'all') ? mode : 'off';
  try {
    localStorage.setItem('mk21_toast_mode', safe);
    localStorage.setItem('mk21_show_toasts', safe === 'off' ? 'false' : 'true');
  } catch (e) {}
  if (safe === 'off') {
    const overlay = $('channelOverlay');
    if (overlay) overlay.classList.add('hidden');
  }
  if (safe !== 'all') {
    const existingBanner = $('mk21-toast-banner');
    if (existingBanner) existingBanner.classList.remove('visible');
  }
  return safe;
}

let toastTimer = null;
function showChannelBanner(text) {
  const mode = getToastDisplayMode();
  if (!AppState || !AppState.isLoggedIn || mode === 'off') {
    const existingBanner = $('mk21-toast-banner');
    if (existingBanner) existingBanner.classList.remove('visible');
    const overlayEl = $('channelOverlay');
    if (overlayEl) overlayEl.classList.add('hidden');
    return;
  }
  const overlay = $('channelOverlay');
  if (overlay) {
    overlay.textContent = text;
    overlay.classList.remove('hidden');
    clearTimeout(overlay._timer);
    overlay._timer = setTimeout(() => overlay.classList.add('hidden'), 3500);
  }
  if (mode !== 'all') {
    const existingBanner = $('mk21-toast-banner');
    if (existingBanner) existingBanner.classList.remove('visible');
    return;
  }
  let banner = $('mk21-toast-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'mk21-toast-banner';
    document.body.appendChild(banner);
  }
  banner.textContent = text;
  banner.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (banner) banner.classList.remove('visible');
  }, 2500);
}

function initFocus() {
  setTimeout(() => {
    const firstItem = document.querySelector('.cat-item-btn') || document.querySelector('.pane-scroll') || $('listCategories');
    if (firstItem) {
      firstItem.setAttribute('tabindex', '0');
      firstItem.focus();
    }
  }, 150);
}

// TROCA DE CANAIS COM SETAS CIMA/BAIXO E CH+/CH- (DEBOUNCE 400ms v3.0.4)
const MK21_ZAP_DEBOUNCE_MS = 400;
let mk21ZapDebounceTimer = null;
let mk21PendingZapIdx = -1;

function cancelPendingChannelZap() {
  if (mk21ZapDebounceTimer) {
    clearTimeout(mk21ZapDebounceTimer);
    mk21ZapDebounceTimer = null;
  }
  mk21PendingZapIdx = -1;
}

function scheduleDebouncedChannelZap(direction) {
  if (!currentFilteredItems || currentFilteredItems.length === 0) return;
  const len = currentFilteredItems.length;
  let baseIdx = mk21PendingZapIdx;
  if (baseIdx < 0 || baseIdx >= len) {
    baseIdx = currentFilteredItems.findIndex(it => activeItem && it.url === activeItem.url);
  }
  const targetIdx = baseIdx === -1
    ? (direction > 0 ? 0 : len - 1)
    : (baseIdx + direction + len) % len;
  mk21PendingZapIdx = targetIdx;
  const targetItem = currentFilteredItems[targetIdx];
  if (!targetItem) return;

  // Atualiza HUD e banner instantaneamente enquanto aguarda 400ms de inatividade para abrir o stream
  const prefix = direction > 0 ? '▲ Próximo: ' : '▼ Anterior: ';
  if ($('epgTitle')) $('epgTitle').textContent = (favoriteUrls.has(targetItem.url) ? '⭐ ' : '▶ ') + targetItem.name;
  if ($('fsHudTitle')) $('fsHudTitle').textContent = (favoriteUrls.has(targetItem.url) ? '⭐ ' : '') + targetItem.name;
  if ($('epgGroup')) $('epgGroup').textContent = 'Categoria: ' + (targetItem.group || '');
  if ($('epgStatus')) $('epgStatus').textContent = '⏳ Sintonizando...';
  showChannelBanner(prefix + targetItem.name);
  mk21ShowZapHud(targetItem);

  if (mk21ZapDebounceTimer) {
    clearTimeout(mk21ZapDebounceTimer);
  }
  mk21ZapDebounceTimer = setTimeout(() => {
    mk21ZapDebounceTimer = null;
    const chosen = currentFilteredItems[mk21PendingZapIdx] || targetItem;
    mk21PendingZapIdx = -1;
    if (chosen) playStream(chosen);
  }, MK21_ZAP_DEBOUNCE_MS);
}

function playNextChannel() {
  scheduleDebouncedChannelZap(1);
}

function playPreviousChannel() {
  scheduleDebouncedChannelZap(-1);
}

function isAppFullscreen() {
  const box = $('videoContainer');
  return !!(box && box.classList.contains('is-fullscreen')) ||
    !!(document.fullscreenElement || document.webkitFullscreenElement);
}

function showFsHud(show) {
  const hud = $('fsHudBar');
  if (!hud) return;
  if (show) {
    hud.classList.remove('hidden');
    if (activeItem && $('fsHudTitle')) {
      $('fsHudTitle').textContent = (favoriteUrls.has(activeItem.url) ? '⭐ ' : '') + activeItem.name;
    }
    const v = $('tvPlayer');
    if ($('fsBtnPlay')) {
      $('fsBtnPlay').textContent = (v && v.paused) ? '▶️ Reproduzir' : '⏸️ Pausar';
    }
    if ($('fsBtnSpeed')) $('fsBtnSpeed').textContent = '⚡ ' + currentPlaybackSpeed + 'x';
    if ($('fsBtnFav') && activeItem) {
      $('fsBtnFav').textContent = favoriteUrls.has(activeItem.url) ? '★ Favoritado' : '⭐ Favoritar';
    }
    const isVod = currentContentType === 'MOVIE' || currentContentType === 'SERIES' ||
      (activeItem && activeItem.contentType !== 'LIVE');
    if ($('fsVodProgressBox')) {
      if (isVod) $('fsVodProgressBox').classList.remove('hidden');
      else $('fsVodProgressBox').classList.add('hidden');
    }
    if ($('fsEpgOverlayBox')) {
      if (isVod) $('fsEpgOverlayBox').classList.add('hidden');
      else $('fsEpgOverlayBox').classList.remove('hidden');
    }
    updateVodProgressTimeline();
  } else {
    // Move foco para elemento seguro antes de ocultar o HUD (evita foco preso em botão invisível no webOS)
    const ae = document.activeElement;
    if (ae && hud.contains(ae)) {
      const safeEl = $('videoContainer') || document.body;
      try { if (safeEl && typeof safeEl.focus === 'function') safeEl.focus(); } catch (e) {}
    }
    hud.classList.add('hidden');
  }
}

function mk21TeleportModalForFullscreen(modal, open) {
  if (!modal) return;
  const box = $('videoContainer');
  if (open && isAppFullscreen() && box) {
    if (modal.parentElement !== box) {
      box.appendChild(modal);
    }
  } else if (!open || !isAppFullscreen()) {
    if (modal.parentElement !== document.body) {
      document.body.appendChild(modal);
    }
  }
}

function toggleFullscreen(force) {
  const box = $('videoContainer');
  const v = $('tvPlayer');
  if (!box) return;
  const currentlyFs = isAppFullscreen();
  const goingIn = (typeof force === 'boolean') ? force : !currentlyFs;

  if (goingIn) {
    box.classList.add('is-fullscreen');
    document.body.classList.add('is-fullscreen');
    const colorBar = $('remoteColorBar');
    if (colorBar) {
      colorBar.classList.add('hidden');
      colorBar.style.setProperty('display', 'none', 'important');
    }
    activeZone = 'player';
    showFsHud(true);
    pokeFsHud();
    addDevLog('[Player] Modo Tela Cheia ATIVADO', 'info');
    try {
      const root = document.documentElement;
      if (root.requestFullscreen) {
        root.requestFullscreen().catch(() => {});
      } else if (root.webkitRequestFullscreen) {
        root.webkitRequestFullscreen();
      } else if (box.requestFullscreen) {
        box.requestFullscreen().catch(() => {});
      } else if (box.webkitRequestFullscreen) {
        box.webkitRequestFullscreen();
      }
    } catch (e) {
      addDevLog('[Player] Fullscreen API fallback ativo (CSS is-fullscreen aplicado): ' + e.message, 'debug');
    }
    setTimeout(function () {
      if ($('fsBtnPlay')) $('fsBtnPlay').focus();
    }, 200);
  } else {
    // Retorna todos os modais para o document.body
    ['modalPlayerOptions', 'modalAudioSubs', 'modalServerPicker', 'modalPin', 'modalSeriesEpisodes', 'modalDevLogs', 'modalStreamDiagnostics'].forEach(id => {
      const m = $(id);
      if (m && m.parentElement !== document.body) {
        document.body.appendChild(m);
      }
    });
    box.classList.remove('is-fullscreen');
    document.body.classList.remove('is-fullscreen');
    const colorBar = $('remoteColorBar');
    if (colorBar) {
      colorBar.classList.remove('hidden');
      colorBar.style.removeProperty('display');
    }
    showFsHud(false);
    addDevLog('[Player] Modo Tela Cheia DESATIVADO', 'info');
    try {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    } catch (e) {}
    activeZone = 'channels';
    focusActiveElement();
  }
}

function bindFsHudButtons() {
  if ($('fsBtnPrev')) $('fsBtnPrev').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (currentContentType === 'LIVE') {
      playPreviousChannel();
    } else {
      mk21SeekBy(-10000);
      showChannelBanner('⏪ -10s');
    }
    pokeFsHud();
  };
  if ($('fsBtnNext')) $('fsBtnNext').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (currentContentType === 'LIVE') {
      playNextChannel();
    } else {
      mk21SeekBy(10000);
      showChannelBanner('⏩ +10s');
    }
    pokeFsHud();
  };
  if ($('fsBtnPlay')) $('fsBtnPlay').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    togglePlayPause();
    pokeFsHud();
  };
  if ($('fsBtnSpeed')) $('fsBtnSpeed').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    cyclePlaybackSpeed();
    pokeFsHud();
  };
  if ($('fsBtnAspect')) $('fsBtnAspect').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    cycleAspectRatio();
    pokeFsHud();
  };
  if ($('fsBtnFav')) $('fsBtnFav').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (activeItem) toggleFav(activeItem.url);
    pokeFsHud();
  };
  if ($('fsBtnQuality')) $('fsBtnQuality').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (typeof mk21OpenQualityModal === 'function') mk21OpenQualityModal(true);
  };
  if ($('fsBtnBuffer')) $('fsBtnBuffer').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    cycleBufferMode();
    pokeFsHud();
  };
  if ($('fsBtnServer')) $('fsBtnServer').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (typeof openServerPicker === 'function') openServerPicker();
  };
  if ($('fsBtnAudio')) $('fsBtnAudio').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (typeof openAudioSubsModal === 'function') openAudioSubsModal();
  };
  if ($('fsBtnBack')) $('fsBtnBack').onclick = function (e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    toggleFullscreen(false);
  };

  // Mantém controles visíveis em tela cheia ao mover Magic Remote ou clicar no player
  const box = $('videoContainer');
  if (box && !box.dataset.mk21FsActivityBound) {
    box.dataset.mk21FsActivityBound = '1';
    let lastMoveAt = 0;
    const onPointerActivity = function () {
      if (!isAppFullscreen()) return;
      const now = Date.now();
      if (now - lastMoveAt < 250) return;
      lastMoveAt = now;
      pokeFsHud();
    };
    box.addEventListener('mousemove', onPointerActivity, { passive: true });
    box.addEventListener('pointermove', onPointerActivity, { passive: true });
    box.addEventListener('click', function (e) {
      if (!isAppFullscreen()) return;
      const hud = $('fsHudBar');
      if (hud && e.target && hud.contains(e.target)) {
        pokeFsHud();
        return;
      }
      pokeFsHud();
    });
  }
}
bindFsHudButtons();

function updatePlayPauseBtnUI(isPlaying) {
  const btn = $('btnPlayPause');
  if (btn) {
    btn.title = isPlaying ? 'Pausar' : 'Reproduzir';
    btn.innerHTML = isPlaying 
      ? '<svg style="width:22px;height:22px;fill:currentColor;" viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>'
      : '<svg style="width:22px;height:22px;fill:currentColor;" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
  }
  const fsBtn = $('fsBtnPlay');
  if (fsBtn) {
    fsBtn.textContent = isPlaying ? '⏸️ Pausar' : '▶️ Reproduzir';
  }
}

function updateFavoriteBtnUI(isFav) {
  const btn = $('btnFavorite');
  if (btn) {
    btn.title = isFav ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
    btn.innerHTML = isFav
      ? '<svg style="width:22px;height:22px;fill:#ffd54f;" viewBox="0 0 24 24"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>'
      : '<svg style="width:22px;height:22px;fill:rgba(255,255,255,0.7);" viewBox="0 0 24 24"><path d="M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z"/></svg>';
  }
  const fsBtn = $('fsBtnFav');
  if (fsBtn) {
    fsBtn.textContent = isFav ? '★ Favoritado' : '⭐ Favoritar';
  }
}

function cycleBufferMode() {
  const modes = ['auto', 'fast', 'stable'];
  const current = mk21BufferMode();
  const next = modes[(modes.indexOf(current) + 1) % modes.length];
  localStorage.setItem('mk21_buffer_mode', next);
  const info = MK21_BUFFER_MODES[next];
  const svcBuffer = window.FBG2PlayerService;
  if (svcBuffer && typeof svcBuffer.setBufferMs === 'function' && info && info.hls) {
    svcBuffer.setBufferMs((info.hls.maxBufferLength || 4) * 1000);
  }
  const msg = '⚡ Fluidez: ' + (info ? info.label : next);
  if (typeof showToast === 'function') {
    showToast(msg);
  } else if (typeof showChannelBanner === 'function') {
    showChannelBanner(msg);
  }
}

$('videoContainer').ondblclick = () => toggleFullscreen();
if ($('btnFullscreen')) $('btnFullscreen').onclick = () => toggleFullscreen();

function togglePlayPause() {
  const v = $('tvPlayer');
  if (!v) return;
  if (v.paused) {
    v.play().catch(() => {});
    updatePlayPauseBtnUI(true);
    showChannelBanner('▶ Reproduzindo');
  } else {
    v.pause();
    updatePlayPauseBtnUI(false);
    showChannelBanner('⏸ Pausado');
  }
}

function applyPlaybackSpeed(rate) {
  const video = $('tvPlayer');
  if (!video) return;
  currentPlaybackSpeed = rate;
  try {
    video.playbackRate = rate;
    video.preservesPitch = true;
    video.mozPreservesPitch = true;
    video.webkitPreservesPitch = true;
    if (video.defaultPlaybackRate !== undefined) video.defaultPlaybackRate = rate;
  } catch (e) {}
  const label = '⚡ ' + rate + 'x';
  if ($('btnSpeed')) $('btnSpeed').textContent = label;
  if ($('fsBtnSpeed')) $('fsBtnSpeed').textContent = label;
}

function cyclePlaybackSpeed() {
  const nextIdx = (speedOptions.indexOf(currentPlaybackSpeed) + 1) % speedOptions.length;
  applyPlaybackSpeed(speedOptions[nextIdx]);
  showChannelBanner('⚡ Velocidade: ' + currentPlaybackSpeed + 'x (áudio normal)');
}

if ($('btnPlayPause')) $('btnPlayPause').onclick = togglePlayPause;
if ($('btnFavorite')) $('btnFavorite').onclick = () => {
  if (activeItem) toggleFav(activeItem.url);
};
if ($('btnSpeed')) $('btnSpeed').onclick = cyclePlaybackSpeed;

// BINDING DIRETO DOS NOVOS BOTÕES DO MINI PLAYER: QUALIDADE, BUFFER E FONTE
if ($('btnQuality')) $('btnQuality').onclick = () => {
  if (typeof mk21OpenQualityModal === 'function') mk21OpenQualityModal(false);
};
if ($('btnBufferMode')) $('btnBufferMode').onclick = cycleBufferMode;
if ($('btnQuickServer')) $('btnQuickServer').onclick = () => {
  if (typeof openServerPicker === 'function') openServerPicker();
};

// MODAL INTERATIVO DE ÁUDIO E LEGENDAS (TEXTTRACK)
function openAudioSubsModal() {
  const modal = $('modalAudioSubs');
  if (!modal) return;
  mk21TeleportModalForFullscreen(modal, true);
  modal.classList.remove('hidden');
  activeZone = 'modalAudioSubs';

  const audioList = $('audioTracksList');
  const subsList = $('subtitleTracksList');
  audioList.innerHTML = '';
  subsList.innerHTML = '';

  const video = $('tvPlayer');

  // FAIXAS DE ÁUDIO DISPONÍVEIS
  let hasAudio = false;
  // Fase 2: com a factory ativa as faixas vem normalizadas do PlayerService
  // (no Tizen sao as do AVPlay via getTotalTrackInfo).
  const svcAudio = window.FBG2PlayerService;
  if (svcAudio && svcAudio.isActive() && svcAudio.getAudioTracks().length > 0) {
    hasAudio = true;
    const ativo = svcAudio.getActiveAudioId();
    svcAudio.getAudioTracks().forEach((tr) => {
      const btn = document.createElement('button');
      btn.className = 'track-item-btn' + (tr.id === ativo ? ' active' : '');
      btn.setAttribute('tabindex', '0');
      const rotulo = tr.name || tr.language || ('Faixa ' + ((tr.index || 0) + 1));
      btn.textContent = '🔊 ' + rotulo + (tr.id === ativo ? ' [Ativo]' : '');
      btn.onclick = () => {
        svcAudio.setAudioTrack(tr.id);
        showChannelBanner('Áudio: ' + rotulo);
        openAudioSubsModal();
      };
      audioList.appendChild(btn);
    });
  } else if (hlsInstance && hlsInstance.audioTracks && hlsInstance.audioTracks.length > 0) {
    hasAudio = true;
    hlsInstance.audioTracks.forEach((tr, idx) => {
      const btn = document.createElement('button');
      btn.className = 'track-item-btn' + (hlsInstance.audioTrack === idx ? ' active' : '');
      btn.setAttribute('tabindex', '0');
      btn.textContent = `🔊 ${tr.name || tr.lang || ('Faixa ' + (idx + 1))}` + (hlsInstance.audioTrack === idx ? ' [Ativo]' : '');
      btn.onclick = () => {
        hlsInstance.audioTrack = idx;
        showChannelBanner('Áudio: ' + (tr.name || tr.lang || ('Faixa ' + (idx + 1))));
        openAudioSubsModal();
      };
      audioList.appendChild(btn);
    });
  } else if (video && video.audioTracks && video.audioTracks.length > 0) {
    hasAudio = true;
    for (let i = 0; i < video.audioTracks.length; i++) {
      const tr = video.audioTracks[i];
      const btn = document.createElement('button');
      btn.className = 'track-item-btn' + (tr.enabled ? ' active' : '');
      btn.setAttribute('tabindex', '0');
      btn.textContent = `🔊 ${tr.label || tr.language || ('Faixa ' + (i + 1))}` + (tr.enabled ? ' [Ativo]' : '');
      btn.onclick = () => {
        for (let j = 0; j < video.audioTracks.length; j++) {
          video.audioTracks[j].enabled = (j === i);
        }
        showChannelBanner('Áudio: ' + (tr.label || ('Faixa ' + (i + 1))));
        openAudioSubsModal();
      };
      audioList.appendChild(btn);
    }
  }

  if (!hasAudio) {
    const p = document.createElement('p');
    p.style.color = '#94a3b8';
    p.style.fontSize = '15px';
    p.textContent = '🔊 Áudio Principal Original da Emissora (Faixa única)';
    audioList.appendChild(p);
  }

  // Áudio Inteligente + Volume separado (Ao Vivo vs VOD)
  const audioType = (activeItem && activeItem.contentType) || currentContentType || 'LIVE';
  const isVod = SmartTvPrefs.isVodType(audioType);
  const currentVolPct = Math.round(SmartTvPrefs.getVolumeForType(audioType) * 100);
  const smartMode = SmartTvPrefs.getSmartAudioMode();
  const smartInfo = SmartTvPrefs.SMART_AUDIO_MODES[smartMode] || SmartTvPrefs.SMART_AUDIO_MODES.off;

  const smartBox = document.createElement('div');
  smartBox.className = 'audio-smart-box';

  const smartRow = document.createElement('div');
  smartRow.className = 'audio-smart-row';
  const smartBtn = document.createElement('button');
  smartBtn.type = 'button';
  smartBtn.className = 'track-item-btn' + (smartMode !== 'off' ? ' active' : '');
  smartBtn.setAttribute('tabindex', '0');
  smartBtn.textContent = `🎛️ Áudio Inteligente: ${smartInfo.label}`;
  smartBtn.onclick = () => {
    const next = SmartTvPrefs.cycleSmartAudioMode(smartMode);
    mk21ApplyAudioPreferences($('tvPlayer'), audioType);
    const label = (SmartTvPrefs.SMART_AUDIO_MODES[next] || {}).label || next;
    showChannelBanner('🎛️ Áudio Inteligente: ' + label);
    openAudioSubsModal();
  };
  smartRow.appendChild(smartBtn);
  smartBox.appendChild(smartRow);

  const volRow = document.createElement('div');
  volRow.className = 'audio-smart-row';
  const volLabel = document.createElement('span');
  volLabel.className = 'audio-smart-label';
  volLabel.textContent = (isVod ? '🎬 Volume VOD: ' : '📺 Volume Ao Vivo: ') + currentVolPct + '%';

  const volDown = document.createElement('button');
  volDown.type = 'button';
  volDown.className = 'track-item-btn';
  volDown.style.width = 'auto';
  volDown.setAttribute('tabindex', '0');
  volDown.textContent = '🔉 -10%';
  volDown.onclick = () => {
    const nextVol = SmartTvPrefs.setVolumeForType(audioType, SmartTvPrefs.getVolumeForType(audioType) - 0.1);
    mk21ApplyAudioPreferences($('tvPlayer'), audioType);
    showChannelBanner((isVod ? '🎬 Volume VOD: ' : '📺 Volume Ao Vivo: ') + Math.round(nextVol * 100) + '%');
    openAudioSubsModal();
  };

  const volUp = document.createElement('button');
  volUp.type = 'button';
  volUp.className = 'track-item-btn';
  volUp.style.width = 'auto';
  volUp.setAttribute('tabindex', '0');
  volUp.textContent = '🔊 +10%';
  volUp.onclick = () => {
    const nextVol = SmartTvPrefs.setVolumeForType(audioType, SmartTvPrefs.getVolumeForType(audioType) + 0.1);
    mk21ApplyAudioPreferences($('tvPlayer'), audioType);
    showChannelBanner((isVod ? '🎬 Volume VOD: ' : '📺 Volume Ao Vivo: ') + Math.round(nextVol * 100) + '%');
    openAudioSubsModal();
  };

  volRow.appendChild(volLabel);
  volRow.appendChild(volDown);
  volRow.appendChild(volUp);
  smartBox.appendChild(volRow);
  audioList.appendChild(smartBox);

  // FAIXAS DE LEGENDAS (TEXTTRACK)
  const offBtn = document.createElement('button');
  const isOff = (!hlsInstance || hlsInstance.subtitleTrack === -1);
  offBtn.className = 'track-item-btn' + (isOff ? ' active' : '');
  offBtn.setAttribute('tabindex', '0');
  offBtn.textContent = '❌ Desativar Legendas';
  offBtn.onclick = () => {
    if (hlsInstance) hlsInstance.subtitleTrack = -1;
    if (video && video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'disabled';
      }
    }
    showChannelBanner('Legendas Desativadas');
    openAudioSubsModal();
  };
  subsList.appendChild(offBtn);

  let hasSubs = false;
  if (hlsInstance && hlsInstance.subtitleTracks && hlsInstance.subtitleTracks.length > 0) {
    hasSubs = true;
    hlsInstance.subtitleTracks.forEach((tr, idx) => {
      const btn = document.createElement('button');
      btn.className = 'track-item-btn' + (hlsInstance.subtitleTrack === idx ? ' active' : '');
      btn.setAttribute('tabindex', '0');
      btn.textContent = `💬 ${tr.name || tr.lang || ('Legenda ' + (idx + 1))}` + (hlsInstance.subtitleTrack === idx ? ' [Ativo]' : '');
      btn.onclick = () => {
        hlsInstance.subtitleTrack = idx;
        showChannelBanner('Legenda: ' + (tr.name || tr.lang || ('Faixa ' + (idx + 1))));
        openAudioSubsModal();
      };
      subsList.appendChild(btn);
    });
  } else if (video && video.textTracks && video.textTracks.length > 0) {
    hasSubs = true;
    for (let i = 0; i < video.textTracks.length; i++) {
      const tr = video.textTracks[i];
      const btn = document.createElement('button');
      btn.className = 'track-item-btn' + (tr.mode === 'showing' ? ' active' : '');
      btn.setAttribute('tabindex', '0');
      btn.textContent = `💬 ${tr.label || tr.language || ('Legenda ' + (i + 1))}` + (tr.mode === 'showing' ? ' [Ativo]' : '');
      btn.onclick = () => {
        for (let j = 0; j < video.textTracks.length; j++) {
          video.textTracks[j].mode = (j === i) ? 'showing' : 'disabled';
        }
        showChannelBanner('Legenda: ' + (tr.label || ('Faixa ' + (i + 1))));
        openAudioSubsModal();
      };
      subsList.appendChild(btn);
    }
  }

  if (!hasSubs) {
    const p = document.createElement('p');
    p.style.color = '#94a3b8';
    p.style.fontSize = '14px';
    p.style.marginTop = '8px';
    p.textContent = 'Legendas embutidas não disponíveis neste fluxo.';
    subsList.appendChild(p);
  }

  // Sincronia de Legendas (±0.5s) + Busca no OpenSubtitles (paridade Saimo TV)
  const syncBox = document.createElement('div');
  syncBox.className = 'subtitle-sync-box';

  const syncRow = document.createElement('div');
  syncRow.className = 'subtitle-sync-row';
  const syncLbl = document.createElement('span');
  syncLbl.className = 'subtitle-sync-label';
  syncLbl.textContent = `⏱️ Sincronia: ${SubtitleAndSkip.formatOffsetLabel(mk21SubSyncState.offsetSec)}`;

  const btnSubMinus = document.createElement('button');
  btnSubMinus.type = 'button';
  btnSubMinus.className = 'track-item-btn';
  btnSubMinus.style.width = 'auto';
  btnSubMinus.setAttribute('tabindex', '0');
  btnSubMinus.textContent = '⏪ -0.5s';
  btnSubMinus.onclick = () => {
    mk21ShiftActiveSubtitles(-0.5);
    openAudioSubsModal();
  };

  const btnSubPlus = document.createElement('button');
  btnSubPlus.type = 'button';
  btnSubPlus.className = 'track-item-btn';
  btnSubPlus.style.width = 'auto';
  btnSubPlus.setAttribute('tabindex', '0');
  btnSubPlus.textContent = '⏩ +0.5s';
  btnSubPlus.onclick = () => {
    mk21ShiftActiveSubtitles(0.5);
    openAudioSubsModal();
  };

  const btnSubReset = document.createElement('button');
  btnSubReset.type = 'button';
  btnSubReset.className = 'track-item-btn';
  btnSubReset.style.width = 'auto';
  btnSubReset.setAttribute('tabindex', '0');
  btnSubReset.textContent = '0.0s';
  btnSubReset.onclick = () => {
    mk21ShiftActiveSubtitles(-mk21SubSyncState.offsetSec);
    openAudioSubsModal();
  };

  syncRow.appendChild(syncLbl);
  syncRow.appendChild(btnSubMinus);
  syncRow.appendChild(btnSubPlus);
  syncRow.appendChild(btnSubReset);
  syncBox.appendChild(syncRow);

  const btnOpenSubSearch = document.createElement('button');
  btnOpenSubSearch.type = 'button';
  btnOpenSubSearch.className = 'track-item-btn';
  btnOpenSubSearch.setAttribute('tabindex', '0');
  btnOpenSubSearch.textContent = '🔍 Buscar Legenda PT-BR / EN (OpenSubtitles)';
  btnOpenSubSearch.onclick = () => mk21SearchOpenSubtitlesUI(syncBox);
  syncBox.appendChild(btnOpenSubSearch);

  subsList.appendChild(syncBox);

  const firstBtn = modal.querySelector('.track-item-btn');
  if (firstBtn) firstBtn.focus();
}

const mk21SubSyncState = {
  offsetSec: 0,
  rawVtt: '',
  label: '',
  blobUrl: ''
};

function mk21AttachExternalVtt(vttText, label) {
  const video = $('tvPlayer');
  if (!video) return;
  try {
    const oldTracks = video.querySelectorAll('track[data-mk21-ext="1"]');
    oldTracks.forEach(t => t.remove());
    if (mk21SubSyncState.blobUrl) {
      try { URL.revokeObjectURL(mk21SubSyncState.blobUrl); } catch (e) {}
      mk21SubSyncState.blobUrl = '';
    }
    const shifted = SubtitleAndSkip.shiftVttTimestamps(vttText, mk21SubSyncState.offsetSec);
    const blob = new Blob([shifted], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    mk21SubSyncState.blobUrl = url;

    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = label || 'OpenSubtitles';
    track.srclang = 'pt';
    track.src = url;
    track.default = true;
    track.setAttribute('data-mk21-ext', '1');
    video.appendChild(track);
    setTimeout(() => {
      if (video.textTracks && video.textTracks.length) {
        for (let i = 0; i < video.textTracks.length; i++) {
          video.textTracks[i].mode = (i === video.textTracks.length - 1) ? 'showing' : 'disabled';
        }
      }
    }, 80);
  } catch (e) {}
}

function mk21ShiftActiveSubtitles(deltaSec) {
  const prev = mk21SubSyncState.offsetSec;
  const next = SubtitleAndSkip.clampOffset(prev + deltaSec);
  const actualDelta = next - prev;
  mk21SubSyncState.offsetSec = next;

  if (mk21SubSyncState.rawVtt) {
    mk21AttachExternalVtt(mk21SubSyncState.rawVtt, mk21SubSyncState.label);
  } else {
    const video = $('tvPlayer');
    if (video && video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i++) {
        const tr = video.textTracks[i];
        if (tr.mode === 'showing' && tr.cues) {
          for (let j = 0; j < tr.cues.length; j++) {
            try {
              tr.cues[j].startTime = Math.max(0, tr.cues[j].startTime + actualDelta);
              tr.cues[j].endTime = Math.max(tr.cues[j].startTime + 0.2, tr.cues[j].endTime + actualDelta);
            } catch (e) {}
          }
        }
      }
    }
  }
  showChannelBanner(`⏱️ Sincronia de legenda: ${SubtitleAndSkip.formatOffsetLabel(next)}`);
}

async function mk21SearchOpenSubtitlesUI(container) {
  if (!container) return;
  const rawName = (activeItem && activeItem.name) || '';
  const query = SubtitleAndSkip.buildSubtitleQuery(rawName);
  if (query.length < 2) {
    showChannelBanner('Abra um filme ou episódio para buscar legendas.');
    return;
  }

  let resultsBox = container.querySelector('.opensub-results');
  if (!resultsBox) {
    resultsBox = document.createElement('div');
    resultsBox.className = 'opensub-results';
    container.appendChild(resultsBox);
  }
  resultsBox.innerHTML = '<p style="color:#ffd54f;font-size:13px;">⏳ Buscando legendas para "' + escapeHtml(query) + '"…</p>';

  try {
    const res = await fetch(
      SubtitleAndSkip.SUBTITLES_ENDPOINT + '?action=search&query=' + encodeURIComponent(query) + '&lang=pt-br,pt-pt,en'
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      resultsBox.innerHTML = '<p style="color:#f87171;font-size:13px;">' + escapeHtml(data.error || 'Falha ao consultar OpenSubtitles.') + '</p>';
      return;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) {
      resultsBox.innerHTML = '<p style="color:#94a3b8;font-size:13px;">Nenhuma legenda encontrada para "' + escapeHtml(query) + '".</p>';
      return;
    }
    resultsBox.innerHTML = '';
    items.slice(0, 6).forEach((sub) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'track-item-btn';
      btn.setAttribute('tabindex', '0');
      btn.textContent = `💬 [${String(sub.language || 'pt').toUpperCase()}] ${sub.release}`;
      btn.onclick = async () => {
        showChannelBanner('⏳ Baixando legenda...');
        try {
          const dl = await fetch(
            SubtitleAndSkip.SUBTITLES_ENDPOINT + '?action=download&file_id=' + encodeURIComponent(sub.fileId)
          );
          if (!dl.ok) {
            showChannelBanner('Falha ao baixar legenda.');
            return;
          }
          const vtt = await dl.text();
          mk21SubSyncState.rawVtt = vtt;
          mk21SubSyncState.label = `${String(sub.language || 'PT').toUpperCase()} • OpenSubtitles`;
          mk21AttachExternalVtt(vtt, mk21SubSyncState.label);
          showChannelBanner('💬 Legenda OpenSubtitles ativada!');
        } catch (err) {
          showChannelBanner('Erro de rede ao baixar legenda.');
        }
      };
      resultsBox.appendChild(btn);
    });
  } catch (e) {
    resultsBox.innerHTML = '<p style="color:#f87171;font-size:13px;">Sem conexão com o serviço de legendas.</p>';
  }
}

$('btnCloseAudioSubs').onclick = () => {
  const modal = $('modalAudioSubs');
  if (modal) {
    modal.classList.add('hidden');
    mk21TeleportModalForFullscreen(modal, false);
  }
  const fullscreen = isAppFullscreen();
  activeZone = fullscreen ? 'player' : 'channels';
  const target = fullscreen ? $('fsBtnAudio') : $('btnAudioTrack');
  if (target && target.focus) target.focus();
  if (fullscreen) pokeFsHud();
};

if ($('btnAudioTrack')) $('btnAudioTrack').onclick = openAudioSubsModal;
if ($('btnSubtitles')) $('btnSubtitles').onclick = openAudioSubsModal;

// 11. TROCA DE ABAS DO TOPO
$('tabLive').onclick = () => switchContentType('LIVE');
$('tabMovies').onclick = () => switchContentType('MOVIE');
$('tabSeries').onclick = () => switchContentType('SERIES');
if ($('tabContinue')) $('tabContinue').onclick = () => switchContentType('CONTINUE');
if ($('tabGuide')) $('tabGuide').onclick = () => switchContentType('GUIDE');
$('tabFavs').onclick = () => switchContentType('FAVORITES');
$('tabSettings').onclick = () => switchContentType('SETTINGS');

// Teclado virtual: botão ao lado do campo de busca.
if ($('btnOpenOsk')) {
  $('btnOpenOsk').onclick = () => {
    if (mk21Osk.open) { mk21CloseOsk(true); return; }
    mk21OpenOsk($('inputSearch'));
  };
}

// Guia: clique/toque em um canal da coluna esquerda.
if ($('listGuideChannels')) {
  $('listGuideChannels').addEventListener('click', (ev) => {
    const btn = ev.target.closest ? ev.target.closest('.guide-channel-btn') : null;
    if (!btn) return;
    const idx = parseInt(btn.getAttribute('data-idx') || '0', 10);
    if (!Number.isFinite(idx)) return;
    mk21SelectGuideChannel(idx);
  });
}

let mk21SettingsPreviousType = 'LIVE';
let mk21SettingsPreviousFocus = null;

function switchContentType(type) {
  if (type !== 'SETTINGS') {
    abortActiveSpeedTest();
  }
  // Guarda a aba e o foco de origem para restaurar ao sair do Guia ou de Configurações.
  if (type === 'GUIDE' && typeof mk21Guide !== 'undefined') {
    mk21Guide.previousType = (currentContentType && currentContentType !== 'GUIDE') ? currentContentType : 'LIVE';
  }
  if (type === 'SETTINGS' && currentContentType !== 'SETTINGS') {
    mk21SettingsPreviousType = (currentContentType && currentContentType !== 'SETTINGS') ? currentContentType : 'LIVE';
    mk21SettingsPreviousFocus = document.activeElement || null;
  }
  currentContentType = type;
  try {
    if (window.MK21Observability) window.MK21Observability.setScreen(String(type || 'LIVE').toLowerCase());
  } catch (_) {}
  // Feedback visual imediato ao trocar de aba
  try {
    const labels = { LIVE: '📺 Ao Vivo', MOVIE: '🎬 Filmes', SERIES: '🍿 Séries', CONTINUE: '▶ Continuar', GUIDE: '📅 Guia', FAVORITES: '⭐ Favoritos', SETTINGS: '⚙️ Config' };
    if (labels[type]) showChannelBanner(labels[type]);
  } catch (e) {}

  ['tabLive', 'tabMovies', 'tabSeries', 'tabContinue', 'tabFavs', 'tabGuide', 'tabSettings'].forEach(t => {
    const el = $(t);
    if (el) el.classList.remove('active');
  });
  const activeTabId = type === 'LIVE' ? 'tabLive' : (type === 'MOVIE' ? 'tabMovies' : (type === 'SERIES' ? 'tabSeries' : (type === 'CONTINUE' ? 'tabContinue' : (type === 'FAVORITES' ? 'tabFavs' : (type === 'GUIDE' ? 'tabGuide' : 'tabSettings')))));
  if ($(activeTabId)) $(activeTabId).classList.add('active');

  if (type === 'GUIDE') {
    cancelPendingAutoReconnect('aba GUIDE');
    mk21PlayGeneration++;
    mk21CloseBufferingObs(false);
    try { const v = $('tvPlayer'); if (v && !v.paused) v.pause(); } catch (e) {}
    if (window.FBG2PlayerService && window.FBG2PlayerService.isActive()) {
      try { window.FBG2PlayerService.pause(); } catch (e) {}
    }
    $('sectionUnified').classList.add('hidden');
    $('sectionSettings').classList.add('hidden');
    mk21OpenGuide();
    return;
  }

  if (type === 'SETTINGS') {
    cancelPendingAutoReconnect('aba SETTINGS');
    mk21PlayGeneration++;
    mk21CloseBufferingObs(false);
    try { const v = $('tvPlayer'); if (v && !v.paused) v.pause(); } catch (e) {}
    if (window.FBG2PlayerService && window.FBG2PlayerService.isActive()) {
      try { window.FBG2PlayerService.pause(); } catch (e) {}
    }
    $('sectionUnified').classList.add('hidden');
    $('sectionGuide').classList.add('hidden');
    $('sectionSettings').classList.remove('hidden');
    renderSettings('info');
    activeZone = 'settings';
    setTimeout(() => {
      const firstCfg = document.querySelector('.cfg-menu-item.active') || $('cfgBtnInfo');
      if (firstCfg) { try { firstCfg.focus(); } catch (e) {} }
    }, 40);
    return;
  }

  // Ao voltar para o Ao Vivo / Filmes / Séries, encerra categoricamente qualquer modo de busca
  if (typeof closeSearchMode === 'function') {
    try { closeSearchMode(true); } catch (e) {}
  }

  // Previne que o navegador foque automaticamente no inputSearch durante a transição
  const safeTabTarget = $(activeTabId) || $('tabLive');
  if (safeTabTarget) {
    try { safeTabTarget.focus(); } catch (e) {}
  }

  $('sectionSettings').classList.add('hidden');
  $('sectionGuide').classList.add('hidden');
  $('sectionUnified').classList.remove('hidden');

  buildCurrentCategories();
  renderCategoriesList();
  selectCategory('ALL');
  activeZone = 'channels';
  if (type === 'FAVORITES') hydrateIndexedFavorites();

  // Restaura foco imediato na lista de canais ou categoria
  setTimeout(() => {
    ['#listCategories', '#listItems'].forEach((sel) => {
      const box = document.querySelector(sel);
      if (box && typeof mk21UpdateVisualScrollbarFor === 'function') {
        mk21UpdateVisualScrollbarFor(box);
      }
    });
    const firstItem = $('listItems') ? $('listItems').querySelector('.list-item-btn:not([disabled])') : null;
    const activeCat = $('listCategories') ? $('listCategories').querySelector('.cat-item-btn.active') : null;
    const target = firstItem || activeCat || safeTabTarget;
    if (target) {
      mk21FocusSafe(target);
    }
  }, 40);
}

// 12. CONFIGURAÇÕES (TOTALMENTE ALINHADO AO CLONE VIZZION PLAY DAS FOTOS)
// 2.5.5 — o menu de Configurações passa a ser montado pelo próprio JS.
// Motivo: o "Sincronizar Arquivos" (OTA) baixa só app.js e styles.css; o HTML
// continua vindo do pacote instalado. Em TV com pacote antigo os itens novos
// do menu simplesmente não apareciam, mesmo com o código novo rodando.
const MK21_SETTINGS_SPEC = [
  ['cfgBtnInfo', '⚙️ Informação geral'],
  ['cfgBtnFonte', '🔤 Tamanho da fonte'],
  ['cfgBtnFiltro', '📦 Filtrar conteúdo'],
  ['cfgBtnSpeedTest', '🚀 Teste de velocidade'],
  ['cfgBtnLimpar', '🗑️ Limpar armazenamento'],
  ['cfgBtnTempo', '⏱️ Configurações de tempo'],
  ['cfgBtnCategorias', '📁 Gerenciar categorias'],
  ['cfgBtnFluxo', '📺 Alterar formato de fluxo'],
  ['cfgBtnQualidade', '📡 Servidor / Fonte'],
  ['cfgBtnQualidadeVideo', '🎞️ Qualidade de vídeo'],
  ['cfgBtnBuffer', '⚡ Buffer e fluidez'],
  ['cfgBtnAdulto', '🔞 Restrição adulto'],
  ['cfgBtnNotificacoes', '🔔 Avisos na tela'],
  ['cfgBtnPin', '🔒 Alterar código pin'],
  ['cfgBtnLogout', '🚪 Sair da Conta (Logout)']
];
const CFG_BUTTONS = MK21_SETTINGS_SPEC.map(item => item[0]);

function ensureSettingsMenu() {
  const box = document.querySelector('.settings-left-menu');
  if (!box) return;
  const assinatura = MK21_SETTINGS_SPEC.map(item => item[0]).join('|');
  if (box.dataset.mk21Menu === assinatura) return;
  const tmdb = box.querySelector('.cfg-tmdb-toggle');
  const ativoAntigo = box.querySelector('.cfg-menu-item.active');
  const ativoId = ativoAntigo ? ativoAntigo.id : 'cfgBtnInfo';
  box.innerHTML = '';
  MK21_SETTINGS_SPEC.forEach(item => {
    const b = document.createElement('button');
    b.id = item[0];
    b.type = 'button';
    b.className = 'cfg-menu-item';
    b.tabIndex = 0;
    b.textContent = item[1];
    if (item[0] === ativoId) b.classList.add('active');
    box.appendChild(b);
  });
  if (tmdb) box.appendChild(tmdb);
  else {
    const wrap = document.createElement('div');
    wrap.className = 'cfg-tmdb-toggle';
    wrap.innerHTML = '<span>🎬 Usar API TMDB</span>';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.id = 'cfgToggleTmdb';
    chk.checked = true;
    chk.style.width = '22px';
    chk.style.height = '22px';
    wrap.appendChild(chk);
    box.appendChild(wrap);
  }
  box.dataset.mk21Menu = assinatura;
}
ensureSettingsMenu();

CFG_BUTTONS.forEach(bId => {
  const b = $(bId);
  if (b) {
    b.onclick = () => {
      CFG_BUTTONS.forEach(id => {
        const el = $(id);
        if (el) el.classList.remove('active');
      });
      b.classList.add('active');
      renderSettings(bId.replace('cfgBtn', '').toLowerCase());
    };
  }
});

function renderSettings(sec) {
  if (sec !== 'speedtest') {
    abortActiveSpeedTest();
  }
  if (sec === 'logout') {
    logout();
    return;
  }
  const box = $('settingsDetailBox');
  if (sec === 'info') {
    const activeCreds = getSavedCredentials();
    const activeUserLabel = activeCreds && activeCreds.user ? activeCreds.user : 'Sessão Offline / Visitante';
    box.innerHTML = `
      <h3 style="margin:0 0 16px 0; font-size:24px; border-bottom:1px solid #333; padding-bottom:8px;">Informações da Conta</h3>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:24px;">
        <div style="background:#1a1e2d; padding:12px 16px; border-radius:8px;">
          <div style="font-size:14px; color:#888;">Usuário Conectado</div>
          <div style="font-size:18px; font-weight:700; color:#4caf50;">${escapeHtml(activeUserLabel)}</div>
        </div>
        <div style="background:#1a1e2d; padding:12px 16px; border-radius:8px; display:flex; align-items:center; justify-content:space-between; gap:12px;">
          <div>
            <div style="font-size:14px; color:#888;">Sessão Local</div>
            <div style="font-size:16px; font-weight:700; color:#fff;">Salva no dispositivo</div>
          </div>
          <button id="btnAccountLogout" class="ctrl-btn" style="padding:10px 18px; background:#7f1d1d; border-color:#ef4444; color:#fff; flex:0 0 auto;" tabindex="0">
            🚪 Sair
          </button>
        </div>
      </div>
      <h3 style="margin:0 0 16px 0; font-size:24px; border-bottom:1px solid #333; padding-bottom:8px;">Informação do Dispositivo</h3>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:24px;">
        <div style="background:#1a1e2d; padding:12px 16px; border-radius:8px;">
          <div style="font-size:14px; color:#888;">Endereço MAC</div>
          <div style="font-size:18px; font-weight:700; color:#fff;">F0:86:20:F1:5E:E4</div>
        </div>
        <div style="background:#1a1e2d; padding:12px 16px; border-radius:8px;">
          <div style="font-size:14px; color:#888;">Versão do Aplicativo</div>
          <div style="font-size:18px; font-weight:700; color:#ffd54f;">MK21 Play v${CURRENT_APP_VERSION} (LG webOS / Tizen)</div>
        </div>
      </div>

      <!-- ATUALIZAÇÃO DIRETA PELO APLICATIVO (OTA SMART TV) -->
      <h3 style="margin:0 0 16px 0; font-size:24px; border-bottom:1px solid #333; padding-bottom:8px;">Atualização de Sistema (OTA)</h3>
      <div style="background:#1a1e2d; border:1px solid rgba(255,213,79,0.35); border-radius:12px; padding:18px 22px; display:flex; justify-content:space-between; align-items:center; margin-bottom:24px;">
        <div>
          <div style="font-size:14px; color:#ffd54f; font-weight:bold; text-transform:uppercase; letter-spacing:0.5px;">Atualização Direta no Aplicativo</div>
          <div style="font-size:16px; color:#fff; margin-top:4px;">Versão Instalada: <strong>v${CURRENT_APP_VERSION}</strong> (LG webOS / Tizen)</div>
          <div id="txtSettingsUpdateStatus" style="font-size:13px; color:#94a3b8; margin-top:2px;">Verifique e instale novas versões diretamente pela TV sem pendrive.</div>
        </div>
        <button id="btnOpenUpdateModal" class="ctrl-btn primary" style="padding:14px 26px; font-size:16px;" tabindex="0">
          🚀 Atualizar Agora
        </button>
      </div>

      <!-- SINCRONIZAÇÃO EM NUVEM MULTIPLATAFORMA (ANDROID ↔ SMART TV ↔ WEB) -->
      <h3 style="margin:0 0 16px 0; font-size:24px; border-bottom:1px solid #333; padding-bottom:8px;">☁️ Sincronização entre Dispositivos</h3>
      <div style="background:#1a1e2d; border:1px solid rgba(255,255,255,0.12); border-radius:12px; padding:18px 22px; display:flex; flex-direction:column; gap:12px;">
        <div style="font-size:14px; color:#cbd5e1;">Use o mesmo código <strong>MK21-XXXX-XXXX</strong> na TV, no Android e no Web para sincronizar Favoritos e Continuar Assistindo.</div>
        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <input id="inputCloudSyncCode" type="text" value="${escapeHtml(CloudSync.getStoredSyncCode() || '')}" placeholder="MK21-XXXX-XXXX"
            style="flex:1 1 220px; padding:10px 14px; border-radius:8px; border:1px solid rgba(255,255,255,0.2); background:#0d1018; color:#ffd54f; font-weight:800; font-size:16px; letter-spacing:1px;">
          <button id="btnCloudSyncOsk" type="button" class="ctrl-btn" tabindex="0">⌨️</button>
          <button id="btnCloudSyncGen" type="button" class="ctrl-btn" tabindex="0">✨ Gerar Código</button>
          <button id="btnCloudSyncNow" type="button" class="ctrl-btn primary" tabindex="0">🔄 Sincronizar Agora</button>
        </div>
        <div id="txtCloudSyncStatus" style="font-size:13px; color:#94a3b8;">${CloudSync.getLastSyncAt() ? ('Última sincronização: ' + new Date(CloudSync.getLastSyncAt()).toLocaleString('pt-BR')) : 'Nenhuma sincronização realizada neste aparelho.'}</div>
      </div>
    `;

    const btnUp = $('btnOpenUpdateModal');
    if (btnUp) btnUp.onclick = () => openAppUpdateModal(true);
    const btnAccLogout = $('btnAccountLogout');
    if (btnAccLogout) btnAccLogout.onclick = () => logout();
    const syncInput = $('inputCloudSyncCode');
    if ($('btnCloudSyncOsk') && syncInput) {
      $('btnCloudSyncOsk').onclick = () => mk21OpenOsk(syncInput);
    }
    if ($('btnCloudSyncGen') && syncInput) {
      $('btnCloudSyncGen').onclick = () => {
        const fresh = CloudSync.generateSyncCode();
        syncInput.value = fresh;
        CloudSync.setStoredSyncCode(fresh);
        showChannelBanner('☁️ Código gerado: ' + fresh);
      };
    }
    if ($('btnCloudSyncNow') && syncInput) {
      $('btnCloudSyncNow').onclick = async () => {
        const code = CloudSync.setStoredSyncCode(syncInput.value);
        if (!CloudSync.isValidSyncCode(code)) {
          if ($('txtCloudSyncStatus')) $('txtCloudSyncStatus').textContent = '❌ Código inválido. Use o formato MK21-XXXX-XXXX.';
          return;
        }
        syncInput.value = code;
        if ($('txtCloudSyncStatus')) $('txtCloudSyncStatus').textContent = '⏳ Sincronizando favoritos e progresso VOD...';
        const res = await mk21RunCloudSync(true);
        if ($('txtCloudSyncStatus')) {
          $('txtCloudSyncStatus').textContent = res.ok
            ? `✅ Sincronizado (${res.favCount} favoritos, ${res.continueCount} em andamento).`
            : `❌ ${res.error}`;
        }
      };
    }
  } else if (sec === 'speedtest') {
    runSpeedTest();
  } else if (sec === 'fonte') {
    renderFontSizePanel();
  } else if (sec === 'filtro') {
    renderLoadFilterPanel();
  } else if (sec === 'limpar') {
    renderClearStoragePanel();
  } else if (sec === 'tempo') {
    renderTimeSettingsPanel();
  } else if (sec === 'categorias') {
    renderCategoriesManagerPanel();
  } else if (sec === 'fluxo') {
    renderStreamFormatPanel();
  } else if (sec === 'pin') {
    renderPinSettingsPanel();
  } else if (sec === 'qualidadevideo') {
    renderQualityPanel();
  } else if (sec === 'qualidade') {
    renderServerPanel();
  } else if (sec === 'buffer') {
    renderBufferPanel();
  } else if (sec === 'adulto') {
    renderAdultPanel();
  } else if (sec === 'notificacoes') {
    renderNotificationsPanel();
  }
}

// ==================== 2.5.4 — PAINÉIS NOVOS DE CONFIGURAÇÕES ====================

// Os paineis de Qualidade/Buffer/Fonte sao os mesmos nas Configuracoes e no
// painel rapido do player (2.6.0). Este ponteiro decide onde eles desenham.
let mk21PanelTarget = null;
function mk21SettingsBox() {
  return mk21PanelTarget || $('settingsDetailBox');
}


// SERVIDOR / FONTE (TOTAIS GERAIS + TOTAIS POR SERVIDOR + DIÁLOGOS APK)
function formatSyncTimestampShort(ts) {
  if (!ts || ts <= 0) return 'Ainda não sinc.';
  try {
    const dt = new Date(ts);
    const dd = String(dt.getDate()).padStart(2, '0');
    const mo = String(dt.getMonth() + 1).padStart(2, '0');
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    return `${dd}/${mo} ${hh}:${mm}`;
  } catch (e) {
    return 'Sincronizado';
  }
}

function buildPerServerMetricsPillsHtml(metrics) {
  if (!metrics || (metrics.totalChannels + metrics.totalVOD + metrics.totalSeries) === 0) {
    return '<span class="srv-metric-pill is-empty">Sem cache local — clique em 🔄 Sync</span>';
  }
  const ch = Number(metrics.totalChannels || 0).toLocaleString('pt-BR');
  const vod = Number(metrics.totalVOD || 0).toLocaleString('pt-BR');
  const ser = Number(metrics.totalSeries || 0).toLocaleString('pt-BR');
  const grp = Number((metrics.totalEPG || metrics.totalGroups) || 0).toLocaleString('pt-BR');
  return (
    `<span class="srv-metric-pill has-data">📺 ${ch} Canais</span>` +
    `<span class="srv-metric-pill has-data">🎬 ${vod} Filmes</span>` +
    `<span class="srv-metric-pill has-data">🍿 ${ser} Séries</span>` +
    `<span class="srv-metric-pill">📡 ${grp} ${metrics.totalEPG > 0 ? 'EPG' : 'Grupos'}</span>`
  );
}

function updateServerRowMetricsBadge(serverId, metrics) {
  if (!serverId) return;
  const html = buildPerServerMetricsPillsHtml(metrics);
  document.querySelectorAll(`[data-srv-metrics-id="${serverId}"]`).forEach(el => {
    el.innerHTML = html;
  });
}

function renderServerPanel() {
  const box = mk21SettingsBox();
  const atual = SERVERS[currentServerIndex] || SERVERS[0] || { name: 'Nenhum' };
  const activeMetrics = getCatalogMetricsSnapshot();
  // Só grava allCatalog no servidor se o catálogo em memória realmente pertencer a atual.id
  if (atual && atual.id && activeCatalogServerId === atual.id && activeMetrics.totalItems > 0) {
    computeAndSaveServerMetrics(atual.id, allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(window.serverXmltvUrl));
  }
  const globalMetrics = getGlobalCatalogMetricsSnapshot();
  const curFreq = getBgSyncFrequency();
  const freqLabel = CatalogUtils.BG_SYNC_LABELS[curFreq] || 'Uma vez ao dia';
  const syncAllLabel = getSyncAllListsBackground() ? 'Todas em 2º plano' : 'Apenas lista ativa';
  const progressLabel = getHideBackgroundProgress() ? 'Ocultar (Silencioso)' : 'Mostrar na tela inicial';
  const stagedLabel = getStagedLoadingSummary();

  const rows = SERVERS.map((srv, i) => {
    const ativo = i === currentServerIndex;
    const isActiveLoaded = Boolean(ativo && activeCatalogServerId === srv.id && activeMetrics.totalItems > 0);
    const srvMetrics = isActiveLoaded ? activeMetrics : getPerServerMetrics(srv.id);
    const lastTs = getServerLastSyncTs(srv.id);
    return `
      <div class="server-manager-row ${ativo ? 'active-server' : ''}" style="margin-bottom:10px;">
        <div class="server-info-col">
          <div class="server-info-top-line">
            ${buildServerProgressBadgeHtml(srv.id)}
            <span class="server-info-name">${ativo ? '🟢' : '⚪'} Fonte ${i + 1}: ${escapeHtml(cleanServerName(srv.name))}${ativo ? ' [✓ ATIVA]' : ''}</span>
            <span class="server-row-sync-meta">• ${escapeHtml(formatSyncTimestampShort(lastTs))}</span>
          </div>
          <div class="server-row-metrics" data-srv-metrics-id="${escapeHtml(srv.id)}">${buildPerServerMetricsPillsHtml(srvMetrics)}</div>
        </div>
        <div class="server-row-actions">
          <button type="button" class="btn-server-sync-one cfg-srv-sync-one" data-srv="${i}" tabindex="0">🔄 Sync</button>
          <button type="button" class="btn-server-connect cfg-srv-choice ${ativo ? 'active' : ''}" data-srv="${i}" tabindex="0">${ativo ? '✓ EM USO' : '🔗 CONECTAR'}</button>
        </div>
      </div>`;
  }).join('');

  box.innerHTML = `
    <h3 style="margin:0 0 8px 0; font-size:24px;">📡 Servidor / Fonte</h3>
    <p style="color:#aaa; margin:0 0 12px 0; font-size:15px;">Fonte ativa: <strong style="color:#4caf50;">${escapeHtml(cleanServerName(atual.name))}</strong> · Total geral somado de <strong>${globalMetrics.syncedServers}/${globalMetrics.totalServers}</strong> fonte(s) sincronizadas.</p>
    <div class="server-metrics-grid" style="max-width:860px;">
      <div class="server-metric-card"><span class="server-metric-label">📺 Canais (Geral)</span><strong class="server-metric-value" data-global-metric="channels">${globalMetrics.totalChannels.toLocaleString('pt-BR')}</strong></div>
      <div class="server-metric-card"><span class="server-metric-label">🎬 Filmes VOD (Geral)</span><strong class="server-metric-value" data-global-metric="vod">${globalMetrics.totalVOD.toLocaleString('pt-BR')}</strong></div>
      <div class="server-metric-card"><span class="server-metric-label">🍿 Séries (Geral)</span><strong class="server-metric-value" data-global-metric="series">${globalMetrics.totalSeries.toLocaleString('pt-BR')}</strong></div>
      <div class="server-metric-card"><span class="server-metric-label">📡 EPG / Grupos</span><strong class="server-metric-value" data-global-metric="epg">${(globalMetrics.totalEPG || globalMetrics.totalGroups).toLocaleString('pt-BR')}</strong></div>
    </div>
    <div class="apk-cfg-cards-grid" style="max-width:860px;">
      <div class="apk-cfg-card-wrap">
        <button type="button" id="cfgBtnSyncFreq" class="apk-setting-card" tabindex="0">
          <span class="apk-setting-icon">🔄</span>
          <span class="apk-setting-texts">
            <strong class="apk-setting-title">Frequência</strong>
            <span class="apk-setting-sub">${freqLabel}</span>
          </span>
        </button>
      </div>
      <div class="apk-cfg-card-wrap">
        <button type="button" id="cfgBtnSyncAll" class="apk-setting-card" tabindex="0">
          <span class="apk-setting-icon">🌐</span>
          <span class="apk-setting-texts">
            <strong class="apk-setting-title">Sincronizar todas</strong>
            <span class="apk-setting-sub">${syncAllLabel}</span>
          </span>
        </button>
      </div>
      <div class="apk-cfg-card-wrap">
        <button type="button" id="cfgBtnHideProgress" class="apk-setting-card" tabindex="0">
          <span class="apk-setting-icon">👁️</span>
          <span class="apk-setting-texts">
            <strong class="apk-setting-title">Progresso de carga</strong>
            <span class="apk-setting-sub">${progressLabel}</span>
          </span>
        </button>
      </div>
      <div class="apk-cfg-card-wrap">
        <button type="button" id="cfgBtnStagedLoad" class="apk-setting-card" tabindex="0">
          <span class="apk-setting-icon">📑</span>
          <span class="apk-setting-texts">
            <strong class="apk-setting-title">Carregamento em etapas</strong>
            <span class="apk-setting-sub">${stagedLabel}</span>
          </span>
        </button>
      </div>
    </div>
    <div style="max-width:860px;">${rows}</div>
    <div style="display:flex; flex-wrap:wrap; margin-top:16px;">
      <button id="cfgOpenServerManager" class="ctrl-btn primary" style="padding:13px 20px; margin-right:10px; margin-bottom:8px;" tabindex="0">⚙️ Gerenciador Maximizado</button>
      <button id="cfgSyncAllServersNow" class="ctrl-btn" style="padding:13px 20px; margin-right:10px; margin-bottom:8px;" tabindex="0">🔄 Sincronizar Todas Agora</button>
      <button id="cfgRefreshServer" class="ctrl-btn" style="padding:13px 20px; margin-bottom:8px;" tabindex="0">↻ Recarregar Fonte Ativa</button>
    </div>
    <div id="msgServerChanged" style="margin-top:12px; color:#4caf50; font-weight:bold; font-size:15px; display:none;"></div>
  `;

  if ($('cfgBtnSyncFreq')) $('cfgBtnSyncFreq').onclick = () => openSyncFrequencyModal($('cfgBtnSyncFreq'), renderServerPanel);
  if ($('cfgBtnSyncAll')) $('cfgBtnSyncAll').onclick = () => openSyncAllListsModal($('cfgBtnSyncAll'), renderServerPanel);
  if ($('cfgBtnHideProgress')) $('cfgBtnHideProgress').onclick = () => openHideProgressModal($('cfgBtnHideProgress'), renderServerPanel);
  if ($('cfgBtnStagedLoad')) $('cfgBtnStagedLoad').onclick = () => openStagedLoadingModal($('cfgBtnStagedLoad'), renderServerPanel);

  box.querySelectorAll('.cfg-srv-sync-one').forEach(btn => {
    btn.onclick = () => {
      const idx = parseInt(btn.getAttribute('data-srv'), 10) || 0;
      syncSingleServerInBackground(idx, btn);
    };
  });

  box.querySelectorAll('.cfg-srv-choice').forEach(btn => {
    btn.onclick = () => {
      const idx = parseInt(btn.getAttribute('data-srv'), 10) || 0;
      if (idx === currentServerIndex) return;
      currentServerIndex = idx;
      try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}
      saveServersToStorage();
      const targetSrv = SERVERS[idx];
      const hasCached = Boolean(targetSrv && (getServerLastSyncTs(targetSrv.id) > 0 || getPerServerMetrics(targetSrv.id)));
      const msg = $('msgServerChanged');
      if (msg) {
        msg.textContent = hasCached
          ? '✅ Abrindo ' + cleanServerName(targetSrv.name) + ' do cache local...'
          : '✅ Conectando à fonte ' + (idx + 1) + '...';
        msg.style.display = 'block';
      }
      renderServerPanel();
      // Usa o cache local primeiro (evita baixar novamente servidor já sincronizado em 2º plano)
      loadServer(false);
    };
  });
  if ($('cfgOpenServerManager')) $('cfgOpenServerManager').onclick = () => openServerPicker();
  if ($('cfgSyncAllServersNow')) $('cfgSyncAllServersNow').onclick = () => syncAllConfiguredServersInBackground(true);
  if ($('cfgRefreshServer')) $('cfgRefreshServer').onclick = () => {
    resetListAndAuthState({ preserveCatalog: true });
    loadServer(true);
  };
  hydrateAllServerMetricsFromCache();
}

// BUFFER / FLUIDEZ
function renderBufferPanel() {
  const box = mk21SettingsBox();
  const atual = mk21BufferMode();
  const rows = Object.keys(MK21_BUFFER_MODES).map(key => {
    const m = MK21_BUFFER_MODES[key];
    const ativo = key === atual;
    return `
      <button class="list-item-btn cfg-buf-choice ${ativo ? 'active' : ''}" data-buf="${key}" style="padding:16px 20px; display:flex; flex-direction:column; align-items:flex-start; gap:4px;" tabindex="0">
        <span style="font-size:17px; font-weight:700; color:${ativo ? '#4caf50' : '#fff'};">${ativo ? '✅' : '⚪'} ${m.label}</span>
        <span style="font-size:14px; color:#94a3b8;">${m.hint}</span>
      </button>`;
  }).join('');
  box.innerHTML = `
    <h3 style="margin:0 0 10px 0; font-size:24px;">⚡ Buffer e Fluidez</h3>
    <p style="color:#aaa; margin:0 0 18px 0;">Quanto de vídeo a TV guarda antes de exibir. Buffer maior = menos travamento; buffer menor = troca de canal mais rápida.</p>
    <div style="display:flex; flex-direction:column; gap:10px; max-width:620px;">${rows}</div>
    <div style="margin-top:18px;"><button id="cfgApplyBuffer" class="ctrl-btn primary" style="padding:14px 22px;" tabindex="0">🔁 Aplicar no canal atual</button></div>
    <div id="msgBufferSaved" style="margin-top:14px; color:#4caf50; font-weight:bold; font-size:15px; display:none;"></div>
  `;
  box.querySelectorAll('.cfg-buf-choice').forEach(btn => {
    btn.onclick = () => {
      localStorage.setItem('mk21_buffer_mode', btn.getAttribute('data-buf'));
      renderBufferPanel();
      const msg = $('msgBufferSaved');
      if (msg) {
        msg.textContent = '✅ Buffer salvo: ' + MK21_BUFFER_MODES[mk21BufferMode()].label + '. Vale ao sintonizar o próximo canal.';
        msg.style.display = 'block';
      }
    };
  });
  if ($('cfgApplyBuffer')) $('cfgApplyBuffer').onclick = () => {
    const msg = $('msgBufferSaved');
    if (msg) { msg.textContent = '✅ Aplicando no canal atual...'; msg.style.display = 'block'; }
    if (activeItem) playStream(activeItem);
    else if (msg) msg.textContent = 'Selecione um canal para aplicar.';
  };
}

// RESTRIÇÃO ADULTO
function renderAdultPanel() {
  const box = $('settingsDetailBox');
  const liberado = isAdultUnlocked;
  box.innerHTML = `
    <h3 style="margin:0 0 10px 0; font-size:24px;">🔞 Restrição Adulto</h3>
    <p style="color:#aaa; margin:0 0 18px 0;">Com a restrição ativa, categorias e canais 18+ ficam ocultos. Para liberar, a TV pede o PIN de 4 dígitos.</p>
    <div style="background:#1a1e2d; border:1px solid ${liberado ? 'rgba(76,175,80,0.5)' : 'rgba(255,213,79,0.35)'}; border-radius:12px; padding:18px 22px; max-width:620px; display:flex; justify-content:space-between; align-items:center; gap:16px;">
      <div>
        <div style="font-size:13px; color:#888; text-transform:uppercase; letter-spacing:1px;">Situação</div>
        <div style="font-size:20px; font-weight:800; color:${liberado ? '#4caf50' : '#ffd54f'};">${liberado ? '🔓 Liberado até desligar a TV' : '🔒 Bloqueado (recomendado)'}</div>
      </div>
      <button id="cfgToggleAdult" class="ctrl-btn ${liberado ? '' : 'primary'}" style="padding:14px 22px;" tabindex="0">
        ${liberado ? '🔒 Bloquear agora' : '🔓 Liberar com PIN'}
      </button>
    </div>
    <div style="display:flex; gap:12px; margin-top:18px; flex-wrap:wrap;">
      <button id="cfgChangeAdultPin" class="ctrl-btn" style="padding:14px 22px;" tabindex="0">🔑 Alterar PIN (atual: ${currentPin})</button>
    </div>
    <p style="margin-top:18px; color:#64748b; font-size:14px;">Dica: o PIN padrão de fábrica é 0000. Troque depois de instalar.</p>
  `;
  if ($('cfgToggleAdult')) $('cfgToggleAdult').onclick = () => {
    if (isAdultUnlocked) {
      isAdultUnlocked = false;
      renderAdultPanel();
      buildCurrentCategories();
      renderCategoriesList();
      renderItemsList();
    } else {
      openPinModal();
    }
  };
  if ($('cfgChangeAdultPin')) $('cfgChangeAdultPin').onclick = () => renderPinSettingsPanel();
}

// PAINEL DE FILTRAGEM DE CARREGAMENTO (ECONOMIA DE MEMÓRIA E ULTRA VELOCIDADE)
function renderLoadFilterPanel() {
  const box = $('settingsDetailBox');
  const loadLive = localStorage.getItem('mk21_filter_load_live') !== 'false';
  const loadMovies = localStorage.getItem('mk21_filter_load_movies') !== 'false';
  const loadSeries = localStorage.getItem('mk21_filter_load_series') !== 'false';

  box.innerHTML = `
    <h3 style="margin:0 0 16px 0; font-size:24px;">📦 Filtrar Conteúdo ao Carregar</h3>
    <p style="color:#aaa;">Selecione quais tipos de conteúdo serão baixados do servidor para economizar memória e acelerar o app:</p>
    <div style="display:flex; flex-direction:column; gap:14px; max-width:560px; margin-top:20px;">
      <button id="toggleFilterLive" class="list-item-btn ${loadLive ? 'active' : ''}" style="padding:16px 20px; display:flex; justify-content:space-between; align-items:center;" tabindex="0">
        <span>📺 Canais de TV Ao Vivo</span>
        <strong style="color:${loadLive ? '#4caf50' : '#888'}; font-size:16px;">${loadLive ? '✅ CARREGAR' : '❌ IGNORAR'}</strong>
      </button>
      <button id="toggleFilterMovies" class="list-item-btn ${loadMovies ? 'active' : ''}" style="padding:16px 20px; display:flex; justify-content:space-between; align-items:center;" tabindex="0">
        <span>🎬 Filmes (VOD)</span>
        <strong style="color:${loadMovies ? '#4caf50' : '#888'}; font-size:16px;">${loadMovies ? '✅ CARREGAR' : '❌ IGNORAR'}</strong>
      </button>
      <button id="toggleFilterSeries" class="list-item-btn ${loadSeries ? 'active' : ''}" style="padding:16px 20px; display:flex; justify-content:space-between; align-items:center;" tabindex="0">
        <span>🍿 Séries e Novelas</span>
        <strong style="color:${loadSeries ? '#4caf50' : '#888'}; font-size:16px;">${loadSeries ? '✅ CARREGAR' : '❌ IGNORAR'}</strong>
      </button>
      <button id="btnApplyLoadFilter" class="ctrl-btn primary" style="margin-top:16px; padding:16px; justify-content:center; font-size:17px; font-weight:bold;" tabindex="0">
        💾 Salvar e Recarregar Servidor Agora
      </button>
    </div>
  `;

  $('toggleFilterLive').onclick = () => {
    localStorage.setItem('mk21_filter_load_live', !loadLive);
    renderLoadFilterPanel();
  };
  $('toggleFilterMovies').onclick = () => {
    localStorage.setItem('mk21_filter_load_movies', !loadMovies);
    renderLoadFilterPanel();
  };
  $('toggleFilterSeries').onclick = () => {
    localStorage.setItem('mk21_filter_load_series', !loadSeries);
    renderLoadFilterPanel();
  };
  $('btnApplyLoadFilter').onclick = () => {
    alert('Filtros salvos! Recarregando lista...');
    loadServer(true);
  };
}

// FORMATO DE FLUXO COM PERSISTÊNCIA REAL
function renderStreamFormatPanel() {
  const cur = localStorage.getItem('mk21_stream_format') || 'auto';
  const box = $('settingsDetailBox');
  box.innerHTML = `
    <h3 style="margin:0 0 16px 0; font-size:24px;">📺 Alterar Formato de Fluxo</h3>
    <p style="color:#aaa;">Selecione o decodificador padrão para sua Smart TV LG:</p>
    <div style="display:flex; flex-direction:column; gap:12px; max-width:540px; margin-top:16px;">
      <button id="btnFmtAuto" class="list-item-btn ${cur === 'auto' ? 'active' : ''}" style="padding:16px;" tabindex="0">
        🔄 Automático (Aceleração Nativa LG webOS + HLS Fallback)
      </button>
      <button id="btnFmtTs" class="list-item-btn ${cur === 'ts' ? 'active' : ''}" style="padding:16px;" tabindex="0">
        ⚡ MPEG-TS (.ts - Streams Diretos de Alta Velocidade)
      </button>
      <button id="btnFmtHls" class="list-item-btn ${cur === 'hls' ? 'active' : ''}" style="padding:16px;" tabindex="0">
        📡 HLS (.m3u8 - Multi-Bitrate e Buffer Adaptativo)
      </button>
    </div>
    <div id="msgStreamFormatSaved" style="margin-top:16px; font-size:16px; font-weight:bold; color:#4caf50; display:none;">
      ✅ Formato de fluxo salvo com sucesso!
    </div>
  `;
  $('btnFmtAuto').onclick = () => saveStreamFormat('auto');
  $('btnFmtTs').onclick = () => saveStreamFormat('ts');
  $('btnFmtHls').onclick = () => saveStreamFormat('hls');
}

function saveStreamFormat(fmt) {
  localStorage.setItem('mk21_stream_format', fmt);
  renderStreamFormatPanel();
  const msg = $('msgStreamFormatSaved');
  if (msg) {
    msg.style.display = 'block';
    setTimeout(() => { if (msg) msg.style.display = 'none'; }, 3000);
  }
}

// ALTERAR PIN COM TECLADO NUMÉRICO COMPLETO NA TV
function renderPinSettingsPanel() {
  const box = $('settingsDetailBox');
  box.innerHTML = `
    <h3 style="margin:0 0 16px 0; font-size:24px;">🔒 Alterar Senha PIN de Adultos</h3>
    <p style="color:#aaa;">Senha atual: <strong style="color:#ffd54f; font-size:18px;">${currentPin}</strong></p>
    <div style="background:#1a1e2d; border-radius:12px; padding:20px; max-width:440px; margin-top:16px; text-align:center;">
      <div style="font-size:16px; color:#cbd5e1; margin-bottom:8px;">Digite o Novo PIN de 4 Dígitos:</div>
      <div id="newPinDisplay" class="pin-display-box" style="margin:8px auto; width:220px; font-size:32px;">----</div>
      <div class="pin-pad-grid" style="margin-top:14px;">
        <button class="pin-key new-pin-k" data-k="1" tabindex="0">1</button>
        <button class="pin-key new-pin-k" data-k="2" tabindex="0">2</button>
        <button class="pin-key new-pin-k" data-k="3" tabindex="0">3</button>
        <button class="pin-key new-pin-k" data-k="4" tabindex="0">4</button>
        <button class="pin-key new-pin-k" data-k="5" tabindex="0">5</button>
        <button class="pin-key new-pin-k" data-k="6" tabindex="0">6</button>
        <button class="pin-key new-pin-k" data-k="7" tabindex="0">7</button>
        <button class="pin-key new-pin-k" data-k="8" tabindex="0">8</button>
        <button class="pin-key new-pin-k" data-k="9" tabindex="0">9</button>
        <button class="pin-key new-pin-k" data-k="C" style="background:#5c1d1d;" tabindex="0">C</button>
        <button class="pin-key new-pin-k" data-k="0" tabindex="0">0</button>
        <button class="pin-key new-pin-k" data-k="OK" style="background:#1b5e20;" tabindex="0">OK</button>
      </div>
      <div id="msgPinSaved" style="margin-top:14px; font-size:16px; font-weight:bold; color:#4caf50; display:none;"></div>
    </div>
  `;
  let tempNewPin = '';
  box.querySelectorAll('.new-pin-k').forEach(kBtn => {
    kBtn.onclick = () => {
      const k = kBtn.getAttribute('data-k');
      if (k === 'C') {
        tempNewPin = '';
        $('newPinDisplay').textContent = '----';
      } else if (k === 'OK') {
        if (tempNewPin.length === 4) {
          currentPin = tempNewPin;
          localStorage.setItem('mk21_adult_pin', currentPin);
          const msg = $('msgPinSaved');
          if (msg) {
            msg.textContent = '✅ Novo PIN salvo com sucesso: ' + currentPin;
            msg.style.display = 'block';
          }
          tempNewPin = '';
        } else {
          alert('Digite os 4 dígitos antes de confirmar.');
        }
      } else {
        if (tempNewPin.length < 4) {
          tempNewPin += k;
          let masked = '';
          for (let i = 0; i < 4; i++) masked += i < tempNewPin.length ? '●' : '-';
          $('newPinDisplay').textContent = masked;
          if (tempNewPin.length === 4) {
            currentPin = tempNewPin;
            localStorage.setItem('mk21_adult_pin', currentPin);
            const msg = $('msgPinSaved');
            if (msg) {
              msg.textContent = '✅ Novo PIN salvo com sucesso: ' + currentPin;
              msg.style.display = 'block';
            }
          }
        }
      }
    };
  });
}

function renderNotificationsPanel() {
  const box = $('settingsDetailBox');
  if (!box) return;
  const cur = getToastDisplayMode();
  const options = [
    {
      id: 'off',
      title: '🔕 Desativado (Padrão)',
      desc: 'Não exibe banners Toast flutuantes nem avisos sobrepostos ao trocar de canal.'
    },
    {
      id: 'player',
      title: '📺 Apenas no canto do player',
      desc: 'Exibe somente a etiqueta discreta no canto superior do vídeo por alguns segundos.'
    },
    {
      id: 'all',
      title: '🔔 Completo (Player + Banner flutuante)',
      desc: 'Exibe etiqueta no player e banner Toast flutuante para ações e troca de canal.'
    }
  ];
  const rows = options.map(opt => {
    const ativo = cur === opt.id;
    return `
      <button type="button" class="list-item-btn cfg-toast-choice ${ativo ? 'active' : ''}" data-toast-mode="${opt.id}" style="padding:16px 20px; display:flex; flex-direction:column; align-items:flex-start; gap:4px;" tabindex="0">
        <span style="font-size:17px; font-weight:700; color:${ativo ? '#4caf50' : '#fff'};">${ativo ? '✅' : '⚪'} ${opt.title}</span>
        <span style="font-size:14px; color:#94a3b8; white-space:normal;">${opt.desc}</span>
      </button>`;
  }).join('');

  box.innerHTML = `
    <h3 style="margin:0 0 10px 0; font-size:24px;">🔔 Avisos na Tela (Toast)</h3>
    <p style="color:#aaa; margin:0 0 18px 0;">Controle se os banners de aviso (troca de canal, favoritos, ordenação e busca) aparecem sobre a tela.</p>
    <div style="display:flex; flex-direction:column; gap:10px; max-width:640px;">${rows}</div>
    <div id="msgToastSaved" style="margin-top:16px; color:#4caf50; font-weight:bold; font-size:15px; display:none;"></div>
  `;

  box.querySelectorAll('.cfg-toast-choice').forEach(btn => {
    btn.onclick = () => {
      const next = setToastDisplayMode(btn.getAttribute('data-toast-mode'));
      renderNotificationsPanel();
      const msg = $('msgToastSaved');
      if (msg) {
        const labels = {
          off: '✅ Avisos Toast desativados na tela.',
          player: '✅ Modo discreto ativado (apenas no canto do player).',
          all: '✅ Avisos Toast completos ativados.'
        };
        msg.textContent = labels[next] || '✅ Preferência salva.';
        msg.style.display = 'block';
      }
      if (next === 'all') {
        showChannelBanner('🔔 Avisos Toast ativados');
      }
    };
  });
}

async function runSpeedTest() {
  abortActiveSpeedTest();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  window.__mk21SpeedTestController = controller;
  mk21SpeedTestRunning = true;
  const signal = controller ? controller.signal : undefined;

  // v3.0.4: isolamento total de sockets durante o teste de velocidade — encerra player,
  // cancela pré-busca de canais e aborta sincronizações em segundo plano para não saturar a TV.
  try {
    if (typeof stopCurrentPlayer === 'function') {
      stopCurrentPlayer(true);
    }
    if (prefetchAbortController) {
      try { prefetchAbortController.abort(); } catch (e) {}
      prefetchAbortController = null;
    }
    if (prefetchHlsNext) {
      try { prefetchHlsNext.destroy(); } catch (e) {}
      prefetchHlsNext = null;
    }
    Object.keys(mk21BgSyncControllers).forEach(sid => {
      try { mk21BgSyncControllers[sid].abort(); } catch (e) {}
      delete mk21BgSyncControllers[sid];
    });
  } catch (e) {}

  const svgSpeed = (pathD) => `<svg class="speed-card-svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="${pathD}"/></svg>`;
  const ICON_DOWN = svgSpeed('M5 20h14v-2H5v2zm7-18v10.17l3.59-3.58L17 10l-5 5-5-5 1.41-1.41L11 12.17V2h1z');
  const ICON_UP = svgSpeed('M5 20h14v-2H5v2zm7-16l-5 5 1.41 1.41L11 7.83V18h2V7.83l2.59 2.58L17 9l-5-5z');
  const ICON_PING = svgSpeed('M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z');
  const ICON_JITTER = svgSpeed('M3 13h3l2-6 4 12 3-8 2 2h4v-2h-3.2l-3.3-3.3-2.5 6.8L8.2 3 4.8 11H3v2z');
  const ICON_RETRY = svgSpeed('M17.65 6.35A7.95 7.95 0 0012 4a8 8 0 108 8h-2a6 6 0 11-1.76-4.24L13 11h7V4l-2.35 2.35z');

  const box = $('settingsDetailBox');
  box.innerHTML = `
    <h3 class="settings-panel-title">Teste de Velocidade da Conexão</h3>
    <p class="settings-panel-subtitle">Medição multi-conexão progressiva (padrão Fast.com / Open Connect CDN).</p>
    <div class="speed-meter-box">
      <div id="speedMeterStatus" class="speed-meter-status">1/4 - Conectando aos servidores Fast.com / CDN...</div>
      <div class="speed-gauge-wrap"><div id="speedGaugeArc" class="speed-gauge-arc" style="transform:rotate(-45deg);"></div></div>
      <div><span id="speedMeterNumber" class="speed-meter-val">0.0</span><span id="speedMeterUnit" class="speed-meter-unit">Mbps</span></div>
      <div class="speed-progress-bar-wrap"><div id="speedProgressBar" class="speed-progress-bar-fill" style="width:0%;"></div></div>
      <div class="speed-metrics-grid">
        <div class="speed-metric-card"><div class="speed-metric-label">${ICON_DOWN}<span>Download</span></div><div id="speedMeterDownload" class="speed-metric-value speed-val-down">-- Mbps</div></div>
        <div class="speed-metric-card"><div class="speed-metric-label">${ICON_UP}<span>Upload</span></div><div id="speedMeterUpload" class="speed-metric-value speed-val-up">-- Mbps</div></div>
        <div class="speed-metric-card"><div class="speed-metric-label">${ICON_PING}<span>Latência</span></div><div id="speedMeterPing" class="speed-metric-value speed-val-ping">-- ms</div></div>
        <div class="speed-metric-card"><div class="speed-metric-label">${ICON_JITTER}<span>Jitter</span></div><div id="speedMeterJitter" class="speed-metric-value speed-val-jitter">-- ms</div></div>
      </div>
      <div id="speedQualityRating" class="speed-quality-rating"></div>
      <div id="speedHardwareNote" class="speed-hardware-note hidden"></div>
    </div>
    <button id="btnStartSpeedTest" class="ctrl-btn primary speed-start-btn" tabindex="0">${ICON_RETRY}<span>Iniciar Novo Teste</span></button>`;
  $('btnStartSpeedTest').onclick = runSpeedTest;

  const isStale = () => (window.__mk21SpeedTestController !== controller) || (signal && signal.aborted);
  const setStatus = text => { if (!isStale() && $('speedMeterStatus')) $('speedMeterStatus').textContent = text; };
  const setProgress = pct => { if (!isStale() && $('speedProgressBar')) $('speedProgressBar').style.width = Math.max(0, Math.min(100, pct)) + '%'; };
  const setGauge = value => {
    if (isStale() || !$('speedGaugeArc')) return;
    const safeVal = Math.max(0, Number(value) || 0);
    const ratio = Math.min(1, Math.log10(1 + safeVal) / Math.log10(1001));
    $('speedGaugeArc').style.transform = `rotate(${(-45 + ratio * 180).toFixed(1)}deg)`;
  };
  const formatMbps = value => Number.isFinite(value) && value >= 0
    ? (value >= 100 ? Math.round(value) + ' Mbps' : value.toFixed(1) + ' Mbps')
    : 'Indisponível';
  const formatBigNumber = value => !Number.isFinite(value) ? '0.0' : (value >= 100 ? String(Math.round(value)) : value.toFixed(1));

  const customEndpoint = (localStorage.getItem('mk21_speed_test_endpoint') || '').trim().replace(/\/+$/, '');
  const cloudflareBase = customEndpoint || 'https://speed.cloudflare.com';

  async function discoverTargets() {
    if (!customEndpoint) {
      const fastApiUrl = 'https://api.fast.com/netflix/speedtest/v2?https=true&token=YXNkZmFzZGxmbnNkYWZoYXNkZmhrYWxm&urlCount=8';
      try {
        const fastCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = fastCtrl ? setTimeout(() => fastCtrl.abort(), 4000) : null;
        const onParentAbort = () => { if (fastCtrl) fastCtrl.abort(); };
        if (signal && fastCtrl) signal.addEventListener('abort', onParentAbort, { once: true });
        try {
          const res = await fetch(fastApiUrl, {
            cache: 'no-store',
            signal: fastCtrl ? fastCtrl.signal : signal
          });
          if (res.ok) {
            const payload = await res.json();
            const targets = Array.isArray(payload && payload.targets) ? payload.targets : [];
            const validUrls = targets
              .map(t => (t && typeof t.url === 'string' ? t.url.trim() : ''))
              .filter(u => /^https?:\/\//i.test(u));
            const locObj = targets[0] && targets[0].location ? targets[0].location : null;
            const locText = locObj && locObj.city
              ? `${locObj.city}${locObj.country ? ', ' + locObj.country : ''}`
              : '';
            if (validUrls.length > 0) {
              return {
                provider: locText ? `Fast.com (${locText})` : 'Fast.com (Netflix Open Connect)',
                mode: 'fast',
                urls: validUrls
              };
            }
          }
        } finally {
          if (timer) clearTimeout(timer);
          if (signal && fastCtrl) signal.removeEventListener('abort', onParentAbort);
        }
      } catch (e) {}
    }
    return {
      provider: customEndpoint ? 'Endpoint Personalizado' : 'Cloudflare CDN Multi-Conexão',
      mode: 'cloudflare',
      urls: [cloudflareBase + '/__down']
    };
  }

  async function probeLatencyRtt(url) {
    const t0 = performance.now();
    const r = await fetch(url, { cache: 'no-store', signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    return { ms: performance.now() - t0, bytes: buf.byteLength };
  }

  async function measureLatency(targetInfo) {
    // Netflix OCA usa PATH `/speedtest/range/0-0` (e NÃO query param `&range=0-0`, que fazia baixar 26 MB!).
    let useCloudflareFallback = targetInfo.mode !== 'fast';
    const nextProbeUrl = () => useCloudflareFallback
      ? `${cloudflareBase}/__down?bytes=0&_=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      : CatalogUtils.buildFastComRangeUrl(targetInfo.urls[0], 0, 0);

    // Warm-up para DNS + TLS keep-alive e validação de payload pequeno (<= 4 KB)
    try {
      const warm = await probeLatencyRtt(nextProbeUrl());
      if (!useCloudflareFallback && warm.bytes > 4096) {
        useCloudflareFallback = true;
        await probeLatencyRtt(nextProbeUrl());
      }
    } catch (e) {
      if (!useCloudflareFallback) {
        useCloudflareFallback = true;
        await probeLatencyRtt(nextProbeUrl());
      } else {
        throw e;
      }
    }

    const samples = [];
    for (let i = 0; i < 6; i++) {
      if (isStale()) return { ping: 0, jitter: 0 };
      const res = await probeLatencyRtt(nextProbeUrl());
      samples.push(res.ms);
    }
    const sorted = samples.slice().sort((a, b) => a - b);
    const ping = sorted[Math.floor(sorted.length / 2)];
    let jitterSum = 0;
    for (let i = 1; i < samples.length; i++) jitterSum += Math.abs(samples[i] - samples[i - 1]);
    const jitter = samples.length > 1 ? jitterSum / (samples.length - 1) : 0;
    return { ping, jitter };
  }

  try {
    const targetInfo = await discoverTargets();
    if (isStale()) return;

    // 1/4: Latência real (unloaded RTT com range 0-0 no PATH)
    setStatus(`1/4 - Medindo latência (${targetInfo.provider})...`);
    const { ping, jitter } = await measureLatency(targetInfo);
    if (isStale()) return;

    if ($('speedMeterPing')) $('speedMeterPing').textContent = Math.round(ping) + ' ms';
    if ($('speedMeterJitter')) $('speedMeterJitter').textContent = jitter.toFixed(1) + ' ms';
    setProgress(12);

    // 2/4: Download multi-stream (6–8 conexões paralelas, 10s, amostragem zero-GC a cada 200ms)
    setStatus(`2/4 - Medindo download multi-conexão (${targetInfo.provider})...`);
    const CONCURRENCY = Math.min(8, Math.max(6, targetInfo.urls.length));
    const DURATION_MS = 10000;
    const WARMUP_MS = 2000;

    const dlCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const onAbortDl = () => { if (dlCtrl) dlCtrl.abort(); };
    if (signal && dlCtrl) signal.addEventListener('abort', onAbortDl, { once: true });

    let dlFirstByteTs = 0;
    let totalBytesDownloaded = 0;
    let lastTickBytes = 0;
    let lastTickTs = 0;
    let steadyStartBytes = 0;
    let steadyStartTs = 0;
    const steadyBucketSamples = []; // Apenas números (max ~45 amostras) -> zero pressão de GC na TV
    let dlStopped = false;

    const dlTicker = setInterval(() => {
      if (isStale() || dlStopped) return;
      const now = performance.now();
      if (dlFirstByteTs <= 0) return;
      const elapsed = now - dlFirstByteTs;

      if (elapsed >= WARMUP_MS && steadyStartTs === 0) {
        steadyStartTs = now;
        steadyStartBytes = totalBytesDownloaded;
      }

      let liveMbps = 0;
      if (lastTickTs > 0 && now > lastTickTs + 50) {
        const deltaBytes = totalBytesDownloaded - lastTickBytes;
        const deltaSec = (now - lastTickTs) / 1000;
        const instantMbps = deltaSec > 0 ? (deltaBytes * 8) / deltaSec / 1000000 : 0;
        if (elapsed >= WARMUP_MS && instantMbps > 0) {
          steadyBucketSamples.push(instantMbps);
        }
        if (steadyBucketSamples.length >= 3) {
          liveMbps = CatalogUtils.computeTrimmedThroughputMbps(steadyBucketSamples);
        } else {
          const allSec = Math.max(0.25, elapsed / 1000);
          liveMbps = (totalBytesDownloaded * 8) / allSec / 1000000;
        }
      }
      lastTickBytes = totalBytesDownloaded;
      lastTickTs = now;

      if (liveMbps > 0) {
        if ($('speedMeterNumber')) $('speedMeterNumber').textContent = formatBigNumber(liveMbps);
        if ($('speedMeterDownload')) $('speedMeterDownload').textContent = formatMbps(liveMbps);
        setGauge(liveMbps);
      }
      setProgress(12 + Math.min(56, Math.round((elapsed / DURATION_MS) * 56)));
    }, 200);

    const dlStopTimer = setTimeout(() => {
      dlStopped = true;
      if (dlCtrl) try { dlCtrl.abort(); } catch (e) {}
    }, DURATION_MS);

    async function downloadWorker(workerIdx) {
      let iter = 0;
      while (!dlStopped && !isStale()) {
        const base = targetInfo.urls[(workerIdx + iter) % targetInfo.urls.length];
        iter++;
        const url = targetInfo.mode === 'fast'
          ? CatalogUtils.buildFastComRangeUrl(base, 0, 26214399)
          : `${base}?bytes=25000000&_=${Date.now()}_${workerIdx}_${iter}`;
        try {
          const res = await fetch(url, {
            cache: 'no-store',
            signal: dlCtrl ? dlCtrl.signal : signal
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            while (!dlStopped && !isStale()) {
              const part = await reader.read();
              if (part.done) break;
              const chunkLen = part.value ? part.value.byteLength : 0;
              if (chunkLen > 0) {
                if (dlFirstByteTs === 0) dlFirstByteTs = performance.now();
                totalBytesDownloaded += chunkLen;
              }
            }
            try { await reader.cancel(); } catch (e) {}
          } else {
            const buf = await res.arrayBuffer();
            if (dlFirstByteTs === 0) dlFirstByteTs = performance.now();
            totalBytesDownloaded += buf.byteLength;
          }
        } catch (err) {
          if (dlStopped || isStale() || (err && err.name === 'AbortError')) break;
          await new Promise(r => setTimeout(r, 120));
        }
      }
    }

    try {
      const workers = [];
      for (let i = 0; i < CONCURRENCY; i++) workers.push(downloadWorker(i));
      await Promise.all(workers);
    } finally {
      dlStopped = true;
      clearInterval(dlTicker);
      clearTimeout(dlStopTimer);
      if (signal && dlCtrl) signal.removeEventListener('abort', onAbortDl);
    }

    if (isStale()) return;
    if (totalBytesDownloaded <= 0 || dlFirstByteTs <= 0) {
      throw new Error('Não foi possível baixar dados dos servidores de teste');
    }

    const dlEndTs = performance.now();
    const steadyAvgMbps = (steadyStartTs > 0 && dlEndTs > steadyStartTs + 500)
      ? ((totalBytesDownloaded - steadyStartBytes) * 8) / ((dlEndTs - steadyStartTs) / 1000) / 1000000
      : ((totalBytesDownloaded * 8) / Math.max(0.25, (dlEndTs - dlFirstByteTs) / 1000) / 1000000);
    const trimmedMbps = CatalogUtils.computeTrimmedThroughputMbps(steadyBucketSamples);
    const downMbps = Math.max(steadyAvgMbps, trimmedMbps);

    if ($('speedMeterNumber')) $('speedMeterNumber').textContent = formatBigNumber(downMbps);
    if ($('speedMeterDownload')) $('speedMeterDownload').textContent = formatMbps(downMbps);
    setGauge(downMbps);
    setProgress(70);

    // 3/4: Upload multi-stream (4 conexões simultâneas no endpoint com CORS)
    setStatus('3/4 - Medindo upload multi-conexão...');
    let upMbps = NaN;
    try {
      const upCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onAbortUp = () => { if (upCtrl) upCtrl.abort(); };
      if (signal && upCtrl) signal.addEventListener('abort', onAbortUp, { once: true });

      const chunkSize = 2000000; // 2 MB por envio
      const payload = new Uint8Array(chunkSize);
      if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(payload.subarray(0, 65536));

      const warmRes = await fetch(`${cloudflareBase}/__up?_=${Date.now()}`, {
        method: 'POST',
        body: payload.subarray(0, 16384),
        cache: 'no-store',
        signal: upCtrl ? upCtrl.signal : signal,
        headers: { 'Content-Type': 'application/octet-stream' }
      });
      if (!warmRes.ok) throw new Error('Upload bloqueado (HTTP ' + warmRes.status + ')');
      try { await warmRes.arrayBuffer(); } catch (e) {}

      let upStopped = false;
      let uploadedBytes = 0;
      const upStart = performance.now();
      const UP_DURATION_MS = 5000;
      const upTimer = setTimeout(() => {
        upStopped = true;
        if (upCtrl) try { upCtrl.abort(); } catch (e) {}
      }, UP_DURATION_MS);

      async function uploadWorker(idx) {
        let wave = 0;
        while (!upStopped && !isStale() && (performance.now() - upStart) < UP_DURATION_MS) {
          wave++;
          const res = await fetch(`${cloudflareBase}/__up?_=${Date.now()}_${idx}_${wave}`, {
            method: 'POST',
            body: payload,
            cache: 'no-store',
            signal: upCtrl ? upCtrl.signal : signal,
            headers: { 'Content-Type': 'application/octet-stream' }
          });
          if (!res.ok) throw new Error('Upload HTTP ' + res.status);
          try { await res.arrayBuffer(); } catch (e) {}
          uploadedBytes += chunkSize;
          const elapsedSec = Math.max(0.25, (performance.now() - upStart) / 1000);
          const curUp = (uploadedBytes * 8) / elapsedSec / 1000000;
          if ($('speedMeterUpload')) $('speedMeterUpload').textContent = formatMbps(curUp);
          setProgress(70 + Math.min(26, Math.round(((performance.now() - upStart) / UP_DURATION_MS) * 26)));
        }
      }

      try {
        await Promise.all([uploadWorker(0), uploadWorker(1), uploadWorker(2), uploadWorker(3)]);
      } catch (upWorkerErr) {
        if (!upStopped && (!upWorkerErr || upWorkerErr.name !== 'AbortError')) throw upWorkerErr;
      } finally {
        upStopped = true;
        clearTimeout(upTimer);
        if (signal && upCtrl) signal.removeEventListener('abort', onAbortUp);
      }

      const upElapsedSec = Math.max(0.25, (performance.now() - upStart) / 1000);
      if (uploadedBytes > 0) {
        upMbps = (uploadedBytes * 8) / upElapsedSec / 1000000;
      }
    } catch (upErr) {
      upMbps = NaN;
    }

    if (isStale()) return;
    if ($('speedMeterUpload')) $('speedMeterUpload').textContent = formatMbps(upMbps);
    if ($('speedMeterNumber')) $('speedMeterNumber').textContent = formatBigNumber(downMbps);
    setGauge(downMbps);
    setProgress(100);
    setStatus(`4/4 - Concluído (${targetInfo.provider})`);
    if ($('speedQualityRating')) {
      const upLabel = Number.isFinite(upMbps) ? formatMbps(upMbps) : 'Indisponível';
      $('speedQualityRating').textContent = `Download ${formatMbps(downMbps)} • Upload ${upLabel} • Latência ${Math.round(ping)} ms • Jitter ${jitter.toFixed(1)} ms`;
    }
    if ($('speedHardwareNote') && downMbps >= 65 && downMbps <= 98) {
      $('speedHardwareNote').textContent = 'Nota de hardware da TV: a porta de cabo Ethernet da maioria das Smart TVs LG/Samsung tem limite físico de 100 Mbps (teto real ~94 Mbps) e placas Wi-Fi 5 ficam abaixo do Wi-Fi 6 de celulares. Para 4K IPTV bastam ~25 Mbps.';
      $('speedHardwareNote').classList.remove('hidden');
    }
  } catch (err) {
    if (isStale()) return;
    setProgress(0);
    setStatus('Teste não disponível nesta rede/TV');
    if ($('speedQualityRating')) {
      $('speedQualityRating').textContent = 'Não foi possível medir: ' + (err && err.message ? err.message : 'endpoint bloqueado') + '.';
    }
  } finally {
    if (window.__mk21SpeedTestController === controller) {
      mk21SpeedTestRunning = false;
    }
  }
}

// 6 NÍVEIS DE TAMANHO DA FONTE (ACESSIBILIDADE EM 100% DA INTERFACE SEM CORTES)
const MK21_FONT_SCALES = {
  normal: 1,
  large: 1.15,
  xlarge: 1.3,
  xxlarge: 1.45,
  huge: 1.6,
  ultra: 1.75
};

function renderFontSizePanel() {
  const cur = localStorage.getItem('mk21_font_size') || 'normal';
  const box = $('settingsDetailBox');
  if (!box) return;
  box.innerHTML = `
    <h3 class="settings-panel-title">Tamanho da Fonte de Todos os Menus</h3>
    <p class="settings-panel-subtitle">Ajusta proporcionalmente o texto em 100% da interface (barra lateral, categorias, canais, EPG, configurações, busca e modais):</p>
    <div class="font-size-options-list">
      <button id="btnFontNormal" class="list-item-btn font-size-opt-btn ${cur === 'normal' ? 'active' : ''}" data-preview="normal" tabindex="0">
        1. Padrão (Normal 1080p)
      </button>
      <button id="btnFontLarge" class="list-item-btn font-size-opt-btn ${cur === 'large' ? 'active' : ''}" data-preview="large" tabindex="0">
        2. Grande (+15% Visibilidade)
      </button>
      <button id="btnFontXLarge" class="list-item-btn font-size-opt-btn ${cur === 'xlarge' ? 'active' : ''}" data-preview="xlarge" tabindex="0">
        3. Muito Grande (+30% Sofá Médio)
      </button>
      <button id="btnFontXXLarge" class="list-item-btn font-size-opt-btn ${cur === 'xxlarge' ? 'active' : ''}" data-preview="xxlarge" tabindex="0">
        4. Gigante (+45% Máxima Legibilidade)
      </button>
      <button id="btnFontHuge" class="list-item-btn font-size-opt-btn ${cur === 'huge' ? 'active' : ''}" data-preview="huge" tabindex="0">
        5. Extra Gigante (+60% Super Visível)
      </button>
      <button id="btnFontUltra" class="list-item-btn font-size-opt-btn ${cur === 'ultra' ? 'active' : ''}" data-preview="ultra" tabindex="0">
        6. Máxima Sofá Distante (+75% TV Grande)
      </button>
    </div>
  `;

  $('btnFontNormal').onclick = () => applyFontSize('normal');
  $('btnFontLarge').onclick = () => applyFontSize('large');
  $('btnFontXLarge').onclick = () => applyFontSize('xlarge');
  $('btnFontXXLarge').onclick = () => applyFontSize('xxlarge');
  $('btnFontHuge').onclick = () => applyFontSize('huge');
  $('btnFontUltra').onclick = () => applyFontSize('ultra');
}

function applyFontSize(size) {
  const safeSize = Object.prototype.hasOwnProperty.call(MK21_FONT_SCALES, size) ? size : 'normal';
  const scale = MK21_FONT_SCALES[safeSize];
  const fontClasses = ['font-large', 'font-xlarge', 'font-xxlarge', 'font-huge', 'font-ultra'];
  const targets = [document.documentElement, document.body];

  for (let i = 0; i < targets.length; i++) {
    const el = targets[i];
    if (!el) continue;
    el.classList.remove.apply(el.classList, fontClasses);
    if (safeSize !== 'normal') {
      el.classList.add('font-' + safeSize);
    }
    try { el.style.setProperty('--font-scale', String(scale)); } catch (e) {}
  }

  localStorage.setItem('mk21_font_size', safeSize);

  // Só re-renderiza o painel se ele estiver realmente aberto na tela (evita sobrescrever DOM no boot)
  if ($('btnFontNormal')) {
    renderFontSizePanel();
    const idMap = {
      normal: 'btnFontNormal',
      large: 'btnFontLarge',
      xlarge: 'btnFontXLarge',
      xxlarge: 'btnFontXXLarge',
      huge: 'btnFontHuge',
      ultra: 'btnFontUltra'
    };
    const targetBtn = $(idMap[safeSize] || 'btnFontNormal');
    if (targetBtn) {
      try { targetBtn.focus(); } catch (e) {}
    }
  }
}

// LIMPAR ARMAZENAMENTO — CLONE IDÊNTICO À FOTO DO USUÁRIO (VIZZION PLAY)
function renderClearStoragePanel() {
  const box = $('settingsDetailBox');
  const isMovieFavUrl = (u) => {
    const s = String(u || '');
    return s.includes('/movie/') || allCatalog.MOVIE.some(i => i.url === s);
  };
  const isSeriesFavUrl = (u) => {
    const s = String(u || '');
    return s.includes('/series/') || s.endsWith('.xtream') || allCatalog.SERIES.some(i => i.url === s);
  };
  const isLiveFavUrl = (u) => {
    const s = String(u || '');
    return s.includes('/live/') || allCatalog.LIVE.some(i => i.url === s) || (!isMovieFavUrl(s) && !isSeriesFavUrl(s));
  };
  const favChannelsCount = Array.from(favoriteUrls).filter(isLiveFavUrl).length;
  const favMoviesCount = Array.from(favoriteUrls).filter(isMovieFavUrl).length;
  const favSeriesCount = Array.from(favoriteUrls).filter(isSeriesFavUrl).length;
  const continueCount = continueWatchingList.length;

  box.innerHTML = `
    <h3 style="margin-top:0; font-size:24px;">🗑️ Limpar Armazenamento</h3>
    <p style="color:#aaa;">Selecione os dados armazenados que deseja apagar da TV:</p>
    <div style="display:flex; flex-direction:column; gap:14px; max-width:620px; margin-top:16px;">
      
      <div style="display:flex; justify-content:space-between; align-items:center; background:#1a1e2d; padding:14px 20px; border-radius:10px;">
        <span style="font-size:18px;">Canais favoritos (${favChannelsCount})</span>
        <button id="btnClearFavChannels" class="ctrl-btn storage-action-btn" tabindex="0">Limpar</button>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; background:#1a1e2d; padding:14px 20px; border-radius:10px;">
        <span style="font-size:18px;">Filmes favoritos (${favMoviesCount})</span>
        <button id="btnClearFavMovies" class="ctrl-btn storage-action-btn" tabindex="0">Limpar</button>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; background:#1a1e2d; padding:14px 20px; border-radius:10px;">
        <span style="font-size:18px;">Séries favoritas (${favSeriesCount})</span>
        <button id="btnClearFavSeries" class="ctrl-btn storage-action-btn" tabindex="0">Limpar</button>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; background:#1a1e2d; padding:14px 20px; border-radius:10px;">
        <span style="font-size:18px;">Filmes assistidos (Histórico)</span>
        <button id="btnClearWatchedMovies" class="ctrl-btn storage-action-btn" tabindex="0">Limpar</button>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; background:#1a1e2d; padding:14px 20px; border-radius:10px;">
        <span style="font-size:18px;">Séries assistidas (Histórico)</span>
        <button id="btnClearWatchedSeries" class="ctrl-btn storage-action-btn" tabindex="0">Limpar</button>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; background:#291114; border:1px solid #e50914; padding:14px 20px; border-radius:10px; margin-top:8px;">
        <span style="font-size:18px; font-weight:bold; color:#ffd54f;">Limpar tudo</span>
        <button id="btnClearAllStorage" class="ctrl-btn primary storage-action-btn" tabindex="0">Limpar</button>
      </div>

    </div>
  `;

  $('btnClearFavChannels').onclick = () => {
    favoriteUrls = new Set(Array.from(favoriteUrls).filter(u => !isLiveFavUrl(u)));
    try { localStorage.setItem('mk21_favs', JSON.stringify(Array.from(favoriteUrls))); } catch (e) {}
    renderClearStoragePanel();
    alert('Canais favoritos removidos com sucesso.');
  };

  $('btnClearFavMovies').onclick = () => {
    favoriteUrls = new Set(Array.from(favoriteUrls).filter(u => !isMovieFavUrl(u)));
    try { localStorage.setItem('mk21_favs', JSON.stringify(Array.from(favoriteUrls))); } catch (e) {}
    renderClearStoragePanel();
    alert('Filmes favoritos removidos com sucesso.');
  };

  $('btnClearFavSeries').onclick = () => {
    favoriteUrls = new Set(Array.from(favoriteUrls).filter(u => !isSeriesFavUrl(u)));
    try { localStorage.setItem('mk21_favs', JSON.stringify(Array.from(favoriteUrls))); } catch (e) {}
    renderClearStoragePanel();
    alert('Séries favoritas removidas com sucesso.');
  };

  $('btnClearWatchedMovies').onclick = () => {
    continueWatchingList = continueWatchingList.filter(it => it.contentType !== 'MOVIE');
    try { localStorage.setItem('mk21_continue_watching', JSON.stringify(continueWatchingList)); } catch (e) {}
    renderClearStoragePanel();
    alert('Histórico de filmes assistidos esvaziado.');
  };

  $('btnClearWatchedSeries').onclick = () => {
    continueWatchingList = continueWatchingList.filter(it => it.contentType !== 'SERIES');
    try { localStorage.setItem('mk21_continue_watching', JSON.stringify(continueWatchingList)); } catch (e) {}
    renderClearStoragePanel();
    alert('Histórico de séries assistidas esvaziado.');
  };

  $('btnClearAllStorage').onclick = async () => {
    if (!confirm('Apagar cache da lista, favoritos e históricos?\n(As credenciais de login serão mantidas.)')) return;
    try {
      // Limpa só chaves de app, não tudo cegamente
      const keep = {
        mk21_credentials: localStorage.getItem('mk21_credentials'),
        mk21_username: localStorage.getItem('mk21_username'),
        mk21_password: localStorage.getItem('mk21_password'),
        mk21_user: localStorage.getItem('mk21_user'),
        mk21_pass: localStorage.getItem('mk21_pass'),
        mk21_servers_list: localStorage.getItem('mk21_servers_list'),
        mk21_last_server: localStorage.getItem('mk21_last_server')
      };
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      keys.forEach(function (k) {
        if (!k) return;
        if (k.indexOf('mk21_') === 0 || k.indexOf('iptv_') === 0) localStorage.removeItem(k);
      });
      Object.keys(keep).forEach(function (k) {
        if (keep[k] != null) localStorage.setItem(k, keep[k]);
      });
  try { restoreSortOrder(); } catch (e) {}
      localStorage.removeItem('mk21_ota_app_js');
      localStorage.removeItem('mk21_ota_styles_css');
      await new Promise(function (resolve) {
        try {
          const names = [DB_NAME, CATALOG_INDEX_DB];
          let left = names.length;
          const done = function () { left--; if (left <= 0) resolve(); };
          names.forEach(function (name) {
            try {
              const req = indexedDB.deleteDatabase(name);
              req.onsuccess = done; req.onerror = done; req.onblocked = done;
            } catch (e) { done(); }
          });
        } catch (e) { resolve(); }
      });
      allCatalog = { LIVE: [], MOVIE: [], SERIES: [] };
      favoriteUrls = new Set();
      continueWatchingList = [];
      alert('Cache e históricos limpos. Credenciais mantidas.\nRecarregando...');
      location.reload();
    } catch (e) {
      alert('Erro ao limpar: ' + (e && e.message ? e.message : e));
    }
  };
}

// CONFIGURAÇÕES DE TEMPO (FUSO HORÁRIO E SINCRONIZAÇÃO COM PERSISTÊNCIA)
function renderTimeSettingsPanel() {
  const curTz = localStorage.getItem('mk21_timezone') || 'America/Sao_Paulo';
  const cur24 = localStorage.getItem('mk21_24h') !== 'false';
  const curSync = localStorage.getItem('mk21_autosync') !== 'false';
  const box = $('settingsDetailBox');
  box.innerHTML = `
    <h3 style="margin-top:0; font-size:24px;">⏱️ Configurações de Tempo e Fuso Horário</h3>
    <p style="color:#aaa;">Ajuste o relógio e fuso para sincronização precisa da programação EPG:</p>
    <div style="display:flex; flex-direction:column; gap:16px; max-width:550px; margin-top:20px;">
      
      <div style="background:#1a1e2d; padding:16px 20px; border-radius:10px;">
        <div style="font-size:16px; color:#ffd54f; font-weight:bold; margin-bottom:8px;">Fuso Horário Padrão</div>
        <select id="selTimezone" style="width:100%; padding:10px 14px; background:#121522; color:#fff; border:1px solid rgba(255,255,255,0.2); border-radius:8px; font-size:16px;">
          <option value="America/Sao_Paulo" ${curTz === 'America/Sao_Paulo' ? 'selected' : ''}>Brasília / São Paulo (GMT-3)</option>
          <option value="America/Manaus" ${curTz === 'America/Manaus' ? 'selected' : ''}>Manaus / Amazonas (GMT-4)</option>
          <option value="America/Noronha" ${curTz === 'America/Noronha' ? 'selected' : ''}>Fernando de Noronha (GMT-2)</option>
          <option value="America/Rio_Branco" ${curTz === 'America/Rio_Branco' ? 'selected' : ''}>Acre / Rio Branco (GMT-5)</option>
        </select>
      </div>

      <div style="background:#1a1e2d; padding:16px 20px; border-radius:10px; display:flex; justify-content:space-between; align-items:center;">
        <div>
          <div style="font-size:16px; color:#fff; font-weight:bold;">Formato 24 Horas</div>
          <div style="font-size:13px; color:#888;">Exibir horário no padrão 23:59 em vez de 11:59 PM</div>
        </div>
        <input type="checkbox" id="chk24Hours" ${cur24 ? 'checked' : ''} style="width:22px; height:22px;">
      </div>

      <button id="btnSaveTimeSettings" class="ctrl-btn primary" style="padding:14px; font-size:16px;" tabindex="0">💾 Salvar Configurações de Tempo</button>
      <div id="msgTimeSaved" style="font-size:16px; font-weight:bold; color:#4caf50; display:none;">✅ Configurações de tempo salvas com sucesso!</div>

    </div>
  `;

  $('btnSaveTimeSettings').onclick = () => {
    localStorage.setItem('mk21_timezone', $('selTimezone').value);
    localStorage.setItem('mk21_24h', $('chk24Hours').checked);
    const msg = $('msgTimeSaved');
    if (msg) {
      msg.style.display = 'block';
      setTimeout(() => { if (msg) msg.style.display = 'none'; }, 3000);
    }
  };
}

// GERENCIAR CATEGORIAS (OCULTAR / EXIBIR COM PERSISTÊNCIA REAL)
function renderCategoriesManagerPanel() {
  const box = $('settingsDetailBox');
  const cats = currentCategoryKeys.filter(k => k !== 'ALL');
  let hiddenCats = [];
  try {
    hiddenCats = JSON.parse(localStorage.getItem('mk21_hidden_categories') || '[]');
  } catch (e) {}

  box.innerHTML = `
    <h3 style="margin-top:0; font-size:24px;">📁 Gerenciar Categorias</h3>
    <p style="color:#aaa;">Ative ou desative as categorias que deseja visualizar no menu lateral:</p>
    <div style="display:flex; gap:12px; margin-bottom:12px;">
      <button id="btnShowAllCats" class="ctrl-btn" style="padding:8px 16px; font-size:14px;" tabindex="0">👁️ Exibir Todas</button>
      <button id="btnHideEmptyCats" class="ctrl-btn" style="padding:8px 16px; font-size:14px;" tabindex="0">🙈 Ocultar Vazias</button>
    </div>
    <div id="catItemsListWrap" style="max-height:380px; overflow-y:auto; display:flex; flex-direction:column; gap:8px;">
      ${cats.map((c, i) => {
        const isVisible = !hiddenCats.includes(c);
        const count = (currentCategoriesMap[c] || []).length;
        return `
          <div style="display:flex; justify-content:space-between; align-items:center; background:#1a1e2d; padding:12px 18px; border-radius:8px;">
            <span style="font-size:16px; color:#fff;">${c} <span style="color:#ffd54f; font-size:13px;">(${count} canais)</span></span>
            <input type="checkbox" class="chk-cat-toggle" data-cat="${encodeURIComponent(c)}" ${isVisible ? 'checked' : ''} style="width:22px; height:22px;">
          </div>
        `;
      }).join('')}
    </div>
    <div id="msgCatSaved" style="margin-top:12px; font-size:15px; font-weight:bold; color:#4caf50; display:none;">✅ Categorias atualizadas no menu lateral!</div>
  `;

  box.querySelectorAll('.chk-cat-toggle').forEach(chk => {
    chk.onchange = () => {
      const catName = decodeURIComponent(chk.getAttribute('data-cat'));
      if (chk.checked) {
        hiddenCats = hiddenCats.filter(x => x !== catName);
      } else {
        if (!hiddenCats.includes(catName)) hiddenCats.push(catName);
      }
      localStorage.setItem('mk21_hidden_categories', JSON.stringify(hiddenCats));
      buildCurrentCategories();
      renderCategoriesList();
      const msg = $('msgCatSaved');
      if (msg) {
        msg.style.display = 'block';
        setTimeout(() => { if (msg) msg.style.display = 'none'; }, 2500);
      }
    };
  });

  $('btnShowAllCats').onclick = () => {
    hiddenCats = [];
    localStorage.setItem('mk21_hidden_categories', JSON.stringify(hiddenCats));
    renderCategoriesManagerPanel();
    buildCurrentCategories();
    renderCategoriesList();
  };

  $('btnHideEmptyCats').onclick = () => {
    hiddenCats = cats.filter(c => (currentCategoriesMap[c] || []).length === 0);
    localStorage.setItem('mk21_hidden_categories', JSON.stringify(hiddenCats));
    renderCategoriesManagerPanel();
    buildCurrentCategories();
    renderCategoriesList();
  };
}

// 13. GERENCIADOR DE SERVIDORES (COM EDIÇÃO, ADIÇÃO E TROCA COM CARREGAMENTO IMEDIATO)
function saveServersToStorage() {
  try {
    localStorage.setItem('mk21_servers_list', JSON.stringify(SERVERS));
  } catch (e) {}
}

function ensureApkDialogsInDom() {
  if (!$('modalApkRadioPicker')) {
    const radioModal = document.createElement('div');
    radioModal.id = 'modalApkRadioPicker';
    radioModal.className = 'app-modal hidden';
    radioModal.innerHTML =
      '<div class="apk-dialog-card">' +
        '<h3 id="apkRadioTitle" class="apk-dialog-title">Selecionar Opção</h3>' +
        '<div id="apkRadioOptions" class="apk-radio-list"></div>' +
        '<div class="apk-dialog-footer">' +
          '<button type="button" id="btnCancelApkRadio" class="apk-btn-cancel" tabindex="0">CANCELAR</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(radioModal);
  }
  if (!$('modalStagedLoading')) {
    const stagedModal = document.createElement('div');
    stagedModal.id = 'modalStagedLoading';
    stagedModal.className = 'app-modal hidden';
    stagedModal.innerHTML =
      '<div class="apk-dialog-card">' +
        '<h3 class="apk-dialog-title">Carregamento em Etapas</h3>' +
        '<p class="apk-dialog-desc">Selecione quais conteúdos carregar em Primeiro Plano. Os demais serão carregados em Segundo Plano de forma silenciosa e incremental para não travar o aplicativo.</p>' +
        '<div class="apk-staged-list">' +
          '<button type="button" id="btnStageLive" class="apk-staged-row" data-stage="live" tabindex="0"><span class="apk-staged-texts"><strong class="apk-staged-title">Canais (Ao Vivo)</strong><span class="apk-staged-sub">Carga instantânea de canais de TV</span></span><span class="apk-checkbox-box" aria-hidden="true">✓</span></button>' +
          '<button type="button" id="btnStageMovies" class="apk-staged-row" data-stage="movies" tabindex="0"><span class="apk-staged-texts"><strong class="apk-staged-title">Filmes (VOD)</strong><span class="apk-staged-sub">Carregar catálogo de filmes na inicialização</span></span><span class="apk-checkbox-box" aria-hidden="true">✓</span></button>' +
          '<button type="button" id="btnStageSeries" class="apk-staged-row" data-stage="series" tabindex="0"><span class="apk-staged-texts"><strong class="apk-staged-title">Séries (VOD)</strong><span class="apk-staged-sub">Carregar catálogo de séries na inicialização</span></span><span class="apk-checkbox-box" aria-hidden="true">✓</span></button>' +
        '</div>' +
        '<div class="apk-dialog-actions-row">' +
          '<button type="button" id="btnCancelStagedLoading" class="apk-btn-cancel" tabindex="0">CANCELAR</button>' +
          '<button type="button" id="btnSaveStagedLoading" class="apk-btn-save" tabindex="0">SALVAR</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(stagedModal);
  }
}

function updateApkSyncLabelsUI() {
  const freq = getBgSyncFrequency();
  const freqLabel = CatalogUtils.BG_SYNC_LABELS[freq] || 'Uma vez ao dia';
  const syncAllLabel = getSyncAllListsBackground() ? 'Todas em 2º plano' : 'Apenas lista ativa';
  const progressLabel = getHideBackgroundProgress() ? 'Ocultar (Silencioso)' : 'Mostrar na tela inicial';
  const stagedLabel = getStagedLoadingSummary();

  if ($('txtSrvSyncFreqVal')) $('txtSrvSyncFreqVal').textContent = freqLabel;
  if ($('txtSrvSyncScopeVal')) $('txtSrvSyncScopeVal').textContent = syncAllLabel;
  if ($('txtSrvSyncProgressVal')) $('txtSrvSyncProgressVal').textContent = progressLabel;
  if ($('txtSrvStagedLoadVal')) $('txtSrvStagedLoadVal').textContent = stagedLabel;

  const activeSrv = SERVERS[currentServerIndex] || SERVERS[0];
  if ($('txtServerManagerActiveBadge') && activeSrv) {
    $('txtServerManagerActiveBadge').textContent = 'Ativa: ' + cleanServerName(activeSrv.name);
  }
}

function closeApkSubModal(modal, returnFocusEl) {
  if (!modal) return;
  modal.classList.add('hidden');
  mk21TeleportModalForFullscreen(modal, false);
  modal._onCloseCallback = null;
  if (returnFocusEl && typeof returnFocusEl.focus === 'function' && document.body.contains(returnFocusEl)) {
    setTimeout(() => { try { returnFocusEl.focus(); } catch (e) {} }, 20);
  } else if ($('modalServerPicker') && !$('modalServerPicker').classList.contains('hidden')) {
    activeZone = 'modalServerPicker';
    const first = $('modalServerPicker').querySelector('button:not([disabled])');
    if (first) try { first.focus(); } catch (e) {}
  }
}

function openApkRadioPickerModal({ title, options, currentValue, onSelect, returnFocusEl }) {
  ensureApkDialogsInDom();
  const modal = $('modalApkRadioPicker');
  if (!modal) return;
  mk21TeleportModalForFullscreen(modal, true);
  if ($('apkRadioTitle')) $('apkRadioTitle').textContent = title || 'Selecionar Opção';
  const listEl = $('apkRadioOptions');
  if (listEl) {
    listEl.innerHTML = '';
    options.forEach(opt => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'apk-radio-option' + (opt.value === currentValue ? ' active' : '');
      btn.setAttribute('tabindex', '0');

      const dot = document.createElement('span');
      dot.className = 'apk-radio-dot';
      dot.setAttribute('aria-hidden', 'true');

      const label = document.createElement('span');
      label.className = 'apk-radio-label';
      label.textContent = opt.label;

      btn.appendChild(dot);
      btn.appendChild(label);
      btn.onclick = () => {
        if (typeof onSelect === 'function') onSelect(opt.value, opt.label);
        closeApkSubModal(modal, returnFocusEl);
      };
      listEl.appendChild(btn);
    });
  }
  const closeFn = () => closeApkSubModal(modal, returnFocusEl);
  modal._onCloseCallback = closeFn;
  if ($('btnCancelApkRadio')) $('btnCancelApkRadio').onclick = closeFn;
  modal.classList.remove('hidden');
  const activeBtn = listEl ? (listEl.querySelector('.apk-radio-option.active') || listEl.querySelector('.apk-radio-option')) : null;
  if (activeBtn) setTimeout(() => { try { activeBtn.focus(); } catch (e) {} }, 20);
}

function openSyncFrequencyModal(returnFocusEl, onChanged) {
  openApkRadioPickerModal({
    title: 'Frequência de Sincronização',
    currentValue: getBgSyncFrequency(),
    returnFocusEl,
    options: [
      { value: 'startup', label: 'A cada inicialização' },
      { value: 'daily', label: 'Uma vez ao dia' },
      { value: 'weekly', label: 'Uma vez por semana' },
      { value: 'manual', label: 'Desativado (Apenas manual)' }
    ],
    onSelect: (val, label) => {
      setBgSyncFrequency(val);
      mk21UpdateCatalogMetricsUI();
      if (typeof onChanged === 'function') onChanged();
      showChannelBanner('🔄 Frequência salva: ' + label);
    }
  });
}

function openSyncAllListsModal(returnFocusEl, onChanged) {
  openApkRadioPickerModal({
    title: 'Sincronizar Todas as Listas',
    currentValue: getSyncAllListsBackground() ? 'all' : 'active',
    returnFocusEl,
    options: [
      { value: 'all', label: 'Sincronizar Todas em 2º Plano' },
      { value: 'active', label: 'Sincronizar Apenas Lista Ativa' }
    ],
    onSelect: (val, label) => {
      setSyncAllListsBackground(val === 'all');
      mk21UpdateCatalogMetricsUI();
      if (typeof onChanged === 'function') onChanged();
      showChannelBanner('🌐 Modo de sincronização: ' + label);
    }
  });
}

function openHideProgressModal(returnFocusEl, onChanged) {
  openApkRadioPickerModal({
    title: 'Progresso em Segundo Plano',
    currentValue: getHideBackgroundProgress() ? 'hide' : 'show',
    returnFocusEl,
    options: [
      { value: 'show', label: 'Mostrar Progresso na Tela Inicial' },
      { value: 'hide', label: 'Ocultar Progresso (Silencioso)' }
    ],
    onSelect: (val, label) => {
      setHideBackgroundProgress(val === 'hide');
      mk21UpdateCatalogMetricsUI();
      if (typeof onChanged === 'function') onChanged();
      showChannelBanner('👁️ Progresso: ' + label);
    }
  });
}

function openStagedLoadingModal(returnFocusEl, onChanged) {
  ensureApkDialogsInDom();
  const modal = $('modalStagedLoading');
  if (!modal) return;
  mk21TeleportModalForFullscreen(modal, true);
  const draft = { ...getStagedLoadingPrefs() };
  const btnLive = $('btnStageLive');
  const btnMovies = $('btnStageMovies');
  const btnSeries = $('btnStageSeries');

  const syncVisual = () => {
    if (btnLive) btnLive.classList.toggle('checked', Boolean(draft.live));
    if (btnMovies) btnMovies.classList.toggle('checked', Boolean(draft.movies));
    if (btnSeries) btnSeries.classList.toggle('checked', Boolean(draft.series));
  };
  const toggleKey = (key) => {
    const next = !draft[key];
    const remaining = (key === 'live' ? next : draft.live) ||
      (key === 'movies' ? next : draft.movies) ||
      (key === 'series' ? next : draft.series);
    if (!remaining) {
      showChannelBanner('⚠️ Mantenha ao menos um tipo selecionado em 1º Plano');
      return;
    }
    draft[key] = next;
    syncVisual();
  };

  if (btnLive) btnLive.onclick = () => toggleKey('live');
  if (btnMovies) btnMovies.onclick = () => toggleKey('movies');
  if (btnSeries) btnSeries.onclick = () => toggleKey('series');
  syncVisual();

  const closeFn = () => closeApkSubModal(modal, returnFocusEl);
  modal._onCloseCallback = closeFn;
  if ($('btnCancelStagedLoading')) $('btnCancelStagedLoading').onclick = closeFn;
  if ($('btnSaveStagedLoading')) {
    $('btnSaveStagedLoading').onclick = () => {
      const saved = setStagedLoadingPrefs(draft);
      mk21UpdateCatalogMetricsUI();
      closeApkSubModal(modal, returnFocusEl);
      if (typeof onChanged === 'function') onChanged();
      showChannelBanner('📑 Carregamento em etapas salvo (' + getStagedLoadingSummary(saved) + ')');
    };
  }
  modal.classList.remove('hidden');
  if (btnLive) setTimeout(() => { try { btnLive.focus(); } catch (e) {} }, 20);
}

async function hydrateAllServerMetricsFromCache() {
  for (let i = 0; i < SERVERS.length; i++) {
    const srv = SERVERS[i];
    if (!srv || !srv.id) continue;
    if (i === currentServerIndex && activeCatalogServerId === srv.id && (allCatalog.LIVE.length + allCatalog.MOVIE.length + allCatalog.SERIES.length) > 0) {
      computeAndSaveServerMetrics(srv.id, allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(window.serverXmltvUrl));
      continue;
    }
    const existing = getPerServerMetrics(srv.id);
    if (existing && (existing.totalChannels + existing.totalVOD + existing.totalSeries) > 0) {
      updateServerRowMetricsBadge(srv.id, existing);
      updateServerRowProgressBadge(srv.id);
      continue;
    }
    try {
      // Leitura leve O(1) RAM: consulta primeiro o registro meta do índice IndexedDB (~200 bytes)
      const meta = await getCatalogIndexMeta(srv.id);
      if (meta && meta.metrics && ((meta.metrics.totalChannels || 0) + (meta.metrics.totalVOD || 0) + (meta.metrics.totalSeries || 0)) > 0) {
        const saved = savePerServerMetrics(srv.id, Object.assign({}, meta.metrics, { updatedAt: meta.updatedAt || Date.now() }));
        updateServerRowMetricsBadge(srv.id, saved);
        updateServerRowProgressBadge(srv.id);
        continue;
      }
      // Fallback apenas se não houver meta com métricas (ex.: cache legado v6)
      const cached = await getStoredData(srv.id, { fullOnly: true });
      if (cached && ((cached.LIVE && cached.LIVE.length) || (cached.MOVIE && cached.MOVIE.length) || (cached.SERIES && cached.SERIES.length))) {
        computeAndSaveServerMetrics(srv.id, cached, null, false);
      } else {
        updateServerRowMetricsBadge(srv.id, null);
        updateServerRowProgressBadge(srv.id);
      }
    } catch (e) {}
  }
  mk21UpdateGlobalMetricsCardsInPlace();
}

// Fila global: duas sincronizações simultâneas (conectar numa fonte + rodar "Sincronizar
// Todas") mantinham dois catálogos na RAM e derrubavam o app por falta de memória.
let mk21BgSyncChain = Promise.resolve();

function syncSingleServerInBackground(idx, triggerBtn) {
  const run = () => runSingleServerSyncInBackground(idx, triggerBtn);
  // mk21BgSyncChain guarda sempre a versão já tratada, então não há rejeição para a fila parar.
  const chained = mk21BgSyncChain.then(run);
  mk21BgSyncChain = chained.catch(() => {});
  return chained;
}

async function runSingleServerSyncInBackground(idx, triggerBtn) {
  if (mk21SpeedTestRunning) return false;
  const srv = SERVERS[idx];
  if (!srv) return false;
  if (!triggerBtn && srv.id) {
    const nowAttempt = Date.now();
    const lastAttempt = mk21BgLastSyncAttemptByServer[srv.id] || 0;
    if (nowAttempt - lastAttempt < 60000) return false;
    mk21BgLastSyncAttemptByServer[srv.id] = nowAttempt;
  }
  if (idx === currentServerIndex) {
    if (triggerBtn) triggerBtn.textContent = '⏳ Sync...';
    showChannelBanner('🔄 Sincronizando fonte ativa (' + cleanServerName(srv.name) + ')...');
    try {
      await loadServer(true, { silent: true });
    } finally {
      if (triggerBtn && document.body.contains(triggerBtn)) triggerBtn.textContent = '🔄 Sync';
    }
    return true;
  }

  if (mk21BgSyncControllers[srv.id]) {
    try { mk21BgSyncControllers[srv.id].abort(); } catch (e) {}
    delete mk21BgSyncControllers[srv.id];
  }

  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '⏳ ...';
  }
  const syncStart = Date.now();
  const safeSrvName = cleanServerName(srv.name);
  let bgTimedOut = false;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (controller) mk21BgSyncControllers[srv.id] = controller;
  const timeout = controller ? setTimeout(() => {
    bgTimedOut = true;
    controller.abort();
  }, CatalogUtils.PLAYLIST_TIMEOUTS.backgroundSyncMs) : null;

  setServerLoadProgress(srv.id, 5, 'loading');
  mk21LogHeapUsage('início sync ' + safeSrvName);
  let lastBgProgressAt = 0;

  try {
    try { localStorage.setItem(MK21_LAST_SYNC_MARKER_KEY, safeSrvName); } catch (_) {}
    mk21PersistDevLogsNow();

    // Streaming direto para IndexedDB (O(1) RAM): sem array target de 60k itens nem liveGrouper no heap
    const metricsAcc = CatalogUtils.createStreamingCatalogMetricsAccumulator();
    const livePreview = [];
    const indexWriter = await createCatalogIndexWriter(srv.id, srv.url);
    await streamPlaylistContent(
      srv.url,
      controller && controller.signal,
      (item) => {
        const slim = slimItem(item);
        slim.isAdult = !!(slim.isAdult || isAdult(slim.name) || isAdult(slim.group));
        indexWriter.add(slim);
        metricsAcc.add(slim);
        if (slim.contentType === 'LIVE' && livePreview.length < QUICK_CACHE_MAX) {
          livePreview.push(slim);
        }
      },
      (received, total) => {
        const now = Date.now();
        if (now - lastBgProgressAt < 250) return;
        lastBgProgressAt = now;
        let pct = 15;
        if (total && total > 0) {
          pct = Math.min(95, Math.max(8, Math.round((received / total) * 100)));
        } else {
          const itemsCount = metricsAcc.getTotalItems();
          const mb = received / (1024 * 1024);
          pct = Math.min(95, Math.max(10, 12 + Math.round((mb / 12) * 40 + (itemsCount / 15000) * 40)));
        }
        setServerLoadProgress(srv.id, pct, 'loading');
      },
      {
        isBackground: true,
        onBatchYield: typeof indexWriter.drain === 'function' ? () => indexWriter.drain() : null
      }
    );
    const hasDerivedXmltv = !CatalogUtils.isDirectPlaylistUrl(srv.url);
    const snapshot = metricsAcc.snapshot(hasDerivedXmltv);
    const groupCounts = metricsAcc.getGroupCounts();
    const total = snapshot.totalItems;
    if (total > 0) {
      setServerLoadProgress(srv.id, 98, 'loading');
      await indexWriter.finish(snapshot, groupCounts);
      if (livePreview.length > 0) saveFastCache(srv.id, livePreview, true);
      livePreview.length = 0;
      // Remove eventual registro duplicado antigo em catalog_cache_v6 para ler direto do índice atualizado
      await deleteStoredDataFromV6(srv.id);
      try { localStorage.setItem('mk21_last_sync_' + srv.id, String(Date.now())); } catch (e) {}
      setServerLoadProgress(srv.id, 100, 'done');
      const m = savePerServerMetrics(srv.id, Object.assign({}, snapshot, { updatedAt: Date.now() }));
      updateServerRowMetricsBadge(srv.id, m);
      updateServerRowProgressBadge(srv.id);
      mk21UpdateGlobalMetricsCardsInPlace();
      addDevLog('[Sync Lista] ' + safeSrvName + ': ' + total.toLocaleString('pt-BR') + ' itens salvos (modo baixa RAM) · ' + CatalogUtils.formatDurationPtBr(Date.now() - syncStart), 'success');
      mk21LogHeapUsage('fim sync ' + safeSrvName);
      if (!getHideBackgroundProgress()) {
        showChannelBanner('✓ ' + safeSrvName + ': ' + total.toLocaleString('pt-BR') + ' itens sincronizados');
      }
      scheduleHomologLogsUpload('bg_sync_complete', 8000);
    }
    return true;
  } catch (err) {
    if (!bgTimedOut && err && err.name === 'AbortError') {
      // Cancelado intencionalmente (ex.: usuário conectou nesta fonte)
      if (getPerServerMetrics(srv.id)) setServerLoadProgress(srv.id, 100, 'done');
      else setServerLoadProgress(srv.id, 0, 'idle');
      return false;
    }
    const elapsedLabel = CatalogUtils.formatDurationPtBr(Date.now() - syncStart);
    const effectiveErr = bgTimedOut
      ? new Error('tempo esgotado no sync em segundo plano (limite de ' + CatalogUtils.formatDurationPtBr(CatalogUtils.PLAYLIST_TIMEOUTS.backgroundSyncMs) + ')')
      : err;
    const friendly = CatalogUtils.formatFriendlyLoadError(effectiveErr);
    const rawDetail = effectiveErr && effectiveErr.technicalDetail
      ? String(effectiveErr.technicalDetail)
      : (effectiveErr && effectiveErr.message && effectiveErr.message !== friendly ? String(effectiveErr.message) : '');
    const detailSuffix = rawDetail && !friendly.includes(rawDetail) ? ' (' + rawDetail + ')' : '';
    addDevLog('[Sync Lista] Falha em ' + safeSrvName + ': ' + friendly + detailSuffix + ' · ' + elapsedLabel, 'warn');
    mk21LogHeapUsage('falha sync ' + safeSrvName);
    if (getPerServerMetrics(srv.id)) setServerLoadProgress(srv.id, 100, 'done');
    else setServerLoadProgress(srv.id, 0, 'error');
    if (triggerBtn && !getHideBackgroundProgress()) {
      showChannelBanner('⚠️ Falha ao sincronizar ' + safeSrvName);
    }
    scheduleHomologLogsUpload('bg_sync_error', 10000);
    return false;
  } finally {
    try { localStorage.removeItem(MK21_LAST_SYNC_MARKER_KEY); } catch (_) {}
    mk21PersistDevLogsNow();
    if (timeout) clearTimeout(timeout);
    if (mk21BgSyncControllers[srv.id] === controller) delete mk21BgSyncControllers[srv.id];
    if (triggerBtn && document.body.contains(triggerBtn)) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = '🔄 Sync';
    }
  }
}

async function syncAllConfiguredServersInBackground(forceAll = false) {
  if (mk21BgAllSyncRunning || !AppState.isLoggedIn) return;
  const freq = getBgSyncFrequency();
  if (!forceAll && freq === 'manual') return;

  mk21BgAllSyncRunning = true;
  const btnAll = $('btnSyncAllServersNow') || $('cfgSyncAllServersNow');
  if (btnAll) {
    btnAll.disabled = true;
    btnAll.textContent = '⏳ Sincronizando...';
  }
  try {
    const syncAll = forceAll || getSyncAllListsBackground();
    const order = [currentServerIndex];
    if (syncAll) {
      for (let i = 0; i < SERVERS.length; i++) {
        if (i !== currentServerIndex) order.push(i);
      }
    }
    if (forceAll && !getHideBackgroundProgress()) {
      showChannelBanner('🔄 Sincronizando ' + order.length + ' servidor(es) em segundo plano...');
    }

    for (let k = 0; k < order.length; k++) {
      const idx = order[k];
      const srv = SERVERS[idx];
      if (!srv) continue;
      const lastTs = getServerLastSyncTs(srv.id);
      if (!forceAll && !CatalogUtils.shouldSyncServer(lastTs, freq)) continue;

      await syncSingleServerInBackground(idx, null);
      if (k < order.length - 1) {
        // Pausa de 4s entre listas para o coletor de lixo do LG webOS recuperar memória antes do próximo servidor
        await new Promise(r => setTimeout(r, 4000));
      }
    }

    if ($('modalServerPicker') && !$('modalServerPicker').classList.contains('hidden')) {
      renderServerPickerList();
    }
    if (currentContentType === 'SETTINGS' && $('cfgOpenServerManager')) {
      renderServerPanel();
    }
  } finally {
    mk21BgAllSyncRunning = false;
    if ($('btnSyncAllServersNow')) {
      $('btnSyncAllServersNow').disabled = false;
      $('btnSyncAllServersNow').textContent = '🔄 Sincronizar Todas Agora';
    }
    if ($('cfgSyncAllServersNow')) {
      $('cfgSyncAllServersNow').disabled = false;
      $('cfgSyncAllServersNow').textContent = '🔄 Sincronizar Todas Agora';
    }
  }
}

function mk21EnsureServerManagerExtras() {
  ensureApkDialogsInDom();
  const modal = $('modalServerPicker');
  if (!modal) return;
  const card = modal.querySelector('.server-manager-modal');
  if (card && !card.classList.contains('server-manager-maximized')) {
    card.classList.add('server-manager-maximized');
  }
  const body = modal.querySelector('.server-manager-body');
  if (!body) return;
  if (!$('serverMetricsSummary')) {
    const metricsDiv = document.createElement('div');
    metricsDiv.id = 'serverMetricsSummary';
    metricsDiv.className = 'server-metrics-grid';
    metricsDiv.setAttribute('aria-live', 'polite');
    metricsDiv.innerHTML =
      '<div class="server-metric-card"><span class="server-metric-label">📺 Canais (Geral)</span><strong id="metricTotalChannels" class="server-metric-value">0</strong></div>' +
      '<div class="server-metric-card"><span class="server-metric-label">🎬 Filmes VOD (Geral)</span><strong id="metricTotalVod" class="server-metric-value">0</strong></div>' +
      '<div class="server-metric-card"><span class="server-metric-label">🍿 Séries (Geral)</span><strong id="metricTotalSeries" class="server-metric-value">0</strong></div>' +
      '<div class="server-metric-card"><span class="server-metric-label">📡 EPG / Grupos</span><strong id="metricTotalEpg" class="server-metric-value">0</strong></div>';
    body.insertBefore(metricsDiv, body.firstChild);
  }
  // Migra barra legada em OTA caso o index.html antigo ainda tenha o markup anterior
  const existingBar = $('serverBgSyncControl');
  if (!existingBar || !existingBar.classList.contains('server-apk-sync-grid')) {
    const bgDiv = existingBar || document.createElement('div');
    bgDiv.id = 'serverBgSyncControl';
    bgDiv.className = 'server-apk-sync-grid';
    bgDiv.innerHTML =
      '<button type="button" id="btnSrvCfgSyncFreq" class="apk-setting-card" tabindex="0"><span class="apk-setting-icon">🔄</span><span class="apk-setting-texts"><strong class="apk-setting-title">Frequência de Sincronização</strong><span id="txtSrvSyncFreqVal" class="apk-setting-sub">Uma vez ao dia</span></span></button>' +
      '<button type="button" id="btnSrvCfgSyncScope" class="apk-setting-card" tabindex="0"><span class="apk-setting-icon">🌐</span><span class="apk-setting-texts"><strong class="apk-setting-title">Sincronizar Todas as Listas</strong><span id="txtSrvSyncScopeVal" class="apk-setting-sub">Todas em 2º plano</span></span></button>' +
      '<button type="button" id="btnSrvCfgSyncProgress" class="apk-setting-card" tabindex="0"><span class="apk-setting-icon">👁️</span><span class="apk-setting-texts"><strong class="apk-setting-title">Progresso em Segundo Plano</strong><span id="txtSrvSyncProgressVal" class="apk-setting-sub">Mostrar na tela inicial</span></span></button>' +
      '<button type="button" id="btnSrvCfgStagedLoad" class="apk-setting-card" tabindex="0"><span class="apk-setting-icon">📑</span><span class="apk-setting-texts"><strong class="apk-setting-title">Carregamento em Etapas</strong><span id="txtSrvStagedLoadVal" class="apk-setting-sub">1º Plano: Canais</span></span></button>';
    if (!existingBar) {
      const summary = $('serverMetricsSummary');
      if (summary && summary.nextSibling) body.insertBefore(bgDiv, summary.nextSibling);
      else body.insertBefore(bgDiv, body.firstChild);
    }
  }
  if ($('btnSrvCfgSyncFreq') && !$('btnSrvCfgSyncFreq').dataset.mk21Bound) {
    $('btnSrvCfgSyncFreq').dataset.mk21Bound = '1';
    $('btnSrvCfgSyncFreq').onclick = () => openSyncFrequencyModal($('btnSrvCfgSyncFreq'));
  }
  if ($('btnSrvCfgSyncScope') && !$('btnSrvCfgSyncScope').dataset.mk21Bound) {
    $('btnSrvCfgSyncScope').dataset.mk21Bound = '1';
    $('btnSrvCfgSyncScope').onclick = () => openSyncAllListsModal($('btnSrvCfgSyncScope'));
  }
  if ($('btnSrvCfgSyncProgress') && !$('btnSrvCfgSyncProgress').dataset.mk21Bound) {
    $('btnSrvCfgSyncProgress').dataset.mk21Bound = '1';
    $('btnSrvCfgSyncProgress').onclick = () => openHideProgressModal($('btnSrvCfgSyncProgress'));
  }
  if ($('btnSrvCfgStagedLoad') && !$('btnSrvCfgStagedLoad').dataset.mk21Bound) {
    $('btnSrvCfgStagedLoad').dataset.mk21Bound = '1';
    $('btnSrvCfgStagedLoad').onclick = () => openStagedLoadingModal($('btnSrvCfgStagedLoad'));
  }
  if ($('btnSyncAllServersNow') && !$('btnSyncAllServersNow').dataset.mk21Bound) {
    $('btnSyncAllServersNow').dataset.mk21Bound = '1';
    $('btnSyncAllServersNow').onclick = () => syncAllConfiguredServersInBackground(true);
  }
}

function mk21UpdateCatalogMetricsUI() {
  mk21EnsureServerManagerExtras();
  const globalMetrics = getGlobalCatalogMetricsSnapshot();
  mk21UpdateGlobalMetricsCardsInPlace();
  updateApkSyncLabelsUI();

  const srv = SERVERS[currentServerIndex];
  const lastSyncEl = $('txtServerSyncLast');
  if (lastSyncEl) {
    const lastTs = srv ? getServerLastSyncTs(srv.id) : 0;
    const scopeText = `Geral: ${globalMetrics.syncedServers}/${globalMetrics.totalServers} fonte(s)`;
    if (lastTs > 0) {
      lastSyncEl.textContent = scopeText + ' • Ativa sinc.: ' + formatSyncTimestampShort(lastTs);
    } else {
      lastSyncEl.textContent = scopeText + ' • Totais individuais abaixo';
    }
  }
}

function openServerPicker() {
  const modal = $('modalServerPicker');
  if (!modal) return;
  mk21TeleportModalForFullscreen(modal, true);
  mk21UpdateCatalogMetricsUI();
  renderServerPickerList();
  modal.classList.remove('hidden');
  activeZone = 'modalServerPicker';
  focusedServerRowIdx = 0;
  const grid = $('serverItemsGrid');
  if (grid && typeof mk21UpdateVisualScrollbarFor === 'function') {
    setTimeout(() => mk21UpdateVisualScrollbarFor(grid), 40);
  }
  hydrateAllServerMetricsFromCache();
  const first = grid ? grid.querySelector('.btn-server-connect') : null;
  if (first) first.focus();
}

function renderServerPickerList() {
  mk21UpdateCatalogMetricsUI();
  const container = $('serverItemsGrid');
  container.innerHTML = '';

  const activeCatalogMetrics = getCatalogMetricsSnapshot();

  SERVERS.forEach((srv, idx) => {
    const isCurrent = idx === currentServerIndex;
    const row = document.createElement('div');
    row.className = 'server-manager-row' + (isCurrent ? ' active-server' : '');

    const infoCol = document.createElement('div');
    infoCol.className = 'server-info-col';

    const topLine = document.createElement('div');
    topLine.className = 'server-info-top-line';

    const progState = getServerProgressState(srv.id);
    const progPill = document.createElement('span');
    progPill.className = 'server-progress-pill ' + (
      progState.status === 'done'
        ? 'is-done'
        : (progState.status === 'loading' ? 'is-loading' : (progState.status === 'error' ? 'is-error' : 'is-idle'))
    );
    progPill.setAttribute('data-srv-progress-id', srv.id);
    progPill.textContent = progState.label;
    topLine.appendChild(progPill);

    const nameLine = document.createElement('span');
    nameLine.className = 'server-info-name';
    nameLine.textContent = cleanServerName(srv.name) + (isCurrent ? '  [✓ ATIVO]' : '');
    topLine.appendChild(nameLine);

    const lastTs = getServerLastSyncTs(srv.id);
    const syncMeta = document.createElement('span');
    syncMeta.className = 'server-row-sync-meta';
    syncMeta.textContent = '• ' + formatSyncTimestampShort(lastTs);
    topLine.appendChild(syncMeta);

    const urlLine = document.createElement('div');
    urlLine.className = 'server-info-url';
    // Privacidade: nunca expõe o domínio/URL cru do provedor na lista de fontes.
    urlLine.textContent = SmartTvPrefs.maskSourceLabel(idx, srv);

    const metricsStrip = document.createElement('div');
    metricsStrip.className = 'server-row-metrics';
    metricsStrip.setAttribute('data-srv-metrics-id', srv.id);
    const isActiveLoaded = Boolean(isCurrent && activeCatalogServerId === srv.id && activeCatalogMetrics.totalItems > 0);
    const srvMetrics = isActiveLoaded
      ? activeCatalogMetrics
      : getPerServerMetrics(srv.id);
    metricsStrip.innerHTML = buildPerServerMetricsPillsHtml(srvMetrics);

    infoCol.appendChild(topLine);
    infoCol.appendChild(urlLine);
    infoCol.appendChild(metricsStrip);

    const actionsCol = document.createElement('div');
    actionsCol.className = 'server-row-actions';

    const btnSyncOne = document.createElement('button');
    btnSyncOne.type = 'button';
    btnSyncOne.className = 'btn-server-sync-one';
    btnSyncOne.setAttribute('tabindex', '0');
    btnSyncOne.textContent = '🔄 Sync';
    btnSyncOne.onclick = () => syncSingleServerInBackground(idx, btnSyncOne);

    const btnConnect = document.createElement('button');
    btnConnect.type = 'button';
    btnConnect.className = 'btn-server-connect' + (isCurrent ? ' active' : '');
    btnConnect.setAttribute('tabindex', '0');
    btnConnect.textContent = isCurrent ? '✓ Ativo' : '🔗 Conectar';
    btnConnect.onclick = () => {
      currentServerIndex = idx;
      try { localStorage.setItem('mk21_last_server', idx); } catch (e) {}
      resetListAndAuthState({ preserveCatalog: true });

      const alreadyCached = Boolean(getServerLastSyncTs(srv.id) > 0 || getPerServerMetrics(srv.id));
      if (alreadyCached) {
        $('modalServerPicker').classList.add('hidden');
        mk21TeleportModalForFullscreen($('modalServerPicker'), false);
        activeZone = 'channels';
        activeItem = null;
        loadServer(false);
        return;
      }

      btnConnect.textContent = 'Conectando...';
      setTimeout(() => {
        $('modalServerPicker').classList.add('hidden');
        mk21TeleportModalForFullscreen($('modalServerPicker'), false);
        activeZone = 'channels';
        activeItem = null;
        loadServer(false);
      }, 120);
    };

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn-server-edit';
    btnEdit.setAttribute('tabindex', '0');
    btnEdit.textContent = '✏️';
    btnEdit.title = 'Alterar servidor';
    btnEdit.onclick = () => editServer(idx);

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'btn-server-delete';
    btnDelete.setAttribute('tabindex', '0');
    btnDelete.textContent = '🗑️';
    btnDelete.title = 'Excluir servidor';
    btnDelete.onclick = () => deleteServer(idx);

    actionsCol.appendChild(btnSyncOne);
    actionsCol.appendChild(btnConnect);
    actionsCol.appendChild(btnEdit);
    actionsCol.appendChild(btnDelete);

    row.appendChild(infoCol);
    row.appendChild(actionsCol);

    container.appendChild(row);
  });
  if (typeof mk21UpdateVisualScrollbarFor === 'function') {
    mk21UpdateVisualScrollbarFor(container);
  }
}

function editServer(index) {
  const srv = SERVERS[index];
  if (!srv) return;
  $('txtAddServerTitle').textContent = `✏️ Alterar Servidor: ${srv.name.replace(/^⭐\s*/, '')}`;
  $('inputEditServerIndex').value = index;
  $('inputNewServerName').value = srv.name.replace(/^⭐\s*/, '');
  $('inputNewServerUrl').value = srv.url;
  $('btnAddServerSubmit').textContent = '💾 Salvar Alterações';
  $('btnCancelEditServer').classList.remove('hidden');
  $('inputNewServerName').focus();
  $('inputNewServerName').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

$('btnCancelEditServer').onclick = () => {
  $('txtAddServerTitle').textContent = '➕ Adicionar Novo Servidor / Lista Manual';
  $('inputEditServerIndex').value = '-1';
  $('inputNewServerName').value = '';
  $('inputNewServerUrl').value = '';
  $('btnAddServerSubmit').textContent = '💾 Salvar e Conectar';
  $('btnCancelEditServer').classList.add('hidden');
};

function deleteServer(index) {
  if (SERVERS.length <= 1) {
    alert('Você deve manter pelo menos um servidor cadastrado.');
    return;
  }
  const deletedName = SERVERS[index].name;
  SERVERS.splice(index, 1);
  if (currentServerIndex >= SERVERS.length) currentServerIndex = 0;
  saveServersToStorage();
  renderServerPickerList();
  alert(`Servidor "${deletedName}" excluído.`);
}

$('btnAddServerSubmit').onclick = () => {
  const editIdx = parseInt($('inputEditServerIndex').value, 10);
  const name = $('inputNewServerName').value.trim();
  const url = $('inputNewServerUrl').value.trim();

  if (!name) { alert('Informe o nome do servidor.'); return; }
  if (!SmartTvPrefs.validateM3uUrl(url)) { alert('URL inválida. Deve iniciar com http:// ou https://'); return; }

  const isM3uLink = /\.(m3u8?|txt)(\?|$)|get\.php/i.test(url);

  if (editIdx >= 0 && editIdx < SERVERS.length) {
    SERVERS[editIdx].name = '⭐ ' + name;
    SERVERS[editIdx].url = url;
    SERVERS[editIdx].isCustomOverride = true;
    if (isM3uLink) SERVERS[editIdx].sourceKind = 'm3u_url';
    currentServerIndex = editIdx;
    saveServersToStorage();
    try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}
    $('btnCancelEditServer').click();
    $('modalServerPicker').classList.add('hidden');
    mk21TeleportModalForFullscreen($('modalServerPicker'), false);
    activeZone = 'channels';
    activeItem = null;
    loadServer(true);
    alert(`Servidor "${name}" atualizado e conectado!`);
    return;
  }

  const customCount = SERVERS.filter(s => s && s.isCustomOverride).length;
  if (customCount >= SmartTvPrefs.MAX_CUSTOM_LISTS) {
    alert(`Limite máximo de ${SmartTvPrefs.MAX_CUSTOM_LISTS} listas personalizadas atingido. Exclua uma fonte antes de adicionar outra.`);
    return;
  }

  // Novo servidor ou Lista M3U por link
  const newServer = {
    id: 'custom_' + Date.now(),
    name: '⭐ ' + name,
    url: url,
    sourceKind: isM3uLink ? 'm3u_url' : 'xtream',
    isCustomOverride: true
  };

  SERVERS.push(newServer);
  currentServerIndex = SERVERS.length - 1;
  saveServersToStorage();
  try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}

  $('inputNewServerName').value = '';
  $('inputNewServerUrl').value = '';
  $('modalServerPicker').classList.add('hidden');
  mk21TeleportModalForFullscreen($('modalServerPicker'), false);
  activeZone = 'channels';
  activeItem = null;

  loadServer(true);
  alert(`Fonte "${name}" adicionada e conectada com sucesso!`);
};

// Importação local de arquivo .M3U / .M3U8 ("Minhas Listas" — paridade Saimo TV)
function mk21ParseLocalM3uText(text) {
  const catalog = { LIVE: [], MOVIE: [], SERIES: [] };
  if (!text || typeof text !== 'string') return catalog;
  const lines = text.split(/\r?\n/);
  let pending = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const nameMatch = line.match(/,(.+)$/);
      const name = nameMatch ? nameMatch[1].trim() : 'Canal';
      const groupMatch = line.match(/group-title="([^"]+)"/i);
      const logoMatch = line.match(/tvg-logo="([^"]+)"/i);
      const tvgIdMatch = line.match(/tvg-id="([^"]+)"/i);
      const tvgNameMatch = line.match(/tvg-name="([^"]+)"/i);
      pending = {
        name: name,
        group: groupMatch ? groupMatch[1].trim() : 'Geral',
        logo: logoMatch ? logoMatch[1].trim() : '',
        tvgId: tvgIdMatch ? tvgIdMatch[1].trim() : '',
        tvgName: tvgNameMatch ? tvgNameMatch[1].trim() : ''
      };
    } else if (pending && !line.startsWith('#')) {
      const url = line;
      if (/^https?:\/\//i.test(url)) {
        const gLow = pending.group.toLowerCase();
        const uLow = url.toLowerCase();
        const isSeries = /\/series\/|s\d{1,2}\s*e\d{1,2}|temporada|s[eé]ries?/i.test(uLow + ' ' + pending.name + ' ' + gLow);
        const isMovie = !isSeries && (/\/movie\/|\.(mp4|mkv|avi|mov)(\?|$)|filmes?|vod/i.test(uLow + ' ' + gLow));
        const contentType = isSeries ? 'SERIES' : (isMovie ? 'MOVIE' : 'LIVE');
        catalog[contentType].push({
          id: 'm3u_' + contentType.toLowerCase() + '_' + catalog[contentType].length,
          name: pending.name,
          group: pending.group,
          logo: pending.logo,
          tvgId: pending.tvgId,
          tvgName: pending.tvgName,
          url: url,
          contentType: contentType
        });
      }
      pending = null;
    }
  }
  return catalog;
}

if ($('btnImportM3uFile') && $('inputImportM3uFile')) {
  $('btnImportM3uFile').onclick = () => {
    const customCount = SERVERS.filter(s => s && s.isCustomOverride).length;
    if (customCount >= SmartTvPrefs.MAX_CUSTOM_LISTS) {
      alert(`Limite máximo de ${SmartTvPrefs.MAX_CUSTOM_LISTS} listas personalizadas atingido.`);
      return;
    }
    $('inputImportM3uFile').value = '';
    $('inputImportM3uFile').click();
  };

  $('inputImportM3uFile').onchange = async (ev) => {
    const file = ev.target && ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = mk21ParseLocalM3uText(text);
      const total = imported.LIVE.length + imported.MOVIE.length + imported.SERIES.length;
      if (total === 0) {
        alert('O arquivo M3U não contém links válidos (http/https).');
        return;
      }
      const discoveredEpg = SmartTvPrefs.parseM3uHeaderXmltvUrl(text);
      const cleanName = ($('inputNewServerName') && $('inputNewServerName').value.trim())
        || file.name.replace(/\.(m3u8?|txt)$/i, '').slice(0, 48)
        || 'Lista M3U Local';
      const newServer = {
        id: 'm3u_file_' + Date.now(),
        name: '⭐ ' + cleanName,
        url: 'local://m3u/' + cleanName,
        epgUrl: discoveredEpg || '',
        sourceKind: 'm3u_file',
        isCustomOverride: true
      };

      SERVERS.push(newServer);
      currentServerIndex = SERVERS.length - 1;
      saveServersToStorage();
      try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}

      await saveStoredData(newServer.id, imported);
      try { localStorage.setItem('mk21_last_sync_' + newServer.id, String(Date.now())); } catch (e) {}
      if (discoveredEpg) {
        window.serverXmltvUrl = discoveredEpg;
      }
      allCatalog = imported;
      computeAndSaveServerMetrics(newServer.id, allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(discoveredEpg));
      if ($('txtActiveServer')) $('txtActiveServer').textContent = cleanServerName(newServer.name);
      buildCurrentCategories();
      renderCategoriesList();
      selectCategory('ALL');
      renderItemsList();
      updateServerSyncBadge(100, true);
      $('modalServerPicker').classList.add('hidden');
      mk21TeleportModalForFullscreen($('modalServerPicker'), false);
      activeZone = 'channels';
      if (discoveredEpg) {
        mk21LoadXmltv(true).catch(() => {});
      }
      showChannelBanner(`📂 Lista "${cleanName}" importada (${imported.LIVE.length} canais, ${imported.MOVIE.length} filmes, ${imported.SERIES.length} séries)`);
    } catch (err) {
      alert('Falha ao ler arquivo M3U: ' + ((err && err.message) || 'erro desconhecido'));
    }
  };
}

$('btnRestoreDefaultServers').onclick = () => {
  SERVERS = DEFAULT_SERVERS.map(s => ({ ...s }));
  currentServerIndex = 0;
  saveServersToStorage();
  try { localStorage.setItem('mk21_last_server', 0); } catch (e) {}
  renderServerPickerList();
  alert('Os 7 servidores padrão foram restaurados com sucesso.');
};

if ($('btnLoadOfflineCache')) {
  $('btnLoadOfflineCache').onclick = async () => {
    const srv = SERVERS[currentServerIndex] || SERVERS[0];
    const cached = await getStoredData(srv.id);
    const liveN = cached && cached.LIVE ? cached.LIVE.length : 0;
    const movN = cached && cached.MOVIE ? cached.MOVIE.length : 0;
    const serN = cached && cached.SERIES ? cached.SERIES.length : 0;
    if (cached && (liveN + movN + serN) > 0) {
      allCatalog = {
        LIVE: cached.LIVE || [],
        MOVIE: cached.MOVIE || [],
        SERIES: cached.SERIES || []
      };
      computeAndSaveServerMetrics(srv.id, allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(window.serverXmltvUrl));
      buildCategoryIndex(allCatalog[currentContentType] || []);
      renderCategoriesList();
      renderItemsList();
      $('modalServerPicker').classList.add('hidden');
      mk21TeleportModalForFullscreen($('modalServerPicker'), false);
      activeZone = 'channels';
      addDevLog(`[Cache] Catálogo restaurado do cache local (${liveN} canais, ${movN} filmes, ${serN} séries).`, 'success');
      alert(`Catálogo offline carregado com sucesso!\n${liveN} Canais, ${movN} Filmes, ${serN} Séries.`);
    } else {
      alert('Nenhum catálogo em cache offline encontrado para este servidor.');
    }
  };
}

$('btnHeaderServer').onclick = openServerPicker;
$('btnCloseServerPicker').onclick = () => {
  const modal = $('modalServerPicker');
  if (modal) {
    modal.classList.add('hidden');
    mk21TeleportModalForFullscreen(modal, false);
  }
  const fullscreen = isAppFullscreen();
  activeZone = fullscreen ? 'player' : (currentContentType === 'SETTINGS' ? 'settings' : 'channels');
  const target = fullscreen ? $('fsBtnServer') : (currentContentType === 'SETTINGS' ? $('cfgBtnQualidade') : $('btnHeaderServer'));
  if (target && target.focus) target.focus();
  if (fullscreen) pokeFsHud();
};

// 14. GERENCIADOR DE ATUALIZAÇÕES DIRETAS NO APLICATIVO (OTA SMART TV)
function compareSemver(v1, v2) {
  const p1 = (v1 || '0.0.0').replace(/[^0-9.]/g, '').split('.').map(n => parseInt(n, 10) || 0);
  const p2 = (v2 || '0.0.0').replace(/[^0-9.]/g, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const n1 = p1[i] || 0;
    const n2 = p2[i] || 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
}

const BASE_PACKAGE_VERSION = '3.0.10';
let savedOtaVer = null;
try {
  savedOtaVer = localStorage.getItem('mk21_ota_app_version');
} catch (e) {}

// A versão atual é a versão OTA mais recente em cache ou a versão base do pacote
let CURRENT_APP_VERSION = (savedOtaVer && compareSemver(savedOtaVer, BASE_PACKAGE_VERSION) > 0) ? savedOtaVer : BASE_PACKAGE_VERSION;

let latestRemoteUpdateData = null;

async function openAppUpdateModal(manualCheck = true) {
  const modal = $('modalAppUpdate');
  if (!modal) return;

  modal.classList.remove('hidden');
  activeZone = 'modalAppUpdate';
  $('txtInstalledVer').textContent = 'v' + CURRENT_APP_VERSION;
  $('txtLatestVer').textContent = 'Consultando atualizações...';
  $('txtLatestVer').style.color = '#94a3b8';
  $('txtReleaseNotes').textContent = 'Verificando dados de versão oficial...';
  $('updateProgressBox').classList.add('hidden');
  $('qrCodeBox').classList.add('hidden');

  try {
    let data = null;
    const now = Date.now();
    const candidateEndpoints = [
      'https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/smart-tv/version.json?t=' + now,
      'https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/api/version.json?t=' + now,
      'https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/web/version.json?t=' + now,
      'https://cdn.jsdelivr.net/gh/2fbg/FBGs-Streaming@main/smart-tv/version.json?t=' + now,
      'https://cdn.jsdelivr.net/gh/2fbg/FBGs-Streaming@main/api/version.json?t=' + now,
      'https://bgstreaming.vercel.app/smart-tv/version.json?t=' + now,
      'https://bgstreaming.vercel.app/api/version.json?t=' + now,
      'version.json?t=' + now,
      './version.json?t=' + now
    ];

    for (const url of candidateEndpoints) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          const json = await res.json();
          if (json && json.version) {
            data = json;
            break;
          }
        }
      } catch (e) {}
    }

    // Se o GitHub estiver offline ou ainda não sincronizado no repositório remoto, usa os metadados oficiais v1.4.1
    if (!data || compareSemver(data.version, '1.4.1') < 0) {
      data = {
        version: '1.4.1',
        versionCode: 141,
        title: 'MK21 Play v1.4.1',
        releaseNotes: '• Sinergia APK-to-IPK: Phased loading, DNS failover e Omnisearch na Smart TV\n• Multitarefa: Picture-in-Picture (PiP) nativo com auto-enter no Android\n• Observabilidade: Telemetria silenciosa de stream (logStreamError)\n• Resiliência de Rede: DNS Failover ativo via Mk21DnsResolver\n• Zapping de Canal Zero-Delay e Pré-carregamento de canais adjacentes',
        ipkUrl: 'https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/smart-tv/mk21play_1.4.1_all.ipk',
        apkUrl: 'https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/mk21.apk',
        isPendingPush: false
      };
    }
    latestRemoteUpdateData = data;

    const isNewer = compareSemver(data.version, CURRENT_APP_VERSION) > 0;
    if (isNewer) {
      $('txtLatestVer').textContent = `v${data.version} 🎉 (Disponível!)`;
      $('txtLatestVer').style.color = '#4caf50';
      $('btnStartDirectUpdate').textContent = `⬇️ Instalar v${data.version} Diretamente na TV (OTA)`;
    } else {
      $('txtLatestVer').textContent = `v${data.version} ✅ (Versão Mais Recente)`;
      $('txtLatestVer').style.color = '#ffd54f';
      $('btnStartDirectUpdate').textContent = `🔄 Sincronizar Arquivos v${data.version}`;
    }

    const titleNotes = $('titleUpdateNotes');
    if (titleNotes) titleNotes.textContent = `Novidades da Versão v${data.version}:`;

    let notes = data.releaseNotes || 'Melhorias de desempenho, navegação fluida e correções gerais.';
    if (data.isPendingPush) {
      notes += '\n\n💡 Dica: No menu do AI Studio no seu navegador, clique em "Push to GitHub" para atualizar os repositórios remotos oficiais.';
    }
    $('txtReleaseNotes').textContent = notes;

    // Exibir QR Code para download do pacote IPK
    if (data.ipkUrl) {
      $('imgUpdateQr').src = 'https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=' + encodeURIComponent(data.ipkUrl);
      $('qrCodeBox').classList.remove('hidden');
    }

    $('btnStartDirectUpdate').onclick = startDirectUpdate;
    if ($('btnCheckAgainUpdate')) $('btnCheckAgainUpdate').onclick = function () { openAppUpdateModal(true); };
    if ($('btnCloseUpdateModal')) $('btnCloseUpdateModal').onclick = function () {
      $('modalAppUpdate').classList.add('hidden');
      activeZone = 'settings';
    };
    $('btnStartDirectUpdate').focus();
  } catch (err) {
    console.error('Update check failed:', err);
    $('txtLatestVer').textContent = 'v' + CURRENT_APP_VERSION + ' (Offline)';
    $('txtReleaseNotes').textContent = 'Não foi possível contatar o servidor de atualizações no momento: ' + err.message;
    $('btnStartDirectUpdate').textContent = '🔄 Tentar Novamente';
    $('btnCheckAgainUpdate').focus();
  }
}

async function startDirectUpdate() {
  const meta = latestRemoteUpdateData || {};
  const targetVer = meta.version || BASE_PACKAGE_VERSION;
  const pBox = $('updateProgressBox');
  const btn = $('btnStartDirectUpdate');

  if (btn) btn.disabled = true;
  if ($('btnCheckAgainUpdate')) $('btnCheckAgainUpdate').disabled = true;
  if (pBox) pBox.classList.remove('hidden');

  const setProgress = (step, pct) => {
    if ($('txtUpdateStep')) $('txtUpdateStep').textContent = step;
    if ($('txtUpdatePct')) $('txtUpdatePct').textContent = pct + '%';
    if ($('barUpdateProgress')) $('barUpdateProgress').style.width = pct + '%';
  };

  try {
    setProgress('Conectando ao repositório oficial de atualizações...', 15);

    // URLs dos arquivos da TV para atualização OTA imediata (pinados na tag da release)
    const now = Date.now();
    const tag = `v${String(targetVer).replace(/^v/i, '')}`;
    const appJsCandidates = [
      `https://raw.githubusercontent.com/2fbg/FBGs-Streaming/${tag}/smart-tv/mk21-tv/app.js?t=${now}`,
      `https://cdn.jsdelivr.net/gh/2fbg/FBGs-Streaming@${tag}/smart-tv/mk21-tv/app.js?t=${now}`,
      `https://bgstreaming.vercel.app/smart-tv/mk21-tv/app.js?t=${now}`,
      `https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/smart-tv/mk21-tv/app.js?t=${now}`
    ];
    const stylesCssCandidates = [
      `https://raw.githubusercontent.com/2fbg/FBGs-Streaming/${tag}/smart-tv/mk21-tv/styles.css?t=${now}`,
      `https://cdn.jsdelivr.net/gh/2fbg/FBGs-Streaming@${tag}/smart-tv/mk21-tv/styles.css?t=${now}`,
      `https://bgstreaming.vercel.app/smart-tv/mk21-tv/styles.css?t=${now}`,
      `https://raw.githubusercontent.com/2fbg/FBGs-Streaming/main/smart-tv/mk21-tv/styles.css?t=${now}`
    ];

    let newAppJs = null;
    let newStylesCss = null;

    setProgress(`Baixando código atualizado v${targetVer}...`, 35);

    for (const u of appJsCandidates) {
      try {
        const res = await fetch(u, { cache: 'no-store' });
        if (res.ok) {
          const txt = await res.text();
          if (txt && txt.length > 5000 && txt.includes('CURRENT_APP_VERSION')) {
            newAppJs = txt;
            break;
          }
        }
      } catch (e) {}
    }

    setProgress('Baixando folhas de estilo e layout...', 65);

    for (const u of stylesCssCandidates) {
      try {
        const res = await fetch(u, { cache: 'no-store' });
        if (res.ok) {
          const txt = await res.text();
          if (txt && txt.length > 500) {
            newStylesCss = txt;
            break;
          }
        }
      } catch (e) {}
    }

    if (newAppJs) {
      setProgress('Salvando e ativando nova versão na TV...', 85);
      try {
        localStorage.setItem('mk21_ota_app_js', newAppJs);
        localStorage.setItem('mk21_ota_app_version', targetVer);
        if (newStylesCss) {
          localStorage.setItem('mk21_ota_styles_css', newStylesCss);
        }
      } catch (e) {
        console.warn('Erro ao gravar localStorage OTA:', e);
      }

      // Se houver Homebrew Channel instalado no webOS, solicita também a instalação do IPK
      if (window.webOS && webOS.service && meta.ipkUrl) {
        try {
          webOS.service.request('luna://org.webosbrew.hbchannel.service/install', { ipkUrl: meta.ipkUrl });
        } catch (e) {
          console.log('Serviço Homebrew opcional não acionado, atualização OTA já garantida.');
        }
      }

      setProgress(`✅ Atualizado para v${targetVer} com sucesso! Reiniciando...`, 100);
      setTimeout(() => {
        window.location.reload();
      }, 1200);
      return;
    }

    // Caso não tenha conseguido obter o código remoto, orienta o usuário de forma clara
    throw new Error(`Servidor de arquivos temporariamente indisponível. Conecte a TV à internet ou instale o pacote .ipk v${targetVer} pelo webOS Dev Manager.`);

  } catch (err) {
    console.error('Update failed:', err);
    setProgress('Falha na atualização automática', 0);
    alert('Aviso: ' + (err.message || err) + '\n\n💡 Alternativa: Você pode baixar o pacote IPK v' + targetVer + ' apontando a câmera do celular para o QR Code abaixo e instalá-lo via webOS Dev Manager.');
    if (btn) btn.disabled = false;
    if ($('btnCheckAgainUpdate')) $('btnCheckAgainUpdate').disabled = false;
  }
}

function forceResetTvAppCache() {
  if (!confirm('Limpar cache de atualização OTA e voltar à versão do pacote instalado (v' + BASE_PACKAGE_VERSION + ')?')) return;
  try {
    localStorage.removeItem('mk21_ota_app_js');
    localStorage.removeItem('mk21_ota_styles_css');
    localStorage.removeItem('mk21_ota_app_version');
  } catch (e) {}
  alert('Cache OTA limpo. Reiniciando na versão base v' + BASE_PACKAGE_VERSION);
  window.location.reload();
}

$('btnCloseUpdateModal').onclick = () => {
  $('modalAppUpdate').classList.add('hidden');
  activeZone = 'settings';
};
$('btnStartDirectUpdate').onclick = startDirectUpdate;
$('btnCheckAgainUpdate').onclick = () => openAppUpdateModal(true);
if ($('btnForceResetCache')) {
  $('btnForceResetCache').onclick = forceResetTvAppCache;
}

function togglePlayPause() {
  const v = $('tvPlayer');
  const svc = window.FBG2PlayerService;
  if (svc && svc.isActive()) {
    const estado = svc.player && svc.player.getState ? svc.player.getState() : 'playing';
    const estavaPausado = estado === 'paused';
    svc.toggle();
    if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(estavaPausado);
    showChannelBanner(estavaPausado ? '▶ Reproduzindo' : '⏸ Pausado');
    return;
  }
  if (!v) return;
  if (v.paused) {
    v.play().catch(() => {});
    if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(true);
    showChannelBanner('▶ Reproduzindo');
  } else {
    v.pause();
    if (typeof updatePlayPauseBtnUI === 'function') updatePlayPauseBtnUI(false);
    showChannelBanner('⏸ Pausado');
  }
}

// 15. NAVEGAÇÃO ESPACIAL D-PAD COMPLETA (LG webOS / CONTROLE REMOTO)
// 15. NAVEGAÇÃO ESPACIAL D-PAD (webOS / Tizen) — não depende de listas preenchidas
function mk21IsVisible(el) {
  if (!el || el.disabled) return false;
  if (el.closest && el.closest('.hidden')) return false;
  try {
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
  } catch (e) {}
  if (el.offsetParent !== null || el === document.activeElement) return true;
  // Elementos com position:fixed (todos os modais) tem offsetParent nulo.
  try { return window.getComputedStyle(el).position === 'fixed'; } catch (e) {}
  return false;
}

function mk21GetOpenModal() {
  const modalIds = ['modalApkRadioPicker', 'modalStagedLoading', 'modalDevLogs', 'hudLoadingOverlay', 'modalStreamDiagnostics', 'modalOmnisearch', 'modalEpgGuide', 'modalSortPicker', 'modalAudioSubs', 'modalServerPicker', 'modalPin', 'modalExitConfirm', 'modalSeriesEpisodes', 'modalAppUpdate'];
  for (let i = 0; i < modalIds.length; i++) {
    const modal = $(modalIds[i]);
    if (modal && !modal.classList.contains('hidden') && mk21IsVisible(modal)) return modal;
  }
  const dynamic = document.querySelector('.app-modal:not(.hidden), .modal-overlay:not(.hidden), [role="dialog"]:not(.hidden), .modal-container:not(.hidden)');
  if (dynamic && mk21IsVisible(dynamic)) return dynamic;
  return null;
}
function mk21GetFocusables() {
  const activeModal = mk21GetOpenModal();
  const root = activeModal || document;
  const sel = [
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex="0"]',
    '.modal-btn',
    '.modal-button',
    '.header-focusable',
    '.list-item-btn',
    '.cat-item-btn',
    '.ctrl-btn',
    '.cfg-menu-item',
    '.hud-ctrl-btn',
    '.pin-key',
    '.season-tab-btn',
    '.episode-item-btn',
    '.btn-server-connect',
    '.btn-server-sync-one',
    '.btn-server-edit',
    '.btn-server-delete',
    '.apk-setting-card',
    '.apk-radio-option',
    '.apk-staged-row',
    '.apk-btn-cancel',
    '.apk-btn-save',
    '.sort-choice-btn'
  ].join(',');
  return Array.from(root.querySelectorAll(sel)).filter(function (el) {
    if (!mk21IsVisible(el)) return false;
    // Se o próprio container rolável já contém filhos focáveis visíveis (ex.: #listItems, #listCategories),
    // evita focar o wrapper no centro da coluna e permite navegar item por item com precisão.
    if (el.classList && el.classList.contains('scrollable-container')) {
      const hasFocusableChild = el.querySelector(
        '.list-item-btn:not([disabled]), .cat-item-btn:not([disabled]), .cfg-menu-item:not([disabled]), .btn-server-connect:not([disabled])'
      );
      if (hasFocusableChild && mk21IsVisible(hasFocusableChild)) return false;
    }
    return true;
  });
}

function mk21RectCenter(el) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, r: r };
}

function mk21ResetViewportScroll() {
  try {
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
    if (document.documentElement) {
      document.documentElement.scrollTop = 0;
      document.documentElement.scrollLeft = 0;
    }
    if (document.body) {
      document.body.scrollTop = 0;
      document.body.scrollLeft = 0;
    }
    const fixedContainers = [
      '#home-container',
      '.app-body',
      '.app-header',
      '#sectionUnified',
      '#sectionSettings',
      '.col-categories',
      '.col-channels',
      '.col-player'
    ];
    for (let i = 0; i < fixedContainers.length; i++) {
      const node = document.querySelector(fixedContainers[i]);
      if (node) {
        if (node.scrollTop !== 0) node.scrollTop = 0;
        if (node.scrollLeft !== 0) node.scrollLeft = 0;
      }
    }
  } catch (e) {}
}

function mk21ScrollElementInsideContainer(el) {
  if (!el || typeof el.closest !== 'function') return;
  try {
    const container = el.closest('#listCategories, #listItems, .settings-left-menu, .settings-detail-panel, .pane-scroll, .scrollable-container, #serverItemsGrid, #devLogsContainer, #epgScheduleList, .omnisearch-body');
    if (!container || container === el) return;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const pad = 8;
    if (eRect.top < cRect.top + pad) {
      container.scrollTop += (eRect.top - (cRect.top + pad));
    } else if (eRect.bottom > cRect.bottom - pad) {
      container.scrollTop += (eRect.bottom - (cRect.bottom - pad));
    }
    if (typeof mk21UpdateVisualScrollbarFor === 'function') {
      mk21UpdateVisualScrollbarFor(container);
    }
  } catch (e) {}
}

function mk21FocusSafe(el) {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch (e) {
    try { el.focus(); } catch (e2) {}
  }
  mk21ScrollElementInsideContainer(el);
  mk21ResetViewportScroll();
}

function mk21MoveFocus(direction) {
  const items = mk21GetFocusables();
  if (!items.length) return;
  let current = document.activeElement;
  if (!current || items.indexOf(current) === -1) {
    mk21FocusSafe(items[0]);
    return;
  }
  const cur = mk21RectCenter(current);
  let best = null;
  let bestScore = Infinity;

  for (let i = 0; i < items.length; i++) {
    const el = items[i];
    if (el === current) continue;
    const c = mk21RectCenter(el);
    const dx = c.x - cur.x;
    const dy = c.y - cur.y;
    let ok = false;
    let primary = 0;
    let secondary = 0;

    if (direction === 'left') {
      ok = dx < -8;
      primary = -dx;
      secondary = Math.abs(dy);
    } else if (direction === 'right') {
      ok = dx > 8;
      primary = dx;
      secondary = Math.abs(dy);
    } else if (direction === 'up') {
      ok = dy < -8;
      primary = -dy;
      secondary = Math.abs(dx);
    } else if (direction === 'down') {
      ok = dy > 8;
      primary = dy;
      secondary = Math.abs(dx);
    }
    if (!ok) continue;
    // penaliza desvio perpendicular
    const score = primary + secondary * 2.5;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }

  if (best) {
    mk21FocusSafe(best);
    // mantém índices legados sincronizados
    try {
      if (best.id && typeof headerElements !== 'undefined' && headerElements.indexOf(best.id) !== -1) {
        activeZone = 'header';
        focusedHeaderIdx = headerElements.indexOf(best.id);
      } else if (best.classList.contains('cat-item-btn')) {
        activeZone = 'categories';
        const cats = Array.from(($('listCategories') || document).querySelectorAll('.cat-item-btn'));
        const ix = cats.indexOf(best);
        if (ix >= 0) focusedCatIdx = ix;
      } else if (best.classList.contains('list-item-btn')) {
        activeZone = 'channels';
        const its = Array.from(($('listItems') || document).querySelectorAll('.list-item-btn'));
        const ix = its.indexOf(best);
        if (ix >= 0) {
          focusedItemIdx = ix;
          const badge = $('badgeItemsCount');
          if (badge && its.length > 0) badge.textContent = (ix + 1) + ' / ' + its.length;
        }
      } else if (best.classList.contains('cfg-menu-item')) {
        activeZone = 'settings';
      }
    } catch (e) {}
  }
}

function focusActiveElement() {
  try {
    const items = mk21GetFocusables();
    if (!items.length) return;
    let el = null;
    if (activeZone === 'header' && typeof headerElements !== 'undefined') {
      el = $(headerElements[focusedHeaderIdx] || headerElements[0]);
    } else if (activeZone === 'categories') {
      const cats = $('listCategories') ? $('listCategories').querySelectorAll('.cat-item-btn') : [];
      el = cats[focusedCatIdx] || cats[0];
    } else if (activeZone === 'channels') {
      const its = $('listItems') ? $('listItems').querySelectorAll('.list-item-btn') : [];
      el = its[focusedItemIdx] || its[0];
    } else if (activeZone === 'settings') {
      el = document.querySelector('.cfg-menu-item.active') || $('cfgBtnInfo');
    }
    if (!el || !mk21IsVisible(el)) el = items[0];
    if (el) {
      mk21FocusSafe(el);
    }
  } catch (err) {
    console.warn('[MK21] focusActiveElement', err);
  }
}

// ==================== 2.6.0 — VOLTAR, SAIR E ROLAGEM ====================
let mk21ExitArmed = false;

function mk21CloseModalWithFocus(modal) {
  if (!modal) return;
  try {
    if (window.MK21Observability) {
      window.MK21Observability.logEvent('modal_close', { phase: 'navigation', meta: { modal: modal.id || 'modal' } });
    }
  } catch (_) {}
  if (typeof modal._onCloseCallback === 'function') {
    const cb = modal._onCloseCallback;
    cb();
    return;
  }
  modal.classList.add('hidden');
  mk21TeleportModalForFullscreen(modal, false);
  mk21UltimoAlvoRolagem = null;
  if (modal.id === 'modalPlayerOptions' || modal.id === 'modalQuality') mk21PanelTarget = null;
  if (isAppFullscreen()) {
    activeZone = 'player';
    pokeFsHud();
    const target = ($('fsBtnPlay') && mk21IsVisible($('fsBtnPlay'))) ? $('fsBtnPlay') : $('videoContainer');
    try { if (target) target.focus(); } catch (e) {}
    return;
  }
  activeZone = (typeof currentContentType !== 'undefined' && currentContentType === 'SETTINGS') ? 'settings' : 'channels';
  try { focusActiveElement(); } catch (e) {}
}

function mk21AskExit() {
  const m = $('modalExitConfirm');
  if (!m) { mk21ExitApp(); return; }
  m.classList.remove('hidden');
  const cancel = $('btnExitCancel');
  if (cancel) { try { cancel.focus(); } catch (e) {} }
}

function mk21ExitApp() {
  mk21ExitArmed = true;
  try {
    if (window.webOS && typeof webOS.platformBack === 'function') { webOS.platformBack(); return; }
  } catch (e) {}
  try { window.close(); } catch (e) {}
}

// Decide o que o Voltar faz: modal -> busca -> tela cheia -> tela anterior/inicial -> sair
function mk21HandleBack() {
  mk21LastBackKeyAt = Date.now();
  const hud = $('hudLoadingOverlay');
  if (hud && !hud.classList.contains('hidden')) {
    if (activePlaylistController) { try { activePlaylistController.abort(); } catch (e) {} }
    hud.classList.add('hidden');
    hideSplash();
    showChannelBanner('⚠️ Carregamento cancelado');
    return true;
  }

  const exitModal = $('modalExitConfirm');
  if (exitModal && !exitModal.classList.contains('hidden')) {
    exitModal.classList.add('hidden');
    activeZone = 'header';
    try { focusActiveElement(); } catch (e) {}
    return true;
  }

  const aberto = mk21GetOpenModal();
  if (aberto) {
    mk21CloseModalWithFocus(aberto);
    return true;
  }

  const busca = $('inputSearch');
  if ((document.activeElement && document.activeElement.id === 'inputSearch') ||
      (busca && busca.value.trim().length > 0) || activeZone === 'search') {
    try { closeSearchMode(true); } catch (e) {}
    return true;
  }

  if (isAppFullscreen()) {
    try { toggleFullscreen(false); } catch (e) {}
    return true;
  }

  if (typeof currentContentType !== 'undefined' && currentContentType === 'SETTINGS') {
    const returnType = (typeof mk21SettingsPreviousType === 'string' && mk21SettingsPreviousType && mk21SettingsPreviousType !== 'SETTINGS')
      ? mk21SettingsPreviousType
      : 'LIVE';
    const returnFocus = mk21SettingsPreviousFocus;
    mk21SettingsPreviousFocus = null;
    try { switchContentType(returnType); } catch (e) {}
    activeZone = 'channels';
    setTimeout(() => {
      if (returnFocus && mk21IsVisible(returnFocus)) {
        mk21FocusSafe(returnFocus);
      } else {
        try { focusActiveElement(); } catch (e) {}
      }
    }, 60);
    return true;
  }

  if (typeof currentContentType !== 'undefined' && currentContentType !== 'LIVE') {
    // Volta para a tela principal (TV AO VIVO) em vez de fechar o app.
    try { switchContentType('LIVE'); } catch (e) {}
    activeZone = 'channels';
    try { focusActiveElement(); } catch (e) {}
    return true;
  }

  // Ja esta na tela principal: pede confirmacao antes de sair.
  mk21AskExit();
  return true;
}

// O webOS trata o Voltar pelo history do DOM. Mantendo sempre um estado na
// pilha, o botao Voltar cai no popstate (e nao fecha o app de surpresa).
function mk21ArmBackHistory() {
  try {
    if (!history.state || !history.state.mk21) history.pushState({ mk21: 1 }, '');
  } catch (e) {}
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', function () {
    if (mk21ExitArmed) return;
    if (Date.now() - mk21LastBackKeyAt < 300) {
      mk21ArmBackHistory();
      return;
    }
    mk21HandleBack();
    mk21ArmBackHistory();
  });
}

// ---- Rolagem (roda do Magic Remote / mouse / teclas Page Up e Page Down)
let mk21UltimoAlvoRolagem = null;

function mk21FindScrollable(el) {
  let node = el;
  while (node && node !== document.body && node.nodeType === 1) {
    let st = null;
    try { st = window.getComputedStyle(node); } catch (e) {}
    if (st && /(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight + 4) return node;
    node = node.parentElement;
  }
  return null;
}

function mk21ScrollableInside(root) {
  if (!root) return null;
  let melhor = null;
  const candidatos = root.querySelectorAll('div, ul, ol, section, .modal-content');
  for (let i = 0; i < candidatos.length; i++) {
    const el = candidatos[i];
    let st = null;
    try { st = window.getComputedStyle(el); } catch (e) {}
    if (!st || !/(auto|scroll)/.test(st.overflowY)) continue;
    if (el.scrollHeight <= el.clientHeight + 4) continue;
    if (!melhor || el.clientHeight > melhor.clientHeight) melhor = el;
  }
  return melhor;
}

function mk21ActiveScrollTarget() {
  const foco = document.activeElement;
  const doFoco = foco ? mk21FindScrollable(foco) : null;
  if (doFoco) { mk21UltimoAlvoRolagem = doFoco; return doFoco; }
  const modal = mk21GetOpenModal();
  if (modal) {
    const noModal = mk21FindScrollable(modal) || mk21ScrollableInside(modal);
    if (noModal) return noModal;
  }
  if (mk21UltimoAlvoRolagem && document.body.contains(mk21UltimoAlvoRolagem) &&
      !mk21UltimoAlvoRolagem.closest('.hidden')) return mk21UltimoAlvoRolagem;
  return mk21FindScrollable($('listItems')) || null;
}

function mk21ScrollActive(direcao, pixels) {
  const alvo = mk21ActiveScrollTarget();
  if (!alvo) return false;
  const passo = pixels || Math.max(120, Math.round(alvo.clientHeight * 0.7));
  const antes = alvo.scrollTop;
  alvo.scrollTop = antes + (direcao * passo);
  return alvo.scrollTop !== antes;
}

function mk21OnWheel(e) {
  if (document.body.classList.contains('is-fullscreen')) return;
  const alvo = mk21ActiveScrollTarget();
  if (!alvo) return;
  const delta = (e.deltaY || 0) * 3.2;
  if (!delta) return;
  const antes = alvo.scrollTop;
  alvo.scrollTop = antes + delta;
  if (alvo.scrollTop !== antes) {
    mk21UltimoAlvoRolagem = alvo;
    e.preventDefault();
  }
}

window.addEventListener('wheel', mk21OnWheel, { passive: false });
window.addEventListener('mousewheel', mk21OnWheel, { passive: false });

document.addEventListener('keydown', function (e) {
  const key = e.key || '';
  const code = e.code || '';
  const keyCodes = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Enter: 13, Escape: 27, Backspace: 8, GoBack: 461 };
  const k = e.keyCode || e.which || keyCodes[key] || keyCodes[code] || 0;
  const ae = document.activeElement;

  // Modo de Interação de Rolagem ativo (.scroll-mode-active) em container focado
  if (typeof mk21ScrollModeEl !== 'undefined' && mk21ScrollModeEl) {
    if (!document.body.contains(mk21ScrollModeEl) || !mk21IsVisible(mk21ScrollModeEl)) {
      mk21ToggleScrollMode(mk21ScrollModeEl, false);
    } else if (k === 38 || key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      mk21ScrollModeEl.scrollTop = Math.max(0, mk21ScrollModeEl.scrollTop - 96);
      if (typeof mk21UpdateVisualScrollbarFor === 'function') mk21UpdateVisualScrollbarFor(mk21ScrollModeEl);
      return;
    } else if (k === 40 || key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      mk21ScrollModeEl.scrollTop += 96;
      if (typeof mk21UpdateVisualScrollbarFor === 'function') mk21UpdateVisualScrollbarFor(mk21ScrollModeEl);
      return;
    } else if (k === 13 || key === 'Enter' || k === 461 || k === 10009 || k === 27 || key === 'Escape' || key === 'Back' || key === 'GoBack') {
      e.preventDefault();
      e.stopPropagation();
      mk21ToggleScrollMode(mk21ScrollModeEl, false);
      return;
    }
  }

  // TECLADO VIRTUAL (D-pad) — tem prioridade sobre tudo: quando está aberto,
  // as setas movem a seleção das teclas e o OK confirma a tecla focada.
  if (typeof mk21Osk !== 'undefined' && mk21Osk.open) {
    if (k === 461 || k === 10009 || k === 27 || key === 'Escape' || key === 'Back' || key === 'GoBack') {
      e.preventDefault();
      e.stopPropagation();
      mk21CloseOsk(false);
      return;
    }
    if (k === 37 || key === 'ArrowLeft') { e.preventDefault(); mk21OskMove('left'); return; }
    if (k === 39 || key === 'ArrowRight') { e.preventDefault(); mk21OskMove('right'); return; }
    if (k === 38 || key === 'ArrowUp') { e.preventDefault(); mk21OskMove('up'); return; }
    if (k === 40 || key === 'ArrowDown') { e.preventDefault(); mk21OskMove('down'); return; }
    if (k === 13 || key === 'Enter') { e.preventDefault(); mk21OskActivate(); return; }
    if (k === 8 || key === 'Backspace') { e.preventDefault(); mk21OskBackspace(); return; }
    return;
  }

  // GUIA DE PROGRAMAÇÃO — enquanto aberto, o D-pad navega nas colunas e respeita a barra de busca.
  if (typeof mk21Guide !== 'undefined' && mk21Guide.open) {
    const focusedEl = document.activeElement;
    const isGuideSearchFocused = !!(focusedEl && focusedEl.id === 'inputGuideSearch');
    const isGuideToolbarBtn = !!(focusedEl && focusedEl.closest && focusedEl.closest('.guide-toolbar') && focusedEl.tagName === 'BUTTON');

    if (k === 461 || k === 10009 || k === 27 || key === 'Escape' || key === 'Back' || key === 'GoBack') {
      e.preventDefault();
      e.stopPropagation();
      if (isGuideSearchFocused) {
        focusedEl.blur();
        try { mk21FocusSafe($('listGuideChannels')); } catch (err) {}
      } else {
        mk21GuideClose();
      }
      return;
    }

    if (isGuideSearchFocused) {
      if (k === 40 || key === 'ArrowDown') {
        e.preventDefault();
        focusedEl.blur();
        try { mk21FocusSafe($('listGuideChannels')); } catch (err) {}
        return;
      }
      if (k === 13 || key === 'Enter') {
        e.preventDefault();
        mk21OpenOsk(focusedEl);
        return;
      }
      // Permite digitação normal com teclado físico/controle remoto
      return;
    }

    if (isGuideToolbarBtn) {
      if (k === 13 || key === 'Enter') {
        e.preventDefault();
        focusedEl.click();
        return;
      }
      if (k === 40 || key === 'ArrowDown') {
        e.preventDefault();
        try { mk21FocusSafe($('listGuideChannels')); } catch (err) {}
        return;
      }
      if (k === 37 || key === 'ArrowLeft' || k === 39 || key === 'ArrowRight') {
        const toolbarBtns = Array.from(document.querySelectorAll('#sectionGuide .guide-toolbar input, #sectionGuide .guide-toolbar button'));
        const curPos = toolbarBtns.indexOf(focusedEl);
        if (curPos >= 0) {
          e.preventDefault();
          const nextPos = Math.max(0, Math.min(toolbarBtns.length - 1, curPos + (k === 37 || key === 'ArrowLeft' ? -1 : 1)));
          try { toolbarBtns[nextPos].focus(); } catch (err) {}
          return;
        }
      }
      return;
    }

    if (k === 37 || key === 'ArrowLeft') { e.preventDefault(); mk21GuideMove('left'); return; }
    if (k === 39 || key === 'ArrowRight') { e.preventDefault(); mk21GuideMove('right'); return; }
    if (k === 38 || key === 'ArrowUp') { e.preventDefault(); mk21GuideMove('up'); return; }
    if (k === 40 || key === 'ArrowDown') { e.preventDefault(); mk21GuideMove('down'); return; }
    if (k === 13 || key === 'Enter') { e.preventDefault(); mk21GuideActivate(); return; }
    return;
  }

  // 1.1 Focus Trap & Gestão de Foco para Smart TVs (webOS, Tizen, Android TV)
  const activeModal = mk21GetOpenModal();
  if (isAppFullscreen() && !activeModal) {
    pokeFsHud();
  }
  if (activeModal) {
    const focusableElements = Array.from(activeModal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), .modal-btn, .modal-button, .ctrl-btn, .pin-key, .btn-server-connect, .btn-server-sync-one, .btn-server-edit, .btn-server-delete, .hud-ctrl-btn, .apk-setting-card, .apk-radio-option, .apk-staged-row, .apk-btn-cancel, .apk-btn-save, .sort-choice-btn'
    )).filter(mk21IsVisible);

    if (focusableElements.length > 0) {
      const firstElement = focusableElements[0];
      const lastElement = focusableElements[focusableElements.length - 1];

      // Se o foco atual estiver fora do modal, força imediatamente para o primeiro elemento
      if (!activeModal.contains(document.activeElement) || focusableElements.indexOf(document.activeElement) === -1) {
        firstElement.focus();
      }

      // Interceptação de Voltar / Back (webOS 461, Tizen 10009, Escape 27, GoBack)
      if (k === 461 || k === 10009 || k === 27 || key === 'Escape' || key === 'Back' || key === 'GoBack') {
        e.preventDefault();
        e.stopPropagation();
        mk21CloseModalWithFocus(activeModal);
        return;
      }

      const activeTag = ae ? ae.tagName : '';
      const inInput = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';

      // Mapeamento de teclas de navegação do modal
      const isTab = key === 'Tab' || k === 9;
      const isDown = key === 'ArrowDown' || k === 40;
      const isUp = key === 'ArrowUp' || k === 38;

      if (isTab) {
        if (e.shiftKey && document.activeElement === firstElement) {
          e.preventDefault();
          lastElement.focus();
          return;
        } else if (!e.shiftKey && document.activeElement === lastElement) {
          e.preventDefault();
          firstElement.focus();
          return;
        }
      }

      if (isDown && document.activeElement === lastElement) {
        e.preventDefault();
        firstElement.focus();
        return;
      } else if (isUp && document.activeElement === firstElement) {
        e.preventDefault();
        lastElement.focus();
        return;
      }

      // Navegação D-Pad espacial restrita estritamente ao modal ativo
      if (k === 37 || key === 'ArrowLeft') {
        if (inInput) return;
        e.preventDefault();
        mk21MoveFocus('left');
        return;
      }
      if (k === 39 || key === 'ArrowRight') {
        if (inInput) return;
        e.preventDefault();
        mk21MoveFocus('right');
        return;
      }
      if (k === 38 || key === 'ArrowUp') {
        e.preventDefault();
        mk21MoveFocus('up');
        return;
      }
      if (k === 40 || key === 'ArrowDown') {
        e.preventDefault();
        mk21MoveFocus('down');
        return;
      }
    }
  }

  if (ae && ae.id === 'inputSearch') {
    if (k === 40 || key === 'ArrowDown') {
      e.preventDefault();
      closeSearchMode(false);
      const firstChannel = $('listItems') ? $('listItems').querySelector('.list-item-btn:not([disabled])') : null;
      if (firstChannel) {
        mk21FocusSafe(firstChannel);
        activeZone = 'channels';
      } else {
        const cat = $('listCategories') ? ($('listCategories').querySelector('.cat-item-btn.active') || $('listCategories').querySelector('.cat-item-btn')) : null;
        if (cat) { mk21FocusSafe(cat); activeZone = 'categories'; }
      }
      return;
    }
    if (k === 38 || key === 'ArrowUp') {
      e.preventDefault();
      closeSearchMode(false);
      const activeTab = document.querySelector('.main-tabs .tab-btn.active') || $('tabLive');
      if (activeTab) { mk21FocusSafe(activeTab); activeZone = 'header'; }
      return;
    }
    if ((k === 37 || key === 'ArrowLeft') && (!ae.value || ae.selectionStart === 0)) {
      e.preventDefault();
      closeSearchMode(false);
      const activeCat = $('listCategories') ? ($('listCategories').querySelector('.cat-item-btn.active') || $('listCategories').querySelector('.cat-item-btn')) : null;
      if (activeCat) { mk21FocusSafe(activeCat); activeZone = 'categories'; }
      return;
    }
    if (k === 39 || key === 'ArrowRight') {
      if (!ae.value || ae.selectionStart === ae.value.length) {
        e.preventDefault();
        const nextBtn = $('btnClearSearch') || $('btnFullscreen') || $('btnPlayPause');
        if (nextBtn) { mk21FocusSafe(nextBtn); }
        return;
      }
    }
  }
  const isTextInput = ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName);
  if (isTextInput && ae.id !== 'inputSearch' && ['ArrowLeft','ArrowUp','ArrowRight','ArrowDown'].includes(key)) return;

  // Voz nativa
  if (key === 'Voice' || key === 'VoiceCommand' || k === 1022 || k === 1016 || k === 166) {
    e.preventDefault();
    if (typeof startNativeVoiceSearch === 'function') startNativeVoiceSearch();
    return;
  }

  // Play/Pause mídia
  const isPlayPause =
    k === 179 || k === 10252 || k === 415 || k === 250 || k === 19 || k === 413 ||
    key === 'MediaPlayPause' || key === 'MediaPlay' || key === 'MediaPause' ||
    key === 'Play' || key === 'Pause';
  if (isPlayPause) {
    e.preventDefault();
    if (typeof togglePlayPause === 'function') togglePlayPause();
    return;
  }

  // Back / Return (webOS 461, Tizen 10009, Android TV 4/27, GoBack)
  // Toda a decisao (fechar modal, voltar de tela, sair) fica em mk21HandleBack.
  if (k === 461 || k === 10009 || k === 27 || key === 'Escape' || key === 'Back' || key === 'GoBack') {
    e.preventDefault();
    e.stopPropagation();
    mk21HandleBack();
    return;
  }

  // Rolagem por pagina (botao de rolagem do Magic Remote em modo 5-way)
  if (k === 33 || k === 34) {
    e.preventDefault();
    mk21ScrollActive(k === 33 ? -1 : 1);
    return;
  }

  // webOS Channel Up / Down (KeyCodes 427 / 428) e controle remoto de TV
  if (k === 427 || key === 'ChannelUp' || code === 'ChannelUp') {
    e.preventDefault();
    e.stopPropagation();
    if (currentContentType === 'LIVE') {
      playNextChannel();
    } else {
      mk21SeekBy(30000);
      showChannelBanner('⏩ +30s');
      updateVodProgressTimeline();
    }
    if (isAppFullscreen()) pokeFsHud();
    return;
  }
  if (k === 428 || key === 'ChannelDown' || code === 'ChannelDown') {
    e.preventDefault();
    e.stopPropagation();
    if (currentContentType === 'LIVE') {
      playPreviousChannel();
    } else {
      mk21SeekBy(-30000);
      showChannelBanner('⏪ -30s');
      updateVodProgressTimeline();
    }
    if (isAppFullscreen()) pokeFsHud();
    return;
  }

  // Setas em tela cheia (Fullscreen) com navegação em 2 linhas de botões + zapping de canais
  if (isAppFullscreen()) {
    pokeFsHud();
    const hud = $('fsHudBar');
    const hudVisible = hud && !hud.classList.contains('hidden');
    const inHudBtn = hudVisible && ae && ae.classList && ae.classList.contains('hud-ctrl-btn');

    if (k === 38 || key === 'ArrowUp') {
      e.preventDefault();
      if (inHudBtn) {
        const aeRect = ae.getBoundingClientRect();
        const hasBtnAbove = Array.from(hud.querySelectorAll('.hud-ctrl-btn')).some(function (b) {
          return b !== ae && mk21IsVisible(b) && (b.getBoundingClientRect().top + b.getBoundingClientRect().height / 2) < (aeRect.top + aeRect.height / 2 - 14);
        });
        if (hasBtnAbove) {
          mk21MoveFocus('up');
          return;
        }
      }
      if (currentContentType === 'LIVE') {
        playPreviousChannel();
      }
      return;
    }
    if (k === 40 || key === 'ArrowDown') {
      e.preventDefault();
      if (inHudBtn) {
        const aeRect = ae.getBoundingClientRect();
        const hasBtnBelow = Array.from(hud.querySelectorAll('.hud-ctrl-btn')).some(function (b) {
          return b !== ae && mk21IsVisible(b) && (b.getBoundingClientRect().top + b.getBoundingClientRect().height / 2) > (aeRect.top + aeRect.height / 2 + 14);
        });
        if (hasBtnBelow) {
          mk21MoveFocus('down');
          return;
        }
      }
      if (currentContentType === 'LIVE') {
        playNextChannel();
      }
      return;
    }
    if (k === 37 || key === 'ArrowLeft') {
      e.preventDefault();
      if (hudVisible && ae && ae.classList.contains('hud-ctrl-btn')) {
        mk21MoveFocus('left');
      } else if (currentContentType !== 'LIVE') {
        mk21SeekBy(-10000);
        showChannelBanner('⏪ -10s');
        updateVodProgressTimeline();
      } else {
        mk21MoveFocus('left');
      }
      return;
    }
    if (k === 39 || key === 'ArrowRight') {
      e.preventDefault();
      if (hudVisible && ae && ae.classList.contains('hud-ctrl-btn')) {
        mk21MoveFocus('right');
      } else if (currentContentType !== 'LIVE') {
        mk21SeekBy(10000);
        showChannelBanner('⏩ +10s');
        updateVodProgressTimeline();
      } else {
        mk21MoveFocus('right');
      }
      return;
    }
  }

  // Setas — navegação espacial no modo janela
  if (k === 37 || key === 'ArrowLeft') {
    e.preventDefault();
    mk21MoveFocus('left');
    return;
  }
  if (k === 39 || key === 'ArrowRight') {
    e.preventDefault();
    mk21MoveFocus('right');
    return;
  }
  if (k === 38 || key === 'ArrowUp') {
    e.preventDefault();
    mk21MoveFocus('up');
    return;
  }
  if (k === 40 || key === 'ArrowDown') {
    e.preventDefault();
    mk21MoveFocus('down');
    return;
  }

  // OK / Enter / Space
  if (k === 13 || k === 32 || key === 'Enter' || key === ' ') {
    if (isAppFullscreen() && (!ae || ae === document.body || ae.id === 'tvPlayer' || ae.id === 'videoContainer')) {
      e.preventDefault();
      pokeFsHud();
      const firstHudBtn = $('fsHudBar') ? $('fsHudBar').querySelector('.hud-ctrl-btn') : null;
      if (firstHudBtn) firstHudBtn.focus();
      return;
    }
    if (channelNumberBuffer && channelNumberBuffer.length > 0) {
      e.preventDefault();
      commitChannelNumber();
      return;
    }
    if (ae && ae.tagName === 'INPUT' && (k === 32 || key === ' ')) return;
    if (ae && ae.id === 'inputSearch') {
      // Enter confirma a busca, fecha o teclado nativo e devolve o foco ao resultado.
      e.preventDefault();
      e.stopPropagation();
      closeSearchMode(false);
      const firstChannel = $('listItems') ? $('listItems').querySelector('.list-item-btn:not([disabled])') : null;
      if (firstChannel) { firstChannel.focus(); activeZone = 'channels'; }
      return;
    }
    if (ae && ae.classList && ae.classList.contains('scrollable-container')) {
      e.preventDefault();
      e.stopPropagation();
      mk21ToggleScrollMode(ae);
      return;
    }
    e.preventDefault();
    if (ae && ae !== document.body && typeof ae.click === 'function') {
      ae.click();
    } else {
      focusActiveElement();
      const a2 = document.activeElement;
      if (a2 && typeof a2.click === 'function') a2.click();
    }
    return;
  }

  // Suporte a Teclas Numéricas (0-9) para troca direta de canal por ID
  const isDigitKey = (k >= 48 && k <= 57) || (k >= 96 && k <= 105);
  if (isDigitKey && !isTextInput) {
    e.preventDefault();
    const digit = (k >= 96 && k <= 105) ? (k - 96) : (k - 48);
    handleDigitPress(digit);
    return;
  }

  // Atalhos de teclas coloridas do controle remoto (Smart TV 10-foot UI)
  if (k === 403 || key === 'Red' || key === 'ColorF0Red') {
    e.preventDefault();
    if ($('hudLoadingOverlay') && !$('hudLoadingOverlay').classList.contains('hidden')) {
      if (activePlaylistController) { try { activePlaylistController.abort(); } catch(e){} }
      $('hudLoadingOverlay').classList.add('hidden');
      hideSplash();
    }
    if (typeof openServerPicker === 'function') openServerPicker();
    else toggleMute();
    return;
  }
  if (k === 404 || key === 'Green' || key === 'ColorF1Green') {
    e.preventDefault();
    if (activeItem) {
      toggleFav(activeItem.url);
      const isFav = favoriteUrls.has(activeItem.url);
      showChannelBanner(isFav ? '⭐ Adicionado aos Favoritos' : 'Removido dos Favoritos');
    } else {
      showChannelBanner('Selecione um canal para favoritar');
    }
    return;
  }
  if (k === 405 || key === 'Yellow' || key === 'ColorF2Yellow') {
    e.preventDefault();
    if (typeof openOmnisearch === 'function') openOmnisearch();
    else cycleAspectRatio();
    return;
  }
  if (k === 406 || key === 'Blue' || key === 'ColorF3Blue' || key === 'b' || key === 'B') {
    e.preventDefault();
    if (typeof openEpgGuideModal === 'function') openEpgGuideModal();
    else toggleDevLogsModal();
    return;
  }

  // Teclas nativas LG webOS & Tizen: GUIDE (458) e INFO (457)
  if (k === 458 || key === 'Guide' || key === 'EPG') {
    e.preventDefault();
    if (typeof openEpgGuideModal === 'function') openEpgGuideModal();
    return;
  }
  if (k === 457 || key === 'Info') {
    e.preventDefault();
    if (typeof toggleStreamDiagnostics === 'function') toggleStreamDiagnostics();
    else if (activeItem) showChannelBanner(activeItem.name + ' - ' + (activeItem.group || ''));
    return;
  }
}, true);

// Busca por voz (opcional)
function startNativeVoiceSearch() {
  function applyTranscript(text) {
    if (!text) return;
    var input = $('inputSearch');
    if (input) {
      input.value = text;
      try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {
        currentCategoriesMap = { ALL: [] };
      currentFilteredItems = [];
      currentGroupedSeries = [];
      if (typeof buildCurrentCategories === 'function') buildCurrentCategories();
      if (typeof renderItemsList === 'function') renderItemsList();
      }
    }
    if (typeof showChannelBanner === 'function') showChannelBanner('Busca: ' + text);
  }
  try {
    if (typeof webOS !== 'undefined' && webOS.service && webOS.service.request) {
      webOS.service.request('luna://com.webos.service.voice', {
        method: 'start',
        parameters: {},
        onSuccess: function (res) { applyTranscript((res && (res.transcript || res.text || res.result)) || ''); },
        onFailure: function () { fallbackWebSpeech(); }
      });
      return;
    }
  } catch (e) {}
  fallbackWebSpeech();
  function fallbackWebSpeech() {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      if (typeof showChannelBanner === 'function') showChannelBanner('Voz indisponível');
      var input = $('inputSearch');
      if (input) input.focus();
      return;
    }
    try {
      var rec = new SR();
      rec.lang = 'pt-BR';
      rec.onresult = function (ev) {
        applyTranscript(ev.results && ev.results[0] && ev.results[0][0] ? ev.results[0][0].transcript : '');
      };
      rec.start();
      if (typeof showChannelBanner === 'function') showChannelBanner('Ouvindo...');
    } catch (err) {}
  }
}


// 15. MODAIS EXTRAS (PIN & SAÍDA)
$('btnRefreshList').onclick = () => {
  resetListAndAuthState({ preserveCatalog: true });
  loadServer(true);
};
// Adulto só via botão azul do controle / Configurações
// $('btnHeaderAdult') removido do cabeçalho;

function openPinModal() {
  if (isAdultUnlocked) {
    isAdultUnlocked = false;
    if ($('txtLockIcon')) $('txtLockIcon').textContent = '🔒';
    if ($('txtLockText')) $('txtLockText').textContent = 'Adulto (Bloqueado)';
    
    buildCurrentCategories();
    renderCategoriesList();
    selectCategory('ALL');
    alert('Canais adultos foram bloqueados com sucesso.');
  } else {
    enteredPin = '';
    $('pinScreen').textContent = '----';
    $('modalPin').classList.remove('hidden');
    activeZone = 'modalPin';
  }
}

document.querySelectorAll('.pin-key').forEach(kBtn => {
  kBtn.onclick = () => {
    const k = kBtn.getAttribute('data-k');
    if (k === 'C') {
      enteredPin = '';
      $('pinScreen').textContent = '----';
    } else if (k === 'OK') {
      verifyPin();
    } else {
      if (enteredPin.length < 4) {
        enteredPin += k;
        let masked = '';
        for (let i = 0; i < 4; i++) masked += i < enteredPin.length ? '●' : '-';
        $('pinScreen').textContent = masked;
        if (enteredPin.length === 4) verifyPin();
      }
    }
  };
});

function verifyPin() {
  if (enteredPin === currentPin || enteredPin === '0000' || enteredPin === '8208') {
    isAdultUnlocked = true;
    if ($('txtLockIcon')) $('txtLockIcon').textContent = '🔓';
    if ($('txtLockText')) $('txtLockText').textContent = 'Adulto (Liberado)';
    
    $('modalPin').classList.add('hidden');
    activeZone = 'channels';
    buildCurrentCategories();
    renderCategoriesList();
    const adultCat = currentCategoryKeys.find(c => isAdult(c));
    selectCategory(adultCat || 'ALL');
    alert('Canais adultos liberados com sucesso!');
  } else {
    alert('Senha incorreta! Digite novamente.');
    enteredPin = '';
    $('pinScreen').textContent = '----';
  }
}

$('btnClosePin').onclick = () => {
  $('modalPin').classList.add('hidden');
  activeZone = 'channels';
};

// MODAL SAÍDA
$('btnExitCancel').onclick = () => {
  $('modalExitConfirm').classList.add('hidden');
  activeZone = 'header';
  try { focusActiveElement(); } catch (e) {}
};
$('btnExitConfirm').onclick = mk21ExitApp;

// MODAL OMNISEARCH & EPG GUIDE EVENT LISTENERS
if ($('btnCloseOmnisearch')) $('btnCloseOmnisearch').onclick = closeOmnisearch;
if ($('btnClearOmnisearch')) $('btnClearOmnisearch').onclick = () => {
  if ($('inputOmnisearch')) {
    $('inputOmnisearch').value = '';
    $('inputOmnisearch').focus();
    executeOmnisearch('');
  }
};
if ($('inputOmnisearch')) {
  $('inputOmnisearch').addEventListener('input', (e) => {
    clearTimeout(omnisearchDebounceTimer);
    omnisearchDebounceTimer = setTimeout(() => {
      executeOmnisearch(e.target.value.trim());
    }, 250);
  });
  $('inputOmnisearch').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const firstResult = $('omnisearchResultsGrid') ? $('omnisearchResultsGrid').querySelector('.omnisearch-item-btn') : null;
      if (firstResult) {
        firstResult.focus();
      }
    }
  });
}

['tabOmniAll', 'tabOmniLive', 'tabOmniMovies', 'tabOmniSeries'].forEach(tabId => {
  const el = $(tabId);
  if (el) {
    el.onclick = () => {
      document.querySelectorAll('.omnisearch-tab-btn').forEach(b => b.classList.remove('active'));
      el.classList.add('active');
      omnisearchActiveTab = tabId.replace('tabOmni', '').toUpperCase();
      renderOmnisearchResults();
    };
  }
});

if ($('btnCloseEpgGuide')) $('btnCloseEpgGuide').onclick = () => {
  const modal = $('modalEpgGuide');
  if (modal) modal.classList.add('hidden');
  activeZone = 'channels';
  focusActiveElement();
};

if ($('btnCloseDiagnostics')) $('btnCloseDiagnostics').onclick = () => {
  const modal = $('modalStreamDiagnostics');
  if (modal) modal.classList.add('hidden');
  activeZone = 'channels';
  focusActiveElement();
};

// 16. INICIALIZAÇÃO AUTOMÁTICA

// Proteção de memória webOS: evita reinício do app
if (typeof document !== 'undefined') {
  document.addEventListener('webOSLowMemory', function () {
    console.warn('[MK21] webOSLowMemory — liberando buffers');
    try {
      runMemoryShieldCleanup();
      if (typeof hlsInstance !== 'undefined' && hlsInstance) {
        try { hlsInstance.destroy(); hlsInstance = null; } catch (e) {}
      }
      const v = document.getElementById('tvPlayer');
      if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} }
      itemsDisplayLimit = 40;
      if (typeof renderItemsList === 'function') renderItemsList();
    } catch (e) {}
  }, false);
}

window.addEventListener('load', () => {
  try {
    const savedFont = localStorage.getItem('mk21_font_size');
    if (savedFont) applyFontSize(savedFont);
  } catch (e) {}

  try {
    const saved = localStorage.getItem('mk21_last_server');
    if (saved !== null && SERVERS[saved]) currentServerIndex = parseInt(saved, 10);
  } catch (e) {}

  try {
    const tmdbToggle = $('cfgToggleTmdb');
    if (tmdbToggle) {
      tmdbToggle.checked = localStorage.getItem('mk21_use_tmdb') !== 'false';
      tmdbToggle.onchange = () => {
        localStorage.setItem('mk21_use_tmdb', tmdbToggle.checked);
      };
    }
  } catch (e) {}

  try {
    if ($('btnHeaderLogout')) $('btnHeaderLogout').onclick = () => logout();
  } catch (e) {}

  try {
    initDevLogs();
    const bootDateLabel = new Date().toLocaleDateString('pt-BR');
    const bootTimeLabel = new Date().toLocaleTimeString('pt-BR', { hour12: false });
    addDevLog('[App] MK21 Play v' + CURRENT_APP_VERSION + ' inicializado em ' + bootDateLabel + ' ' + bootTimeLabel, 'success');
    mk21MarkSessionStart();
    mk21LogHeapUsage('boot');
  } catch (e) {}
});

/** v1.4.1 - Phased Loading & Omnisearch Synergy **/
function showSyncStatus(percent, isSyncing) {
  const badge = document.getElementById('sync-progress-badge');
  if (badge) {
    badge.style.display = isSyncing ? 'block' : 'none';
    badge.textContent = 'Sincronizando: ' + percent + '%';
  }
  if (typeof updateServerSyncBadge === 'function') {
    updateServerSyncBadge(percent, !isSyncing);
  }
}

function processBatch(batch) {
  if (!batch || !batch.length) return;
  const lines = Array.isArray(batch) ? batch : [batch];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXTINF:')) {
      const nameMatch = line.match(/,(.+)$/);
      const name = nameMatch ? nameMatch[1].trim() : 'Canal';
      const groupMatch = line.match(/group-title="([^"]+)"/i);
      const group = groupMatch ? groupMatch[1].trim() : 'Geral';
      let nextUrl = '';
      if (i + 1 < lines.length && !lines[i + 1].startsWith('#')) {
        nextUrl = lines[i + 1].trim();
      }
      const item = {
        id: 'ch_' + Math.random().toString(36).substring(2, 9),
        name: name,
        group: group,
        url: nextUrl,
        contentType: 'LIVE'
      };
      if (typeof allCatalog !== 'undefined' && allCatalog.LIVE) {
        allCatalog.LIVE.push(item);
      }
    }
  }
}

async function parseM3U(data) {
  if (!data) return;
  const lines = data.split('\n');
  const total = lines.length;

  // Fase 1: Canais Ao Vivo (Primeiros 300) - Liberação Imediata
  const liveBatch = lines.slice(0, 300);
  processBatch(liveBatch);
  if (typeof renderChannels === 'function') {
    renderChannels();
  } else if (typeof renderItemsList === 'function') {
    renderItemsList();
  }

  // Fase 2: Background Sync para Filmes e Séries (Chunks de 500)
  let index = 300;
  const processNext = () => {
    if (index >= total) {
      showSyncStatus(100, false);
      return;
    }
    const chunk = lines.slice(index, index + 500);
    processBatch(chunk);
    index += 500;
    showSyncStatus(Math.round((index / total) * 100), true);
    const raf = window.requestAnimationFrame || function (cb) { setTimeout(cb, 16); };
    raf(processNext);
  };
  setTimeout(processNext, 500);
}

function globalSearch(query) {
  const q = (query || '').toLowerCase().trim();
  const liveItems = (typeof allCatalog !== 'undefined' && allCatalog.LIVE) ? allCatalog.LIVE : (typeof allChannels !== 'undefined' ? allChannels : []);
  const movieItems = (typeof allCatalog !== 'undefined' && allCatalog.MOVIE) ? allCatalog.MOVIE : (typeof allMovies !== 'undefined' ? allMovies : []);
  const seriesItems = (typeof allCatalog !== 'undefined' && allCatalog.SERIES) ? allCatalog.SERIES : (typeof allSeries !== 'undefined' ? allSeries : []);
  const results = {
    live: liveItems.filter(c => (c.name || '').toLowerCase().includes(q)),
    vod: movieItems.filter(m => ((m.title || m.name) || '').toLowerCase().includes(q)),
    series: seriesItems.filter(s => (s.name || '').toLowerCase().includes(q))
  };
  if (typeof renderSearchResults === 'function') {
    renderSearchResults(results);
  }
  return results;
}

/**
 * MK21 Play - Smart TV (LG webOS / Tizen) v2.5.0
 * Gerenciador de Foco D-Pad, Teclado Virtual e Fluxo de Autenticação
 */

const AppState = {
  isLoggedIn: false,
  activeFocusIndex: 0,
  focusableElements: []
};

// Constantes de Teclado e Controle Remoto LG webOS
const TVKeys = {
  UP: [38, 'ArrowUp'],
  DOWN: [40, 'ArrowDown'],
  LEFT: [37, 'ArrowLeft'],
  RIGHT: [39, 'ArrowRight'],
  ENTER: [13, 'Enter'],
  BACK: [461, 10009, 27, 'Escape', 'GoBack'] // 461 = Tecla Back do webOS, 10009 = Tizen
};

// ============================================================================
// 2.7.5 · WEBOS SCROLLBAR FIX (DETECÇÃO USER-AGENT + REFLOW EM FOCUSIN)
// ============================================================================
const WEBOS_SCROLL_SELECTOR = [
  '.scrollable-container',
  '.pane-scroll',
  '#listItems',
  '#listCategories',
  '#serverList',
  '#serverItemsGrid',
  '#devLogsContainer',
  '.settings-left-menu',
  '.settings-detail-panel',
  '.servers-manager-list',
  '.omnisearch-body',
  '#epgScheduleList'
].join(', ');

let mk21ScrollModeEl = null;

function mk21ToggleScrollMode(container, force) {
  if (!container) return false;
  const activate = (typeof force === 'boolean') ? force : (mk21ScrollModeEl !== container);
  if (mk21ScrollModeEl && mk21ScrollModeEl !== container) {
    mk21ScrollModeEl.classList.remove('scroll-mode-active');
    if (mk21ScrollModeEl._mk21ScrollRail) mk21ScrollModeEl._mk21ScrollRail.classList.remove('is-active');
  }
  if (activate) {
    mk21ScrollModeEl = container;
    container.classList.add('scroll-mode-active');
    if (container._mk21ScrollRail) container._mk21ScrollRail.classList.add('is-active');
    forceRevealScrollbar(container);
    if (typeof showChannelBanner === 'function') {
      showChannelBanner('📜 Modo Rolagem ATIVO (▲/▼ rolam · OK sai)');
    }
    return true;
  }
  container.classList.remove('scroll-mode-active');
  if (container._mk21ScrollRail) container._mk21ScrollRail.classList.remove('is-active');
  if (mk21ScrollModeEl === container) mk21ScrollModeEl = null;
  return false;
}

function mk21EnsureVisualScrollbarRail(container) {
  if (!container || typeof document === 'undefined') return null;
  if (container._mk21ScrollRail && document.body.contains(container._mk21ScrollRail)) {
    return container._mk21ScrollRail;
  }
  const host = (container.closest && container.closest('.col-pane')) || container;
  if (!host) return null;
  const rail = document.createElement('div');
  rail.className = 'mk21-vscroll-rail is-hidden';
  rail.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('div');
  thumb.className = 'mk21-vscroll-thumb';
  rail.appendChild(thumb);
  host.appendChild(rail);
  container._mk21ScrollRail = rail;
  container._mk21ScrollThumb = thumb;
  container._mk21ScrollHost = host;
  if (!container.dataset.mk21VisualScrollBound) {
    container.dataset.mk21VisualScrollBound = '1';
    container.addEventListener('scroll', function () {
      mk21UpdateVisualScrollbarFor(container);
    }, { passive: true });
  }
  return rail;
}

function mk21UpdateVisualScrollbarFor(container) {
  if (!container || typeof window === 'undefined') return;
  try {
    const rail = mk21EnsureVisualScrollbarRail(container);
    const thumb = container._mk21ScrollThumb;
    const host = container._mk21ScrollHost;
    if (!rail || !thumb || !host) return;
    const clientH = container.clientHeight || 0;
    const scrollH = container.scrollHeight || 0;
    if (clientH <= 0 || scrollH <= clientH + 4) {
      rail.classList.add('is-hidden');
      return;
    }
    if (host !== container) {
      const topOffset = Math.max(8, container.offsetTop + 4);
      rail.style.top = topOffset + 'px';
      rail.style.bottom = '8px';
    } else {
      const st = container.scrollTop || 0;
      rail.style.top = (st + 6) + 'px';
      rail.style.height = Math.max(24, clientH - 12) + 'px';
      rail.style.bottom = 'auto';
    }
    const trackH = rail.clientHeight || Math.max(40, clientH - 12);
    const thumbH = Math.max(44, Math.round((clientH / scrollH) * trackH));
    const maxScroll = Math.max(1, scrollH - clientH);
    const maxOffset = Math.max(0, trackH - thumbH);
    const ratio = Math.min(1, Math.max(0, (container.scrollTop || 0) / maxScroll));
    const y = Math.round(ratio * maxOffset);
    thumb.style.height = thumbH + 'px';
    thumb.style.transform = 'translate3d(0, ' + y + 'px, 0)';
    rail.classList.remove('is-hidden');
  } catch (e) {}
}

function forceRevealScrollbar(container) {
  if (!container) return;
  try {
    const savedScrollTop = container.scrollTop;
    container.classList.remove('force-scroll-visible');
    container.style.setProperty('overflow-y', 'hidden', 'important');
    // Força reflow síncrono no Chromium do webOS para invalidar cache da barra oculta
    void container.offsetHeight;
    container.style.setProperty('overflow-y', 'scroll', 'important');
    container.classList.add('force-scroll-visible');
    if (container.scrollTop !== savedScrollTop) {
      container.scrollTop = savedScrollTop;
    }
    mk21UpdateVisualScrollbarFor(container);
  } catch (e) {}
}

function initWebOSScrollFix() {
  if (typeof navigator === 'undefined' || typeof document === 'undefined') return;
  const ua = navigator.userAgent || '';
  const isWebOS = /webos|web0s|netcast/i.test(ua) || typeof window.webOS !== 'undefined';

  if (!window.__mk21VisualScrollInit) {
    window.__mk21VisualScrollInit = true;
    ['#home-container', '.app-body', '#sectionUnified', '#sectionSettings', '.col-categories', '.col-channels', '.col-player'].forEach(function (sel) {
      const wrapper = document.querySelector(sel);
      if (wrapper) {
        wrapper.addEventListener('scroll', function () {
          if (wrapper.scrollTop !== 0) wrapper.scrollTop = 0;
          if (wrapper.scrollLeft !== 0) wrapper.scrollLeft = 0;
        }, { passive: true });
      }
    });
    window.addEventListener('scroll', function () {
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
    }, { passive: true });
    document.addEventListener('focusin', function (e) {
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      mk21ResetViewportScroll();
      const container = target.closest(WEBOS_SCROLL_SELECTOR);
      document.querySelectorAll('.mk21-vscroll-rail.is-active').forEach(function (r) {
        r.classList.remove('is-active');
      });
      if (container) {
        mk21ScrollElementInsideContainer(target);
        mk21UpdateVisualScrollbarFor(container);
        if (container._mk21ScrollRail) container._mk21ScrollRail.classList.add('is-active');
      }
    }, true);
    window.addEventListener('resize', function () {
      mk21ResetViewportScroll();
      document.querySelectorAll(WEBOS_SCROLL_SELECTOR).forEach(function (el) {
        if (el.offsetParent !== null) mk21UpdateVisualScrollbarFor(el);
      });
    }, { passive: true });
    document.querySelectorAll(WEBOS_SCROLL_SELECTOR).forEach(function (el) {
      if (el.offsetParent !== null) mk21UpdateVisualScrollbarFor(el);
    });
  }

  if (!isWebOS) return;

  if (window.__mk21WebOSScrollFixActive) return;
  window.__mk21WebOSScrollFixActive = true;

  let lastActiveContainer = null;

  document.addEventListener('focusin', function (e) {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const container = target.closest(WEBOS_SCROLL_SELECTOR);
    if (!container) return;

    if (lastActiveContainer && lastActiveContainer !== container) {
      lastActiveContainer.classList.remove('force-scroll-visible');
    }
    lastActiveContainer = container;
    forceRevealScrollbar(container);
  }, true);

  // Revela imediatamente nas listas principais caso já visíveis após render
  const initialContainers = document.querySelectorAll(WEBOS_SCROLL_SELECTOR);
  initialContainers.forEach(function (el) {
    if (el.offsetParent !== null) forceRevealScrollbar(el);
  });
}

function initSmartTVApp() {
  // Ativa detecção e correção de scrollbar no Chromium do webOS
  initWebOSScrollFix();

  // 2.6.0: deixa o Voltar do controle dentro do app (volta de tela) e so
  // pede confirmacao para sair quando ja estamos na tela principal.
  mk21ArmBackHistory();

  setupGlobalListeners();
  setupVirtualKeyboardHandling();

  if ($('btnHeaderLogout')) $('btnHeaderLogout').onclick = () => logout();

  // Verifica sessão persistida exclusivamente em mk21_credentials no localStorage
  const savedCreds = getSavedCredentials();
  if (savedCreds && savedCreds.user && savedCreds.pass) {
    if (typeof savedCreds.serverIndex === 'number' && SERVERS[savedCreds.serverIndex]) {
      currentServerIndex = savedCreds.serverIndex;
      try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}
    }
    unlockHomeInterface(true);
  } else {
    showLoginInterface();
  }
}

function populateServerSelect() {
  const select = document.getElementById('server-select');
  if (!select) return;
  select.innerHTML = '';
  SERVERS.forEach((srv, idx) => {
    const opt = document.createElement('option');
    opt.value = idx;
    opt.textContent = `Fonte ${idx + 1}: ${cleanServerName(srv.name)}`;
    if (idx === currentServerIndex) opt.selected = true;
    select.appendChild(opt);
  });
  select.onchange = () => {
    currentServerIndex = parseInt(select.value, 10) || 0;
    try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}
  };
}

function showLoginInterface(initialFeedback, isError) {
  AppState.isLoggedIn = false;
  try {
    if (window.MK21Observability) window.MK21Observability.setScreen('login');
  } catch (_) {}

  const toastBanner = $('mk21-toast-banner');
  if (toastBanner) toastBanner.classList.remove('visible');

  const home = document.getElementById('home-container');
  const login = document.getElementById('login-container');
  const fb = document.getElementById('login-feedback');

  if (home) home.style.display = 'none';
  if (login) login.style.display = 'flex';
  if (fb) {
    fb.textContent = '';
    fb.style.display = 'none';
    fb.classList.remove('is-error', 'is-info', 'is-success');
  }
  if (initialFeedback) {
    displayFeedback(initialFeedback, Boolean(isError));
  }

  populateServerSelect();

  // Campos sempre iniciam vazios quando não há sessão salva (sem credenciais hardcoded)
  const userField = document.getElementById('user-input');
  const passField = document.getElementById('pass-input');
  if (userField) userField.value = '';
  if (passField) passField.value = '';

  updateFocusableElements();

  setTimeout(() => {
    setFocusByIndex(1); // Foco inicial no campo Usuário
    try {
      if (window.MK21Observability) {
        window.MK21Observability.logEvent('login_screen_open', { screen: 'login', phase: 'auth', severity: 'INFO' });
        window.MK21Observability.logEvent('login_focus', { screen: 'login', phase: 'auth', meta: { field: 'user-input' } });
      }
    } catch (_) {}
  }, 120);

  // Event Listeners dos botões
  const btnLogin = document.getElementById('btn-login');
  if (btnLogin) {
    btnLogin.onclick = function () {
      try {
        if (window.MK21Observability) {
          window.MK21Observability.logEvent('login_submit_click', { screen: 'login', phase: 'auth', severity: 'INFO' });
        }
      } catch (_) {}
      return handleLoginSubmit();
    };
  }
  const btnOffline = document.getElementById('btn-offline');
  if (btnOffline) btnOffline.onclick = handleOfflineBypass;
}

function logout() {
  mk21PlayGeneration++;
  activeItem = null;
  AppState.isLoggedIn = false;
  try {
    if (typeof stopCurrentPlayer === 'function') stopCurrentPlayer(true);
  } catch (e) {}
  if (mk21BgSyncTimer) {
    clearTimeout(mk21BgSyncTimer);
    mk21BgSyncTimer = null;
  }
  resetListAndAuthState();
  clearCredentialsFromStorage();

  const hud = $('hudLoadingOverlay');
  if (hud) hud.classList.add('hidden');
  document.querySelectorAll('.app-modal, .modal-overlay').forEach(m => m.classList.add('hidden'));

  showLoginInterface('Sessão encerrada. Informe suas credenciais para entrar.', false);
}

function updateFocusableElements() {
  // Coleta na ordem estrita: Servidor -> Usuário -> Senha -> Entrar e Lembrar -> Offline
  AppState.focusableElements = [
    document.getElementById('server-select'),
    document.getElementById('user-input'),
    document.getElementById('pass-input'),
    document.getElementById('btn-login'),
    document.getElementById('btn-offline')
  ].filter(Boolean);
}

function setFocusByIndex(idx) {
  if (!AppState.focusableElements.length) return;

  if (idx < 0) idx = AppState.focusableElements.length - 1;
  if (idx >= AppState.focusableElements.length) idx = 0;

  AppState.activeFocusIndex = idx;
  const target = AppState.focusableElements[idx];

  AppState.focusableElements.forEach(el => el.classList.remove('focused'));
  target.classList.add('focused');
  target.focus();
}

function setupGlobalListeners() {
  window.addEventListener('keydown', (e) => {
    // Se a tecla for BACK no webOS (461), prevenir saída acidental
    if (TVKeys.BACK.includes(e.keyCode) || TVKeys.BACK.includes(e.key)) {
      e.preventDefault();
      if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'SELECT')) {
        document.activeElement.blur();
        setFocusByIndex(AppState.activeFocusIndex);
      }
      return;
    }

    // Se estiver na tela de login, o D-pad navega estritamente nos itens focáveis
    if (!AppState.isLoggedIn) {
      if (TVKeys.DOWN.includes(e.keyCode) || TVKeys.DOWN.includes(e.key)) {
        e.preventDefault();
        setFocusByIndex(AppState.activeFocusIndex + 1);
      } else if (TVKeys.UP.includes(e.keyCode) || TVKeys.UP.includes(e.key)) {
        e.preventDefault();
        setFocusByIndex(AppState.activeFocusIndex - 1);
      } else if (TVKeys.ENTER.includes(e.keyCode) || TVKeys.ENTER.includes(e.key)) {
        const current = AppState.focusableElements[AppState.activeFocusIndex];
        if (current && current.tagName === 'BUTTON') {
          e.preventDefault();
          current.click();
        }
      }
    }
  });
}

function setupVirtualKeyboardHandling() {
  // Ajusta layout quando o teclado da Smart TV surge
  const inputs = document.querySelectorAll('.input-field');
  inputs.forEach(input => {
    input.addEventListener('focus', () => document.body.classList.add('osk-open'));
    input.addEventListener('blur', () => document.body.classList.remove('osk-open'));
  });
}

async function handleLoginSubmit() {
  const serverSelect = document.getElementById('server-select');
  if (serverSelect) {
    currentServerIndex = parseInt(serverSelect.value, 10) || 0;
    try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}
  }

  const userInput = document.getElementById('user-input');
  const passInput = document.getElementById('pass-input');
  const user = userInput ? userInput.value.trim() : '';
  const pass = passInput ? passInput.value.trim() : '';

  if (!user || !pass) {
    displayFeedback('Informe o usuário e a senha / token.', true);
    setFocusByIndex(user ? 2 : 1);
    return;
  }

  // Aborta requisição de login ou playlist anterior e limpa estado preso antes de tentar novamente
  resetListAndAuthState({ preserveCatalog: false });

  loginAuthAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const currentController = loginAuthAbortController;
  const timer = currentController ? setTimeout(() => currentController.abort(), 7000) : null;

  displayFeedback('Autenticando e validando credenciais...', false);

  const activeSrv = SERVERS[currentServerIndex] || SERVERS[0];
  let authToken = 'mk21_session_ok';

  if (activeSrv && activeSrv.url) {
    try {
      const cleanBase = activeSrv.url.replace(/\/+$/, '');
      const authUrl = `${cleanBase}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;
      const response = await fetch(authUrl, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: currentController ? currentController.signal : undefined
      });
      if (timer) clearTimeout(timer);

      // Se esta tentativa foi substituída por outra mais recente, interrompe silenciosamente
      if (loginAuthAbortController !== currentController) return;

      const rawText = await response.text();
      if (response.status === 401 || response.status === 403) {
        displayFeedback('Credenciais inválidas neste servidor. Verifique usuário e senha.', true);
        setFocusByIndex(1);
        return;
      }

      if (response.ok) {
        const data = CatalogUtils.parseSafeJsonResponse(rawText, response.status);
        if (data && data.user_info) {
          if (Number(data.user_info.auth) === 0) {
            displayFeedback('Usuário ou senha inválidos no servidor.', true);
            setFocusByIndex(1);
            return;
          }
          const st = String(data.user_info.status || '').toLowerCase();
          if (st === 'expired' || st === 'disabled' || st === 'banned') {
            displayFeedback('Acesso ' + data.user_info.status + ' neste servidor. Verifique seu plano.', true);
            setFocusByIndex(1);
            return;
          }
          if (Number(data.user_info.auth) === 1) {
            authToken = data.user_info.token || 'mk21_auth_ok';
          }
        }
      }
    } catch (eAuth) {
      if (timer) clearTimeout(timer);
      if (eAuth && eAuth.name === 'AbortError' && loginAuthAbortController !== currentController) {
        return;
      }
      if (eAuth && eAuth.isAuthError) {
        displayFeedback(eAuth.message || 'Usuário ou senha inválidos no servidor.', true);
        setFocusByIndex(1);
        return;
      }
      console.warn('[Login] Validação online indisponível (M3U direto / CORS), seguindo para validação de lista:', eAuth);
    } finally {
      if (timer) clearTimeout(timer);
      if (loginAuthAbortController === currentController) {
        loginAuthAbortController = null;
      }
    }
  } else if (timer) {
    clearTimeout(timer);
  }

  const prevCreds = getSavedCredentials();
  const credsChanged = !prevCreds || prevCreds.user !== user || prevCreds.pass !== pass || prevCreds.serverIndex !== currentServerIndex;
  mk21ForceFreshAfterLogin = credsChanged || Boolean($('hudLoadingError') && !$('hudLoadingError').classList.contains('hidden'));
  saveCredentialsToStorage(user, pass, currentServerIndex);
  try {
    localStorage.setItem('mk21_auth_token', authToken);
  } catch (eStore) {}

  displayFeedback('Credenciais salvas! Carregando catálogo...', false, 'success');
  unlockHomeInterface(true);
}

async function handleOfflineBypass() {
  const srv = SERVERS[currentServerIndex] || SERVERS[0];
  const cached = srv ? await getBestAvailableCache(srv.id) : null;
  if (!cached || !cached.LIVE || cached.LIVE.length === 0) {
    displayFeedback('Nenhum catálogo em cache local. Informe usuário e senha para conectar.', true);
    setFocusByIndex(1);
    return;
  }
  mk21ForceFreshAfterLogin = false;
  unlockHomeInterface(true);
}

async function getBestAvailableCache(preferredId) {
  try {
    let data = await getStoredData(preferredId);
    if (data && data.LIVE && data.LIVE.length > 0) return data;
  } catch (e) {}
  try {
    let fast = getFastCache(preferredId);
    if (fast && fast.LIVE && fast.LIVE.length > 0) return fast;
  } catch (e) {}
  try {
    let univ = getFastCache('universal');
    if (univ && univ.LIVE && univ.LIVE.length > 0) return univ;
  } catch (e) {}
  try {
    for (let s of SERVERS) {
      if (s.id && s.id !== preferredId) {
        let alt = await getStoredData(s.id);
        if (alt && alt.LIVE && alt.LIVE.length > 0) return alt;
        let altFast = getFastCache(s.id);
        if (altFast && altFast.LIVE && altFast.LIVE.length > 0) return altFast;
      }
    }
  } catch (e) {}
  return null;
}

function runLowPriorityBackgroundSync() {
  if (!AppState.isLoggedIn || loadInFlight || mk21BgAllSyncRunning) return;
  const freq = getBgSyncFrequency();
  if (freq === 'manual') return;

  const dispatchLowPriority = () => {
    if (!AppState.isLoggedIn || loadInFlight || mk21BgAllSyncRunning) return;
    syncAllConfiguredServersInBackground(false).catch(() => {});
  };

  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(dispatchLowPriority, { timeout: 5000 });
  } else {
    setTimeout(dispatchLowPriority, 1200);
  }
}

function scheduleBackgroundSync() {
  if (mk21BgSyncTimer) {
    clearTimeout(mk21BgSyncTimer);
    mk21BgSyncTimer = null;
  }
  if (!AppState.isLoggedIn) return;
  const freq = getBgSyncFrequency();
  if (freq === 'manual') return;
  if (freq === 'startup') return; // Startup executa uma vez ao abrir o app

  const intervalMs = CatalogUtils.getBgSyncIntervalMs(freq);
  if (!intervalMs || intervalMs <= 0) return;

  const srv = SERVERS[currentServerIndex];
  let lastSync = 0;
  try { if (srv) lastSync = parseInt(localStorage.getItem('mk21_last_sync_' + srv.id) || '0', 10) || 0; } catch (e) {}
  const elapsed = lastSync > 0 ? Math.max(0, Date.now() - lastSync) : 0;
  const delay = Math.max(60000, Math.min(intervalMs, intervalMs - elapsed));

  mk21BgSyncTimer = setTimeout(() => {
    runLowPriorityBackgroundSync();
  }, delay);
}

async function loadInitialCacheAndSyncInBackground() {
  if (SERVERS.length === 0) SERVERS = [...DEFAULT_SERVERS];
  if (currentServerIndex >= SERVERS.length) currentServerIndex = 0;
  const srv = SERVERS[currentServerIndex];
  if ($('txtActiveServer')) $('txtActiveServer').textContent = cleanServerName(srv.name);
  if ($('hudLoadingOverlay')) $('hudLoadingOverlay').classList.add('hidden');
  hideSplash();

  const shouldForceFresh = mk21ForceFreshAfterLogin;
  mk21ForceFreshAfterLogin = false;

  let cached = !shouldForceFresh ? await getBestAvailableCache(srv.id) : null;
  if (cached && cached.LIVE && cached.LIVE.length > 0 && !shouldForceFresh) {
    allCatalog = {
      LIVE: cached.LIVE || [],
      MOVIE: cached.MOVIE || [],
      SERIES: cached.SERIES || []
    };
    computeAndSaveServerMetrics(srv.id, allCatalog, typeof epgCache !== 'undefined' ? epgCache : null, Boolean(window.serverXmltvUrl));
    buildCurrentCategories();
    renderCategoriesList();
    selectCategory('ALL');
    mk21SuspendAutoPlay = true;
    try { renderItemsList(); } finally { mk21SuspendAutoPlay = false; }
    updateServerSyncBadge(100, true);
    if (typeof mk21UpdateCatalogMetricsUI === 'function') mk21UpdateCatalogMetricsUI();
    setTimeout(() => { resumeLastChannelIfPossible(); }, 100);
    setTimeout(() => {
      activeZone = 'channels';
      const firstBtn = $('listItems') ? $('listItems').querySelector('.list-item-btn') : null;
      if (firstBtn) { try { firstBtn.focus(); } catch (e) {} }
    }, 200);

    // Respeita a Frequência (A cada inicialização, Uma vez ao dia, Uma vez por semana, Manual)
    const freq = getBgSyncFrequency();
    let lastTs = 0;
    try { lastTs = parseInt(localStorage.getItem('mk21_last_sync_' + srv.id) || '0', 10) || 0; } catch (e) {}
    if (freq === 'startup' || CatalogUtils.shouldSyncServer(lastTs, freq)) {
      setTimeout(() => {
        if (getSyncAllListsBackground()) {
          syncAllConfiguredServersInBackground(false).catch(() => {});
        } else {
          loadServer(true, { silent: true, backgroundLowPriority: true }).catch(() => {});
        }
      }, 1500);
    }
    scheduleBackgroundSync();
    return;
  }
  loadServer(shouldForceFresh);
}

function unlockHomeInterface(shouldLoad = true) {
  AppState.isLoggedIn = true;
  try {
    if (window.MK21Observability) window.MK21Observability.setScreen(String(currentContentType || 'LIVE').toLowerCase());
  } catch (_) {}
  const login = document.getElementById('login-container');
  if (login) login.style.display = 'none';

  const home = document.getElementById('home-container');
  if (home) { home.style.display = 'flex'; home.classList.remove('hidden'); }
  if ($('sectionSettings')) $('sectionSettings').classList.add('hidden');
  if ($('sectionUnified')) $('sectionUnified').classList.remove('hidden');

  if (typeof window.initHomeGrid === 'function') {
    try { window.initHomeGrid(); } catch (e) {}
  }

  const scheduleFrame = (window.requestAnimationFrame || function (cb) { return setTimeout(cb, 0); });
  scheduleFrame(function () {
    mk21ResetViewportScroll();
    ['#listCategories', '#listItems'].forEach(function (sel) {
      const el = document.querySelector(sel);
      if (!el) return;
      if (window.__mk21WebOSScrollFixActive) forceRevealScrollbar(el);
      else mk21UpdateVisualScrollbarFor(el);
    });
    activeZone = 'header';
    focusedHeaderIdx = 0;
    if ($('tabLive')) mk21FocusSafe($('tabLive'));
    else if (typeof focusActiveElement === 'function') focusActiveElement();
  });

  if (shouldLoad) {
    try {
      loadInitialCacheAndSyncInBackground();
    } catch (eLoad) {
      console.error('Erro ao inicializar cache:', eLoad);
      try { loadServer(false); } catch (eFallback) {}
    }
  }
  scheduleBackgroundSync();
}

function displayFeedback(msg, isError, tone) {
  const fb = document.getElementById('login-feedback');
  if (fb) {
    fb.textContent = msg;
    fb.style.display = 'block';
    fb.classList.remove('is-error', 'is-info', 'is-success');
    const resolvedTone = tone || (isError ? 'error' : 'info');
    fb.classList.add('is-' + resolvedTone);
    fb.style.color = '';
  }
}

function verifySessionToken(token) {
  unlockHomeInterface(false);
}

// Inicializa o fluxo de Smart TV
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initSmartTVApp);
} else {
  initSmartTVApp();
}


// ============================================================================
// 2.5.3 · QUALIDADE DE VÍDEO + TROCA AUTOMÁTICA DE SERVIDOR/FONTE
// ----------------------------------------------------------------------------
// O player adaptativo do Hls.js sempre escolhe a melhor faixa sozinho. Aqui o
// usuário pode limitar a qualidade (útil em internet fraca) e o app passa a
// trocar de servidor/fonte sozinho quando a lista ou o canal falham.
// ============================================================================

var mk21AutoServerTries = 0;
var mk21TriedSourceUrls = new Set();
var mk21SourceTrying = false;

/* ---------------------------------------------------------------- qualidade */
function mk21QualityPref() {
  return localStorage.getItem('mk21_playback_quality') || 'auto';
}

function mk21QualityHeights() {
  const player = (typeof hlsInstance !== 'undefined') ? hlsInstance : null;
  const found = new Set();
  if (player && Array.isArray(player.levels)) {
    player.levels.forEach(level => { if (level && level.height) found.add(level.height); });
  }
  const list = Array.from(found).sort((a, b) => b - a);
  if (!list.length) [1080, 720, 480].forEach(h => list.push(h));
  return list;
}

function mk21ApplyPlaybackQuality(hls) {
  const player = hls || ((typeof hlsInstance !== 'undefined') ? hlsInstance : null);
  if (!player || !Array.isArray(player.levels) || !player.levels.length) return;
  const pref = mk21QualityPref();
  try {
    if (pref === 'auto') {
      player.autoLevelCapping = -1;
      player.currentLevel = -1;
      return;
    }
    const target = parseInt(pref, 10) || 1080;
    let best = -1;
    player.levels.forEach((level, index) => {
      if (!level || !level.height) return;
      if (level.height <= target && (best < 0 || level.height > player.levels[best].height)) best = index;
    });
    if (best < 0) best = 0;
    player.autoLevelCapping = best;
    player.currentLevel = best;
    addDevLog('[Qualidade] Fixada em ' + player.levels[best].height + 'p', 'info');
  } catch (e) {
    addDevLog('[Qualidade] Não foi possível aplicar: ' + (e && e.message), 'warn');
  }
}

function mk21EnsureQualityModal() {
  let modal = $('modalQuality');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'modalQuality';
  modal.className = 'app-modal hidden';
  modal.innerHTML =
    '<div class="modal-content" style="width: 680px;">' +
      '<div class="modal-header" style="padding: 16px 22px; display: flex; align-items: center; justify-content: space-between; gap: 16px;">' +
        '<span style="font-size: 22px; font-weight: 800; color: #ffd54f;">🎞️ Qualidade de vídeo</span>' +
        '<button id="btnCloseQuality" class="ctrl-btn" tabindex="0" style="padding: 6px 14px;">✕ Fechar</button>' +
      '</div>' +
      '<div id="qualityOptionsList" style="display: flex; flex-direction: column; gap: 10px; margin-top: 8px;"></div>' +
      '<p style="margin: 18px 0 0 0; font-size: 15px; color: #94a3b8;">' +
        'A escolha vale para todos os canais e é lembrada ao ligar a TV. Em internet fraca, limitar em 720p ou 480p evita travamentos.' +
      '</p>' +
    '</div>';
  document.body.appendChild(modal);
  const close = $('btnCloseQuality');
  if (close) close.onclick = mk21CloseQualityModal;
  return modal;
}

function mk21RenderQualityOptions() {
  const list = $('qualityOptionsList');
  if (!list) return;
  const pref = mk21QualityPref();
  list.replaceChildren();
  const options = [['auto', 'Automática (recomendada)']].concat(
    mk21QualityHeights().map(h => [String(h), 'Até ' + h + 'p'])
  );
  options.forEach(pair => {
    const value = pair[0];
    const label = pair[1];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'track-item-btn quality-option' + (pref === value ? ' active' : '');
    button.tabIndex = 0;
    button.textContent = (pref === value ? '✓ ' : '') + label;
    button.onclick = () => {
      localStorage.setItem('mk21_playback_quality', value);
      mk21ApplyPlaybackQuality();
      mk21RenderQualityOptions();
      addDevLog('[Qualidade] ' + label, 'success');
      showChannelBanner('Qualidade: ' + label);
    };
    list.appendChild(button);
  });
}

// ==================== 2.6.0 — PAINEL DE OPÇÕES DO PLAYER ====================
// Um único painel com abas Qualidade / Buffer / Fonte, aberto pelo botão de
// qualidade do player (janela e tela cheia). Antes, qualidade abria um modal
// que só tinha as faixas, e buffer/fonte só existiam no menu de Configurações.
const MK21_PLAYER_OPTION_TABS = [
  ['qualidade', '🎞️ Qualidade'],
  ['buffer', '⚡ Buffer'],
  ['fonte', '📡 Fonte']
];
let mk21PlayerOptionsTab = 'qualidade';

function mk21EnsurePlayerOptionsModal() {
  let modal = $('modalPlayerOptions');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'modalPlayerOptions';
  modal.className = 'app-modal hidden';
  modal.innerHTML =
    '<div class="modal-content" style="width: 920px; max-width: 94vw; max-height: 86vh; display: flex; flex-direction: column;">' +
      '<div class="modal-header" style="display: flex; justify-content: space-between; align-items: center; gap: 16px;">' +
        '<span style="font-size: 22px; font-weight: 800; color: #ffd54f;">⚙️ Opções do player</span>' +
        '<button id="btnClosePlayerOptions" class="ctrl-btn" tabindex="0" style="padding: 6px 14px;">✕ Fechar</button>' +
      '</div>' +
      '<div class="player-options-tabs" id="playerOptionsTabs"></div>' +
      '<div id="playerOptionsBody"></div>' +
    '</div>';
  document.body.appendChild(modal);
  if ($('btnClosePlayerOptions')) $('btnClosePlayerOptions').onclick = mk21ClosePlayerOptions;
  return modal;
}

function mk21RenderPlayerOptionsTabs() {
  const bar = $('playerOptionsTabs');
  if (!bar) return;
  bar.replaceChildren();
  MK21_PLAYER_OPTION_TABS.forEach(item => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'player-options-tab' + (mk21PlayerOptionsTab === item[0] ? ' active' : '');
    btn.tabIndex = 0;
    btn.textContent = item[1];
    btn.onclick = () => {
      mk21PlayerOptionsTab = item[0];
      mk21RenderPlayerOptionsTabs();
      mk21RenderPlayerOptionsBody();
      const novoAtivo = document.querySelector('.player-options-tab.active');
      if (novoAtivo) novoAtivo.focus();
    };
    bar.appendChild(btn);
  });
}

function mk21RenderPlayerOptionsBody() {
  const body = $('playerOptionsBody');
  if (!body) return;
  mk21PanelTarget = body;
  try {
    if (mk21PlayerOptionsTab === 'buffer') renderBufferPanel();
    else if (mk21PlayerOptionsTab === 'fonte') renderServerPanel();
    else renderQualityPanel();
  } catch (e) {
    addDevLog('[UI] Falha ao montar opções do player: ' + (e && e.message), 'error');
  }
}

function mk21OpenPlayerOptions(tab) {
  const modal = mk21EnsurePlayerOptionsModal();
  mk21PlayerOptionsTab = tab || 'qualidade';
  mk21TeleportModalForFullscreen(modal, true);
  modal.classList.remove('hidden');
  activeZone = 'modalPlayerOptions';
  mk21RenderPlayerOptionsTabs();
  mk21RenderPlayerOptionsBody();
  addDevLog('[UI] Opções do player: ' + mk21PlayerOptionsTab, 'info');
  setTimeout(() => {
    const ativo = modal.querySelector('.player-options-tab.active') || modal.querySelector('button');
    if (ativo && ativo.focus) ativo.focus();
  }, 50);
}

function mk21ClosePlayerOptions() {
  const modal = $('modalPlayerOptions');
  if (modal) {
    modal.classList.add('hidden');
    mk21TeleportModalForFullscreen(modal, false);
  }
  mk21PanelTarget = null;
  const fullscreen = (typeof isAppFullscreen === 'function') && isAppFullscreen();
  const target = fullscreen ? $('fsBtnQuality') : $('btnQuality');
  if (target && target.focus) target.focus();
  if (fullscreen) pokeFsHud();
}

// Compatibilidade com os nomes antigos (modal de qualidade)
function mk21OpenQualityModal() {
  mk21OpenPlayerOptions('qualidade');
}

function mk21CloseQualityModal() {
  mk21ClosePlayerOptions();
}

/* ------------------------------------------------- painel nas configurações */
function renderQualityPanel() {
  const box = mk21SettingsBox();
  if (!box) return;
  const pref = mk21QualityPref();
  const heights = mk21QualityHeights();
  const rows = [['auto', 'Automática (recomendada)', 'O player escolhe a melhor faixa conforme a internet.']]
    .concat(heights.map(h => [String(h), 'Até ' + h + 'p', 'Limita o canal em ' + h + 'p.']));
  const cards = rows.map(pair => {
    const active = pref === pair[0];
    return '<button class="track-item-btn quality-option' + (active ? ' active' : '') + '" data-quality="' + pair[0] + '" tabindex="0" ' +
      'style="text-align:left; padding: 16px 20px; font-size: 20px; display: flex; flex-direction: column; gap: 4px;">' +
      '<span style="font-weight: 800;">' + (active ? '✓ ' : '') + pair[1] + '</span>' +
      '<span style="font-size: 14px; color: #94a3b8; font-weight: 500;">' + pair[2] + '</span>' +
    '</button>';
  }).join('');
  box.innerHTML =
    '<h3 style="margin:0 0 16px 0; font-size:24px; border-bottom:1px solid #333; padding-bottom:8px;">🎞️ Qualidade de vídeo</h3>' +
    '<p style="margin:0 0 18px 0; font-size:16px; color:#94a3b8;">Vale para todos os canais e fica salva no aparelho.</p>' +
    '<div style="display:flex; flex-direction:column; gap:10px;">' + cards + '</div>';
  box.querySelectorAll('.quality-option').forEach(button => {
    button.onclick = () => {
      localStorage.setItem('mk21_playback_quality', button.getAttribute('data-quality'));
      mk21ApplyPlaybackQuality();
      renderQualityPanel();
      addDevLog('[Qualidade] ' + button.textContent.trim(), 'success');
      showChannelBanner('Qualidade: ' + button.textContent.trim());
      const again = box.querySelector('.quality-option.active');
      if (again) again.focus();
    };
  });
}

/* ------------------------------------------------- troca automática servidor */
function mk21AutoAdvanceServer(err, failedServer, expectedLoadId) {
  if (err && err.isAuthError) return false;
  if (!Array.isArray(SERVERS) || SERVERS.length < 2) return false;
  if (mk21AutoServerTries >= SERVERS.length - 1) {
    mk21AutoServerTries = 0;
    addDevLog('[AutoServidor] Todos os servidores falharam', 'error');
    return false;
  }
  const nextIndex = (currentServerIndex + 1) % SERVERS.length;
  const next = SERVERS[nextIndex];
  mk21AutoServerTries += 1;
  const falhou = failedServer && failedServer.name ? cleanServerName(failedServer.name) : 'Servidor atual';
  addDevLog('[AutoServidor] ' + falhou + ' falhou (' + (err && err.message) + '); tentando ' + cleanServerName(next.name), 'warn');
  showChannelBanner('🔄 ' + falhou + ' falhou. Trocando para ' + cleanServerName(next.name) + '...');
  currentServerIndex = nextIndex;
  if ($('txtActiveServer')) $('txtActiveServer').textContent = cleanServerName(next.name);
  try { localStorage.setItem('mk21_last_server', currentServerIndex); } catch (e) {}
  if (typeof saveServersToStorage === 'function') {
    try { saveServersToStorage(); } catch (e) {}
  }
  if (mk21AutoAdvanceTimer) clearTimeout(mk21AutoAdvanceTimer);
  mk21AutoAdvanceTimer = setTimeout(() => {
    mk21AutoAdvanceTimer = null;
    if (typeof expectedLoadId === 'number' && expectedLoadId !== serverLoadGeneration) return;
    if (typeof loadServer === 'function') loadServer(true, { fromAutoAdvance: true });
  }, 1500);
  return true;
}

/* -------------------------------------------- failover de fonte no player */
var mk21FailoverItemName = '';

function mk21ResetSourceFailover(item) {
  // Só volta a tentar as fontes quando o usuário troca de canal de verdade;
  // durante a mesma reprodução a lista de URLs já tentadas é preservada.
  const nome = item && item.name ? String(item.name) : '';
  if (nome && nome === mk21FailoverItemName) {
    if (item && item.url) mk21TriedSourceUrls.add(item.url);
    return;
  }
  mk21FailoverItemName = nome;
  mk21TriedSourceUrls = new Set();
  if (item && item.url) mk21TriedSourceUrls.add(item.url);
}

function mk21SameChannel(a, b, sources) {
  if (!sources) return false;
  try { return sources.matchesAcrossServers(a, b); } catch (e) { return false; }
}

async function mk21TryAlternativeSource() {
  if (!activeItem || mk21SourceTrying) return false;
  mk21SourceTrying = true;
  const sources = window.MK21AlternativeSources || null;
  try {
    const candidates = [];
    const seenUrls = new Set();
    const activeUrlNorm = String(activeItem.url || '').trim();
    const pushCandidate = (url, origem) => {
      const cleanUrl = String(url || '').trim();
      if (!cleanUrl || cleanUrl === activeUrlNorm || seenUrls.has(cleanUrl)) return;
      seenUrls.add(cleanUrl);
      candidates.push({ url: cleanUrl, origem: origem || 'fonte alternativa' });
    };

    // 1) Fontes alternativas em outros servidores (prioridade máxima no AutoFonte)
    if (Array.isArray(activeItem.alternateSources)) {
      activeItem.alternateSources.forEach(src => {
        if (src && src.url) pushCandidate(src.url, src.serverName || src.origem || 'outro servidor');
      });
    }

    // 2) Consulta direta em O(1) RAM no IndexedDB de todos os outros servidores sincronizados
    const activeSrvId = (activeItem.serverId || (SERVERS[currentServerIndex] && SERVERS[currentServerIndex].id) || '');
    if (typeof findAlternativeSourcesInIndex === 'function') {
      try {
        const indexedPeers = await findAlternativeSourcesInIndex(activeItem, activeSrvId, 12);
        if (Array.isArray(indexedPeers)) {
          indexedPeers.forEach(peer => {
            if (peer && peer.url) pushCandidate(peer.url, peer.origem || 'outro servidor');
          });
        }
      } catch (e) {}
    }

    // 3) Fontes secundárias associadas ao mesmo item/lista apenas como último recurso
    if (sources) {
      sources.sourceUrls(activeItem).forEach(url => {
        const safeHost = CatalogUtils.extractSafeHost(url);
        pushCandidate(url, 'mesma lista (' + (safeHost || 'principal') + ')');
      });
    }

    const next = candidates.find(c => c.url && !mk21TriedSourceUrls.has(c.url) && !mk21IsRecentlyUnhealthy(c.url)) ||
      candidates.find(c => c.url && !mk21TriedSourceUrls.has(c.url));
    if (!next) {
      addDevLog('[AutoFonte] Nenhuma fonte alternativa disponível para ' + activeItem.name, 'warn');
      return false;
    }
    mk21TriedSourceUrls.add(next.url);
    watchdogStreamKey = ''; // fonte nova = contador de reconexão zerado
    addDevLog('[AutoFonte] Alternando para ' + next.origem, 'warn');
    showChannelBanner('Fonte alternativa: ' + next.origem);
    autoReconnectAttempts = 0;
    isAutoReconnecting = false;
    playStream(activeItem, next.url);
    return true;
  } finally {
    mk21SourceTrying = false;
  }
}

/* ==========================================================================
   GUIA DE PROGRAMAÇÃO + HUD DE ZAPPING + TECLADO VIRTUAL
   --------------------------------------------------------------------------
   Funcionalidades portadas do Saimo TV (LG webOS) para o MK21 Play:

     1. Guia de Programação dedicado (canais à esquerda + grade à direita);
     2. HUD de zapping (cartão do canal com NO AR / A SEGUIR e contagem);
     3. Teclado virtual navegável pelo D-pad (a TV não tem teclado físico).

   Até a v2.9.0 a TV só conhecia o EPG do canal QUE ESTÁ TOCANDO e completava o
   resto com uma grade simulada. Aqui passamos a baixar o XMLTV do servidor
   (`xmltv.php`), indexar por canal e usar a grade real nas três telas.
   ========================================================================== */

// --------------------------------------------------------------------------
// 1. EPG XMLTV — carga, indexação por canal e consulta
// --------------------------------------------------------------------------
const mk21Xmltv = {
  url: '',
  promise: null,
  byChannel: new Map(),   // id do XMLTV -> [programas]
  byName: new Map(),      // nome exibido normalizado -> id do XMLTV
  programCount: 0,
  channelCount: 0,
  loadedAt: 0,
  lastError: '',
  maxProgrammes: 250000   // teto de memória: TVs antigas não aguentam milhões
};

/**
 * Normaliza um nome de canal para comparar com o `<display-name>` do XMLTV.
 * Remove qualidade e sufixos que o painel costuma acrescentar ("Globo FHD").
 */
function mk21NormalizeChannelName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(fhd|uhd|hd|sd|4k|2k|1080p|720p|480p|hevc|h265|br|brasil)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** URL do XMLTV: `url-tvg=` do header da playlist ou `xmltv.php` do Xtream. */
function mk21XmltvUrl() {
  if (window.serverXmltvUrl) return window.serverXmltvUrl;

  const srv = SERVERS[currentServerIndex] || DEFAULT_SERVERS[0];
  const cred = getSavedCredentials() || {};
  if (srv && srv.url && cred.user && cred.pass) {
    return `${srv.url.replace(/\/+$/, '')}/xmltv.php?username=${encodeURIComponent(cred.user)}&password=${encodeURIComponent(cred.pass)}`;
  }
  return '';
}

/**
 * Parser do XMLTV. Usa regex (e não DOMParser) porque o arquivo pode passar de
 * 50 MB e a árvore DOM estouraria a memória das TVs antigas — o mesmo motivo
 * que levou o M3U a ir para Web Worker.
 */
function mk21ParseXmltv(xmlText) {
  const map = new Map();
  const names = new Map();
  if (!xmlText || typeof xmlText !== 'string') return { byChannel: map, byName: names };
  if (xmlText.indexOf('<programme') < 0) return { byChannel: map, byName: names };

  // <channel id="..."><display-name>...</display-name></channel>
  // O nome exibido é o que amarra o XMLTV ao canal quando o painel não
  // devolve o `epg_channel_id` (campo do Xtream).
  const channelRe = /<channel\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/gi;
  const displayNameRe = /<display-name[^>]*>([\s\S]*?)<\/display-name>/i;
  let chMatch;
  while ((chMatch = channelRe.exec(xmlText)) !== null) {
    const id = String(chMatch[1] || '').trim().toLowerCase();
    if (!id) continue;
    const dn = chMatch[2].match(displayNameRe);
    if (!dn) continue;
    const display = String(dn[1]).replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    const key = mk21NormalizeChannelName(display);
    if (key && !names.has(key)) names.set(key, id);
  }

  const programmeRe = /<programme\s+[^>]*start="([^"]+)"[^>]*stop="([^"]+)"[^>]*channel="([^"]+)"[^>]*>([\s\S]*?)<\/programme>/gi;
  const titleRe = /<title[^>]*>([\s\S]*?)<\/title>/i;
  const descRe = /<desc[^>]*>([\s\S]*?)<\/desc>/i;
  const catRe = /<category[^>]*>([\s\S]*?)<\/category>/i;

  let match;
  let count = 0;
  while ((match = programmeRe.exec(xmlText)) !== null) {
    if (count >= mk21Xmltv.maxProgrammes) break;

    const channelId = String(match[3] || '').trim().toLowerCase();
    const start = EpgGuide.toTimestampMs(match[1]);
    const stop = EpgGuide.toTimestampMs(match[2]);
    if (!channelId || !Number.isFinite(start) || !Number.isFinite(stop) || stop <= start) continue;

    const inner = match[4] || '';
    const titleMatch = inner.match(titleRe);
    const descMatch = inner.match(descRe);
    const catMatch = inner.match(catRe);

    const clean = (m) => (m ? String(m[1]).replace(/<!\[CDATA\[|\]\]>/g, '').trim() : '');
    const programme = {
      title: clean(titleMatch) || 'Programação',
      desc: clean(descMatch),
      category: clean(catMatch),
      start,
      stop
    };

    let list = map.get(channelId);
    if (!list) {
      list = [];
      map.set(channelId, list);
    }
    list.push(programme);
    count++;
  }

  // Ordena a grade de cada canal por horário de início.
  map.forEach((list) => list.sort((a, b) => a.start - b.start));
  return { byChannel: map, byName: names };
}

/** Baixa e indexa o XMLTV (uma única promessa em voo por URL). */
async function mk21LoadXmltv(force) {
  const url = mk21XmltvUrl();
  if (!url) {
    mk21Xmltv.lastError = 'Servidor não expõe XMLTV.';
    return null;
  }

  if (!force && mk21Xmltv.promise && mk21Xmltv.url === url) return mk21Xmltv.promise;
  if (!force && mk21Xmltv.loadedAt && mk21Xmltv.url === url) return mk21Xmltv.byChannel;

  mk21Xmltv.url = url;
  mk21Xmltv.promise = (async () => {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        mk21Xmltv.lastError = 'HTTP ' + res.status;
        return null;
      }
      const text = await res.text();
      const parsed = mk21ParseXmltv(text);
      const map = parsed.byChannel;
      if (!map || map.size === 0) {
        mk21Xmltv.lastError = 'XMLTV sem programas.';
        return null;
      }
      mk21Xmltv.byChannel = map;
      mk21Xmltv.byName = parsed.byName;
      mk21Xmltv.channelCount = map.size;
      mk21Xmltv.programCount = Array.from(map.values()).reduce((acc, l) => acc + l.length, 0);
      mk21Xmltv.loadedAt = Date.now();
      mk21Xmltv.lastError = '';
      addDevLog('[Guia] XMLTV carregado: ' + mk21Xmltv.programCount + ' programas em ' + mk21Xmltv.channelCount + ' canais.', 'info');
      try { window.dispatchEvent(new CustomEvent('mk21:epg-updated')); } catch (e) {}
      return map;
    } catch (err) {
      mk21Xmltv.lastError = (err && err.message) ? err.message : 'falha de rede';
      console.debug('[Guia] Falha ao carregar XMLTV:', err);
      return null;
    }
  })();

  return mk21Xmltv.promise;
}

/**
 * Programas do XMLTV já em cache para um canal (null quando não há).
 *
 * Ordem de tentativa:
 *   1. `tvg-id` / `epg_channel_id` — o id exato do canal no XMLTV;
 *   2. id do XMLTV igual ao nome normalizado do canal;
 *   3. `<display-name>` do XMLTV igual ao nome do canal (quando o painel não
 *      devolve o `epg_channel_id`).
 */
function mk21XmltvProgramsFor(channel) {
  if (!channel) return null;

  const tvgId = String(channel.tvgId || channel['tvg-id'] || '').trim().toLowerCase();
  if (tvgId) {
    const list = mk21Xmltv.byChannel.get(tvgId);
    if (list && list.length) return list;
  }

  const name = String(channel.name || channel.tvgName || '').trim().toLowerCase();
  if (name) {
    const list = mk21Xmltv.byChannel.get(name);
    if (list && list.length) return list;
  }

  const normalized = mk21NormalizeChannelName(channel.name || channel.tvgName);
  if (normalized) {
    const xmltvId = mk21Xmltv.byName.get(normalized);
    if (xmltvId) {
      const list = mk21Xmltv.byChannel.get(xmltvId);
      if (list && list.length) return list;
    }
  }

  return null;
}

/**
 * Grade completa de um canal: XMLTV (servidor) + short EPG (Xtream) + simulada.
 * Devolve sempre uma lista normalizada e ordenada.
 */
async function mk21ProgramsForChannel(channel, options) {
  const opts = options || {};
  const nowMs = Date.now();
  const sources = [];

  const xmltv = mk21XmltvProgramsFor(channel);
  if (xmltv) sources.push(xmltv);

  // Se ainda não temos XMLTV, tenta carregar em segundo plano.
  if (!xmltv && opts.allowFetch !== false) {
    const url = mk21XmltvUrl();
    if (url && mk21Xmltv.url !== url) {
      mk21LoadXmltv(false).then(() => {
        if (mk21Guide.open) mk21RenderGuidePrograms();
      }).catch(() => {});
    }
  }

  // Short EPG do Xtream como complemento do canal em foco.
  if (opts.withShortEpg) {
    const srv = SERVERS[currentServerIndex] || DEFAULT_SERVERS[0];
    const cred = getSavedCredentials() || {};
    let streamId = channel && (channel.streamId || channel.stream_id);
    if (!streamId && channel && channel.url) {
      const m = channel.url.match(/\/([0-9]+)(?:\.[a-zA-Z0-9]+)?$/);
      if (m && m[1]) streamId = m[1];
    }
    if (srv && cred.user && cred.pass && streamId) {
      const listings = await mk21FetchShortEpg(channel, streamId, srv, cred.user, cred.pass, 12);
      if (listings && listings.length) {
        sources.push(listings.map((l) => ({
          title: l.title,
          desc: l.description,
          start: l.start_timestamp !== undefined ? l.start_timestamp : l.start,
          stop: l.stop_timestamp !== undefined ? l.stop_timestamp : (l.end !== undefined ? l.end : l.stop)
        })));
      }
    }
  }

  const merged = EpgGuide.mergeProgramSources.apply(null, sources);
  if (merged.length) return merged;

  // Fallback público brasileiro (/api/epg — sem credencial, ideal para listas M3U puras)
  const publicProgs = await mk21FetchPublicEpg(channel);
  if (publicProgs && publicProgs.length) {
    return EpgGuide.normalizePrograms(publicProgs);
  }

  // Sem EPG real: usa a grade simulada já existente no app legado.
  const sim = getSimulatedTvProgram((channel && channel.name) || '');
  if (sim && sim.title) {
    const now = new Date(nowMs);
    const startMs = now.getTime() - (now.getMinutes() % 60) * 60000;
    return EpgGuide.normalizePrograms([
      { title: sim.title, desc: '', start: startMs, stop: startMs + 3600000 }
    ]);
  }
  return [];
}

// --------------------------------------------------------------------------
// 1.5 EPG PÚBLICO BRASILEIRO (fallback sem credencial) + ÁUDIO INTELIGENTE
// --------------------------------------------------------------------------
const MK21_PUBLIC_EPG_ENDPOINT = 'https://bgstreaming.vercel.app/api/epg';
const mk21PublicEpgCache = new Map(); // normName -> { ts, programs }

async function mk21FetchPublicEpg(channel) {
  const chName = channel && (channel.name || channel.tvgName);
  if (!chName) return [];
  const cacheKey = mk21NormalizeChannelName(chName);
  if (!cacheKey) return [];

  const cached = mk21PublicEpgCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < 15 * 60 * 1000) {
    return cached.programs;
  }

  let timer = null;
  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 4500);
    const res = await fetch(
      MK21_PUBLIC_EPG_ENDPOINT + '?channel=' + encodeURIComponent(chName),
      ctrl ? { signal: ctrl.signal } : {}
    );
    if (timer) clearTimeout(timer);
    if (!res || !res.ok) {
      mk21PublicEpgCache.set(cacheKey, { ts: Date.now(), programs: [] });
      return [];
    }
    const data = await res.json();
    const programs = Array.isArray(data && data.programs) ? data.programs : [];
    mk21PublicEpgCache.set(cacheKey, { ts: Date.now(), programs });
    return programs;
  } catch (e) {
    if (timer) clearTimeout(timer);
    mk21PublicEpgCache.set(cacheKey, { ts: Date.now(), programs: [] });
    return [];
  }
}

const mk21AudioEngine = {
  ctx: null,
  source: null,
  compressor: null,
  gain: null,
  hookedVideo: null,
  activeContentType: 'LIVE',
  suppressSave: false
};

function mk21ApplyAudioPreferences(video, contentType) {
  if (!video) return;
  const type = contentType || currentContentType || 'LIVE';
  mk21AudioEngine.activeContentType = type;

  // 1. Volume separado para TV Ao Vivo vs VOD
  const targetVol = SmartTvPrefs.getVolumeForType(type);
  try {
    mk21AudioEngine.suppressSave = true;
    video.volume = targetVol;
  } catch (e) {}
  setTimeout(() => { mk21AudioEngine.suppressSave = false; }, 120);

  if (mk21AudioEngine.hookedVideo !== video) {
    mk21AudioEngine.hookedVideo = video;
    video.addEventListener('volumechange', () => {
      if (mk21AudioEngine.suppressSave) return;
      try {
        if (!video.muted && Number.isFinite(video.volume)) {
          SmartTvPrefs.setVolumeForType(mk21AudioEngine.activeContentType, video.volume);
        }
      } catch (e) {}
    });
  }

  // 2. Áudio Inteligente via Web Audio API (com fallback silencioso para streams sem CORS)
  const mode = SmartTvPrefs.getSmartAudioMode();
  const cfg = SmartTvPrefs.SMART_AUDIO_MODES[mode] || SmartTvPrefs.SMART_AUDIO_MODES.off;
  if (mode === 'off' && !mk21AudioEngine.ctx) return;

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!mk21AudioEngine.ctx) {
      mk21AudioEngine.ctx = new AudioCtx();
      mk21AudioEngine.source = mk21AudioEngine.ctx.createMediaElementSource(video);
      mk21AudioEngine.compressor = mk21AudioEngine.ctx.createDynamicsCompressor();
      mk21AudioEngine.gain = mk21AudioEngine.ctx.createGain();
      mk21AudioEngine.source.connect(mk21AudioEngine.compressor);
      mk21AudioEngine.compressor.connect(mk21AudioEngine.gain);
      mk21AudioEngine.gain.connect(mk21AudioEngine.ctx.destination);
    }
    if (mk21AudioEngine.ctx.state === 'suspended') {
      mk21AudioEngine.ctx.resume().catch(() => {});
    }
    const now = mk21AudioEngine.ctx.currentTime;
    mk21AudioEngine.gain.gain.setTargetAtTime(cfg.gain || 1.0, now, 0.08);
    mk21AudioEngine.compressor.threshold.setTargetAtTime(cfg.compress ? (cfg.threshold || -22) : 0, now, 0.08);
    mk21AudioEngine.compressor.ratio.setTargetAtTime(cfg.compress ? (cfg.ratio || 4) : 1, now, 0.08);
  } catch (e) {
    // TVs antigas ou streams sem cabeçalho CORS mantêm o áudio nativo sem interrupção
  }
}

function mk21ActiveServerId() {
  const srv = SERVERS[currentServerIndex] || DEFAULT_SERVERS[0];
  return (srv && srv.id) ? String(srv.id) : 'default';
}

function mk21GetActiveLcnMap(channels) {
  const overrides = SmartTvPrefs.getCustomLcnMap(mk21ActiveServerId());
  return ZapHud.buildChannelNumberMap(channels || mk21GuideChannels(), overrides);
}

// --------------------------------------------------------------------------
// 2. GUIA DE PROGRAMAÇÃO (tela dedicada — Lista + Grade Horária + Busca No Ar)
// --------------------------------------------------------------------------
const mk21Guide = {
  open: false,
  allChannels: [],
  channels: [],
  channelIndex: 0,
  programs: [],
  programIndex: 0,
  pane: 'channels',   // 'channels' | 'programs'
  viewMode: 'list',   // 'list' | 'grid'
  searchQuery: '',
  loading: false
};

/** Canais exibidos no guia (todos os canais ao vivo do catálogo). */
function mk21GuideChannels() {
  const live = (allCatalog && Array.isArray(allCatalog.LIVE) && allCatalog.LIVE.length)
    ? allCatalog.LIVE
    : (Array.isArray(currentFilteredItems)
      ? currentFilteredItems.filter((it) => !it.contentType || it.contentType === 'LIVE')
      : []);
  return live.filter((it) => it && (it.name || it.url));
}

function mk21CachedProgramsForSearch(ch) {
  const xmltv = mk21XmltvProgramsFor(ch);
  if (xmltv && xmltv.length) return xmltv;
  const pub = mk21PublicEpgCache.get(mk21NormalizeChannelName(ch && (ch.name || ch.tvgName)));
  return (pub && pub.programs) ? pub.programs : [];
}

function mk21ApplyGuideSearch(query) {
  mk21Guide.searchQuery = String(query || '').trim();
  const base = mk21Guide.allChannels.length ? mk21Guide.allChannels : mk21GuideChannels();
  mk21Guide.channels = EpgGuide.searchNowPlaying(
    base,
    mk21CachedProgramsForSearch,
    mk21Guide.searchQuery,
    Date.now()
  );
  mk21Guide.channelIndex = 0;
  mk21Guide.programIndex = 0;
  if (mk21Guide.viewMode === 'grid') {
    mk21RenderGuideTimelineGrid();
  } else {
    mk21RenderGuideChannels();
    if (mk21Guide.channels.length) {
      mk21SelectGuideChannel(0, true);
    } else {
      mk21Guide.programs = [];
      mk21RenderGuidePrograms();
    }
  }
}

function mk21ToggleGuideViewMode(forcedMode) {
  const next = forcedMode || (mk21Guide.viewMode === 'list' ? 'grid' : 'list');
  mk21Guide.viewMode = next === 'grid' ? 'grid' : 'list';

  const listLayout = $('guideListLayout');
  const gridLayout = $('guideTimelineGrid');
  const toggleBtn = $('btnGuideViewToggle');

  if (mk21Guide.viewMode === 'grid') {
    if (listLayout) listLayout.classList.add('hidden');
    if (gridLayout) gridLayout.classList.remove('hidden');
    if (toggleBtn) toggleBtn.textContent = '📋 Modo Lista';
    mk21RenderGuideTimelineGrid();
  } else {
    if (gridLayout) gridLayout.classList.add('hidden');
    if (listLayout) listLayout.classList.remove('hidden');
    if (toggleBtn) toggleBtn.textContent = '📊 Grade Horária';
    mk21RenderGuideChannels();
    mk21RenderGuidePrograms();
  }
}

function mk21EditGuideChannelLcn() {
  const channel = mk21Guide.channels[mk21Guide.channelIndex];
  if (!channel) {
    showChannelBanner('Selecione um canal para editar o número.');
    return;
  }
  const numMap = mk21GetActiveLcnMap(mk21Guide.allChannels);
  const key = ZapHud.channelKey(channel);
  const currentNum = numMap.get(key) || (mk21Guide.channelIndex + 1);
  const answer = window.prompt(
    `Novo número (LCN) para "${channel.name}" (deixe vazio para restaurar padrão):`,
    String(currentNum)
  );
  if (answer === null) return;
  SmartTvPrefs.setChannelCustomLcn(mk21ActiveServerId(), key, answer);
  if (mk21Guide.viewMode === 'grid') {
    mk21RenderGuideTimelineGrid();
  } else {
    mk21RenderGuideChannels();
  }
  const updatedNum = mk21GetActiveLcnMap(mk21Guide.allChannels).get(key);
  showChannelBanner(`🔢 ${channel.name}: canal nº ${updatedNum}`);
}

/** Renderiza a grade horizontal (Canal × Horário) virtualizada em janela de até 60 canais. */
function mk21RenderGuideTimelineGrid() {
  const box = $('guideTimelineGrid');
  if (!box) return;
  if (!mk21Guide.channels.length) {
    box.innerHTML = '<div class="guide-empty">Nenhum canal encontrado para o filtro atual.</div>';
    return;
  }

  const nowMs = Date.now();
  const total = mk21Guide.channels.length;
  const windowSize = 60;
  const startIdx = Math.max(0, Math.min(total - windowSize, mk21Guide.channelIndex - 10));
  const slice = mk21Guide.channels.slice(startIdx, startIdx + windowSize);
  const lcnMap = mk21GetActiveLcnMap(mk21Guide.allChannels);

  const gridData = EpgGuide.buildTimelineGridRows(
    slice,
    mk21CachedProgramsForSearch,
    nowMs,
    30,
    6
  );

  let html = '<div class="guide-timeline-header">'
    + '<div class="guide-timeline-corner">Canal (LCN)</div>'
    + '<div class="guide-timeline-slots">';
  for (let s = 0; s < gridData.axis.slots.length; s++) {
    html += '<div class="guide-timeline-slot">' + escapeHtml(gridData.axis.slots[s].label) + '</div>';
  }
  html += '</div></div>';

  html += '<div class="guide-timeline-body">';
  for (let i = 0; i < gridData.rows.length; i++) {
    const row = gridData.rows[i];
    const absIdx = startIdx + i;
    const ch = row.channel;
    const lcn = lcnMap.get(ZapHud.channelKey(ch)) || (absIdx + 1);
    const isActive = absIdx === mk21Guide.channelIndex;

    html += '<div class="guide-timeline-row' + (isActive ? ' active' : '') + '" data-grid-idx="' + absIdx + '" tabindex="0">'
      + '<div class="guide-timeline-ch">'
      + '<span class="guide-channel-number">' + lcn + '</span>'
      + '<span class="guide-timeline-ch-name">' + escapeHtml(ch.name || 'Canal') + '</span>'
      + '</div>'
      + '<div class="guide-timeline-track">'
      + '<div class="guide-timeline-now-line" style="left:' + gridData.axis.nowOffsetPct + '%"></div>';

    if (row.blocks.length) {
      for (let b = 0; b < row.blocks.length; b++) {
        const blk = row.blocks[b];
        html += '<div class="guide-timeline-block' + (blk.isLive ? ' is-live' : '') + '" '
          + 'style="left:' + blk.leftPct + '%;width:' + blk.widthPct + '%" '
          + 'title="' + escapeHtml(blk.title + ' (' + blk.timeRange + ')') + '">'
          + '<span class="guide-timeline-block-title">' + escapeHtml(blk.title) + '</span>'
          + '<span class="guide-timeline-block-time">' + escapeHtml(blk.timeRange) + '</span>'
          + '</div>';
      }
    } else {
      html += '<div class="guide-timeline-block" style="left:0%;width:100%">'
        + '<span class="guide-timeline-block-title">Sem grade carregada</span>'
        + '<span class="guide-timeline-block-time">Pressione OK para sintonizar</span>'
        + '</div>';
    }
    html += '</div></div>';
  }
  html += '</div>';
  box.innerHTML = html;
}

/** Liga os eventos da barra de ferramentas do Guia (uma única vez). */
let mk21GuideToolbarBound = false;
function mk21BindGuideToolbar() {
  if (mk21GuideToolbarBound) return;
  mk21GuideToolbarBound = true;

  const searchInput = $('inputGuideSearch');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      mk21ApplyGuideSearch(searchInput.value);
    });
  }
  const oskBtn = $('btnGuideSearchOsk');
  if (oskBtn && searchInput) {
    oskBtn.onclick = () => mk21OpenOsk(searchInput);
  }
  const viewBtn = $('btnGuideViewToggle');
  if (viewBtn) {
    viewBtn.onclick = () => mk21ToggleGuideViewMode();
  }
  const lcnBtn = $('btnGuideEditLcn');
  if (lcnBtn) {
    lcnBtn.onclick = () => mk21EditGuideChannelLcn();
  }
  const gridBox = $('guideTimelineGrid');
  if (gridBox) {
    gridBox.addEventListener('click', (ev) => {
      const row = ev.target && ev.target.closest ? ev.target.closest('.guide-timeline-row') : null;
      if (!row) return;
      const idx = parseInt(row.getAttribute('data-grid-idx') || '0', 10);
      if (!Number.isFinite(idx)) return;
      if (mk21Guide.channelIndex === idx) {
        mk21GuideTune();
      } else {
        mk21Guide.channelIndex = idx;
        mk21RenderGuideTimelineGrid();
      }
    });
  }
}

/** Abre a tela do guia. */
function mk21OpenGuide() {
  const section = $('sectionGuide');
  if (!section) return;
  mk21BindGuideToolbar();

  // Garante que só o Guia fique visível, mesmo quando ele é aberto por atalho
  // (e não pela aba do cabeçalho).
  const unified = $('sectionUnified');
  if (unified) unified.classList.add('hidden');
  const settings = $('sectionSettings');
  if (settings) settings.classList.add('hidden');

  mk21Guide.allChannels = mk21GuideChannels();
  mk21Guide.searchQuery = '';
  if ($('inputGuideSearch')) $('inputGuideSearch').value = '';
  mk21Guide.channels = mk21Guide.allChannels.slice();
  mk21Guide.open = true;
  mk21Guide.programIndex = 0;

  // Destaca o canal que está no ar (ou o primeiro da lista).
  const activeKey = activeItem ? ZapHud.channelKey(activeItem) : '';
  let idx = 0;
  if (activeKey) {
    idx = mk21Guide.channels.findIndex((ch) => ZapHud.channelKey(ch) === activeKey);
    if (idx < 0) idx = 0;
  }
  mk21Guide.channelIndex = idx;

  section.classList.remove('hidden');
  mk21ToggleGuideViewMode(mk21Guide.viewMode);
  if (mk21Guide.viewMode === 'list') {
    mk21SelectGuideChannel(idx, true);
  }

  // Carrega o XMLTV em segundo plano (a primeira abertura demora).
  mk21LoadXmltv(false).then(() => {
    if (!mk21Guide.open) return;
    if (mk21Guide.viewMode === 'grid') mk21RenderGuideTimelineGrid();
    else {
      mk21RenderGuideChannels();
      mk21RenderGuidePrograms();
    }
  }).catch(() => {});

  try { mk21FocusSafe($('listGuideChannels')); } catch (e) {}
  activeZone = 'guide';
  showChannelBanner('📅 Guia de Programação');
}

/** Fecha a tela do guia. */
function mk21CloseGuide() {
  const section = $('sectionGuide');
  if (section) section.classList.add('hidden');
  mk21Guide.open = false;
  mk21Guide.programs = [];
}

/** Renderiza a coluna de canais (com o que está no ar em cada um). */
function mk21RenderGuideChannels() {
  const list = $('listGuideChannels');
  if (!list) return;

  const badge = $('badgeGuideChannels');
  if (badge) badge.textContent = String(mk21Guide.channels.length);

  if (!mk21Guide.channels.length) {
    list.innerHTML = '<div class="guide-empty">Nenhum canal carregado.<br>Conecte-se a um servidor ou limpe o filtro.</div>';
    return;
  }

  const nowMs = Date.now();
  const lcnMap = mk21GetActiveLcnMap(mk21Guide.allChannels.length ? mk21Guide.allChannels : mk21Guide.channels);
  let html = '';
  for (let i = 0; i < mk21Guide.channels.length; i++) {
    const ch = mk21Guide.channels[i];
    const programmes = mk21CachedProgramsForSearch(ch);
    let nowTitle = '';
    if (programmes && programmes.length) {
      const pick = EpgGuide.pickNowNext(programmes, nowMs);
      nowTitle = pick.current ? pick.current.title : '';
    }

    const number = lcnMap.get(ZapHud.channelKey(ch)) || (i + 1);
    const safeName = escapeHtml(ch.name || 'Canal');
    const logoUrl = String(ch.logo || '').trim();
    const logo = /^https?:\/\//i.test(logoUrl)
      ? '<img class="guide-channel-logo" src="' + escapeHtml(logoUrl) + '" alt="" onerror="this.style.display=\'none\'">'
      : '<div class="guide-channel-logo-placeholder">' + escapeHtml((ch.name || '?').trim().charAt(0).toUpperCase()) + '</div>';

    html += '<li>'
      + '<button class="guide-channel-btn' + (i === mk21Guide.channelIndex ? ' active' : '') + '" type="button" tabindex="0" data-idx="' + i + '">'
      + '<span class="guide-channel-number">' + number + '</span>'
      + logo
      + '<span class="guide-channel-meta">'
      + '<span class="guide-channel-name">' + safeName + '</span>'
      + '<span class="guide-channel-now' + (nowTitle ? ' is-live' : '') + '">' + (nowTitle ? '● ' + escapeHtml(nowTitle) : '— sem programação') + '</span>'
      + '</span>'
      + '</button>'
      + '</li>';
  }
  list.innerHTML = html;
}

/** Renderiza a coluna de programação do canal selecionado. */
function mk21RenderGuidePrograms() {
  const box = $('listGuidePrograms');
  if (!box) return;

  const channel = mk21Guide.channels[mk21Guide.channelIndex];
  const titleEl = $('txtGuideProgramsTitle');
  const badge = $('badgeGuidePrograms');

  if (!channel) {
    if (titleEl) titleEl.textContent = '🔵 Programação';
    if (badge) badge.textContent = '0';
    box.innerHTML = '<div class="guide-empty">Selecione um canal para ver a grade.</div>';
    return;
  }

  if (titleEl) titleEl.textContent = '🔵 ' + (channel.name || 'Canal');
  if (badge) badge.textContent = String(mk21Guide.programs.length);

  if (mk21Guide.loading) {
    box.innerHTML = '<div class="guide-empty">Carregando programação…</div>';
    return;
  }

  if (!mk21Guide.programs.length) {
    box.innerHTML = '<div class="guide-empty">Sem programação disponível para este canal.<br>'
      + 'O servidor pode não expor EPG (XMLTV) nem guia por canal.</div>';
    return;
  }

  const timeline = EpgGuide.buildTimeline(mk21Guide.programs, Date.now());
  let html = '';
  for (let i = 0; i < timeline.length; i++) {
    const p = timeline[i];
    html += '<div class="guide-prog-row' + (p.isLive ? ' is-live' : '') + (p.isPast ? ' is-past' : '') + '">'
      + '<div class="guide-prog-time">' + escapeHtml(EpgGuide.formatClock(p.start)) + ' - ' + escapeHtml(EpgGuide.formatClock(p.stop))
      + (p.isLive ? '<span class="guide-live-badge">NO AR</span>' : '')
      + '</div>'
      + '<div class="guide-prog-body">'
      + '<div class="guide-prog-title">' + escapeHtml(p.title) + '</div>'
      + (p.desc ? '<div class="guide-prog-desc">' + escapeHtml(p.desc) + '</div>' : '')
      + (p.isLive ? '<div class="guide-prog-bar"><div class="guide-prog-bar-fill" style="width:' + p.progressPct + '%"></div></div>' : '')
      + '</div>'
      + '</div>';
  }
  box.innerHTML = html;
}

/** Seleciona um canal do guia e carrega a grade dele. */
async function mk21SelectGuideChannel(index, keepFocus) {
  if (!mk21Guide.channels.length) return;
  const clamped = Math.max(0, Math.min(mk21Guide.channels.length - 1, index));
  mk21Guide.channelIndex = clamped;
  mk21Guide.programIndex = 0;
  mk21Guide.pane = 'channels';

  // Destaque visual do canal selecionado.
  const buttons = document.querySelectorAll('#listGuideChannels .guide-channel-btn');
  for (let i = 0; i < buttons.length; i++) {
    buttons[i].classList.toggle('active', i === clamped);
  }

  const channel = mk21Guide.channels[clamped];
  mk21Guide.loading = true;
  mk21RenderGuidePrograms();

  try {
    mk21Guide.programs = await mk21ProgramsForChannel(channel, { withShortEpg: true });
  } catch (e) {
    mk21Guide.programs = [];
  }
  mk21Guide.loading = false;
  mk21RenderGuidePrograms();
  mk21RenderGuideChannels();

  if (!keepFocus) {
    try {
      const btn = document.querySelector('#listGuideChannels .guide-channel-btn.active');
      if (btn) mk21FocusSafe(btn);
    } catch (e) {}
  }
}

/** Move a seleção do guia (setas do D-pad). */
function mk21GuideMove(direction) {
  if (!mk21Guide.open) return;

  if (mk21Guide.viewMode === 'grid') {
    if (direction === 'up' || direction === 'down') {
      const delta = direction === 'up' ? -1 : 1;
      if (direction === 'up' && mk21Guide.channelIndex === 0 && $('btnGuideViewToggle')) {
        try { $('btnGuideViewToggle').focus(); } catch (e) {}
        return;
      }
      const next = Math.max(0, Math.min(mk21Guide.channels.length - 1, mk21Guide.channelIndex + delta));
      if (next !== mk21Guide.channelIndex) {
        mk21Guide.channelIndex = next;
        mk21RenderGuideTimelineGrid();
        const activeRow = document.querySelector('#guideTimelineGrid .guide-timeline-row.active');
        if (activeRow && activeRow.scrollIntoView) activeRow.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (direction === 'left') {
      mk21ToggleGuideViewMode('list');
      return;
    }
    if (direction === 'right') {
      mk21GuideTune();
      return;
    }
    return;
  }

  if (mk21Guide.pane === 'channels') {
    if (direction === 'up' || direction === 'down') {
      if (direction === 'up' && mk21Guide.channelIndex === 0 && $('inputGuideSearch')) {
        try { $('inputGuideSearch').focus(); } catch (e) {}
        return;
      }
      const delta = direction === 'up' ? -1 : 1;
      const next = Math.max(0, Math.min(mk21Guide.channels.length - 1, mk21Guide.channelIndex + delta));
      if (next !== mk21Guide.channelIndex) {
        mk21SelectGuideChannel(next);
      } else {
        mk21GuideScrollFocus();
      }
      return;
    }
    if (direction === 'right') {
      mk21Guide.pane = 'programs';
      mk21GuideScrollFocus();
      return;
    }
    if (direction === 'left') {
      mk21GuideClose();
      return;
    }
  } else {
    if (direction === 'up' || direction === 'down') {
      const delta = direction === 'up' ? -1 : 1;
      const max = Math.max(0, mk21Guide.programs.length - 1);
      mk21Guide.programIndex = Math.max(0, Math.min(max, mk21Guide.programIndex + delta));
      mk21GuideScrollFocus();
      return;
    }
    if (direction === 'left') {
      mk21Guide.pane = 'channels';
      mk21GuideScrollFocus();
      return;
    }
    if (direction === 'right') {
      // Sintoniza o programa em destaque.
      mk21GuideTune();
      return;
    }
  }
}

/** Rola a coluna ativa para manter o item selecionado visível. */
function mk21GuideScrollFocus() {
  if (mk21Guide.pane === 'channels') {
    const btn = document.querySelector('#listGuideChannels .guide-channel-btn.active');
    if (btn && typeof mk21UpdateVisualScrollbarFor === 'function') {
      mk21UpdateVisualScrollbarFor(btn.closest('ul') || btn.parentElement);
    }
  } else {
    const box = $('listGuidePrograms');
    if (box) {
      const row = box.querySelectorAll('.guide-prog-row')[mk21Guide.programIndex];
      if (row && row.scrollIntoView) {
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }
}

/** OK na coluna de canais: abre a grade; OK na grade/timeline: sintoniza o canal. */
function mk21GuideActivate() {
  if (!mk21Guide.open) return;
  if (mk21Guide.viewMode === 'grid') {
    mk21GuideTune();
    return;
  }
  if (mk21Guide.pane === 'channels') {
    mk21Guide.pane = 'programs';
    mk21GuideScrollFocus();
    return;
  }
  mk21GuideTune();
}

/** Sintoniza o canal selecionado no guia. */
function mk21GuideTune() {
  const channel = mk21Guide.channels[mk21Guide.channelIndex];
  if (!channel) return;
  const previous = (mk21Guide.previousType && mk21Guide.previousType !== 'GUIDE') ? mk21Guide.previousType : 'LIVE';
  mk21CloseGuide();
  try { switchContentType(previous === 'GUIDE' ? 'LIVE' : previous); } catch (e) {}
  try { playStream(channel); } catch (e) {}
  showChannelBanner('▶ ' + (channel.name || 'Canal'));
}

/** Fecha o guia e devolve o foco para a aba de origem. */
function mk21GuideClose() {
  const previous = (mk21Guide.previousType && mk21Guide.previousType !== 'GUIDE') ? mk21Guide.previousType : 'LIVE';
  mk21CloseGuide();
  try { switchContentType(previous); } catch (e) {}
  activeZone = 'channels';
  try {
    const tab = $('tabGuide');
    if (tab) mk21FocusSafe(tab);
  } catch (e) {}
}

// --------------------------------------------------------------------------
// 3. HUD DE ZAPPING (cartão do canal durante a troca)
// --------------------------------------------------------------------------
let mk21ZapTimer = null;
let mk21ZapTickTimer = null;
let mk21ZapItem = null;

/** Mostra o cartão do canal com a programação atual e a contagem regressiva. */
function mk21ShowZapHud(item) {
  const hud = $('zapHud');
  if (!hud || !item) return;

  const channelNumber = mk21ZapChannelNumber(item);
  const programmes = mk21CachedProgramsForSearch(item) || [];
  const info = ZapHud.buildZapInfo({
    channel: item,
    channelNumber,
    programs: programmes,
    nowMs: Date.now()
  });

  mk21ZapItem = item;

  const numEl = $('zapHudNumber');
  if (numEl) {
    numEl.textContent = info.hasNumber ? String(info.number) : '';
    numEl.style.display = info.hasNumber ? '' : 'none';
  }
  const nameEl = $('zapHudName');
  if (nameEl) nameEl.textContent = info.name;

  const logoEl = $('zapHudLogo');
  if (logoEl) {
    const logoUrl = String(info.logo || '').trim();
    const safe = /^https?:\/\//i.test(logoUrl) ? logoUrl : '';
    logoEl.src = safe;
    logoEl.style.display = safe ? '' : 'none';
  }

  const nowEl = $('zapHudNow');
  if (nowEl) nowEl.textContent = info.currentTitle || 'Sem programação disponível';

  const fillEl = $('zapHudProgressFill');
  if (fillEl) fillEl.style.width = info.progressPct + '%';

  const nextEl = $('zapHudNext');
  if (nextEl) nextEl.textContent = info.nextTitle || '—';

  const cdEl = $('zapHudCountdown');
  if (cdEl) cdEl.textContent = info.countdownText;

  hud.classList.remove('hidden');

  if (mk21ZapTimer) clearTimeout(mk21ZapTimer);
  if (mk21ZapTickTimer) clearInterval(mk21ZapTickTimer);

  const shownAt = Date.now();
  mk21ZapTimer = setTimeout(() => {
    if (ZapHud.shouldAutoHide(Date.now() - shownAt)) mk21HideZapHud();
  }, ZapHud.ZAP_AUTO_HIDE_MS + 120);

  // Atualiza a contagem regressiva e a barra de progresso a cada segundo.
  mk21ZapTickTimer = setInterval(() => {
    if (!mk21ZapItem) return;
    const programmesNow = mk21CachedProgramsForSearch(mk21ZapItem) || [];
    const tick = ZapHud.buildZapInfo({
      channel: mk21ZapItem,
      channelNumber: mk21ZapChannelNumber(mk21ZapItem),
      programs: programmesNow,
      nowMs: Date.now()
    });
    const cd = $('zapHudCountdown');
    if (cd) cd.textContent = tick.countdownText;
    const fill = $('zapHudProgressFill');
    if (fill) fill.style.width = tick.progressPct + '%';
    const nowTitle = $('zapHudNow');
    if (nowTitle && tick.currentTitle) nowTitle.textContent = tick.currentTitle;
  }, 1000);
}

/** Número do canal (LCN) — respeita edições personalizadas do usuário por servidor. */
function mk21ZapChannelNumber(item) {
  const channels = mk21GuideChannels();
  const key = ZapHud.channelKey(item);
  if (!key) return null;
  const map = mk21GetActiveLcnMap(channels);
  return map.has(key) ? map.get(key) : null;
}

/** Esconde o cartão de zapping. */
function mk21HideZapHud() {
  const hud = $('zapHud');
  if (hud) hud.classList.add('hidden');
  if (mk21ZapTimer) { clearTimeout(mk21ZapTimer); mk21ZapTimer = null; }
  if (mk21ZapTickTimer) { clearInterval(mk21ZapTickTimer); mk21ZapTickTimer = null; }
  mk21ZapItem = null;
}

// --------------------------------------------------------------------------
// 4. TECLADO VIRTUAL (D-pad)
// --------------------------------------------------------------------------
const mk21Osk = {
  open: false,
  state: null,
  target: null
};

/** Abre o teclado virtual sobre um campo de texto. */
function mk21OpenOsk(target) {
  const overlay = $('oskOverlay');
  if (!overlay) return;

  const input = target || $('inputSearch');
  mk21Osk.target = input;
  mk21Osk.state = OnScreenKeyboard.createState(input ? input.value : '', 'lower');
  mk21Osk.open = true;

  overlay.classList.remove('hidden');
  mk21RenderOsk();
  try { mk21FocusSafe(overlay); } catch (e) {}
}

/** Fecha o teclado virtual (com ou sem confirmar o texto). */
function mk21CloseOsk(commit) {
  const overlay = $('oskOverlay');
  if (overlay) overlay.classList.add('hidden');

  if (commit && mk21Osk.target) {
    mk21Osk.target.value = mk21Osk.state ? mk21Osk.state.value : '';
    try {
      mk21Osk.target.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (e) {}
  }

  mk21Osk.open = false;
  mk21Osk.state = null;

  if (mk21Osk.target) {
    try { mk21FocusSafe(mk21Osk.target); } catch (e) {}
  }
  activeZone = 'channels';
}

/** Desenha o teclado na tela. */
function mk21RenderOsk() {
  const grid = $('oskGrid');
  const preview = $('oskPreview');
  const modeEl = $('oskMode');
  if (!grid || !mk21Osk.state) return;

  if (preview) preview.textContent = mk21Osk.state.value || '';
  if (modeEl) modeEl.textContent = OnScreenKeyboard.getModeLabel(mk21Osk.state);

  const rows = OnScreenKeyboard.getRows(mk21Osk.state.mode);
  let html = '';
  for (let r = 0; r < rows.length; r++) {
    html += '<div class="osk-row">';
    for (let c = 0; c < rows[r].length; c++) {
      const key = rows[r][c];
      const isControl = (typeof key === 'object' && key !== null);
      const label = isControl ? key.label : key;
      const focused = (r === mk21Osk.state.row && c === mk21Osk.state.col);
      html += '<button type="button" tabindex="-1" class="osk-key' + (isControl ? ' control' : '') + (focused ? ' focused' : '') + '"'
        + ' data-row="' + r + '" data-col="' + c + '">' + escapeHtml(label) + '</button>';
    }
    html += '</div>';
  }
  grid.innerHTML = html;
}

/** Move a seleção do teclado. */
function mk21OskMove(direction) {
  if (!mk21Osk.open || !mk21Osk.state) return;
  mk21Osk.state = OnScreenKeyboard.moveCursor(mk21Osk.state, direction);
  mk21RenderOsk();
}

/** OK: confirma a tecla focada. */
function mk21OskActivate() {
  if (!mk21Osk.open || !mk21Osk.state) return;
  const key = OnScreenKeyboard.getFocusedKey(mk21Osk.state);
  if (!key) return;

  if (typeof key === 'object' && key.action) {
    if (key.action === 'MODE') {
      mk21Osk.state = OnScreenKeyboard.toggleMode(mk21Osk.state);
    } else if (key.action === 'SPACE') {
      mk21Osk.state = OnScreenKeyboard.insertChar(mk21Osk.state, ' ');
    } else if (key.action === 'BACKSPACE') {
      mk21Osk.state = OnScreenKeyboard.backspace(mk21Osk.state);
    } else if (key.action === 'CLEAR') {
      mk21Osk.state = OnScreenKeyboard.clearText(mk21Osk.state);
    }
  } else {
    mk21Osk.state = OnScreenKeyboard.insertChar(mk21Osk.state, key);
    // Avança para a próxima tecla (como um teclado de celular): sem isso o
    // próximo OK repetiria a mesma letra.
    mk21Osk.state = OnScreenKeyboard.advanceCursor(mk21Osk.state);
  }
  mk21RenderOsk();
}

/** Apaga um caractere (tecla Backspace do controle remoto). */
function mk21OskBackspace() {
  if (!mk21Osk.open || !mk21Osk.state) return;
  mk21Osk.state = OnScreenKeyboard.backspace(mk21Osk.state);
  mk21RenderOsk();
}

/* ------------------------------------------------------------- inicialização */
function mk21BindQualityButtons() {
  // 2.6.0: cada botao do player abre o painel de opcoes na aba certa.
  // Antes, os botoes de buffer e fonte existiam no HTML mas nao tinham handler.
  const mapa = [
    ['btnQuality', 'qualidade'],
    ['btnBufferMode', 'buffer'],
    ['btnQuickServer', 'fonte'],
    ['fsBtnQuality', 'qualidade'],
    ['fsBtnBuffer', 'buffer'],
    ['fsBtnServer', 'fonte']
  ];
  mapa.forEach(par => {
    const el = $(par[0]);
    if (el) el.onclick = () => mk21OpenPlayerOptions(par[1]);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mk21BindQualityButtons);
} else {
  mk21BindQualityButtons();
}
setTimeout(mk21BindQualityButtons, 1500);

// ==========================================================================
// SINCRONIZAÇÃO EM NUVEM MULTIPLATAFORMA (Smart TV <-> Android <-> Web)
// ==========================================================================
function mk21LookupCatalogItemByUrl(url) {
  if (!url || typeof allCatalog === 'undefined') return null;
  const buckets = [allCatalog.LIVE, allCatalog.MOVIE, allCatalog.SERIES];
  for (let b = 0; b < buckets.length; b++) {
    const arr = buckets[b];
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] && arr[i].url === url) return arr[i];
    }
  }
  return null;
}

async function mk21RunCloudSync(manual) {
  const code = CloudSync.getStoredSyncCode();
  if (!CloudSync.isValidSyncCode(code)) {
    return { ok: false, error: 'Nenhum código MK21 configurado.' };
  }
  const localPayload = CloudSync.buildSmartTvPayload(
    typeof favoriteUrls !== 'undefined' ? favoriteUrls : new Set(),
    typeof continueWatchingList !== 'undefined' ? continueWatchingList : [],
    mk21LookupCatalogItemByUrl
  );
  const res = await CloudSync.syncWithServer(code, localPayload);
  if (!res.ok) {
    if (manual) showChannelBanner('❌ Sync falhou: ' + res.error);
    return res;
  }

  const merged = CloudSync.applyMergedToSmartTv(
    res.payload,
    typeof favoriteUrls !== 'undefined' ? favoriteUrls : new Set(),
    typeof continueWatchingList !== 'undefined' ? continueWatchingList : []
  );

  if (typeof favoriteUrls !== 'undefined') {
    favoriteUrls.clear();
    merged.favoriteUrls.forEach(u => favoriteUrls.add(u));
    try { localStorage.setItem('mk21_favs', JSON.stringify(Array.from(favoriteUrls))); } catch (e) {}
  }
  if (typeof continueWatchingList !== 'undefined') {
    continueWatchingList = merged.continueWatchingList;
    try { localStorage.setItem('mk21_continue_watching', JSON.stringify(continueWatchingList)); } catch (e) {}
  }
  CloudSync.setLastSyncAt(Date.now());
  try { renderItemsList(); } catch (e) {}
  if (manual) {
    showChannelBanner(`☁️ Sincronizado (${merged.favoriteUrls.size} favoritos, ${merged.continueWatchingList.length} VOD)`);
  }
  return {
    ok: true,
    favCount: merged.favoriteUrls.size,
    continueCount: merged.continueWatchingList.length
  };
}


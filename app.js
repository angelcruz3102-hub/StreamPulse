import { STATUS, store, saveConfig, setDiagnostic, parseStreamInputs } from './state.js';
import { TwitchConnector } from './connectors/twitch.js';
import { KickConnector } from './connectors/kick.js';
import { YouTubeConnector } from './connectors/youtube.js';
import { AudioEngine } from './audio-engine.js';
import { VideoEngine } from './video-engine.js';
import { ChatRadar } from './radar.js';
import { HypeEngine } from './hype.js';
import { AlertManager } from './alerts.js';
import { UIController } from './ui.js';
import { initTheme, applyTheme } from './theme.js';
import {
  MAX_SAVED_CHANNELS,
  loadSavedSession,
  saveSessionFromStore,
  clearSavedSession
} from './session.js';
import {
  sanitizeCsvCell,
  sanitizeFilename,
  sanitizeText
} from './security.js';

initTheme();

const connectors = new Map();
let demoInterval = null;
let lastVideoFramesSnap = 0;
let lastVideoFramesTime = 0;

const SEVERITY_RANK = {
  neutral: 0,
  green: 0,
  mamey: 1,
  red: 2
};

const lastTrafficSeverity = {
  audio: 0,
  video: 0,
  signal: 0
};

function notifyCriticalHaptics() {
  try {
    navigator.vibrate?.([200, 100, 200]);
  } catch { /* ignore */ }
}

function applyTrafficTransition(pillar, color, label) {
  ui.setTrafficLight?.(pillar, color, label);
  const nextRank = SEVERITY_RANK[color] ?? 0;
  const prevRank = lastTrafficSeverity[pillar] ?? 0;
  lastTrafficSeverity[pillar] = nextRank;

  if (nextRank > prevRank) {
    ui.triggerScreenFlash?.(color === 'red' ? 'red' : 'mamey');
    if (color === 'red') {
      notifyCriticalHaptics();
    }
  }
}

window.addEventListener('error', (e) => {
  const code = `ERR-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  setDiagnostic(`sys:${code}`, {
    name: `Sistema (${code})`,
    status: STATUS.ERROR,
    errorCause: sanitizeText(e.message || 'Error inesperado de ejecución', 120)
  });
});

window.addEventListener('unhandledrejection', (e) => {
  const code = `PRM-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const reason = e.reason?.message || String(e.reason || 'Operación asíncrona cancelada');
  setDiagnostic(`sys:${code}`, {
    name: `Sistema (${code})`,
    status: STATUS.ERROR,
    errorCause: sanitizeText(reason, 120)
  });
});

const alerts = new AlertManager((sev, msg) => ui.flashAlert(sev, msg));
const radar = new ChatRadar();
const hype = new HypeEngine((label) => addMarker(label, true));

const audioEngine = new AudioEngine(
  (metrics) => {
    ui.renderAudioMetrics(metrics);
    updateAudioTrafficLight(metrics);
    if (typeof metrics.rmsDb === 'number') hype.recordLoudness(metrics.rmsDb);
  },
  (sourceId, code, spoken) => {
    const src = store.sources.get(sourceId);
    const name = src ? src.platform.toUpperCase() : 'Stream';
    const isCrit = code === 'AUDIO_MUTED' || code === 'AUDIO_CLIPPING';
    if (isCrit) notifyCriticalHaptics();
    alerts.trigger(name, code, `${name}: ${spoken}`, isCrit ? 'critical' : 'warning');
  }
);

function updateAudioTrafficLight(m) {
  if (!m || m.status === STATUS.SIN_DATOS) {
    applyTrafficTransition('audio', 'neutral', 'En espera');
    return;
  }
  if (m.muted) {
    applyTrafficTransition('audio', 'red', 'Silencio / Mute');
  } else if (m.clipping) {
    applyTrafficTransition('audio', 'red', 'Saturando');
  } else if (m.noisy) {
    applyTrafficTransition('audio', 'mamey', 'Interferencia');
  } else if (m.lowVoice) {
    applyTrafficTransition('audio', 'mamey', 'Voz baja');
  } else {
    applyTrafficTransition('audio', 'green', 'Óptimo OK');
  }
}

const videoEngine = new VideoEngine(
  (sourceId, metrics) => {
    const src = store.sources.get(sourceId);
    if (src) {
      src.videoMetrics = metrics;
      store.adActive = Boolean(metrics.adBreak);
    }
    evaluateStreamHealthAndTrafficLight();
  },
  (sourceId, code, spoken) => {
    const src = store.sources.get(sourceId);
    const name = src ? src.platform.toUpperCase() : 'Stream';
    notifyCriticalHaptics();
    alerts.trigger(name, code, `${name} ${spoken}`, 'critical');
  }
);

function evaluateStreamHealthAndTrafficLight() {
  const sources = [...store.sources.values()];
  if (sources.length === 0) {
    applyTrafficTransition('video', 'neutral', 'En espera');
    applyTrafficTransition('signal', 'neutral', 'En espera');
    ui.renderVideoDetails?.(null);
    ui.renderSignalDetails?.(null);
    return;
  }

  const active = sources[0];
  const vm = active.videoMetrics || {};
  const videoEl = document.querySelector('#videoContainer video');

  let resHeight = 0;
  let measuredFps = typeof vm.fps === 'number' ? vm.fps : null;
  let droppedFrames = vm.droppedFrames || 0;
  let stalledVideo = false;

  if (videoEl) {
    resHeight = videoEl.videoHeight || 0;
    if (typeof videoEl.getVideoPlaybackQuality === 'function') {
      const q = videoEl.getVideoPlaybackQuality();
      droppedFrames = q.droppedVideoFrames || 0;
      const now = performance.now();
      if (lastVideoFramesTime > 0 && now > lastVideoFramesTime) {
        const dtSec = (now - lastVideoFramesTime) / 1000;
        const dFrames = q.totalVideoFrames - lastVideoFramesSnap;
        if (dFrames >= 0 && dtSec >= 1) {
          measuredFps = Math.round(dFrames / dtSec);
        }
        if (!videoEl.paused && videoEl.readyState >= 2 && dFrames === 0 && dtSec >= 2.5) {
          stalledVideo = true;
        }
      }
      lastVideoFramesSnap = q.totalVideoFrames;
      lastVideoFramesTime = now;
    }
  }

  const resTag =
    resHeight >= 1000
      ? '1080p Full HD'
      : resHeight >= 700
        ? '720p HD'
        : resHeight >= 450
          ? '480p SD'
          : resHeight > 0
            ? `${resHeight}p`
            : '';

  const isSourceDead = active.status === STATUS.ERROR || vm.freeze || vm.blackScreen || stalledVideo;
  const isLowRes = resHeight > 0 && resHeight < 1000;
  const isLowFps = typeof measuredFps === 'number' && measuredFps > 0 && measuredFps < 45;
  const latency = active.lastLatencyMs;
  const isHighLatency = typeof latency === 'number' && latency > 2500;

  let videoStateText = 'Fluida OK';
  let videoStatus = STATUS.OK;
  if (isSourceDead) {
    videoStatus = STATUS.ERROR;
    videoStateText = vm.blackScreen ? 'Pantalla negra' : 'Congelada / Corte';
    applyTrafficTransition('video', 'red', videoStateText);
  } else if (isLowRes || isLowFps) {
    videoStatus = STATUS.ALERTA;
    videoStateText = isLowRes
      ? `${resTag} · Calidad bajando`
      : `FPS bajos (${measuredFps} fps)`;
    applyTrafficTransition('video', 'mamey', videoStateText);
  } else {
    videoStateText = resTag ? `${resTag} · Fluida` : 'Fluida OK';
    applyTrafficTransition('video', 'green', videoStateText);
  }

  let signalStatus = STATUS.OK;
  let signalDetail = 'Estable';
  if (active.status === STATUS.ERROR || isSourceDead) {
    signalStatus = STATUS.ERROR;
    signalDetail = 'Señal perdida';
    applyTrafficTransition('signal', 'red', signalDetail);
  } else if (active.status === STATUS.CONECTANDO) {
    signalStatus = STATUS.ALERTA;
    signalDetail = 'Conectando...';
    applyTrafficTransition('signal', 'mamey', signalDetail);
  } else if (isLowRes || isHighLatency) {
    signalStatus = STATUS.ALERTA;
    signalDetail = isLowRes ? `Bajando (${resTag})` : `Lenta (${latency} ms)`;
    applyTrafficTransition('signal', 'mamey', signalDetail);
  } else {
    signalDetail = typeof latency === 'number' ? `Estable (${latency} ms)` : 'Estable OK';
    applyTrafficTransition('signal', 'green', signalDetail);
  }

  ui.renderVideoDetails?.({
    status: videoStatus,
    resolutionText: resTag || (videoEl ? 'Automática' : 'Reproductor web'),
    imageState: videoStateText,
    fps: measuredFps,
    frameMs: typeof measuredFps === 'number' && measuredFps > 0 ? Number((1000 / measuredFps).toFixed(1)) : null,
    droppedFrames,
    bitrateKbps: vm.bitrateKbps ?? null,
    bufferAheadSec: vm.bufferAheadSec ?? null
  });

  ui.renderSignalDetails?.({
    status: signalStatus,
    detailStatus: signalDetail,
    pingMs: typeof latency === 'number' ? latency : null,
    jitterMs: typeof vm.jitterMs === 'number' ? vm.jitterMs : null,
    bufferAheadSec: typeof vm.bufferAheadSec === 'number' ? vm.bufferAheadSec : null,
    stabilityPct: signalStatus === STATUS.OK ? '100%' : signalStatus === STATUS.ALERTA ? '75%' : '0%',
    channelLabel: `${active.platform.toUpperCase()} · ${active.displayName || active.slug}`,
    viewers: typeof active.viewers === 'number' ? active.viewers : null,
    startedAt: active.startedAt || null,
    chatStatus: active.chatStatus || active.status
  });
}

setInterval(() => evaluateStreamHealthAndTrafficLight(), 3000);

function applyEcoModeState(enabled, { persist = true } = {}) {
  store.ecoMode = Boolean(enabled);
  document.body.classList.toggle('eco-active', store.ecoMode);
  const btn = document.getElementById('btnEcoMode');
  if (btn) {
    btn.classList.toggle('active', store.ecoMode);
    btn.textContent = store.ecoMode
      ? '🔋 Ahorro de datos: ON (solo video directo; en YouTube no reduce consumo)'
      : 'Ahorrar datos (solo funciona con video directo; en YouTube no reduce consumo)';
  }
  if (persist) {
    saveSessionFromStore(store);
  }
}

function clearAllSession() {
  if (store.demoMode) toggleDemoMode();
  for (const id of [...store.sources.keys()]) {
    removeSource(id, { skipPersist: true });
  }
  applyEcoModeState(false, { persist: false });
  clearSavedSession();
  const feed = document.getElementById('chatFeed');
  if (feed) feed.replaceChildren();
  ui.flashAlert('info', 'Canales desconectados y sesión limpiada');
}

const ui = new UIController({
  onConnectInput: (raw) => connectFromText(raw),
  onRemoveSource: (id) => removeSource(id),
  onRetrySource: (id) => retrySource(id),
  onSaveSettings: (cfg) => {
    store.config = { ...store.config, ...cfg };
    saveConfig(store.config);
    ui.renderAll();
  },
  onThemeChange: (choice) => {
    applyTheme(choice);
  },
  onClearAll: () => {
    clearAllSession();
  },
  onSaveManualKickId: (slug, chatroomId) => {
    const id = `kick:${slug}`;
    const conn = connectors.get(id);
    if (conn && conn.setManualChatroomId) conn.setManualChatroomId(chatroomId);
  },
  onSelectAudioMaster: (val) => {
    if (val === 'auto') {
      const first = [...store.sources.keys()].find((k) => !k.startsWith('youtube:'));
      if (first) audioEngine.selectSource(first);
    } else {
      audioEngine.selectSource(val);
    }
  },
  onToggleEco: () => {
    applyEcoModeState(!store.ecoMode, { persist: true });
  },
  onMuteAlerts: () => {
    alerts.muteFor(5);
    const muteBtn = document.getElementById('btnMuteAlerts');
    if (muteBtn) muteBtn.textContent = '🔇';
    setTimeout(() => {
      const btn = document.getElementById('btnMuteAlerts');
      if (btn) btn.textContent = '🔊';
    }, 300000);
  },
  onExport: (fmt) => exportMarkers(fmt),
  onRadarPin: (key) => {
    radar.pin(key);
    refreshRadar();
  },
  onRadarHide: (key) => {
    radar.hide(key);
    refreshRadar();
  },
  onToggleDemo: () => toggleDemoMode()
});

function connectItems(items, { fromUserGesture = false } = {}) {
  if (!Array.isArray(items) || !items.length) return;

  if (store.demoMode) toggleDemoMode();
  if (fromUserGesture) {
    alerts.requestWakeLock();
    audioEngine.unlock();
  }

  let addedAny = false;
  for (const item of items) {
    if (store.sources.size >= MAX_SAVED_CHANNELS) {
      ui.flashAlert('warning', `Máximo ${MAX_SAVED_CHANNELS} canales simultáneos.`);
      break;
    }
    if (store.sources.has(item.id)) continue;

    const sourceState = {
      ...item,
      displayName: item.slug,
      title: '',
      status: STATUS.CONECTANDO,
      chatStatus: STATUS.CONECTANDO,
      live: false,
      hasHls: false,
      viewers: null,
      startedAt: null,
      playbackUrl: null,
      lastLatencyMs: null,
      errorCause: '',
      videoMetrics: null
    };
    store.sources.set(item.id, sourceState);
    addedAny = true;

    const callbacks = {
      onStateChange: () => {
        ui.renderAll();
        evaluateStreamHealthAndTrafficLight();
      },
      onChatMessage: (msg) => handleIncomingChat(msg),
      onSystemNotice: (text) => ui.appendSystemNotice(text),
      onPlaybackReady: (src) => mountPlayerForSource(src),
      onQuotaUpdate: (q) => ui.updateQuotaUi(q)
    };

    let conn;
    if (item.platform === 'twitch') conn = new TwitchConnector(sourceState, callbacks);
    else if (item.platform === 'kick') conn = new KickConnector(sourceState, callbacks);
    else if (item.platform === 'youtube') conn = new YouTubeConnector(sourceState, callbacks);

    if (conn) {
      connectors.set(item.id, conn);
      conn.start();
    }
  }

  if (addedAny) {
    saveSessionFromStore(store);
  }
  ui.renderAll();
  evaluateStreamHealthAndTrafficLight();
}

function connectFromText(raw) {
  const items = parseStreamInputs(raw);
  if (!items.length) {
    ui.flashAlert('warning', 'Enlace no válido. Usa URLs de Twitch, Kick o YouTube.');
    return;
  }
  connectItems(items, { fromUserGesture: true });
}

function mountPlayerForSource(src) {
  const stage = document.getElementById('videoContainer');
  const placeholder = document.getElementById('videoPlaceholder');
  if (placeholder) placeholder.classList.add('hidden');
  if (stage) stage.classList.remove('hidden');

  if (src.platform === 'youtube') {
    videoEngine.mountYouTubeIframe(src, stage);
    if (!audioEngine.activeSourceId) {
      ui.renderAudioMetrics({
        status: STATUS.SIN_DATOS,
        note: 'SOLO VIDEO (EMBED)'
      });
    }
  } else if (src.platform === 'kick') {
    if (!videoEngine.players.has(src.id)) {
      if (src.playbackUrl) {
        videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
          audioEngine.attachVideoElement(sourceId, videoEl);
        });
      } else {
        videoEngine.mountKickIframe(src, stage);
      }
    }
    if (!src.playbackUrl && !audioEngine.activeSourceId) {
      ui.renderAudioMetrics({
        status: STATUS.SIN_DATOS,
        note: 'SOLO VIDEO (EMBED)'
      });
    }
  } else if (src.platform === 'twitch') {
    if (!videoEngine.players.has(src.id)) {
      if (src.playbackUrl) {
        videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
          audioEngine.attachVideoElement(sourceId, videoEl);
        });
      } else {
        videoEngine.mountTwitchIframe(src, stage);
      }
    }
    if (!src.playbackUrl && !audioEngine.activeSourceId) {
      ui.renderAudioMetrics({
        status: STATUS.SIN_DATOS,
        note: 'SOLO VIDEO (EMBED)'
      });
    }
  } else if (src.playbackUrl) {
    videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
      audioEngine.attachVideoElement(sourceId, videoEl);
    });
  }
  evaluateStreamHealthAndTrafficLight();
}

function removeSource(id, { skipPersist = false } = {}) {
  const conn = connectors.get(id);
  if (conn) conn.stop();
  connectors.delete(id);
  store.sources.delete(id);
  radar.removeSource(id);

  if (store.diagnostics) {
    for (const key of [...store.diagnostics.keys()]) {
      if (key.startsWith(`${id}:`)) store.diagnostics.delete(key);
    }
  }
  videoEngine.unmountSource(id);
  audioEngine.detachSource(id);

  if (store.sources.size === 0) {
    radar.clear();
    lastVideoFramesSnap = 0;
    lastVideoFramesTime = 0;
    lastTrafficSeverity.audio = 0;
    lastTrafficSeverity.video = 0;
    lastTrafficSeverity.signal = 0;
    const stage = document.getElementById('videoContainer');
    const placeholder = document.getElementById('videoPlaceholder');
    if (stage) stage.classList.add('hidden');
    if (placeholder) placeholder.classList.remove('hidden');
  }

  if (!skipPersist) {
    saveSessionFromStore(store);
  }
  refreshRadar();
  ui.renderAll();
  evaluateStreamHealthAndTrafficLight();
}

function retrySource(id) {
  const src = store.sources.get(id);
  const conn = connectors.get(id);
  if (src && conn) {
    videoEngine.unmountSource(id);
    conn.stop();
    conn.start();
  }
}

function handleIncomingChat(msg) {
  ui.enqueueChatMessage(msg);
  radar.ingest(msg);
  hype.recordMessage(msg);
  refreshRadar();
}

function refreshRadar() {
  const { items } = radar.computeTrends();
  const stats = radar.getStats();
  ui.updateRadar(items, stats);
}

function addMarker(label, isAuto) {
  const firstLive = [...store.sources.values()].find((s) => s.startedAt);
  const elapsedMs = firstLive ? Date.now() - firstLive.startedAt : 0;
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const hh = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');

  store.markers.push({
    timestamp: new Date().toISOString(),
    streamTime: firstLive ? `${hh}:${mm}:${ss}` : new Date().toLocaleTimeString('es-ES'),
    label: sanitizeText(label, 140),
    auto: Boolean(isAuto)
  });
}

function exportMarkers(fmt) {
  if (!store.markers.length) return;
  const safeFmt = fmt === 'csv' ? 'csv' : 'json';
  let content = '';
  let mime = 'application/json;charset=utf-8';

  if (safeFmt === 'csv') {
    mime = 'text/csv;charset=utf-8';
    const rows = store.markers.map((m) =>
      [
        sanitizeCsvCell(m.timestamp),
        sanitizeCsvCell(m.streamTime),
        sanitizeCsvCell(m.label),
        m.auto ? 'true' : 'false'
      ].join(',')
    );
    content = 'timestamp,stream_time,label,auto\n' + rows.join('\n');
  } else {
    content = JSON.stringify(store.markers, null, 2);
  }

  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${sanitizeFilename('streampulse-marcadores')}.${safeFmt}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toggleDemoMode() {
  store.demoMode = !store.demoMode;
  const banner = document.getElementById('modeBanner');
  clearInterval(demoInterval);

  if (!store.demoMode) {
    if (banner) banner.classList.add('hidden');
    for (const id of [...store.sources.keys()]) {
      if (id.startsWith('demo:')) store.sources.delete(id);
    }
    radar.clear();
    refreshRadar();
    ui.renderAll();
    evaluateStreamHealthAndTrafficLight();
    return;
  }

  if (banner) {
    banner.textContent = '⚠️ MODO DEMO ACTIVO — DATOS SIMULADOS PARA PRUEBAS';
    banner.className = 'top-banner';
  }

  store.sources.set('demo:twitch', {
    id: 'demo:twitch',
    platform: 'twitch',
    slug: 'demo_estudio',
    displayName: 'Demo_Estudio',
    title: 'Directo de prueba multiplataforma',
    status: STATUS.OK,
    live: true,
    hasHls: true,
    viewers: 1420,
    startedAt: Date.now() - 4800000,
    videoMetrics: { light: 'green', fps: 60 }
  });
  store.sources.set('demo:kick', {
    id: 'demo:kick',
    platform: 'kick',
    slug: 'demo_irl',
    displayName: 'Demo_IRL',
    title: 'Caminando IRL en la calle',
    status: STATUS.OK,
    live: true,
    hasHls: true,
    viewers: 830,
    startedAt: Date.now() - 4800000,
    videoMetrics: { light: 'green', fps: 60 }
  });
  ui.renderAll();
  evaluateStreamHealthAndTrafficLight();

  const samples = [
    '1', '1', '1', '1', '1', '1',
    'Pon DtMF de Bad Bunny', 'ponme dtmf de bad bunny', 'Pon la cancion DtMF',
    '¿A qué hora llegan?', 'a que hora llegan hoy?', '¿a qué hora llegan?',
    'Audio 10/10 sin lag', 'W stream!'
  ];
  let idx = 0;
  demoInterval = setInterval(() => {
    audioEngine.sampleDemo();
    const text = samples[idx % samples.length];
    idx++;
    handleIncomingChat({
      id: `demo-${Date.now()}-${idx}`,
      sourceId: idx % 2 === 0 ? 'demo:twitch' : 'demo:kick',
      platform: idx % 2 === 0 ? 'twitch' : 'kick',
      userId: `user_${idx % 14}`,
      username: `Viewer_${idx % 14}`,
      color: idx % 2 === 0 ? '#c084fc' : '#86efac',
      text,
      emotes: [],
      timestamp: Date.now()
    });
  }, 550);
}

function restorePersistedSession() {
  const saved = loadSavedSession();
  applyEcoModeState(saved.ecoMode, { persist: false });
  if (saved.channels.length > 0 && store.sources.size === 0) {
    connectItems(saved.channels, { fromUserGesture: false });
    ui.appendSystemNotice(
      `Sesión restaurada (${saved.channels.length} ${saved.channels.length === 1 ? 'canal' : 'canales'}).`
    );
  }
}

// Desbloquea el analizador de audio silencioso en el primer toque tras restaurar sesión
const unlockAudioOnce = () => {
  if (store.sources.size > 0) {
    audioEngine.unlock();
    alerts.requestWakeLock();
  }
  window.removeEventListener('pointerdown', unlockAudioOnce);
  window.removeEventListener('keydown', unlockAudioOnce);
};
window.addEventListener('pointerdown', unlockAudioOnce, { once: true });
window.addEventListener('keydown', unlockAudioOnce, { once: true });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && store.sources.size > 0) {
    alerts.requestWakeLock();
  }
});

window.addEventListener('pageshow', () => {
  if (store.sources.size === 0) {
    restorePersistedSession();
  }
});

restorePersistedSession();
ui.renderAll();

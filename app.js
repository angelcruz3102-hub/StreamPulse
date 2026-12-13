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
import {
  sanitizeCsvCell,
  sanitizeFilename,
  sanitizeText
} from './security.js';

const connectors = new Map();
let demoInterval = null;
let lastVideoFramesSnap = 0;
let lastVideoFramesTime = 0;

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
    ui.triggerScreenFlash?.(isCrit ? 'red' : 'mamey');
    alerts.trigger(name, code, `${name}: ${spoken}`, isCrit ? 'critical' : 'warning');
  }
);

function updateAudioTrafficLight(m) {
  if (!m || m.status === STATUS.SIN_DATOS) {
    ui.setTrafficLight?.('audio', 'neutral', 'En espera');
    return;
  }
  if (m.muted) {
    ui.setTrafficLight?.('audio', 'red', 'Silencio / Mute');
  } else if (m.clipping) {
    ui.setTrafficLight?.('audio', 'red', 'Saturando');
  } else if (m.noisy) {
    ui.setTrafficLight?.('audio', 'mamey', 'Interferencia');
  } else if (m.lowVoice) {
    ui.setTrafficLight?.('audio', 'mamey', 'Voz baja');
  } else {
    ui.setTrafficLight?.('audio', 'green', 'Óptimo OK');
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
    ui.triggerScreenFlash?.('red');
    alerts.trigger(name, code, `${name} ${spoken}`, 'critical');
  }
);

/**
 * Evalúa cada 3 segundos la calidad real del video (Full HD 1080p vs bajada a 720p/480p, FPS, congelamiento)
 * y la estabilidad de la señal para actualizar el Semáforo y disparar flash visual si cae.
 */
function evaluateStreamHealthAndTrafficLight() {
  const sources = [...store.sources.values()];
  if (sources.length === 0) {
    ui.setTrafficLight?.('video', 'neutral', 'En espera');
    ui.setTrafficLight?.('signal', 'neutral', 'En espera');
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

  // 1. Semáforo VIDEO
  let videoStateText = 'Activa OK';
  if (isSourceDead) {
    videoStateText = vm.blackScreen ? 'Pantalla negra' : 'Congelada / Corte';
    ui.setTrafficLight?.('video', 'red', videoStateText);
    ui.triggerScreenFlash?.('red');
  } else if (isLowRes || isLowFps) {
    videoStateText = isLowRes
      ? `${resTag} · Calidad bajando`
      : `FPS bajos (${measuredFps} fps)`;
    ui.setTrafficLight?.('video', 'mamey', videoStateText);
    ui.triggerScreenFlash?.('mamey');
  } else {
    videoStateText = resTag ? `${resTag} · Fluida` : 'Fluida OK';
    ui.setTrafficLight?.('video', 'green', videoStateText);
  }

  // 2. Semáforo SEÑAL
  if (active.status === STATUS.ERROR || isSourceDead) {
    ui.setTrafficLight?.('signal', 'red', 'Señal perdida');
    ui.triggerScreenFlash?.('red');
  } else if (active.status === STATUS.CONECTANDO) {
    ui.setTrafficLight?.('signal', 'mamey', 'Conectando...');
  } else if (isLowRes || isHighLatency) {
    const reason = isLowRes ? `Bajando (${resTag})` : `Lenta (${latency} ms)`;
    ui.setTrafficLight?.('signal', 'mamey', reason);
  } else {
    const okSig = typeof latency === 'number' ? `Estable (${latency} ms)` : 'Estable OK';
    ui.setTrafficLight?.('signal', 'green', okSig);
  }

  ui.renderVideoSummary(
    {
      ...vm,
      fps: measuredFps ?? vm.fps,
      droppedFrames,
      signalLabel: videoStateText
    },
    hype.score
  );
}

setInterval(() => evaluateStreamHealthAndTrafficLight(), 3000);

const ui = new UIController({
  onConnectInput: (raw) => connectFromText(raw),
  onRemoveSource: (id) => removeSource(id),
  onRetrySource: (id) => retrySource(id),
  onSaveSettings: (cfg) => {
    store.config = { ...store.config, ...cfg };
    saveConfig(store.config);
    ui.renderAll();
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
    store.ecoMode = !store.ecoMode;
    document.body.classList.toggle('eco-active', store.ecoMode);
    const btn = document.getElementById('btnEcoMode');
    if (btn) {
      btn.classList.toggle('active', store.ecoMode);
      btn.textContent = `🔋 Modo Ahorro IRL: ${store.ecoMode ? 'ON' : 'OFF'}`;
    }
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

function connectFromText(raw) {
  if (store.demoMode) toggleDemoMode();
  alerts.requestWakeLock();
  // Desbloquea AudioContext dentro del clic del usuario para analizar el stream interno en silencio
  audioEngine.unlock();

  const items = parseStreamInputs(raw);
  if (!items.length) {
    ui.flashAlert('warning', 'Enlace no válido. Usa URLs de Twitch, Kick o YouTube.');
    return;
  }

  for (const item of items) {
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
  ui.renderAll();
  evaluateStreamHealthAndTrafficLight();
}

function mountPlayerForSource(src) {
  const stage = document.getElementById('videoContainer');
  const placeholder = document.getElementById('videoPlaceholder');
  placeholder.classList.add('hidden');
  stage.classList.remove('hidden');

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

function removeSource(id) {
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
    document.getElementById('videoContainer').classList.add('hidden');
    document.getElementById('videoPlaceholder').classList.remove('hidden');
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
  ui.renderMarkers();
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
    banner.classList.add('hidden');
    for (const id of [...store.sources.keys()]) {
      if (id.startsWith('demo:')) store.sources.delete(id);
    }
    radar.clear();
    refreshRadar();
    ui.renderAll();
    evaluateStreamHealthAndTrafficLight();
    return;
  }

  banner.textContent = '⚠️ MODO DEMO ACTIVO — DATOS SIMULADOS PARA PRUEBAS';
  banner.className = 'top-banner';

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

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && store.sources.size > 0) {
    alerts.requestWakeLock();
  }
});
ui.setMode(store.mode);
ui.renderAll();

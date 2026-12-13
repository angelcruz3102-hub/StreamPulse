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
import { sanitizeText } from './security.js';

const connectors = new Map();
let demoInterval = null;
let latencyHistory = [];
let previewAnimId = null;
let ecoShowVideo = false;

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
const hype = new HypeEngine(() => {});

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
    ui.triggerScreenFlash(isCrit ? 'red' : 'mamey');
    alerts.trigger(name, code, `${name}: ${spoken}`, isCrit ? 'critical' : 'warning');
  }
);

function updateAudioTrafficLight(m) {
  if (!m || m.status === STATUS.SIN_DATOS) {
    ui.setTrafficLight('audio', 'neutral', m?.note || 'En espera');
    return;
  }
  if (m.muted) {
    ui.setTrafficLight('audio', 'red', 'Silencio / Mute');
  } else if (m.clipping) {
    ui.setTrafficLight('audio', 'red', 'Saturando');
  } else if (m.noisy) {
    ui.setTrafficLight('audio', 'mamey', 'Interferencia');
  } else if (m.lowVoice) {
    ui.setTrafficLight('audio', 'mamey', 'Voz baja');
  } else {
    ui.setTrafficLight('audio', 'green', 'Óptimo OK');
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
    ui.triggerScreenFlash('red');
    alerts.trigger(name, code, `${name} ${spoken}`, 'critical');
  }
);

function startVideoCanvasPreviewLoop() {
  if (previewAnimId) return;
  const renderFrame = () => {
    previewAnimId = requestAnimationFrame(renderFrame);
    const drawer = document.getElementById('drawerVideo');
    if (!drawer || drawer.classList.contains('hidden')) return;

    const canvas = document.getElementById('videoAnalysisCanvas');
    const videoEl = document.querySelector('#videoContainer video');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
      try {
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      } catch {
        ctx.fillStyle = '#070b14';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
    } else {
      ctx.fillStyle = '#070b14';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#9ca3af';
      ctx.font = '14px system-ui, sans-serif';
      ctx.textAlign = 'center';
      const msg = store.ecoMode && !ecoShowVideo
        ? 'Modo Ahorro activo · Pulsa "Ver imagen" para previsualizar'
        : 'Midiendo telemetría en tiempo real...';
      ctx.fillText(msg, canvas.width / 2, canvas.height / 2);
    }
  };
  previewAnimId = requestAnimationFrame(renderFrame);
}

function evaluateStreamHealthAndTrafficLight() {
  const sources = [...store.sources.values()];
  if (sources.length === 0) {
    ui.setTrafficLight('video', 'neutral', 'En espera');
    ui.setTrafficLight('signal', 'neutral', 'En espera');
    ui.setAdOverlay(false, 0);
    ui.setEcoVideoState(store.ecoMode, ecoShowVideo);
    ui.renderVideoDetails(null);
    ui.renderSignalDetails(null);
    return;
  }

  const active = sources[0];
  const vm = active.videoMetrics || {};
  const resWidth = vm.width || 0;
  const resHeight = vm.height || 0;
  const measuredFps = typeof vm.fps === 'number' ? vm.fps : null;
  const frameMs = typeof vm.frameMs === 'number' ? vm.frameMs : null;
  const droppedFrames = vm.droppedFrames || 0;
  const isAdBreak = Boolean(vm.adBreak);

  // Actualizar ventana de anuncio directamente sobre el video si hay un anuncio reproduciéndose
  ui.setAdOverlay(isAdBreak, vm.adElapsedSec || 0);
  ui.setEcoVideoState(store.ecoMode, ecoShowVideo);

  const resTag =
    resHeight >= 1000
      ? '1080p Full HD'
      : resHeight >= 700
        ? '720p HD'
        : resHeight >= 450
          ? '480p SD'
          : resHeight > 0
            ? `${resHeight}p`
            : store.ecoMode
              ? 'Modo Ahorro'
              : '';

  const fullResText =
    resWidth > 0 && resHeight > 0
      ? `${resWidth}×${resHeight} (${resTag})`
      : store.ecoMode
        ? 'Ahorro datos (Segundo plano)'
        : 'Embed Oficial';

  const isSourceDead = active.status === STATUS.ERROR || (!isAdBreak && (vm.freeze || vm.blackScreen));
  const isLowRes = !store.ecoMode && resHeight > 0 && resHeight < 1000;
  const isLowFps = !store.ecoMode && !isAdBreak && typeof measuredFps === 'number' && measuredFps > 0 && measuredFps < 45;

  // 1. Semáforo VIDEO
  let videoStateText = 'Fluida OK';
  let videoColor = 'green';
  if (isSourceDead) {
    videoStateText = vm.blackScreen ? 'Pantalla negra' : 'Congelada / Corte';
    videoColor = 'red';
    ui.triggerScreenFlash('red');
  } else if (isAdBreak) {
    videoStateText = 'Anuncio en vivo';
    videoColor = 'mamey';
  } else if (isLowRes || isLowFps) {
    videoStateText = isLowRes ? `${resTag} · Bajando` : `FPS bajos (${measuredFps})`;
    videoColor = 'mamey';
    ui.triggerScreenFlash('mamey');
  } else {
    videoStateText = resTag ? `${resTag} · Fluida` : 'Fluida OK';
    videoColor = 'green';
  }
  ui.setTrafficLight('video', videoColor, videoStateText);

  ui.renderVideoDetails({
    status: videoColor === 'red' ? STATUS.ERROR : videoColor === 'mamey' ? STATUS.ALERTA : STATUS.OK,
    resolutionText: fullResText,
    imageState: isAdBreak
      ? 'Anuncio en reproducción'
      : vm.freeze
        ? 'Congelada'
        : vm.blackScreen
          ? 'Pantalla negra'
          : store.ecoMode && !ecoShowVideo
            ? 'Midiendo oculto (Ahorro)'
            : 'Fluida OK',
    fps: measuredFps,
    frameMs,
    droppedFrames,
    bitrateKbps: vm.bitrateKbps,
    bufferAheadSec: vm.bufferAheadSec,
    hudText:
      measuredFps !== null
        ? `${resTag || 'HD'} · ${measuredFps} fps · ${frameMs ?? '—'} ms/frame`
        : 'Midiendo en segundo plano'
  });

  // 2. Semáforo SEÑAL
  const latency = typeof active.lastLatencyMs === 'number' ? active.lastLatencyMs : null;
  if (latency !== null) {
    latencyHistory.push(latency);
    if (latencyHistory.length > 20) latencyHistory.shift();
  }
  let jitterMs = null;
  if (latencyHistory.length >= 2) {
    let diffSum = 0;
    for (let i = 1; i < latencyHistory.length; i++) {
      diffSum += Math.abs(latencyHistory[i] - latencyHistory[i - 1]);
    }
    jitterMs = Math.round(diffSum / (latencyHistory.length - 1));
  }

  const isHighLatency = latency !== null && latency > 2500;
  let signalColor = 'green';
  let signalPillText = 'Estable';
  let signalDetailStatus = 'Estable · En vivo';

  if (active.status === STATUS.ERROR || isSourceDead) {
    signalColor = 'red';
    signalPillText = 'Sin señal';
    signalDetailStatus = 'Corte / Sin señal';
    ui.triggerScreenFlash('red');
  } else if (active.status === STATUS.CONECTANDO) {
    signalColor = 'mamey';
    signalPillText = 'Conectando';
    signalDetailStatus = 'Conectando...';
  } else if (isLowRes || isHighLatency) {
    signalColor = 'mamey';
    signalPillText = 'Inestable';
    signalDetailStatus = isLowRes ? `Calidad bajando (${resTag})` : 'Latencia elevada';
  }

  ui.setTrafficLight('signal', signalColor, signalPillText);

  const stabilityPct =
    signalColor === 'red' ? '0%' : signalColor === 'mamey' ? '82%' : '100%';

  ui.renderSignalDetails({
    status: signalColor === 'red' ? STATUS.ERROR : signalColor === 'mamey' ? STATUS.ALERTA : STATUS.OK,
    detailStatus: signalDetailStatus,
    pingMs: latency,
    jitterMs,
    bufferAheadSec: vm.bufferAheadSec,
    stabilityPct,
    channelLabel: `${active.platform.toUpperCase()} · ${active.displayName || active.slug}`,
    viewers: active.viewers,
    startedAt: active.startedAt,
    chatStatus: active.chatStatus === STATUS.OK ? 'Conectado' : 'Activo'
  });
}

// Monitoreo continuo oculto cada 1 segundo
setInterval(() => evaluateStreamHealthAndTrafficLight(), 1000);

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
  onToggleEco: () => {
    store.ecoMode = !store.ecoMode;
    ecoShowVideo = false;
    videoEngine.setEcoMode(store.ecoMode, ecoShowVideo);
    ui.setEcoVideoState(store.ecoMode, ecoShowVideo);

    const btn = document.getElementById('btnEcoMode');
    if (btn) {
      btn.classList.toggle('active', store.ecoMode);
      btn.textContent = `🔋 Modo Ahorro IRL: ${store.ecoMode ? 'ON' : 'OFF'}`;
    }
    evaluateStreamHealthAndTrafficLight();
  },
  onToggleEcoVideo: () => {
    if (!store.ecoMode) return;
    ecoShowVideo = !ecoShowVideo;
    videoEngine.setEcoMode(store.ecoMode, ecoShowVideo);
    ui.setEcoVideoState(store.ecoMode, ecoShowVideo);
    evaluateStreamHealthAndTrafficLight();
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
        note: 'Solo embed'
      });
    }
  } else if (src.platform === 'kick') {
    if (!videoEngine.players.has(src.id)) {
      if (src.playbackUrl) {
        videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
          audioEngine.attachVideoElement(sourceId, videoEl);
        }, true, ecoShowVideo);
      } else {
        videoEngine.mountKickIframe(src, stage);
      }
    }
  } else if (src.platform === 'twitch') {
    if (!videoEngine.players.has(src.id)) {
      if (src.playbackUrl) {
        videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
          audioEngine.attachVideoElement(sourceId, videoEl);
        }, true, ecoShowVideo);
      } else {
        videoEngine.mountTwitchIframe(src, stage);
      }
    }
  } else if (src.playbackUrl) {
    videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
      audioEngine.attachVideoElement(sourceId, videoEl);
    }, true, ecoShowVideo);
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
    latencyHistory = [];
    ecoShowVideo = false;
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

function toggleDemoMode() {
  store.demoMode = !store.demoMode;
  const banner = document.getElementById('modeBanner');
  const demoBtn = document.getElementById('btnDemo');
  clearInterval(demoInterval);

  if (!store.demoMode) {
    banner.classList.add('hidden');
    if (demoBtn) demoBtn.textContent = '▶️ Activar Modo Demo';
    for (const id of [...store.sources.keys()]) {
      if (id.startsWith('demo:')) store.sources.delete(id);
    }
    radar.clear();
    refreshRadar();
    ui.renderAll();
    evaluateStreamHealthAndTrafficLight();
    return;
  }

  if (demoBtn) demoBtn.textContent = '⏹️ Detener Modo Demo';
  banner.textContent = '⚠️ MODO DEMO ACTIVO — DATOS SIMULADOS PARA PRUEBAS';
  banner.className = 'top-banner';

  store.sources.set('demo:twitch', {
    id: 'demo:twitch',
    platform: 'twitch',
    slug: 'demo_estudio',
    displayName: 'Demo_Estudio',
    title: 'Directo de prueba multiplataforma',
    status: STATUS.OK,
    chatStatus: STATUS.OK,
    live: true,
    hasHls: true,
    viewers: 1420,
    lastLatencyMs: 320,
    startedAt: Date.now() - 4800000,
    videoMetrics: {
      light: 'green',
      fps: 60,
      frameMs: 16.7,
      droppedFrames: 0,
      bitrateKbps: 6000,
      bufferAheadSec: 8.5,
      width: 1920,
      height: 1080,
      adBreak: false,
      adElapsedSec: 0
    }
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
      sourceId: 'demo:twitch',
      platform: 'twitch',
      userId: `user_${idx % 14}`,
      username: `Viewer_${idx % 14}`,
      color: '#c084fc',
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
startVideoCanvasPreviewLoop();
ui.setMode(store.mode);
ui.renderAll();

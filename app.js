import { STATUS, store, saveConfig, setDiagnostic, parseStreamInputs } from './state.js';
import { TwitchConnector } from './connectors/twitch.js';
import { KickConnector } from './connectors/kick.js';
import { YouTubeConnector } from './connectors/youtube.js';
import { AudioEngine } from './audio-engine.js';
import { VideoEngine } from './video-engine.js';
import { ChatRadar } from './radar.js';
import { HypeEngine } from './hype.js';
import { AlertManager } from './alerts.js';
import { ModeratorRoom } from './room.js';
import { UIController } from './ui.js';
import {
  h,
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
    if (!periodicAudio.isActive()) {
      ui.renderAudioMetrics(metrics);
      updateAudioTrafficLight(metrics);
      if (typeof metrics.rmsDb === 'number') hype.recordLoudness(metrics.rmsDb);
    }
  },
  (sourceId, code, spoken) => {
    if (periodicAudio.isActive()) return;
    const src = store.sources.get(sourceId);
    const name = src ? src.platform.toUpperCase() : 'Stream';
    const isCrit = code === 'AUDIO_MUTED' || code === 'AUDIO_CLIPPING';
    ui.triggerScreenFlash(isCrit ? 'red' : 'mamey');
    alerts.trigger(name, code, `${name}: ${spoken}`, isCrit ? 'critical' : 'warning');
  }
);

function updateAudioTrafficLight(m) {
  if (!m || m.status === STATUS.SIN_DATOS) {
    ui.setTrafficLight('audio', 'neutral', 'En espera');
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

/**
 * Analizador periódico adaptativo de audio:
 * - Ventana de grabación/muestreo de 4 segundos (20 lecturas x 200 ms).
 * - Si el audio sale OK: espera 30 segundos (o 1 min según modo) para volver a analizar.
 * - Si detecta interferencia, silencio, voz baja o saturación: vuelve a probar cada 5 s (o 10 s)
 *   hasta que regrese a OK, encendiendo el semáforo y el flash visual sin molestar con sonido si está silenciado.
 */
class AdaptiveAudioSampler {
  constructor() {
    this.stream = null;
    this.ctx = null;
    this.analyser = null;
    this.nextTimer = null;
    this.sampling = false;
    this.okIntervalMs = 30000;
    this.retryIntervalMs = 5000;
    this.modeLabel = '';
  }

  isActive() {
    return Boolean(this.stream && this.analyser);
  }

  setMode(modeValue) {
    if (modeValue === 'adaptive-10') {
      this.okIntervalMs = 30000;
      this.retryIntervalMs = 10000;
    } else if (modeValue === '60000') {
      this.okIntervalMs = 60000;
      this.retryIntervalMs = 10000;
    } else {
      this.okIntervalMs = 30000;
      this.retryIntervalMs = 5000;
    }
    if (this.isActive() && !this.sampling) {
      this.scheduleNext(this.retryIntervalMs);
    }
  }

  async toggleCapture() {
    if (this.isActive()) {
      this.stop();
      return false;
    }

    let mediaStream = null;
    let label = 'Sistema / Pestaña';

    if (navigator.mediaDevices?.getDisplayMedia) {
      try {
        const displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: true
        });
        for (const vTrack of displayStream.getVideoTracks()) {
          vTrack.stop();
        }
        if (displayStream.getAudioTracks().length > 0) {
          mediaStream = displayStream;
        }
      } catch {
        // En móvil pasa directo a captura de micrófono sin cancelación artificial
      }
    }

    if (!mediaStream && navigator.mediaDevices?.getUserMedia) {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });
      label = 'Micrófono / Ambiente';
    }

    if (!mediaStream) {
      throw new Error('El navegador no permitió capturar audio');
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();
    const sourceNode = this.ctx.createMediaStreamSource(mediaStream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.25;
    sourceNode.connect(this.analyser);

    this.stream = mediaStream;
    this.modeLabel = label;

    for (const track of mediaStream.getAudioTracks()) {
      track.onended = () => this.stop();
    }

    this.runSampleWindow();
    return true;
  }

  scheduleNext(delayMs) {
    clearTimeout(this.nextTimer);
    this.nextTimer = setTimeout(() => {
      if (this.isActive()) this.runSampleWindow();
    }, delayMs);
  }

  runSampleWindow() {
    if (!this.isActive() || this.sampling) return;
    this.sampling = true;
    clearTimeout(this.nextTimer);

    const badge = document.getElementById('audioStateBadge');
    if (badge) {
      badge.textContent = 'ANALIZANDO (4s)...';
      badge.className = 'badge badge-warn';
    }

    const timeBuf = new Float32Array(this.analyser.fftSize);
    const freqBuf = new Uint8Array(this.analyser.frequencyBinCount);
    const sampleRate = this.ctx?.sampleRate || 48000;

    let ticks = 0;
    const maxTicks = 20; // 20 x 200 ms = 4 segundos exactos de ventana
    let sumSqTotal = 0;
    let totalSamples = 0;
    let maxPeak = 0;
    let clippedSamples = 0;
    const frameRmsList = [];
    let humEnergySum = 0;
    let totalSpectrumSum = 0;

    const sampleTick = () => {
      if (!this.isActive()) {
        this.sampling = false;
        return;
      }

      this.analyser.getFloatTimeDomainData(timeBuf);
      this.analyser.getByteFrequencyData(freqBuf);

      let frameSq = 0;
      for (let i = 0; i < timeBuf.length; i++) {
        const s = timeBuf[i];
        const abs = Math.abs(s);
        frameSq += s * s;
        sumSqTotal += s * s;
        if (abs > maxPeak) maxPeak = abs;
        if (abs >= 0.985) clippedSamples++;
      }
      totalSamples += timeBuf.length;
      const frameRms = Math.sqrt(frameSq / timeBuf.length);
      frameRmsList.push(frameRms > 1e-6 ? 20 * Math.log10(frameRms) : -60);

      const binHz = sampleRate / this.analyser.fftSize;
      for (let b = 1; b < freqBuf.length; b++) {
        const hz = b * binHz;
        const val = freqBuf[b];
        totalSpectrumSum += val;
        if (hz >= 45 && hz <= 130) {
          humEnergySum += val;
        }
      }

      ticks++;
      if (ticks < maxTicks) {
        setTimeout(sampleTick, 200);
        return;
      }

      this.sampling = false;

      const globalRms = totalSamples > 0 ? Math.sqrt(sumSqTotal / totalSamples) : 0;
      const rmsDb = Math.max(-60, Math.min(0, globalRms > 1e-6 ? 20 * Math.log10(globalRms) : -60));
      const peakDb = Math.max(-60, Math.min(0, maxPeak > 1e-6 ? 20 * Math.log10(maxPeak) : -60));

      frameRmsList.sort((a, b) => a - b);
      const noiseFloorDb = frameRmsList[Math.floor(frameRmsList.length * 0.2)] ?? -60;

      const muted = rmsDb < -52;
      const clipping = peakDb >= -1.0 || clippedSamples > 20;
      const humRatio = totalSpectrumSum > 0 ? humEnergySum / totalSpectrumSum : 0;
      const noisy = !muted && (noiseFloorDb > -32 || humRatio > 0.42);
      const lowVoice = !muted && rmsDb < -28;
      const voiceLabel = muted ? 'Sin voz' : lowVoice ? 'Bajo' : rmsDb > -9 ? 'Muy alto' : 'Óptimo';

      const hasIssue = muted || clipping || noisy || lowVoice;
      const nextWaitMs = hasIssue ? this.retryIntervalMs : this.okIntervalMs;
      const status = hasIssue ? (muted || clipping ? STATUS.ERROR : STATUS.ALERTA) : STATUS.OK;

      const metrics = {
        status,
        rmsDb,
        peakDb,
        noiseFloorDb,
        muted,
        lowVoice,
        voiceLabel,
        clipping,
        noisy,
        sourceNote: `${hasIssue ? 'Revisión' : 'OK'} · próx. en ${nextWaitMs / 1000}s`
      };

      ui.renderAudioMetrics(metrics);
      updateAudioTrafficLight(metrics);

      if (typeof rmsDb === 'number') hype.recordLoudness(rmsDb);

      if (muted) {
        ui.triggerScreenFlash('red');
        alerts.trigger('AUDIO', 'AUDIO_MUTED', 'Silencio detectado en el audio.', 'critical');
      } else if (clipping) {
        ui.triggerScreenFlash('red');
        alerts.trigger('AUDIO', 'AUDIO_CLIPPING', 'Saturación fuerte de audio detectada.', 'critical');
      } else if (noisy) {
        ui.triggerScreenFlash('mamey');
        alerts.trigger('AUDIO', 'AUDIO_NOISE', 'Interferencia o ruido detectado en el audio.', 'warning');
      } else if (lowVoice) {
        ui.triggerScreenFlash('mamey');
      }

      this.scheduleNext(nextWaitMs);
    };

    sampleTick();
  }

  stop() {
    clearTimeout(this.nextTimer);
    this.nextTimer = null;
    this.sampling = false;
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      this.stream = null;
    }
    if (this.ctx) {
      try { this.ctx.close(); } catch { /* ignore */ }
      this.ctx = null;
    }
    this.analyser = null;
    ui.setAudioCaptureActive(false);
    ui.renderAudioMetrics({ status: STATUS.SIN_DATOS, note: 'LISTO · 30s OK / 5s FALLO' });
    ui.setTrafficLight('audio', 'neutral', 'En espera');
  }
}

const periodicAudio = new AdaptiveAudioSampler();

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

/**
 * Evalúa cada 3 segundos la calidad real del video (Full HD 1080p vs bajada a 720p/480p, FPS, congelamiento)
 * y la estabilidad de la señal para actualizar el Semáforo y disparar flash visual si cae.
 */
function evaluateStreamHealthAndTrafficLight() {
  const sources = [...store.sources.values()];
  if (sources.length === 0) {
    ui.setTrafficLight('video', 'neutral', 'En espera');
    ui.setTrafficLight('signal', 'neutral', 'En espera');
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
  const isLowRes = resHeight > 0 && resHeight < 1000; // Bajó de Full HD a 720p o 480p
  const isLowFps = typeof measuredFps === 'number' && measuredFps > 0 && measuredFps < 45;
  const latency = active.lastLatencyMs;
  const isHighLatency = typeof latency === 'number' && latency > 2500;

  // 1. Semáforo VIDEO
  let videoStateText = 'Activa OK';
  if (isSourceDead) {
    videoStateText = vm.blackScreen ? 'Pantalla negra' : 'Congelada / Corte';
    ui.setTrafficLight('video', 'red', videoStateText);
    ui.triggerScreenFlash('red');
  } else if (isLowRes || isLowFps) {
    videoStateText = isLowRes
      ? `${resTag} · Calidad bajando`
      : `FPS bajos (${measuredFps} fps)`;
    ui.setTrafficLight('video', 'mamey', videoStateText);
    ui.triggerScreenFlash('mamey');
  } else {
    videoStateText = resTag ? `${resTag} · Fluida` : 'Fluida OK';
    ui.setTrafficLight('video', 'green', videoStateText);
  }

  // 2. Semáforo SEÑAL
  if (active.status === STATUS.ERROR || isSourceDead) {
    ui.setTrafficLight('signal', 'red', 'Señal perdida');
    ui.triggerScreenFlash('red');
  } else if (active.status === STATUS.CONECTANDO) {
    ui.setTrafficLight('signal', 'mamey', 'Conectando...');
  } else if (isLowRes || isHighLatency) {
    const reason = isLowRes ? `Bajando (${resTag})` : `Lenta (${latency} ms)`;
    ui.setTrafficLight('signal', 'mamey', reason);
  } else {
    const okSig = typeof latency === 'number' ? `Estable (${latency} ms)` : 'Estable OK';
    ui.setTrafficLight('signal', 'green', okSig);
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

const room = new ModeratorRoom((snapshot) => {
  const banner = document.getElementById('modeBanner');
  banner.textContent = '👁️ SALA DE MODERADOR (SOLO LECTURA P2P CIFRADA)';
  banner.className = 'top-banner room-mode';
  document.getElementById('totalViewers').textContent = sanitizeText(snapshot.totalViewers ?? '—', 20);
  if (Array.isArray(snapshot.radarTop)) {
    ui.updateRadar(snapshot.radarTop, snapshot.chatStats || { msgsPerMin: 0, activeUsers: 0 });
  }
  if (snapshot.latestAlert) {
    alerts.trigger('SALA', snapshot.latestAlert.code, snapshot.latestAlert.text, 'critical');
  }
});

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
    store.audioMasterId = val;
    if (val === 'auto') {
      const first = [...store.sources.keys()].find((k) => !k.startsWith('youtube:'));
      if (first) audioEngine.selectSource(first);
    } else {
      audioEngine.selectSource(val);
    }
  },
  onToggleAudioCapture: async () => {
    try {
      const active = await periodicAudio.toggleCapture();
      ui.setAudioCaptureActive(active);
    } catch (err) {
      ui.flashAlert('warning', sanitizeText(err.message || 'No se pudo iniciar el análisis de audio', 100));
    }
  },
  onChangeAudioInterval: (val) => {
    periodicAudio.setMode(val);
  },
  onToggleEco: () => {
    store.ecoMode = !store.ecoMode;
    document.body.classList.toggle('eco-active', store.ecoMode);
    const btn = document.getElementById('btnEcoMode');
    btn.classList.toggle('active', store.ecoMode);
    btn.textContent = `🔋 Modo Ahorro IRL: ${store.ecoMode ? 'ON' : 'OFF'}`;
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
  onCreateRoom: async () => {
    try {
      const url = await room.createHostRoom(() => ({
        totalViewers: document.getElementById('totalViewers').textContent,
        radarTop: radar.computeTrends().items.slice(0, 3),
        chatStats: radar.getStats()
      }));
      const box = document.getElementById('roomShareBox');
      box.classList.remove('hidden');

      const inputEl = h('input', {
        type: 'text',
        readonly: true,
        value: url,
        'aria-label': 'Enlace cifrado para moderadores'
      });
      const copyBtn = h('button', { className: 'btn-primary btn-xs', type: 'button' }, 'Copiar');
      copyBtn.onclick = () => {
        navigator.clipboard?.writeText(url);
        ui.flashAlert('info', 'Enlace de moderador copiado');
      };

      box.replaceChildren(h('span', null, 'Enlace moderador:'), inputEl, copyBtn);
    } catch (err) {
      ui.flashAlert('warning', `No se pudo crear la sala P2P: ${sanitizeText(err.message, 80)}`);
    }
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
  } else if (src.platform === 'kick') {
    if (!videoEngine.players.has(src.id)) {
      if (src.playbackUrl) {
        videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
          if (store.audioMasterId === 'auto' || store.audioMasterId === sourceId) {
            audioEngine.attachVideoElement(sourceId, videoEl);
          }
        });
      } else {
        videoEngine.mountKickIframe(src, stage);
      }
    }
  } else if (src.platform === 'twitch') {
    if (!videoEngine.players.has(src.id)) {
      if (src.playbackUrl) {
        videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
          if (store.audioMasterId === 'auto' || store.audioMasterId === sourceId) {
            audioEngine.attachVideoElement(sourceId, videoEl);
          }
        });
      } else {
        videoEngine.mountTwitchIframe(src, stage);
      }
    }
  } else if (src.playbackUrl) {
    videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
      if (store.audioMasterId === 'auto' || store.audioMasterId === sourceId) {
        audioEngine.attachVideoElement(sourceId, videoEl);
      }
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
room.joinFromHash().catch(() => {});
ui.setMode(store.mode);
ui.renderAll();

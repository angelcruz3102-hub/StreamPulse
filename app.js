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
  SAFE_REGEX,
  h,
  sanitizeCsvCell,
  sanitizeFilename,
  sanitizeText
} from './security.js';

const connectors = new Map();
let demoInterval = null;

// Manejo global de errores sin filtrar trazas ni credenciales en pantalla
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
    if (typeof metrics.rmsDb === 'number') hype.recordLoudness(metrics.rmsDb);
  },
  (sourceId, code, spoken) => {
    const src = store.sources.get(sourceId);
    const name = src ? src.platform.toUpperCase() : 'Stream';
    alerts.trigger(
      name,
      code,
      `${name}: ${spoken}`,
      code === 'AUDIO_MUTED' || code === 'AUDIO_CLIPPING' ? 'critical' : 'warning'
    );
  }
);

const videoEngine = new VideoEngine(
  (sourceId, metrics) => {
    const src = store.sources.get(sourceId);
    if (src) {
      src.videoMetrics = metrics;
      store.adActive = Boolean(metrics.adBreak);
    }
    ui.renderAll();
    ui.renderVideoSummary(metrics, hype.score);
  },
  (sourceId, code, spoken) => {
    const src = store.sources.get(sourceId);
    const name = src ? src.platform.toUpperCase() : 'Stream';
    alerts.trigger(name, code, `${name} ${spoken}`, 'critical');
  }
);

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
  onToggleEco: () => {
    store.ecoMode = !store.ecoMode;
    document.body.classList.toggle('eco-active', store.ecoMode);
    const btn = document.getElementById('btnEcoMode');
    btn.classList.toggle('active', store.ecoMode);
    btn.textContent = `🔋 Modo Ahorro IRL: ${store.ecoMode ? 'ON' : 'OFF'}`;
  },
  onMuteAlerts: () => {
    alerts.muteFor(5);
    document.getElementById('btnMuteAlerts').textContent = '🔇';
    setTimeout(() => {
      document.getElementById('btnMuteAlerts').textContent = '🔊';
    }, 300000);
  },
  onManualMarker: () => addMarker('Marca manual', false),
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
      errorCause: '',
      videoMetrics: null
    };
    store.sources.set(item.id, sourceState);

    const callbacks = {
      onStateChange: () => ui.renderAll(),
      onChatMessage: (msg) => handleIncomingChat(msg),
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
}

function mountPlayerForSource(src) {
  const stage = document.getElementById('videoContainer');
  const placeholder = document.getElementById('videoPlaceholder');
  placeholder.classList.add('hidden');
  stage.classList.remove('hidden');

  if (src.platform === 'youtube') {
    videoEngine.mountYouTubeIframe(src, stage);
    if (src.ytNoApiKey && src.videoId && SAFE_REGEX.ytVideo.test(src.videoId)) {
      const box = document.getElementById('ytEmbedChatBox');
      if (box) {
        box.classList.remove('hidden');
        const chatUrl = new URL('https://www.youtube.com/live_chat');
        chatUrl.searchParams.set('v', src.videoId);
        chatUrl.searchParams.set('embed_domain', location.hostname || 'localhost');
        const iframe = h('iframe', {
          src: chatUrl.toString(),
          title: 'Chat en vivo de YouTube',
          referrerpolicy: 'strict-origin-when-cross-origin',
          loading: 'lazy'
        });
        box.replaceChildren(iframe);
      }
    }
  } else if (src.platform === 'kick') {
    if (src.kickChatEmbed && SAFE_REGEX.kick.test(src.slug)) {
      const box = document.getElementById('ytEmbedChatBox');
      if (box && !box.querySelector(`[data-kick-chat="${src.slug}"]`)) {
        box.classList.remove('hidden');
        const chatUrl = new URL(`https://kick.com/popout/${encodeURIComponent(src.slug)}/chat`);
        const iframe = h('iframe', {
          src: chatUrl.toString(),
          title: `Chat oficial de Kick (${src.slug})`,
          referrerpolicy: 'strict-origin-when-cross-origin',
          loading: 'lazy',
          dataset: { kickChat: src.slug }
        });
        box.replaceChildren(iframe);
      }
    }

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

    if (!src.playbackUrl && !audioEngine.activeSourceId) {
      ui.renderAudioMetrics({
        status: STATUS.SIN_DATOS,
        note: 'SOLO VIDEO EMBED'
      });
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

    if (!src.playbackUrl && !audioEngine.activeSourceId) {
      ui.renderAudioMetrics({
        status: STATUS.SIN_DATOS,
        note: 'SOLO VIDEO EMBED'
      });
    }
  } else if (src.playbackUrl) {
    videoEngine.mountHlsSource(src, stage, store.ecoMode, (sourceId, videoEl) => {
      if (store.audioMasterId === 'auto' || store.audioMasterId === sourceId) {
        audioEngine.attachVideoElement(sourceId, videoEl);
      }
    });
  }
}

function removeSource(id) {
  const conn = connectors.get(id);
  if (conn) conn.stop();
  connectors.delete(id);
  store.sources.delete(id);
  if (store.diagnostics) {
    for (const key of [...store.diagnostics.keys()]) {
      if (key.startsWith(`${id}:`)) store.diagnostics.delete(key);
    }
  }
  videoEngine.unmountSource(id);
  audioEngine.detachSource(id);

  if (store.sources.size === 0) {
    document.getElementById('videoContainer').classList.add('hidden');
    document.getElementById('videoPlaceholder').classList.remove('hidden');
    const embedChat = document.getElementById('ytEmbedChatBox');
    if (embedChat) {
      embedChat.replaceChildren();
      embedChat.classList.add('hidden');
    }
  }
  ui.renderAll();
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
    ui.renderAll();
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

// Inicialización PWA + Sala P2P si hay #room=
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

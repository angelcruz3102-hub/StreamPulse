import { STATUS, store, saveConfig, parseStreamInputs } from './state.js';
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

const connectors = new Map();
let demoInterval = null;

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
    alerts.trigger(name, code, `${name}: ${spoken}`, code === 'AUDIO_MUTED' || code === 'AUDIO_CLIPPING' ? 'critical' : 'warning');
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
  // Vista de solo lectura para moderador
  const banner = document.getElementById('modeBanner');
  banner.textContent = '👁️ SALA DE MODERADOR (SOLO LECTURA P2P CIFRADA)';
  banner.className = 'top-banner room-mode';
  document.getElementById('totalViewers').textContent = snapshot.totalViewers ?? '—';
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
    setTimeout(() => { document.getElementById('btnMuteAlerts').textContent = '🔊'; }, 300000);
  },
  onManualMarker: () => addMarker('Marca manual', false),
  onExport: (fmt) => exportMarkers(fmt),
  onCreateTwitchClip: () => createTwitchClip(),
  onCreateRoom: async () => {
    try {
      const url = await room.createHostRoom(() => ({
        totalViewers: document.getElementById('totalViewers').textContent,
        radarTop: radar.computeTrends().items.slice(0, 3),
        chatStats: radar.getStats()
      }));
      const box = document.getElementById('roomShareBox');
      box.classList.remove('hidden');
      box.innerHTML = `<span>Enlace moderador:</span><input type="text" readonly value="${url}" /><button class="btn-primary btn-xs" type="button">Copiar</button>`;
      box.querySelector('button').onclick = () => navigator.clipboard?.writeText(url);
    } catch (err) {
      alert(`No se pudo crear la sala P2P: ${err.message}`);
    }
  },
  onRadarPin: (key) => { radar.pin(key); refreshRadar(); },
  onRadarHide: (key) => { radar.hide(key); refreshRadar(); },
  onToggleDemo: () => toggleDemoMode()
});

function connectFromText(raw) {
  if (store.demoMode) toggleDemoMode();
  alerts.requestWakeLock();

  const items = parseStreamInputs(raw);
  for (const item of items) {
    if (store.sources.has(item.id)) continue;

    const sourceState = {
      ...item,
      displayName: item.slug,
      title: '',
      status: STATUS.CONECTANDO,
      chatStatus: STATUS.CONECTANDO,
      live: false,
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
    if (src.ytNoApiKey && src.videoId) {
      const box = document.getElementById('ytEmbedChatBox');
      box.classList.remove('hidden');
      box.innerHTML = `<iframe src="https://www.youtube.com/live_chat?v=${encodeURIComponent(src.videoId)}&embed_domain=${encodeURIComponent(location.hostname || 'localhost')}" title="Chat YouTube"></iframe>`;
    }
  } else if (src.platform === 'kick') {
    // Chat oficial de Kick como fallback cuando Pusher está caído
    if (src.kickChatEmbed) {
      const box = document.getElementById('ytEmbedChatBox');
      if (box && !box.querySelector(`[data-kick-chat="${src.slug}"]`)) {
        box.classList.remove('hidden');
        box.innerHTML = `<iframe data-kick-chat="${src.slug}" src="https://kick.com/popout/${encodeURIComponent(src.slug)}/chat" title="Chat Kick"></iframe>`;
      }
    }
    // Evita re-montar si el player ya existe (por ejemplo al venir de activateChatEmbedFallback)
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
    // Solo mostramos el aviso si NO hay HLS y NO hay audio activo (evita el flash previo a MANIFEST_PARSED)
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
    label,
    auto: isAuto
  });
  ui.renderMarkers();
}

function exportMarkers(fmt) {
  if (!store.markers.length) return;
  let content = '';
  let mime = 'application/json';
  if (fmt === 'csv') {
    mime = 'text/csv';
    content = 'timestamp,stream_time,label,auto\n' +
      store.markers.map((m) => `"${m.timestamp}","${m.streamTime}","${m.label}",${m.auto}`).join('\n');
  } else {
    content = JSON.stringify(store.markers, null, 2);
  }
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `streampulse-marcadores.${fmt}`;
  a.click();
}

async function createTwitchClip() {
  const twConn = [...connectors.values()].find((c) => c.broadcasterId);
  if (!twConn || !store.config.twitchToken) return;
  try {
    const res = await fetch(`https://api.twitch.tv/helix/clips?broadcaster_id=${encodeURIComponent(twConn.broadcasterId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${store.config.twitchToken}`,
        'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko'
      }
    });
    const json = await res.json();
    const editUrl = json?.data?.[0]?.edit_url;
    if (editUrl) addMarker(`Clip Twitch: ${editUrl}`, false);
  } catch (err) {
    alert(`Error creando clip Twitch: ${err.message}`);
  }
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
    id: 'demo:twitch', platform: 'twitch', slug: 'demo_estudio', displayName: 'Demo_Estudio',
    title: 'Directo de prueba multiplataforma', status: STATUS.OK, live: true,
    viewers: 1420, startedAt: Date.now() - 4800000, videoMetrics: { light: 'green', fps: 60 }
  });
  store.sources.set('demo:kick', {
    id: 'demo:kick', platform: 'kick', slug: 'demo_irl', displayName: 'Demo_IRL',
    title: 'Caminando IRL en la calle', status: STATUS.OK, live: true,
    viewers: 830, startedAt: Date.now() - 4800000, videoMetrics: { light: 'green', fps: 60 }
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

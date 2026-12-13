import { STATUS, store, sourceViewModel } from './state.js';
import { h, sanitizeHexColor, sanitizeText } from './security.js';

const $ = (id) => document.getElementById(id);

const ALLOWED_EMOTE_PREFIXES = [
  'https://static-cdn.jtvnw.net/',
  'https://files.kick.com/',
  'https://yt3.ggpht.com/'
];

function isSafeEmoteUrl(url) {
  if (typeof url !== 'string') return false;
  return ALLOWED_EMOTE_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function formatDuration(startedAt) {
  if (!startedAt) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const hNum = Math.floor(sec / 3600);
  const mNum = Math.floor((sec % 3600) / 60);
  return hNum > 0 ? `${hNum}h ${mNum}m` : `${mNum}m`;
}

export class UIController {
  constructor(handlers) {
    this.h = handlers;
    this.radarItems = [];
    this.radarIndex = 0;
    this.chatQueue = [];
    this.tlStates = { audio: 'neutral', video: 'neutral', signal: 'neutral' };
    this.openDrawer = null;
    this.lastFlashAt = 0;
    this.bindEvents();
    setInterval(() => this.flushChatQueue(), 180);
  }

  bindEvents() {
    const input = $('streamInput');
    const btnConnect = $('btnConnect');
    if (btnConnect && input) {
      btnConnect.onclick = () => {
        const val = input.value.trim();
        if (!val) return;
        this.h.onConnectInput(val);
        input.value = '';
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') btnConnect.click();
      });
    }

    const btnStudio = $('btnModeStudio');
    const btnIrl = $('btnModeIrl');
    if (btnStudio) btnStudio.onclick = () => this.setMode('studio');
    if (btnIrl) btnIrl.onclick = () => this.setMode('irl');

    // Botones desplegables del semáforo
    $('tlAudio')?.addEventListener('click', () => this.toggleDrawer('audio'));
    $('tlVideo')?.addEventListener('click', () => this.toggleDrawer('video'));
    $('tlSignal')?.addEventListener('click', () => this.toggleDrawer('signal'));

    $('btnCloseDrawerAudio')?.addEventListener('click', () => this.toggleDrawer(null));
    $('btnCloseDrawerVideo')?.addEventListener('click', () => this.toggleDrawer(null));
    $('btnCloseDrawerSignal')?.addEventListener('click', () => this.toggleDrawer(null));

    const btnEco = $('btnEcoMode');
    if (btnEco) btnEco.onclick = () => this.h.onToggleEco();

    // Botones "Ver imagen / Ocultar imagen" sin salir del Modo Ahorro
    $('btnToggleEcoVideo')?.addEventListener('click', () => this.h.onToggleEcoVideo?.());
    $('btnEcoPeekVideo')?.addEventListener('click', () => this.h.onToggleEcoVideo?.());
    $('btnDrawerToggleVideo')?.addEventListener('click', () => this.h.onToggleEcoVideo?.());

    const btnMute = $('btnMuteAlerts');
    if (btnMute) btnMute.onclick = () => this.h.onMuteAlerts();

    const btnDemo = $('btnDemo');
    if (btnDemo) btnDemo.onclick = () => this.h.onToggleDemo();

    const btnClear = $('btnClearChat');
    if (btnClear) {
      btnClear.onclick = () => {
        const feed = $('chatFeed');
        if (feed) feed.replaceChildren();
      };
    }

    const btnPrev = $('btnRadarPrev');
    if (btnPrev) {
      btnPrev.onclick = () => {
        if (!this.radarItems.length) return;
        this.radarIndex = (this.radarIndex - 1 + this.radarItems.length) % this.radarItems.length;
        this.renderRadarCard();
      };
    }

    const btnNext = $('btnRadarNext');
    if (btnNext) {
      btnNext.onclick = () => {
        if (!this.radarItems.length) return;
        this.radarIndex = (this.radarIndex + 1) % this.radarItems.length;
        this.renderRadarCard();
      };
    }

    const modal = $('configModal');
    const btnConfig = $('btnConfig');
    if (btnConfig && modal) {
      btnConfig.onclick = () => {
        if ($('cfgSoundEnabled')) $('cfgSoundEnabled').checked = store.config.soundEnabled !== false;
        if ($('cfgVoiceEnabled')) $('cfgVoiceEnabled').checked = store.config.voiceEnabled !== false;
        if ($('cfgCriticalOnly')) $('cfgCriticalOnly').checked = Boolean(store.config.criticalOnly);
        modal.classList.remove('hidden');
      };
    }

    const btnClose = $('btnCloseConfig');
    if (btnClose && modal) {
      btnClose.onclick = () => modal.classList.add('hidden');
    }
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.add('hidden');
      });
    }

    const btnModalMute = $('btnModalMute5');
    if (btnModalMute) {
      btnModalMute.onclick = () => {
        this.h.onMuteAlerts();
        if (modal) modal.classList.add('hidden');
      };
    }

    const btnSave = $('btnSaveConfig');
    if (btnSave) {
      btnSave.onclick = () => {
        this.h.onSaveSettings({
          soundEnabled: $('cfgSoundEnabled')?.checked ?? true,
          voiceEnabled: $('cfgVoiceEnabled')?.checked ?? true,
          criticalOnly: $('cfgCriticalOnly')?.checked ?? false
        });
        if (modal) modal.classList.add('hidden');
        this.flashAlert('info', 'Configuraciones guardadas');
      };
    }
  }

  toggleDrawer(pillar) {
    const next = this.openDrawer === pillar ? null : pillar;
    this.openDrawer = next;

    const map = {
      audio: ['tlAudio', 'drawerAudio'],
      video: ['tlVideo', 'drawerVideo'],
      signal: ['tlSignal', 'drawerSignal']
    };

    for (const [key, [pillId, drawerId]] of Object.entries(map)) {
      const isOpen = next === key;
      const pillEl = $(pillId);
      const drawerEl = $(drawerId);
      if (pillEl) {
        pillEl.classList.toggle('is-open', isOpen);
        pillEl.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        const caret = pillEl.querySelector('.tl-caret');
        if (caret) caret.textContent = isOpen ? '▴' : '▾';
      }
      if (drawerEl) {
        drawerEl.classList.toggle('hidden', !isOpen);
      }
    }
  }

  setMode(mode) {
    store.mode = mode;
    document.body.classList.toggle('irl-mode', mode === 'irl');
    if ($('btnModeStudio')) $('btnModeStudio').classList.toggle('active', mode === 'studio');
    if ($('btnModeIrl')) $('btnModeIrl').classList.toggle('active', mode === 'irl');
  }

  /**
   * Muestra/oculta la imagen en Modo Ahorro sin desactivar el ahorro ni detener el análisis en segundo plano
   */
  setEcoVideoState(ecoMode, showVideo) {
    const hasSources = store.sources.size > 0;
    document.body.classList.toggle('eco-active', Boolean(ecoMode));
    document.body.classList.toggle('eco-peek', Boolean(ecoMode && showVideo));

    const standbyBox = $('ecoStandbyOverlay');
    const toggleBtn = $('btnToggleEcoVideo');
    const drawerBtn = $('btnDrawerToggleVideo');

    if (standbyBox) {
      standbyBox.classList.toggle('hidden', !(ecoMode && !showVideo && hasSources));
    }

    const label = showVideo ? '🙈 Ocultar imagen' : '👁️ Ver imagen';
    if (toggleBtn) {
      toggleBtn.classList.toggle('hidden', !(ecoMode && hasSources));
      toggleBtn.textContent = label;
    }
    if (drawerBtn) {
      drawerBtn.classList.toggle('hidden', !(ecoMode && hasSources));
      drawerBtn.textContent = label;
    }
  }

  /**
   * Muestra una ventana directamente sobre el reproductor cuando se detecta un anuncio en curso
   */
  setAdOverlay(adActive, adElapsedSec = 0) {
    const banner = $('adOverlayBanner');
    const timerEl = $('adOverlayTimer');
    if (!banner) return;

    if (!adActive) {
      banner.classList.add('hidden');
      return;
    }

    const sec = Math.max(1, Number(adElapsedSec) || 1);
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    if (timerEl) timerEl.textContent = `${mm}:${ss}`;
    banner.classList.remove('hidden');
  }

  setTrafficLight(pillar, color, label) {
    const pillMap = {
      audio: ['tlAudio', 'tlAudioState'],
      video: ['tlVideo', 'tlVideoState'],
      signal: ['tlSignal', 'tlSignalState']
    };
    const ids = pillMap[pillar];
    if (!ids) return;

    const pillEl = $(ids[0]);
    const textEl = $(ids[1]);
    if (pillEl) {
      const wasOpen = pillEl.classList.contains('is-open');
      pillEl.className = `tl-pill ${color}${wasOpen ? ' is-open' : ''}`;
    }
    if (textEl) textEl.textContent = sanitizeText(label, 34);

    this.tlStates[pillar] = color;

    const flagEl = $('redFlagBadge');
    if (!flagEl) return;

    const vals = Object.values(this.tlStates);
    const hasRed = vals.includes('red');
    const hasMamey = vals.includes('mamey');

    if (hasRed) {
      flagEl.className = 'red-flag';
      flagEl.textContent = '🚩 ALERTA CRÍTICA EN DIRECTO';
    } else if (hasMamey) {
      flagEl.className = 'red-flag mamey-flag';
      flagEl.textContent = '🚩 CALIDAD / AUDIO BAJANDO';
    } else {
      flagEl.className = 'red-flag hidden';
    }
  }

  triggerScreenFlash(level = 'red') {
    const now = Date.now();
    if (now - this.lastFlashAt < 4500) return;
    this.lastFlashAt = now;

    const overlay = $('screenFlashOverlay');
    if (!overlay) return;
    overlay.className = `screen-flash ${level === 'mamey' ? 'flash-mamey' : 'flash-red'}`;
    clearTimeout(this.flashOverlayTimer);
    this.flashOverlayTimer = setTimeout(() => {
      overlay.className = 'screen-flash hidden';
    }, 1500);
  }

  flashAlert(sev, msg) {
    if (store.config.criticalOnly && sev === 'warning') return;
    const toast = $('alertToast');
    if (!toast) return;
    toast.textContent = sanitizeText(msg, 200);
    toast.className = `alert-toast ${sev === 'critical' ? 'crit' : sev === 'warning' ? 'warn' : 'info'}`;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.classList.add('hidden'), 5000);
  }

  renderAll() {
    const sources = [...store.sources.values()];
    const chipsEl = $('activeChips');

    let totalViewers = 0;
    let hasViewers = false;
    let hasError = false;
    let hasOk = false;

    for (const s of sources) {
      if (typeof s.viewers === 'number') {
        totalViewers += s.viewers;
        hasViewers = true;
      }
      if (s.status === STATUS.ERROR) hasError = true;
      if (s.status === STATUS.OK) hasOk = true;
    }

    const viewersEl = $('totalViewers');
    if (viewersEl) {
      viewersEl.textContent = hasViewers ? totalViewers.toLocaleString('es-ES') : '—';
    }

    const globalBadge = $('globalStatusBadge');
    if (globalBadge) {
      if (sources.length === 0) {
        globalBadge.textContent = 'EN ESPERA';
        globalBadge.className = 'badge badge-neutral';
      } else if (hasError) {
        globalBadge.textContent = 'ERROR';
        globalBadge.className = 'badge badge-crit';
      } else if (hasOk) {
        globalBadge.textContent = 'OK';
        globalBadge.className = 'badge badge-ok';
      } else {
        globalBadge.textContent = 'CONECTANDO';
        globalBadge.className = 'badge badge-warn';
      }
    }

    if (chipsEl) {
      const chipNodes = sources.map((s) => {
        const vm = sourceViewModel(s);
        const removeBtn = h('button', { type: 'button', 'aria-label': `Quitar ${vm.displayName}` }, '✕');
        removeBtn.onclick = () => this.h.onRemoveSource(vm.id);
        return h('span', { className: 'chip' }, `${vm.platform.toUpperCase()}: ${vm.displayName} `, removeBtn);
      });
      chipsEl.replaceChildren(...chipNodes);
    }
  }

  renderAudioMetrics(m) {
    const badge = $('audioStateBadge');
    const meterFill = $('audioMeterFill');
    if (!m || m.status === STATUS.SIN_DATOS || typeof m.rmsDb !== 'number') {
      if (badge) {
        badge.textContent = sanitizeText(m?.note || 'ESPERANDO', 36);
        badge.className = 'badge badge-neutral';
      }
      if ($('audioRms')) $('audioRms').textContent = '— dBFS';
      if ($('audioPeak')) $('audioPeak').textContent = '— dBFS';
      if ($('audioFloor')) $('audioFloor').textContent = '— dBFS';
      if ($('audioDynamic')) $('audioDynamic').textContent = '— dB';
      if (meterFill) meterFill.style.setProperty('width', '0%');
      if ($('pillMute')) $('pillMute').textContent = '—';
      if ($('pillVoice')) $('pillVoice').textContent = '—';
      if ($('pillClip')) $('pillClip').textContent = '—';
      if ($('pillNoise')) $('pillNoise').textContent = '—';
      return;
    }

    const ok = m.status === STATUS.OK;
    const crit = m.muted || m.clipping || m.status === STATUS.ERROR;
    if (badge) {
      badge.textContent = ok ? 'OK' : crit ? 'FALLO' : 'REVISAR';
      badge.className = `badge ${ok ? 'badge-ok' : crit ? 'badge-crit' : 'badge-warn'}`;
    }

    if ($('audioRms')) $('audioRms').textContent = `${m.rmsDb.toFixed(1)} dBFS`;
    if ($('audioPeak')) $('audioPeak').textContent = `${m.peakDb.toFixed(1)} dBFS`;
    if ($('audioFloor')) $('audioFloor').textContent = `${m.noiseFloorDb.toFixed(1)} dBFS`;
    if ($('audioDynamic')) {
      const dyn = typeof m.dynamicRangeDb === 'number' ? m.dynamicRangeDb : Math.max(0, m.rmsDb - m.noiseFloorDb);
      $('audioDynamic').textContent = `${dyn.toFixed(1)} dB`;
    }

    const pct = Math.max(0, Math.min(100, ((m.rmsDb + 60) / 60) * 100));
    if (meterFill) meterFill.style.setProperty('width', `${pct.toFixed(1)}%`);

    if ($('pillMute')) $('pillMute').textContent = m.muted ? 'Silencio' : 'Con audio';
    if ($('pillVoice')) $('pillVoice').textContent = m.voiceLabel || (m.lowVoice ? 'Bajo' : 'Óptimo');
    if ($('pillClip')) $('pillClip').textContent = m.clipping ? 'Saturado' : 'Limpio';
    if ($('pillNoise')) $('pillNoise').textContent = m.noisy ? 'Interferencia' : 'Sin ruido';
  }

  renderVideoDetails(d) {
    const badge = $('videoStateBadge');
    if (!d) {
      if (badge) {
        badge.textContent = 'ESPERANDO';
        badge.className = 'badge badge-neutral';
      }
      if ($('videoResState')) $('videoResState').textContent = '—';
      if ($('videoImageState')) $('videoImageState').textContent = '—';
      if ($('videoFpsState')) $('videoFpsState').textContent = '—';
      if ($('videoFrameMsState')) $('videoFrameMsState').textContent = '—';
      if ($('videoDroppedState')) $('videoDroppedState').textContent = '—';
      if ($('videoBitrateState')) $('videoBitrateState').textContent = '—';
      if ($('videoPreviewOverlay')) $('videoPreviewOverlay').textContent = 'Esperando señal de video...';
      return;
    }

    if (badge) {
      const ok = d.status === STATUS.OK;
      const err = d.status === STATUS.ERROR;
      badge.textContent = ok ? 'OK' : err ? 'FALLO' : 'BAJANDO';
      badge.className = `badge ${ok ? 'badge-ok' : err ? 'badge-crit' : 'badge-warn'}`;
    }

    if ($('videoResState')) $('videoResState').textContent = sanitizeText(d.resolutionText || '—', 32);
    if ($('videoImageState')) $('videoImageState').textContent = sanitizeText(d.imageState || '—', 28);
    if ($('videoFpsState')) $('videoFpsState').textContent = typeof d.fps === 'number' ? `${d.fps} fps` : '—';
    if ($('videoFrameMsState')) $('videoFrameMsState').textContent = typeof d.frameMs === 'number' ? `${d.frameMs} ms` : '—';
    if ($('videoDroppedState')) $('videoDroppedState').textContent = String(d.droppedFrames ?? 0);
    if ($('videoBitrateState')) {
      const br = typeof d.bitrateKbps === 'number' ? `${d.bitrateKbps} kbps` : '—';
      const buf = typeof d.bufferAheadSec === 'number' ? ` · ${d.bufferAheadSec}s` : '';
      $('videoBitrateState').textContent = `${br}${buf}`;
    }
    if ($('videoPreviewOverlay')) {
      $('videoPreviewOverlay').textContent = sanitizeText(d.hudText || '', 60);
    }
  }

  renderSignalDetails(s) {
    const badge = $('signalStateBadge');
    if (!s) {
      if (badge) {
        badge.textContent = 'ESPERANDO';
        badge.className = 'badge badge-neutral';
      }
      if ($('sigStatusState')) $('sigStatusState').textContent = '—';
      if ($('sigPingState')) $('sigPingState').textContent = '—';
      if ($('sigJitterState')) $('sigJitterState').textContent = '—';
      if ($('sigBufferState')) $('sigBufferState').textContent = '—';
      if ($('sigStabilityState')) $('sigStabilityState').textContent = '—';
      if ($('sigChannelState')) $('sigChannelState').textContent = '—';
      if ($('sigUptimeState')) $('sigUptimeState').textContent = '—';
      if ($('sigChatState')) $('sigChatState').textContent = '—';
      return;
    }

    if (badge) {
      const ok = s.status === STATUS.OK;
      const err = s.status === STATUS.ERROR;
      badge.textContent = ok ? 'ESTABLE' : err ? 'CAÍDA' : 'INESTABLE';
      badge.className = `badge ${ok ? 'badge-ok' : err ? 'badge-crit' : 'badge-warn'}`;
    }

    if ($('sigStatusState')) $('sigStatusState').textContent = sanitizeText(s.detailStatus || '—', 32);
    if ($('sigPingState')) $('sigPingState').textContent = typeof s.pingMs === 'number' ? `${s.pingMs} ms` : '—';
    if ($('sigJitterState')) $('sigJitterState').textContent = typeof s.jitterMs === 'number' ? `±${s.jitterMs} ms` : '—';
    if ($('sigBufferState')) $('sigBufferState').textContent = typeof s.bufferAheadSec === 'number' ? `${s.bufferAheadSec} s` : '—';
    if ($('sigStabilityState')) $('sigStabilityState').textContent = sanitizeText(s.stabilityPct || '—', 12);
    if ($('sigChannelState')) {
      const v = typeof s.viewers === 'number' ? ` · ${s.viewers.toLocaleString('es-ES')}` : '';
      $('sigChannelState').textContent = sanitizeText(`${s.channelLabel || '—'}${v}`, 36);
    }
    if ($('sigUptimeState')) $('sigUptimeState').textContent = formatDuration(s.startedAt);
    if ($('sigChatState')) $('sigChatState').textContent = sanitizeText(s.chatStatus || '—', 24);
  }

  appendSystemNotice(text) {
    const feed = $('chatFeed');
    if (!feed) return;
    if (feed.querySelector('.empty-msg')) feed.replaceChildren();
    const row = h('div', { className: 'chat-system-note' }, sanitizeText(text, 240));
    feed.appendChild(row);
    feed.scrollTop = feed.scrollHeight;
  }

  enqueueChatMessage(msg) {
    this.chatQueue.push(msg);
  }

  buildMessageBodyNodes(msg) {
    const parts = Array.isArray(msg.parts) && msg.parts.length
      ? msg.parts
      : [{ type: 'text', value: msg.text }];

    const nodes = [];
    for (const part of parts) {
      if (part?.type === 'emote' && isSafeEmoteUrl(part.url)) {
        const code = sanitizeText(part.code || 'emote', 30);
        nodes.push(
          h('img', {
            class: 'chat-emote',
            src: part.url,
            alt: code,
            title: code,
            loading: 'lazy'
          })
        );
      } else {
        const cleanVal = sanitizeText(part?.value ?? '', 500);
        if (cleanVal) nodes.push(document.createTextNode(cleanVal));
      }
    }
    return nodes;
  }

  flushChatQueue() {
    if (!this.chatQueue.length) return;
    const feed = $('chatFeed');
    if (!feed) return;
    if (feed.querySelector('.empty-msg')) feed.replaceChildren();

    const isAtBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
    const frag = document.createDocumentFragment();

    for (const msg of this.chatQueue.splice(0, 35)) {
      const tag = msg.platform === 'twitch' ? 'TW' : msg.platform === 'kick' ? 'KC' : 'YT';
      const userStrong = h('strong', null, `${sanitizeText(msg.username, 40)}:`);
      userStrong.style.setProperty('color', sanitizeHexColor(msg.color, '#93c5fd'));

      const roleBadge =
        msg.role === 'broadcaster'
          ? h('span', { className: 'role-badge host' }, 'HOST')
          : msg.role === 'moderator'
            ? h('span', { className: 'role-badge mod' }, 'MOD')
            : null;

      const row = h(
        'div',
        { className: 'chat-line' },
        h('span', { className: `plat-mini ${tag.toLowerCase()}` }, tag),
        roleBadge,
        userStrong,
        ' ',
        ...this.buildMessageBodyNodes(msg)
      );
      frag.appendChild(row);
    }

    feed.appendChild(frag);
    while (feed.children.length > 160) {
      feed.removeChild(feed.firstChild);
    }
    if (isAtBottom) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  updateRadar(items, stats) {
    if ($('chatRate')) $('chatRate').textContent = `${stats.msgsPerMin ?? 0} msg/min`;
    if ($('chatUnique')) $('chatUnique').textContent = `${stats.activeUsers ?? 0} únicos`;
    this.radarItems = Array.isArray(items) ? items : [];
    if (this.radarIndex >= this.radarItems.length) this.radarIndex = 0;
    this.renderRadarCard();
  }

  renderRadarCard() {
    const counter = $('radarCounter');
    const content = $('radarContent');
    if (!content) return;
    if (!this.radarItems.length) {
      if (counter) counter.textContent = '0/0';
      content.replaceChildren(
        document.createTextNode('Esperando mensajes repetidos (votos "1", canciones, preguntas)...')
      );
      return;
    }

    const item = this.radarItems[this.radarIndex];
    const count = item.usersCount ?? item.count ?? 0;
    const text = sanitizeText(item.text ?? item.label ?? '', 120);
    const trend = item.trend || '•';

    if (counter) counter.textContent = `${this.radarIndex + 1}/${this.radarItems.length}`;

    const pinBtn = h('button', { className: 'btn-ghost btn-xs', type: 'button' }, item.pinned ? 'Soltar' : 'Fijar');
    pinBtn.onclick = () => this.h.onRadarPin(item.key);

    const hideBtn = h('button', { className: 'btn-ghost btn-xs', type: 'button' }, 'Ocultar');
    hideBtn.onclick = () => this.h.onRadarHide(item.key);

    const row = h(
      'div',
      { className: 'radar-item-row' },
      h(
        'div',
        null,
        h('span', { className: 'badge badge-ok' }, sanitizeText(item.category || 'TEMA', 20)),
        ' ',
        h('strong', null, `${count}x ${text} ${trend}`)
      ),
      h('div', null, pinBtn, ' ', hideBtn)
    );
    content.replaceChildren(row);
  }

  updateQuotaUi() {}
}

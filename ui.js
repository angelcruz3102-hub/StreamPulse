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

    const audioSel = $('audioMasterSelect');
    if (audioSel) {
      audioSel.onchange = (e) => this.h.onSelectAudioMaster(e.target.value);
    }

    const btnCaptureAudio = $('btnCaptureAudio');
    if (btnCaptureAudio) {
      btnCaptureAudio.onclick = () => this.h.onToggleAudioCapture();
    }

    const audioIntervalSel = $('audioIntervalSelect');
    if (audioIntervalSel) {
      audioIntervalSel.onchange = (e) => this.h.onChangeAudioInterval(e.target.value);
    }

    const btnEco = $('btnEcoMode');
    if (btnEco) btnEco.onclick = () => this.h.onToggleEco();

    const btnMute = $('btnMuteAlerts');
    if (btnMute) btnMute.onclick = () => this.h.onMuteAlerts();

    const btnCsv = $('btnExportCsv');
    if (btnCsv) btnCsv.onclick = () => this.h.onExport('csv');

    const btnJson = $('btnExportJson');
    if (btnJson) btnJson.onclick = () => this.h.onExport('json');

    const btnRoom = $('btnCreateRoom');
    if (btnRoom) btnRoom.onclick = () => this.h.onCreateRoom();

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
        this.flashAlert('info', 'Preferencias de notificaciones guardadas');
      };
    }
  }

  setMode(mode) {
    store.mode = mode;
    document.body.classList.toggle('irl-mode', mode === 'irl');
    if ($('btnModeStudio')) $('btnModeStudio').classList.toggle('active', mode === 'studio');
    if ($('btnModeIrl')) $('btnModeIrl').classList.toggle('active', mode === 'irl');
  }

  setAudioCaptureActive(active) {
    const btn = $('btnCaptureAudio');
    if (!btn) return;
    btn.classList.toggle('active', active);
    btn.textContent = active ? '⏹️ Detener audio' : '🎙️ Analizar audio';
  }

  /**
   * Actualiza cada luz del semáforo ('audio' | 'video' | 'signal')
   * color: 'green' | 'mamey' | 'red' | 'neutral'
   */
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
    if (pillEl) pillEl.className = `tl-pill ${color}`;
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

  /**
   * Flash visual periférico en pantalla ('red' | 'mamey')
   * Funciona incluso cuando el sonido/voz está desactivado para guiar al streamer sin interrumpirlo.
   */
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
    const listEl = $('platformList');
    const audioSel = $('audioMasterSelect');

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

    if (audioSel) {
      const prevVal = audioSel.value;
      const optNodes = [h('option', { value: 'auto' }, 'Fuente automática')];
      for (const s of sources) {
        const vm = sourceViewModel(s);
        optNodes.push(h('option', { value: vm.id }, `${vm.platform.toUpperCase()}: ${vm.displayName}`));
      }
      audioSel.replaceChildren(...optNodes);
      if ([...audioSel.options].some((o) => o.value === prevVal)) {
        audioSel.value = prevVal;
      }
    }

    if (listEl) {
      if (sources.length === 0) {
        listEl.replaceChildren(
          h('p', { className: 'empty-msg' }, 'Pega arriba un enlace de Twitch, Kick o YouTube para comenzar.')
        );
      } else {
        const cards = sources.map((s) => {
          const vm = sourceViewModel(s);
          const badgeCls = vm.status === STATUS.OK ? 'badge-ok' : vm.status === STATUS.ERROR ? 'badge-crit' : 'badge-warn';

          const statBoxes = [];
          if (vm.capabilities.viewers) {
            statBoxes.push(h('div', null, h('span', null, 'Viewers'), h('strong', null, vm.viewers.toLocaleString('es-ES'))));
          }
          if (vm.capabilities.uptime) {
            statBoxes.push(h('div', null, h('span', null, 'Tiempo'), h('strong', null, formatDuration(vm.startedAt))));
          }
          if (vm.capabilities.fps) {
            statBoxes.push(h('div', null, h('span', null, 'FPS'), h('strong', null, `${vm.fps} fps`)));
          } else {
            statBoxes.push(
              h('div', null, h('span', null, 'Señal'), h('strong', null, vm.capabilities.hls ? 'HLS Directo' : 'Embed Oficial'))
            );
          }

          return h(
            'div',
            { className: 'platform-card' },
            h(
              'div',
              { className: 'platform-top' },
              h('span', { className: `plat-tag ${vm.platform}` }, vm.platform.toUpperCase()),
              h('strong', null, vm.displayName),
              h('span', { className: `badge ${badgeCls}` }, vm.status)
            ),
            vm.title ? h('div', { className: 'platform-title' }, vm.title) : null,
            h('div', { className: 'platform-stats' }, ...statBoxes),
            vm.errorCause ? h('div', { className: 'platform-error' }, vm.errorCause) : null
          );
        });
        listEl.replaceChildren(...cards);
      }
    }

    this.renderDiagnostics();
  }

  renderDiagnostics() {
    const box = $('diagnosticsList');
    if (!box) return;
    const entries = [...store.diagnostics.values()];
    if (entries.length === 0) {
      box.replaceChildren(h('p', { className: 'empty-msg' }, 'Sin conexiones activas.'));
      return;
    }

    const rows = entries.map((d) => {
      const cls = d.status === STATUS.OK ? 'badge-ok' : d.status === STATUS.ERROR ? 'badge-crit' : 'badge-warn';
      const msg = d.errorCause || d.lastResponse || '';
      const actions = [h('span', { className: `badge ${cls}` }, d.status)];

      if (typeof d.retryFn === 'function') {
        const retryBtn = h('button', { className: 'btn-ghost btn-xs', type: 'button' }, 'Reintentar');
        retryBtn.onclick = () => d.retryFn();
        actions.push(retryBtn);
      }

      return h(
        'div',
        { className: 'diag-row' },
        h(
          'div',
          null,
          h('strong', null, d.name),
          h('div', { className: 'muted' }, `${msg} (${d.updatedAt || ''})`)
        ),
        h('div', { className: 'diag-actions' }, ...actions)
      );
    });
    box.replaceChildren(...rows);
  }

  renderAudioMetrics(m) {
    const badge = $('audioStateBadge');
    const meterFill = $('audioMeterFill');
    if (!m || m.status === STATUS.SIN_DATOS) {
      if (badge) {
        badge.textContent = sanitizeText(m?.note || 'LISTO · 30s OK / 5s FALLO', 40);
        badge.className = 'badge badge-neutral';
      }
      if ($('audioRms')) $('audioRms').textContent = '— dBFS';
      if ($('audioPeak')) $('audioPeak').textContent = '— dBFS';
      if ($('audioFloor')) $('audioFloor').textContent = '— dBFS';
      if (meterFill) meterFill.style.setProperty('width', '0%');
      if ($('pillMute')) $('pillMute').textContent = '—';
      if ($('pillVoice')) $('pillVoice').textContent = '—';
      if ($('pillClip')) $('pillClip').textContent = '—';
      if ($('pillNoise')) $('pillNoise').textContent = '—';
      return;
    }

    const ok = m.status === STATUS.OK;
    const crit = m.status === STATUS.ERROR;
    if (badge) {
      badge.textContent = m.sourceNote ? `${ok ? 'OK' : m.status} · ${m.sourceNote}` : ok ? 'OK' : m.status;
      badge.className = `badge ${ok ? 'badge-ok' : crit ? 'badge-crit' : 'badge-warn'}`;
    }

    if ($('audioRms')) $('audioRms').textContent = typeof m.rmsDb === 'number' ? `${m.rmsDb.toFixed(1)} dBFS` : '— dBFS';
    if ($('audioPeak')) $('audioPeak').textContent = typeof m.peakDb === 'number' ? `${m.peakDb.toFixed(1)} dBFS` : '— dBFS';
    if ($('audioFloor')) $('audioFloor').textContent = typeof m.noiseFloorDb === 'number' ? `${m.noiseFloorDb.toFixed(1)} dBFS` : '— dBFS';

    const pct = typeof m.rmsDb === 'number' ? Math.max(0, Math.min(100, ((m.rmsDb + 60) / 60) * 100)) : 0;
    if (meterFill) meterFill.style.setProperty('width', `${pct.toFixed(1)}%`);

    if ($('pillMute')) $('pillMute').textContent = m.muted ? 'Silencio' : 'Con audio';
    if ($('pillVoice')) $('pillVoice').textContent = m.voiceLabel || (m.lowVoice ? 'Bajo' : 'Óptimo');
    if ($('pillClip')) $('pillClip').textContent = m.clipping ? 'Saturado' : 'Limpio';
    if ($('pillNoise')) $('pillNoise').textContent = m.noisy ? 'Interferencia' : 'Sin ruido';
  }

  renderVideoSummary(metrics, hypeScore) {
    if ($('videoImageState')) {
      $('videoImageState').textContent = metrics?.freeze
        ? 'Congelada'
        : metrics?.blackScreen
          ? 'Pantalla negra'
          : sanitizeText(metrics?.signalLabel || 'Señal OK', 34);
    }

    const hasFps = typeof metrics?.fps === 'number';
    const hasBitrate = typeof metrics?.bitrateKbps === 'number';

    if ($('metricBoxFps')) $('metricBoxFps').classList.toggle('hidden', !hasFps);
    if ($('metricBoxBitrate')) $('metricBoxBitrate').classList.toggle('hidden', !hasBitrate);

    if ($('videoFpsState') && hasFps) {
      $('videoFpsState').textContent = `${metrics.fps} fps (${metrics.droppedFrames || 0} drop)`;
    }
    if ($('videoBitrateState') && hasBitrate) {
      $('videoBitrateState').textContent = `${metrics.bitrateKbps} kbps · ${metrics.latencySec ?? '—'}s`;
    }
    if ($('videoHypeState')) {
      $('videoHypeState').textContent = typeof hypeScore === 'number' ? `${hypeScore}/100` : '—';
    }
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

  renderMarkers() {
    const countEl = $('markersCount');
    const listEl = $('markersList');
    if (countEl) countEl.textContent = String(store.markers.length);
    if (!listEl) return;

    const nodes = store.markers.slice(-8).reverse().map((m) =>
      h(
        'div',
        { className: 'marker-row' },
        h(
          'span',
          null,
          '🚩 ',
          h('strong', null, sanitizeText(m.streamTime, 20)),
          ` — ${sanitizeText(m.label, 140)}`
        )
      )
    );
    listEl.replaceChildren(...nodes);
  }

  updateQuotaUi() {}
}

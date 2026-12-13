import { STATUS, store } from './state.js';

function escapeHtml(str) {
  return String(str ?? '')import { STATUS, store, sourceViewModel } from './state.js';
import { h, sanitizeHexColor, sanitizeText } from './security.js';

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
    this.bindEvents();
    setInterval(() => this.flushChatQueue(), 180);
  }

  bindEvents() {
    const input = document.getElementById('streamInput');
    document.getElementById('btnConnect').onclick = () => {
      const val = input.value.trim();
      if (!val) return;
      this.h.onConnectInput(val);
      input.value = '';
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById('btnConnect').click();
    });

    document.getElementById('btnModeStudio').onclick = () => this.setMode('studio');
    document.getElementById('btnModeIrl').onclick = () => this.setMode('irl');

    document.getElementById('audioMasterSelect').onchange = (e) => this.h.onSelectAudioMaster(e.target.value);
    document.getElementById('btnEcoMode').onclick = () => this.h.onToggleEco();
    document.getElementById('btnMuteAlerts').onclick = () => this.h.onMuteAlerts();
    document.getElementById('btnManualMarker').onclick = () => this.h.onManualMarker();
    document.getElementById('btnExportCsv').onclick = () => this.h.onExport('csv');
    document.getElementById('btnExportJson').onclick = () => this.h.onExport('json');
    document.getElementById('btnCreateRoom').onclick = () => this.h.onCreateRoom();
    document.getElementById('btnDemo').onclick = () => this.h.onToggleDemo();

    document.getElementById('btnClearChat').onclick = () => {
      document.getElementById('chatFeed').replaceChildren();
    };

    document.getElementById('btnRadarPrev').onclick = () => {
      if (!this.radarItems.length) return;
      this.radarIndex = (this.radarIndex - 1 + this.radarItems.length) % this.radarItems.length;
      this.renderRadarCard();
    };
    document.getElementById('btnRadarNext').onclick = () => {
      if (!this.radarItems.length) return;
      this.radarIndex = (this.radarIndex + 1) % this.radarItems.length;
      this.renderRadarCard();
    };

    const modal = document.getElementById('configModal');
    document.getElementById('btnConfig').onclick = () => {
      document.getElementById('cfgSoundEnabled').checked = store.config.soundEnabled !== false;
      document.getElementById('cfgVoiceEnabled').checked = store.config.voiceEnabled !== false;
      document.getElementById('cfgCriticalOnly').checked = Boolean(store.config.criticalOnly);
      modal.classList.remove('hidden');
    };
    document.getElementById('btnCloseConfig').onclick = () => modal.classList.add('hidden');
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });

    document.getElementById('btnModalMute5').onclick = () => {
      this.h.onMuteAlerts();
      modal.classList.add('hidden');
    };

    document.getElementById('btnSaveConfig').onclick = () => {
      this.h.onSaveSettings({
        soundEnabled: document.getElementById('cfgSoundEnabled').checked,
        voiceEnabled: document.getElementById('cfgVoiceEnabled').checked,
        criticalOnly: document.getElementById('cfgCriticalOnly').checked
      });
      modal.classList.add('hidden');
      this.flashAlert('info', 'Preferencias de notificaciones guardadas');
    };
  }

  setMode(mode) {
    store.mode = mode;
    document.body.classList.toggle('irl-mode', mode === 'irl');
    document.getElementById('btnModeStudio').classList.toggle('active', mode === 'studio');
    document.getElementById('btnModeIrl').classList.toggle('active', mode === 'irl');
  }

  flashAlert(sev, msg) {
    if (store.config.criticalOnly && sev === 'warning') return;
    const toast = document.getElementById('alertToast');
    if (!toast) return;
    toast.textContent = sanitizeText(msg, 200);
    toast.className = `alert-toast ${sev === 'critical' ? 'crit' : sev === 'warning' ? 'warn' : 'info'}`;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.classList.add('hidden'), 5000);
  }

  renderAll() {
    const sources = [...store.sources.values()];
    const chipsEl = document.getElementById('activeChips');
    const listEl = document.getElementById('platformList');
    const audioSel = document.getElementById('audioMasterSelect');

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

    document.getElementById('totalViewers').textContent = hasViewers ? totalViewers.toLocaleString('es-ES') : '—';
    const globalBadge = document.getElementById('globalStatusBadge');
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

    // Chips superiores construidos sin innerHTML
    const chipNodes = sources.map((s) => {
      const vm = sourceViewModel(s);
      const removeBtn = h('button', { type: 'button', 'aria-label': `Quitar ${vm.displayName}` }, '✕');
      removeBtn.onclick = () => this.h.onRemoveSource(vm.id);
      return h('span', { className: 'chip' }, `${vm.platform.toUpperCase()}: ${vm.displayName} `, removeBtn);
    });
    chipsEl.replaceChildren(...chipNodes);

    // Selector de audio
    const prevVal = audioSel.value;
    const optNodes = [h('option', { value: 'auto' }, 'Automática (primer stream activo)')];
    for (const s of sources) {
      const vm = sourceViewModel(s);
      optNodes.push(h('option', { value: vm.id }, `${vm.platform.toUpperCase()}: ${vm.displayName}`));
    }
    audioSel.replaceChildren(...optNodes);
    if ([...audioSel.options].some((o) => o.value === prevVal)) {
      audioSel.value = prevVal;
    }

    // Tarjetas por plataforma sin innerHTML
    if (sources.length === 0) {
      listEl.replaceChildren(
        h('p', { className: 'empty-msg' }, 'Pega arriba un enlace de Twitch, Kick o YouTube para comenzar.')
      );
    } else {
      const cards = sources.map((s) => {
        const vm = sourceViewModel(s);
        const badgeCls = vm.status === STATUS.OK ? 'badge-ok' : vm.status === STATUS.ERROR ? 'badge-crit' : 'badge-warn';
        const fpsText = vm.fps ? `${vm.fps} fps` : '—';
        const viewersText = typeof vm.viewers === 'number' ? vm.viewers.toLocaleString('es-ES') : '—';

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
          h('div', { className: 'platform-title' }, vm.title || 'Conectando con el directo...'),
          h(
            'div',
            { className: 'platform-stats' },
            h('div', null, h('span', null, 'Viewers'), h('strong', null, viewersText)),
            h('div', null, h('span', null, 'Tiempo'), h('strong', null, formatDuration(vm.startedAt))),
            h('div', null, h('span', null, 'Red / FPS'), h('strong', null, fpsText))
          ),
          vm.errorCause ? h('div', { className: 'platform-error' }, vm.errorCause) : null
        );
      });
      listEl.replaceChildren(...cards);
    }

    this.renderDiagnostics();
  }

  renderDiagnostics() {
    const box = document.getElementById('diagnosticsList');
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
    const badge = document.getElementById('audioStateBadge');
    const meterFill = document.getElementById('audioMeterFill');
    if (!m || m.status === STATUS.SIN_DATOS) {
      badge.textContent = sanitizeText(m?.note || 'SIN DATOS — —', 40);
      badge.className = 'badge badge-neutral';
      document.getElementById('audioRms').textContent = '— dBFS';
      document.getElementById('audioPeak').textContent = '— dBFS';
      document.getElementById('audioFloor').textContent = '— dBFS';
      meterFill.style.setProperty('width', '0%');
      document.getElementById('pillMute').textContent = '—';
      document.getElementById('pillVoice').textContent = '—';
      document.getElementById('pillClip').textContent = '—';
      document.getElementById('pillNoise').textContent = '—';
      return;
    }

    const ok = m.status === STATUS.OK;
    badge.textContent = ok ? 'OK' : m.status;
    badge.className = `badge ${ok ? 'badge-ok' : 'badge-warn'}`;

    document.getElementById('audioRms').textContent = typeof m.rmsDb === 'number' ? `${m.rmsDb.toFixed(1)} dBFS` : '— dBFS';
    document.getElementById('audioPeak').textContent = typeof m.peakDb === 'number' ? `${m.peakDb.toFixed(1)} dBFS` : '— dBFS';
    document.getElementById('audioFloor').textContent = typeof m.noiseFloorDb === 'number' ? `${m.noiseFloorDb.toFixed(1)} dBFS` : '— dBFS';

    const pct = typeof m.rmsDb === 'number' ? Math.max(0, Math.min(100, ((m.rmsDb + 60) / 60) * 100)) : 0;
    meterFill.style.setProperty('width', `${pct.toFixed(1)}%`);

    document.getElementById('pillMute').textContent = m.muted ? 'Silencio' : 'Con audio';
    document.getElementById('pillVoice').textContent = m.voiceLabel || (m.lowVoice ? 'Bajo' : 'Óptimo');
    document.getElementById('pillClip').textContent = m.clipping ? 'Saturado' : 'Limpio';
    document.getElementById('pillNoise').textContent = m.noisy ? 'Ruido alto' : 'Sin ruido';
  }

  renderVideoSummary(metrics, hypeScore) {
    document.getElementById('videoImageState').textContent = metrics?.freeze
      ? 'Congelada'
      : metrics?.blackScreen
        ? 'Pantalla negra'
        : 'Fluida OK';
    document.getElementById('videoFpsState').textContent = metrics?.fps
      ? `${metrics.fps} fps (${metrics.droppedFrames || 0} drop)`
      : '—';
    document.getElementById('videoBitrateState').textContent = metrics?.bitrateKbps
      ? `${metrics.bitrateKbps} kbps · ${metrics.latencySec ?? '—'}s`
      : '—';
    document.getElementById('videoHypeState').textContent = typeof hypeScore === 'number' ? `${hypeScore}/100` : '—';
  }

  enqueueChatMessage(msg) {
    this.chatQueue.push(msg);
  }

  flushChatQueue() {
    if (!this.chatQueue.length) return;
    const feed = document.getElementById('chatFeed');
    if (feed.querySelector('.empty-msg')) feed.replaceChildren();

    const frag = document.createDocumentFragment();
    for (const msg of this.chatQueue.splice(0, 30)) {
      const tag = msg.platform === 'twitch' ? 'TW' : msg.platform === 'kick' ? 'KC' : 'YT';
      const userStrong = h('strong', null, `${sanitizeText(msg.username, 40)}:`);
      userStrong.style.setProperty('color', sanitizeHexColor(msg.color, '#93c5fd'));

      const row = h(
        'div',
        { className: 'chat-line' },
        h('span', { className: `plat-mini ${tag.toLowerCase()}` }, tag),
        userStrong,
        ' ',
        h('span', null, sanitizeText(msg.text, 500))
      );
      frag.appendChild(row);
    }
    feed.appendChild(frag);
    while (feed.children.length > 140) {
      feed.removeChild(feed.firstChild);
    }
    feed.scrollTop = feed.scrollHeight;
  }

  updateRadar(items, stats) {
    document.getElementById('chatRate').textContent = `${stats.msgsPerMin ?? 0} msg/min`;
    document.getElementById('chatUnique').textContent = `${stats.activeUsers ?? 0} únicos`;
    this.radarItems = Array.isArray(items) ? items : [];
    if (this.radarIndex >= this.radarItems.length) this.radarIndex = 0;
    this.renderRadarCard();
  }

  renderRadarCard() {
    const counter = document.getElementById('radarCounter');
    const content = document.getElementById('radarContent');
    if (!this.radarItems.length) {
      counter.textContent = '0/0';
      content.replaceChildren(
        document.createTextNode('Esperando mensajes repetidos (votos "1", canciones, preguntas)...')
      );
      return;
    }

    const item = this.radarItems[this.radarIndex];
    const count = item.usersCount ?? item.count ?? 0;
    const text = sanitizeText(item.text ?? item.label ?? '', 120);
    const trend = item.trend || '•';

    counter.textContent = `${this.radarIndex + 1}/${this.radarItems.length}`;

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
    const countEl = document.getElementById('markersCount');
    const listEl = document.getElementById('markersList');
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

  updateQuotaUi() {
    // La cuota se gestiona en el servidor Cloudflare Worker
  }
}

    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(startedAt) {
  if (!startedAt) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export class UIController {
  constructor(handlers) {
    this.h = handlers;
    this.radarItems = [];
    this.radarIndex = 0;
    this.chatQueue = [];
    this.bindEvents();
    setInterval(() => this.flushChatQueue(), 180);
  }

  bindEvents() {
    const input = document.getElementById('streamInput');
    document.getElementById('btnConnect').onclick = () => {
      const val = input.value.trim();
      if (!val) return;
      this.h.onConnectInput(val);
      input.value = '';
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById('btnConnect').click();
    });

    document.getElementById('btnModeStudio').onclick = () => this.setMode('studio');
    document.getElementById('btnModeIrl').onclick = () => this.setMode('irl');

    document.getElementById('audioMasterSelect').onchange = (e) => this.h.onSelectAudioMaster(e.target.value);
    document.getElementById('btnEcoMode').onclick = () => this.h.onToggleEco();
    document.getElementById('btnMuteAlerts').onclick = () => this.h.onMuteAlerts();
    document.getElementById('btnManualMarker').onclick = () => this.h.onManualMarker();
    document.getElementById('btnExportCsv').onclick = () => this.h.onExport('csv');
    document.getElementById('btnExportJson').onclick = () => this.h.onExport('json');
    document.getElementById('btnCreateRoom').onclick = () => this.h.onCreateRoom();
    document.getElementById('btnDemo').onclick = () => this.h.onToggleDemo();

    document.getElementById('btnClearChat').onclick = () => {
      document.getElementById('chatFeed').innerHTML = '';
    };

    document.getElementById('btnRadarPrev').onclick = () => {
      if (!this.radarItems.length) return;
      this.radarIndex = (this.radarIndex - 1 + this.radarItems.length) % this.radarItems.length;
      this.renderRadarCard();
    };
    document.getElementById('btnRadarNext').onclick = () => {
      if (!this.radarItems.length) return;
      this.radarIndex = (this.radarIndex + 1) % this.radarItems.length;
      this.renderRadarCard();
    };

    // Modal limpio de notificaciones
    const modal = document.getElementById('configModal');
    document.getElementById('btnConfig').onclick = () => {
      document.getElementById('cfgSoundEnabled').checked = store.config.soundEnabled !== false;
      document.getElementById('cfgVoiceEnabled').checked = store.config.voiceEnabled !== false;
      document.getElementById('cfgCriticalOnly').checked = Boolean(store.config.criticalOnly);
      modal.classList.remove('hidden');
    };
    document.getElementById('btnCloseConfig').onclick = () => modal.classList.add('hidden');
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });

    document.getElementById('btnModalMute5').onclick = () => {
      this.h.onMuteAlerts();
      modal.classList.add('hidden');
    };

    document.getElementById('btnSaveConfig').onclick = () => {
      this.h.onSaveSettings({
        soundEnabled: document.getElementById('cfgSoundEnabled').checked,
        voiceEnabled: document.getElementById('cfgVoiceEnabled').checked,
        criticalOnly: document.getElementById('cfgCriticalOnly').checked
      });
      modal.classList.add('hidden');
      this.flashAlert('info', 'Preferencias de notificaciones guardadas');
    };
  }

  setMode(mode) {
    store.mode = mode;
    document.body.classList.toggle('irl-mode', mode === 'irl');
    document.getElementById('btnModeStudio').classList.toggle('active', mode === 'studio');
    document.getElementById('btnModeIrl').classList.toggle('active', mode === 'irl');
  }

  flashAlert(sev, msg) {
    if (store.config.criticalOnly && sev === 'warning') return;
    const toast = document.getElementById('alertToast');
    if (!toast) return;
    toast.textContent = msg;
    toast.className = `alert-toast ${sev === 'critical' ? 'crit' : sev === 'warning' ? 'warn' : 'info'}`;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.classList.add('hidden'), 5000);
  }

  renderAll() {
    const sources = [...store.sources.values()];
    const chipsEl = document.getElementById('activeChips');
    const listEl = document.getElementById('platformList');
    const audioSel = document.getElementById('audioMasterSelect');

    // Estado global y viewers totales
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

    document.getElementById('totalViewers').textContent = hasViewers ? totalViewers.toLocaleString('es-ES') : '—';
    const globalBadge = document.getElementById('globalStatusBadge');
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

    // Chips superiores
    chipsEl.innerHTML = sources.map((s) => `
      <span class="chip">
        ${escapeHtml(s.platform.toUpperCase())}: ${escapeHtml(s.displayName || s.slug)}
        <button type="button" data-remove="${escapeHtml(s.id)}">✕</button>
      </span>
    `).join('');
    chipsEl.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.onclick = () => this.h.onRemoveSource(btn.dataset.remove);
    });

    // Selector de audio
    const prevVal = audioSel.value;
    audioSel.innerHTML = '<option value="auto">Automática (primer stream activo)</option>';
    for (const s of sources) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `${s.platform.toUpperCase()}: ${s.displayName || s.slug}`;
      audioSel.appendChild(opt);
    }
    if ([...audioSel.options].some((o) => o.value === prevVal)) {
      audioSel.value = prevVal;
    }

    // Tarjetas por plataforma
    if (sources.length === 0) {
      listEl.innerHTML = '<p class="empty-msg">Pega arriba un enlace de Twitch, Kick o YouTube para comenzar.</p>';
    } else {
      listEl.innerHTML = sources.map((s) => {
        const badgeCls = s.status === STATUS.OK ? 'badge-ok' : s.status === STATUS.ERROR ? 'badge-crit' : 'badge-warn';
        const fpsText = s.videoMetrics?.fps ? `${s.videoMetrics.fps} fps` : '—';
        const viewersText = typeof s.viewers === 'number' ? s.viewers.toLocaleString('es-ES') : '—';
        return `
          <div class="platform-card">
            <div class="platform-top">
              <span class="plat-tag ${escapeHtml(s.platform)}">${escapeHtml(s.platform.toUpperCase())}</span>
              <strong>${escapeHtml(s.displayName || s.slug)}</strong>
              <span class="badge ${badgeCls}">${escapeHtml(s.status)}</span>
            </div>
            <div class="platform-title">${escapeHtml(s.title || 'Conectando con el directo...')}</div>
            <div class="platform-stats">
              <div><span>Viewers</span><strong>${viewersText}</strong></div>
              <div><span>Tiempo</span><strong>${formatDuration(s.startedAt)}</strong></div>
              <div><span>Red / FPS</span><strong>${fpsText}</strong></div>
            </div>
            ${s.errorCause ? `<div class="platform-error">${escapeHtml(s.errorCause)}</div>` : ''}
          </div>
        `;
      }).join('');
    }

    this.renderDiagnostics();
  }

  renderDiagnostics() {
    const box = document.getElementById('diagnosticsList');
    if (!box) return;
    const entries = [...store.diagnostics.values()];
    if (entries.length === 0) {
      box.innerHTML = '<p class="empty-msg">Sin conexiones activas.</p>';
      return;
    }
    box.innerHTML = entries.map((d, idx) => {
      const cls = d.status === STATUS.OK ? 'badge-ok' : d.status === STATUS.ERROR ? 'badge-crit' : 'badge-warn';
      const msg = d.errorCause || d.lastResponse || '';
      return `
        <div class="diag-row">
          <div>
            <strong>${escapeHtml(d.name)}</strong>
            <div class="muted">${escapeHtml(msg)} (${escapeHtml(d.updatedAt || '')})</div>
          </div>
          <div class="diag-actions">
            <span class="badge ${cls}">${escapeHtml(d.status)}</span>
            ${d.retryFn ? `<button class="btn-ghost btn-xs" type="button" data-diag-retry="${idx}">Reintentar</button>` : ''}
          </div>
        </div>
      `;
    }).join('');
    box.querySelectorAll('[data-diag-retry]').forEach((btn) => {
      const item = entries[Number(btn.dataset.diagRetry)];
      if (item?.retryFn) btn.onclick = () => item.retryFn();
    });
  }

  renderAudioMetrics(m) {
    const badge = document.getElementById('audioStateBadge');
    if (!m || m.status === STATUS.SIN_DATOS) {
      badge.textContent = m?.note || 'SIN DATOS — —';
      badge.className = 'badge badge-neutral';
      document.getElementById('audioRms').textContent = '— dBFS';
      document.getElementById('audioPeak').textContent = '— dBFS';
      document.getElementById('audioFloor').textContent = '— dBFS';
      document.getElementById('audioMeterFill').style.width = '0%';
      document.getElementById('pillMute').textContent = '—';
      document.getElementById('pillVoice').textContent = '—';
      document.getElementById('pillClip').textContent = '—';
      document.getElementById('pillNoise').textContent = '—';
      return;
    }

    const ok = m.status === STATUS.OK;
    badge.textContent = ok ? 'OK' : m.status;
    badge.className = `badge ${ok ? 'badge-ok' : 'badge-warn'}`;

    document.getElementById('audioRms').textContent = typeof m.rmsDb === 'number' ? `${m.rmsDb.toFixed(1)} dBFS` : '— dBFS';
    document.getElementById('audioPeak').textContent = typeof m.peakDb === 'number' ? `${m.peakDb.toFixed(1)} dBFS` : '— dBFS';
    document.getElementById('audioFloor').textContent = typeof m.noiseFloorDb === 'number' ? `${m.noiseFloorDb.toFixed(1)} dBFS` : '— dBFS';

    const pct = typeof m.rmsDb === 'number' ? Math.max(0, Math.min(100, ((m.rmsDb + 60) / 60) * 100)) : 0;
    document.getElementById('audioMeterFill').style.width = `${pct}%`;

    document.getElementById('pillMute').textContent = m.muted ? 'Silencio' : 'Con audio';
    document.getElementById('pillVoice').textContent = m.voiceLabel || 'Óptimo';
    document.getElementById('pillClip').textContent = m.clipping ? 'Saturado' : 'Limpio';
    document.getElementById('pillNoise').textContent = m.noisy ? 'Ruido alto' : 'Sin ruido';
  }

  renderVideoSummary(metrics, hypeScore) {
    document.getElementById('videoImageState').textContent = metrics?.freeze
      ? 'Congelada'
      : metrics?.blackScreen
        ? 'Pantalla negra'
        : 'Fluida OK';
    document.getElementById('videoFpsState').textContent = metrics?.fps
      ? `${metrics.fps} fps (${metrics.droppedFrames || 0} drop)`
      : '—';
    document.getElementById('videoBitrateState').textContent = metrics?.bitrateKbps
      ? `${metrics.bitrateKbps} kbps · ${metrics.latencySec ?? '—'}s`
      : '—';
    document.getElementById('videoHypeState').textContent = typeof hypeScore === 'number' ? `${hypeScore}/100` : '—';
  }

  enqueueChatMessage(msg) {
    this.chatQueue.push(msg);
  }

  flushChatQueue() {
    if (!this.chatQueue.length) return;
    const feed = document.getElementById('chatFeed');
    if (feed.querySelector('.empty-msg')) feed.innerHTML = '';

    const frag = document.createDocumentFragment();
    for (const msg of this.chatQueue.splice(0, 30)) {
      const row = document.createElement('div');
      row.className = 'chat-line';
      const tag = msg.platform === 'twitch' ? 'TW' : msg.platform === 'kick' ? 'KC' : 'YT';
      row.innerHTML = `<span class="plat-mini ${tag.toLowerCase()}">${tag}</span><strong style="color:${escapeHtml(msg.color || '#93c5fd')}">${escapeHtml(msg.username)}:</strong> <span>${escapeHtml(msg.text)}</span>`;
      frag.appendChild(row);
    }
    feed.appendChild(frag);
    while (feed.children.length > 140) {
      feed.removeChild(feed.firstChild);
    }
    feed.scrollTop = feed.scrollHeight;
  }

  updateRadar(items, stats) {
    document.getElementById('chatRate').textContent = `${stats.msgsPerMin ?? 0} msg/min`;
    document.getElementById('chatUnique').textContent = `${stats.activeUsers ?? 0} únicos`;
    this.radarItems = Array.isArray(items) ? items : [];
    if (this.radarIndex >= this.radarItems.length) this.radarIndex = 0;
    this.renderRadarCard();
  }

  renderRadarCard() {
    const counter = document.getElementById('radarCounter');
    const content = document.getElementById('radarContent');
    if (!this.radarItems.length) {
      counter.textContent = '0/0';
      content.innerHTML = 'Esperando mensajes repetidos (votos "1", canciones, preguntas)...';
      return;
    }
    const item = this.radarItems[this.radarIndex];
    counter.textContent = `${this.radarIndex + 1}/${this.radarItems.length}`;
    content.innerHTML = `
      <div class="radar-item-row">
        <div>
          <span class="badge badge-ok">${escapeHtml(item.category || 'TEMA')}</span>
          <strong>${item.count}x ${escapeHtml(item.label)}</strong>
        </div>
        <div>
          <button class="btn-ghost btn-xs" type="button" id="btnPinRadar">Fijar</button>
          <button class="btn-ghost btn-xs" type="button" id="btnHideRadar">Ocultar</button>
        </div>
      </div>
    `;
    document.getElementById('btnPinRadar').onclick = () => this.h.onRadarPin(item.key);
    document.getElementById('btnHideRadar').onclick = () => this.h.onRadarHide(item.key);
  }

  renderMarkers() {
    const countEl = document.getElementById('markersCount');
    const listEl = document.getElementById('markersList');
    if (countEl) countEl.textContent = String(store.markers.length);
    if (!listEl) return;
    listEl.innerHTML = store.markers.slice(-8).reverse().map((m) => `
      <div class="marker-row">
        <span>🚩 <strong>${escapeHtml(m.streamTime)}</strong> — ${escapeHtml(m.label)}</span>
      </div>
    `).join('');
  }

  updateQuotaUi() {
    // La cuota se gestiona en el servidor Cloudflare Worker
  }
}

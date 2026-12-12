import { STATUS, store, computeGlobalStatus, getYtQuota } from './state.js';

const STATUS_META = {
  [STATUS.SIN_DATOS]: { cls: 'badge-neutral', text: 'SIN DATOS — —' },
  [STATUS.CONECTANDO]: { cls: 'badge-connecting', text: 'CONECTANDO...' },
  [STATUS.ERROR]: { cls: 'badge-error', text: 'ERROR' },
  [STATUS.OK]: { cls: 'badge-ok', text: 'OK' }
};

export class UIController {
  constructor(handlers) {
    this.h = handlers;
    this.autoScroll = true;
    this.pendingMessages = [];
    this.radarItems = [];
    this.radarIdx = 0;
    this.radarTick = 0;

    this.bindEvents();
    this.startRenderLoops();
  }

  bindEvents() {
    document.getElementById('btnModeStudio').onclick = () => this.setMode('studio');
    document.getElementById('btnModeIrl').onclick = () => this.setMode('irl');

    document.getElementById('connectForm').onsubmit = (e) => {
      e.preventDefault();
      const input = document.getElementById('streamInput');
      this.h.onConnectInput(input.value);
      input.value = '';
    };

    document.getElementById('btnDemoMode').onclick = () => this.h.onToggleDemo();
    document.getElementById('btnMuteAlerts').onclick = () => this.h.onMuteAlerts();
    document.getElementById('btnEcoMode').onclick = () => this.h.onToggleEco();
    document.getElementById('btnMarkMoment').onclick = () => this.h.onManualMarker();
    document.getElementById('btnExportCsv').onclick = () => this.h.onExport('csv');
    document.getElementById('btnExportJson').onclick = () => this.h.onExport('json');
    document.getElementById('btnTwitchClip').onclick = () => this.h.onCreateTwitchClip();
    document.getElementById('btnCreateRoom').onclick = () => this.h.onCreateRoom();
    document.getElementById('btnManualCapture').onclick = () => this.h.onManualAudioCapture();

    document.getElementById('audioMasterSelect').onchange = (e) => {
      this.h.onSelectAudioMaster(e.target.value);
    };

    document.getElementById('btnRadarPrev').onclick = () => this.stepRadar(-1);
    document.getElementById('btnRadarNext').onclick = () => this.stepRadar(1);

    document.getElementById('btnClearChat').onclick = () => {
      store.messages = [];
      document.getElementById('chatFeed').innerHTML = '';
    };

    const feed = document.getElementById('chatFeed');
    feed.addEventListener('scroll', () => {
      const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 45;
      this.autoScroll = nearBottom;
      document.getElementById('btnResumeScroll').classList.toggle('hidden', nearBottom);
    });

    document.getElementById('btnResumeScroll').onclick = () => {
      this.autoScroll = true;
      feed.scrollTop = feed.scrollHeight;
      document.getElementById('btnResumeScroll').classList.add('hidden');
    };

    // Modal de Configuración
    const modal = document.getElementById('settingsModal');
    document.getElementById('btnOpenSettings').onclick = () => {
      this.populateSettingsModal();
      modal.showModal();
    };
    document.getElementById('btnSaveSettings').onclick = () => {
      this.h.onSaveSettings({
        workerUrl: document.getElementById('cfgWorkerUrl').value.trim(),
        ytApiKey: document.getElementById('cfgYtApiKey').value.trim(),
        voiceAlerts: document.getElementById('cfgVoiceAlerts').checked,
        ntfyTopic: document.getElementById('cfgNtfyTopic').value.trim(),
        tgToken: document.getElementById('cfgTgToken').value.trim(),
        tgChatId: document.getElementById('cfgTgChatId').value.trim(),
        twitchToken: document.getElementById('cfgTwitchToken').value.trim()
      });
      modal.close();
    };
    document.getElementById('btnSaveKickId').onclick = () => {
      const slug = document.getElementById('cfgKickSlug').value.trim().toLowerCase();
      const id = document.getElementById('cfgKickChatId').value.trim();
      if (slug && id) this.h.onSaveManualKickId(slug, id);
    };
  }

  setMode(mode) {
    store.mode = mode;
    document.body.classList.toggle('mode-irl', mode === 'irl');
    document.body.classList.toggle('mode-studio', mode === 'studio');
    document.getElementById('btnModeStudio').classList.toggle('active', mode === 'studio');
    document.getElementById('btnModeIrl').classList.toggle('active', mode === 'irl');
  }

  populateSettingsModal() {
    document.getElementById('cfgWorkerUrl').value = store.config.workerUrl || '';
    document.getElementById('cfgYtApiKey').value = store.config.ytApiKey || '';
    document.getElementById('cfgVoiceAlerts').checked = store.config.voiceAlerts !== false;
    document.getElementById('cfgNtfyTopic').value = store.config.ntfyTopic || '';
    document.getElementById('cfgTgToken').value = store.config.tgToken || '';
    document.getElementById('cfgTgChatId').value = store.config.tgChatId || '';
    document.getElementById('cfgTwitchToken').value = store.config.twitchToken || '';
    this.updateQuotaUi(getYtQuota());
  }

  updateQuotaUi(quota) {
    const pct = Math.min(100, Math.round((quota.used / 10000) * 100));
    const el = document.getElementById('ytQuotaDisplay');
    el.textContent = `Cuota estimada hoy: ${quota.used.toLocaleString()} / 10,000 unidades (${pct}%)${pct >= 80 ? ' ⚠️ ALERTA 80%' : ''}`;
    el.style.color = pct >= 80 ? '#fca5a5' : '';
  }

  flashAlert(severity, text) {
    const overlay = document.getElementById('flashOverlay');
    const live = document.getElementById('ariaLive');
    live.textContent = text;
    overlay.className = `flash-overlay ${severity === 'critical' ? 'active-red' : 'active-amber'}`;
    setTimeout(() => { overlay.className = 'flash-overlay'; }, 450);
  }

  renderAll() {
    // 1. Badge global honesto
    const globalSt = computeGlobalStatus();
    const meta = STATUS_META[globalSt];
    const gBadge = document.getElementById('globalStatusBadge');
    gBadge.className = `badge ${meta.cls}`;
    gBadge.textContent = meta.text;

    // 2. Viewers totales (solo si hay al menos un valor numérico real)
    let sumViewers = 0;
    let hasViewers = false;
    for (const s of store.sources.values()) {
      if (typeof s.viewers === 'number') {
        sumViewers += s.viewers;
        hasViewers = true;
      }
    }
    document.getElementById('totalViewers').textContent = hasViewers ? sumViewers.toLocaleString('es-ES') : '—';

    // 3. Chips activos y selector de audio maestro
    const chipsRow = document.getElementById('activeChips');
    const audioSel = document.getElementById('audioMasterSelect');
    const prevSel = audioSel.value;
    chipsRow.innerHTML = '';
    audioSel.innerHTML = '<option value="auto">Automática (primer stream HLS activo)</option>';

    let hasTwitch = false;
    for (const src of store.sources.values()) {
      if (src.platform === 'twitch') hasTwitch = true;
      const chip = document.createElement('span');
      chip.className = 'source-chip';
      chip.innerHTML = `<span>${src.platform.toUpperCase()}: ${this.escape(src.displayName || src.slug)}</span>`;
      const btnDel = document.createElement('button');
      btnDel.textContent = '✕';
      btnDel.title = 'Desconectar';
      btnDel.onclick = () => this.h.onRemoveSource(src.id);
      chip.appendChild(btnDel);
      chipsRow.appendChild(chip);

      if (src.platform !== 'youtube') {
        const opt = document.createElement('option');
        opt.value = src.id;
        opt.textContent = `${src.platform.toUpperCase()} — ${src.displayName || src.slug}`;
        audioSel.appendChild(opt);
      }
    }
    if (prevSel) audioSel.value = prevSel;
    document.getElementById('btnTwitchClip').classList.toggle('hidden', !(hasTwitch && store.config.twitchToken));

    // 4. Tarjetas por plataforma
    const grid = document.getElementById('sourcesGrid');
    if (store.sources.size === 0) {
      grid.innerHTML = '<div class="empty-state">Pega un enlace arriba o activa el Modo Demo para empezar.</div>';
    } else {
      grid.innerHTML = '';
      for (const src of store.sources.values()) {
        const stMeta = STATUS_META[src.status] || STATUS_META[STATUS.SIN_DATOS];
        const light = src.videoMetrics?.light || (src.status === STATUS.OK ? 'green' : src.status === STATUS.ERROR ? 'red' : 'gray');
        const uptime = src.startedAt ? this.formatDuration(Date.now() - src.startedAt) : '—';

        const card = document.createElement('div');
        card.className = `source-card light-${light}`;
        card.innerHTML = `
          <div class="sc-top">
            <span class="plat-tag plat-${src.platform}">${src.platform}</span>
            <strong>${this.escape(src.displayName || src.slug)}</strong>
            <span class="badge ${stMeta.cls}">${stMeta.text}</span>
          </div>
          <div class="sc-title">${this.escape(src.title || 'Sin título cargado')}</div>
          <div class="sc-stats">
            <div><span>Viewers</span><strong>${typeof src.viewers === 'number' ? src.viewers.toLocaleString() : '—'}</strong></div>
            <div><span>Tiempo</span><strong>${uptime}</strong></div>
            <div><span>Red / FPS</span><strong>${src.videoMetrics?.fps != null ? src.videoMetrics.fps + ' fps' : '—'}</strong></div>
          </div>
        `;

        if (src.status === STATUS.ERROR && src.errorCause) {
          const errRow = document.createElement('div');
          errRow.className = 'sc-error';
          errRow.innerHTML = `<span>${this.escape(src.errorCause)}</span>`;
          const retryBtn = document.createElement('button');
          retryBtn.className = 'btn-secondary btn-xs';
          retryBtn.textContent = 'Reintentar';
          retryBtn.onclick = () => this.h.onRetrySource(src.id);
          errRow.appendChild(retryBtn);
          card.appendChild(errRow);
        }

        if (src.needsManualKickId) {
          const planB = document.createElement('div');
          planB.className = 'sc-error';
          planB.innerHTML = `<input type="number" placeholder="ID chat Kick" style="width:110px;padding:3px 6px;border-radius:4px;background:#090d16;color:#fff;border:1px solid #374151;" />`;
          const btnSave = document.createElement('button');
          btnSave.className = 'btn-primary btn-xs';
          btnSave.textContent = 'Conectar ID';
          btnSave.onclick = () => {
            const val = planB.querySelector('input').value;
            this.h.onSaveManualKickId(src.slug, val);
          };
          planB.appendChild(btnSave);
          card.appendChild(planB);
        }

        if (src.platform === 'youtube' && src.ytNoApiKey) {
          const note = document.createElement('div');
          note.className = 'hint-latency';
          note.textContent = 'Aviso: sin API Key de YouTube, el Radar no incluye este chat.';
          card.appendChild(note);
        }

        grid.appendChild(card);
      }
    }

    // 5. Panel de Diagnóstico
    const diagList = document.getElementById('diagnosticsTable');
    if (store.diagnostics.size === 0) {
      diagList.innerHTML = '<div class="empty-state">Ningún conector inicializado todavía.</div>';
    } else {
      diagList.innerHTML = '';
      for (const d of store.diagnostics.values()) {
        const dm = STATUS_META[d.status] || STATUS_META[STATUS.SIN_DATOS];
        const row = document.createElement('div');
        row.className = 'diag-row';
        row.innerHTML = `
          <div>
            <strong>${this.escape(d.name)}</strong>
            <div class="hint-latency">${this.escape(d.errorCause || d.lastResponse)} (${d.updatedAt})</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="badge ${dm.cls}">${dm.text}</span>
          </div>
        `;
        if (d.retryFn) {
          const btn = document.createElement('button');
          btn.className = 'btn-secondary btn-xs';
          btn.textContent = 'Reintentar';
          btn.onclick = d.retryFn;
          row.lastElementChild.appendChild(btn);
        }
        diagList.appendChild(row);
      }
    }
  }

  renderAudioMetrics(m) {
    const badge = document.getElementById('audioStateBadge');
    const stMeta = STATUS_META[m.status] || STATUS_META[STATUS.SIN_DATOS];
    badge.className = `badge ${stMeta.cls}`;
    badge.textContent = m.note || stMeta.text;

    if (typeof m.rmsDb !== 'number') return;

    document.getElementById('rmsValue').textContent = `${m.rmsDb.toFixed(1)} dBFS`;
    document.getElementById('peakValue').textContent = `${m.peakDb.toFixed(1)} dBFS`;
    document.getElementById('noiseFloorValue').textContent = `${m.noiseFloorDb.toFixed(1)} dBFS`;

    const pct = Math.max(0, Math.min(100, ((m.rmsDb + 60) / 60) * 100));
    const peakPct = Math.max(0, Math.min(100, ((m.peakDb + 60) / 60) * 100));
    document.getElementById('dbBarFill').style.width = `${pct}%`;
    document.getElementById('dbPeakMarker').style.left = `${peakPct}%`;

    this.setCheck('chkMute', m.muted ? 'err' : 'ok', m.muted ? 'MUTEADO' : 'Con audio');
    this.setCheck('chkLevel', m.lowVoice ? 'warn' : 'ok', m.lowVoice ? 'Muy bajo' : 'Óptimo');
    this.setCheck('chkClip', m.clipping ? 'err' : 'ok', m.clipping ? 'SATURA' : 'Limpio');
    this.setCheck('chkNoise', m.noisy ? 'warn' : 'ok', m.noisy ? 'Ruido alto' : 'Sin ruido');
  }

  setCheck(id, state, label) {
    const el = document.getElementById(id);
    el.className = `check-box ${state}`;
    el.querySelector('strong').textContent = label;
  }

  renderVideoSummary(metrics, hypeScore) {
    document.getElementById('hypeScore').textContent = `${hypeScore}/100`;
    if (!metrics) return;
    document.getElementById('vidFreezeState').textContent =
      metrics.blackScreen ? 'PANTALLA NEGRA' : metrics.freeze ? 'CONGELADA' : 'Fluida OK';
    document.getElementById('vidFpsState').textContent =
      metrics.fps != null ? `${metrics.fps} fps (${metrics.droppedFrames} drop)` : '—';
    document.getElementById('vidNetState').textContent =
      metrics.bitrateKbps != null ? `${metrics.bitrateKbps} kbps · ${metrics.latencySec ?? '—'}s` : '—';
    document.getElementById('adOverlay').classList.toggle('hidden', !metrics.adBreak);
  }

  renderMarkers() {
    document.getElementById('markersCount').textContent = String(store.markers.length);
    const list = document.getElementById('markersList');
    list.innerHTML = '';
    for (const mk of store.markers.slice(-6)) {
      const span = document.createElement('span');
      span.className = 'marker-tag';
      span.textContent = `${mk.streamTime} · ${mk.label}`;
      list.appendChild(span);
    }
  }

  enqueueChatMessage(msg) {
    store.messages.push(msg);
    if (store.messages.length > 200) store.messages.shift();
    this.pendingMessages.push(msg);
  }

  startRenderLoops() {
    // Render de chat por lotes con rAF (o throttled a 4 fps en Modo Ahorro)
    let lastFlush = 0;
    const tick = (now) => {
      const minInterval = store.ecoMode ? 250 : 50;
      if (this.pendingMessages.length > 0 && now - lastFlush >= minInterval) {
        this.flushChatBatch();
        lastFlush = now;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    // Rotación del Radar cada 4 s (progreso cada 250 ms)
    setInterval(() => {
      if (!this.radarItems.length) {
        document.getElementById('radarProgressFill').style.width = '0%';
        return;
      }
      this.radarTick += 250;
      const pct = Math.min(100, (this.radarTick / 4000) * 100);
      document.getElementById('radarProgressFill').style.width = `${pct}%`;
      if (this.radarTick >= 4000) {
        this.radarTick = 0;
        this.stepRadar(1);
      }
    }, 250);
  }

  flushChatBatch() {
    const feed = document.getElementById('chatFeed');
    if (feed.querySelector('.empty-state')) feed.innerHTML = '';

    const frag = document.createDocumentFragment();
    const batch = this.pendingMessages.splice(0, 40);

    for (const m of batch) {
      const div = document.createElement('div');
      div.className = 'chat-msg';
      const platShort = m.platform === 'twitch' ? 'TW' : m.platform === 'kick' ? 'KC' : 'YT';
      div.innerHTML = `<span class="plat-tag plat-${m.platform}">${platShort}</span> <span class="msg-user" style="color:${this.escape(m.color)}">${this.escape(m.username)}:</span><span>${this.renderEmoteText(m.text, m.emotes)}</span>`;
      frag.appendChild(div);
    }

    feed.appendChild(frag);
    while (feed.children.length > 150) {
      feed.removeChild(feed.firstChild);
    }
    if (this.autoScroll) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  renderEmoteText(text, emotes) {
    if (!emotes || !emotes.length) return this.escape(text);
    const chars = [...text];
    let out = '';
    let cursor = 0;
    for (const em of emotes) {
      if (em.start >= cursor && em.end < chars.length) {
        out += this.escape(chars.slice(cursor, em.start).join(''));
        out += `<img class="emote" src="${this.escape(em.url)}" alt="" loading="lazy" />`;
        cursor = em.end + 1;
      }
    }
    out += this.escape(chars.slice(cursor).join(''));
    return out;
  }

  updateRadar(items, stats) {
    this.radarItems = items;
    document.getElementById('chatRateBadge').textContent = `${stats.msgsPerMin} msg/min`;
    document.getElementById('chatUniqueBadge').textContent = `${stats.activeUsers} únicos`;

    if (this.radarIdx >= items.length) this.radarIdx = 0;
    this.renderCurrentRadarCard();
  }

  stepRadar(delta) {
    if (!this.radarItems.length) return;
    this.radarTick = 0;
    this.radarIdx = (this.radarIdx + delta + this.radarItems.length) % this.radarItems.length;
    this.renderCurrentRadarCard();
  }

  renderCurrentRadarCard() {
    const box = document.getElementById('radarActiveCard');
    const counter = document.getElementById('radarCounter');

    if (!this.radarItems.length) {
      counter.textContent = '0/0';
      box.className = 'radar-content empty';
      box.textContent = 'Esperando mensajes repetidos (votos "1", canciones, preguntas)...';
      return;
    }

    const item = this.radarItems[this.radarIdx];
    counter.textContent = `${this.radarIdx + 1}/${this.radarItems.length}`;
    box.className = 'radar-content';
    box.innerHTML = `
      <div>
        <span class="radar-tag">${item.category}</span>
        <strong>${item.usersCount}x</strong> ${this.escape(item.text)} <span>${item.trend}</span>
      </div>
      <div class="radar-actions">
        <button class="btn-secondary btn-xs" data-act="pin">${item.pinned ? 'Soltar' : 'Fijar'}</button>
        <button class="btn-secondary btn-xs" data-act="hide">Ocultar</button>
      </div>
    `;
    box.querySelector('[data-act="pin"]').onclick = () => this.h.onRadarPin(item.key);
    box.querySelector('[data-act="hide"]').onclick = () => this.h.onRadarHide(item.key);
  }

  formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return `${h}h ${m}m`;
  }

  escape(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

import { STATUS, store, sourceViewModel } from './state.js';
import { h, sanitizeColor, sanitizeText } from './security.js';

const $ = (id) => document.getElementById(id);

function formatDuration(startedAt) {
  if (!startedAt) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const hh = Math.floor(sec / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  return hh > 0 ? `${hh}h ${mm}m` : `${mm}m`;
}

function parseHexToRgb(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace('#', '');
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(clean)) return null;
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const num = parseInt(full, 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255
  };
}

function rgbToHsl({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let hVal = 0;
  let sVal = 0;
  const lVal = (max + min) / 2;

  if (d !== 0) {
    sVal = lVal > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) hVal = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) hVal = ((bn - rn) / d + 2) / 6;
    else hVal = ((rn - gn) / d + 4) / 6;
  }
  return { h: hVal * 360, s: sVal * 100, l: lVal * 100 };
}

function hslToRgb({ h: hDeg, s, l }) {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((hDeg / 60) % 2) - 1));
  const m = ln - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;

  if (hDeg < 60) { r1 = c; g1 = x; }
  else if (hDeg < 120) { r1 = x; g1 = c; }
  else if (hDeg < 180) { g1 = c; b1 = x; }
  else if (hDeg < 240) { g1 = x; b1 = c; }
  else if (hDeg < 300) { r1 = x; b1 = c; }
  else { r1 = c; b1 = x; }

  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255)
  };
}

function relativeLuminance({ r, g, b }) {
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1);
  const l2 = relativeLuminance(rgb2);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

function ensureReadableChatColor(rawColor) {
  const isLight = document.documentElement.dataset.theme === 'light';
  const fallback = isLight ? '#1d4ed8' : '#93c5fd';
  const safeHex = sanitizeColor(rawColor, fallback);
  const rgb = parseHexToRgb(safeHex);
  if (!rgb) return fallback;

  const bgRgb = isLight ? { r: 226, g: 232, b: 240 } : { r: 26, g: 35, b: 53 };
  if (contrastRatio(rgb, bgRgb) >= 4.5) return safeHex;

  const hsl = rgbToHsl(rgb);
  const step = isLight ? -4 : 4;
  for (let i = 0; i < 25; i++) {
    hsl.l = Math.max(8, Math.min(94, hsl.l + step));
    const candidate = hslToRgb(hsl);
    if (contrastRatio(candidate, bgRgb) >= 4.5) {
      return `rgb(${candidate.r}, ${candidate.g}, ${candidate.b})`;
    }
  }
  return fallback;
}

const PILLAR_NAMES = {
  audio: 'Audio',
  video: 'Video',
  signal: 'Señal'
};

export class UIController {
  constructor(handlers) {
    this.h = handlers;
    this.chatQueue = [];
    this.radarItems = [];
    this.radarIndex = 0;
    this.openDrawerId = null;
    this.trafficStates = {
      audio: { color: 'neutral', label: 'En espera' },
      video: { color: 'neutral', label: 'En espera' },
      signal: { color: 'neutral', label: 'En espera' }
    };
    this.bindEvents();
    this.renderGlobalStatus();
    setInterval(() => this.flushChatQueue(), 120);
  }

  bindEvents() {
    const input = $('streamInput');
    if (input) {
      input.placeholder = 'Pega aquí tu enlace de Twitch, Kick o YouTube';
    }

    const form = $('connectForm');
    if (form && input) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const val = input.value.trim();
        if (!val) return;
        this.h.onConnectInput(val);
        input.value = '';
      });
    }

    const btnPaste = $('btnPaste');
    if (btnPaste && input) {
      btnPaste.addEventListener('click', async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            input.value = text.trim();
            input.focus();
          }
        } catch {
          this.flashAlert('warning', 'Pega el enlace manualmente en el cuadro de texto.');
        }
      });
    }

    const btnClearInput = $('btnClearInput');
    if (btnClearInput && input) {
      btnClearInput.addEventListener('click', () => {
        input.value = '';
        input.focus();
      });
    }

    document.querySelectorAll('.tl-pill[data-drawer]').forEach((pill) => {
      pill.addEventListener('click', () => {
        const targetId = pill.getAttribute('data-drawer');
        this.toggleDrawer(targetId);
      });
    });

    document.querySelectorAll('[data-close-drawer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.toggleDrawer(null);
      });
    });

    const btnEco = $('btnEcoMode');
    if (btnEco) btnEco.onclick = () => this.h.onToggleEco();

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

    const btnClearAll = $('btnClearAll');
    if (btnClearAll) {
      btnClearAll.onclick = () => {
        this.h.onClearAll?.();
        const modal = $('configModal');
        if (modal) modal.classList.add('hidden');
      };
    }

    document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const choice = btn.getAttribute('data-theme-choice');
        if (!choice) return;
        this.h.onThemeChange?.(choice);
        this.syncThemeSelector(choice);
      });
    });

    window.addEventListener('sp:themechange', () => {
      this.recolorChatUsernames();
    });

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
        const savedTheme = localStorage.getItem('streampulse_theme') || 'auto';
        this.syncThemeSelector(savedTheme);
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
        this.flashAlert('info', 'Ajustes guardados');
      };
    }
  }

  syncThemeSelector(choice) {
    document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      const isSelected = btn.getAttribute('data-theme-choice') === choice;
      btn.setAttribute('aria-checked', String(isSelected));
    });
  }

  recolorChatUsernames() {
    const feed = $('chatFeed');
    if (!feed) return;
    feed.querySelectorAll('strong[data-raw-color]').forEach((el) => {
      el.style.color = ensureReadableChatColor(el.dataset.rawColor);
    });
  }

  toggleDrawer(drawerId) {
    const nextId = this.openDrawerId === drawerId ? null : drawerId;
    this.openDrawerId = nextId;

    ['drawerAudio', 'drawerVideo', 'drawerSignal'].forEach((id) => {
      const el = $(id);
      if (el) el.classList.toggle('hidden', id !== nextId);
    });

    document.querySelectorAll('.tl-pill[data-drawer]').forEach((pill) => {
      const target = pill.getAttribute('data-drawer');
      const isOpen = target === nextId;
      pill.classList.toggle('is-open', isOpen);
      pill.setAttribute('aria-expanded', String(isOpen));
    });
  }

  setTrafficLight(pillar, color, label) {
    const pillMap = {
      audio: ['tlAudio', 'tlAudioState'],
      video: ['tlVideo', 'tlVideoState'],
      signal: ['tlSignal', 'tlSignalState']
    };
    const ids = pillMap[pillar];
    if (!ids) return;

    const normalizedColor = color || 'neutral';
    const cleanLabel = sanitizeText(label || 'En espera', 40);
    this.trafficStates[pillar] = { color: normalizedColor, label: cleanLabel };

    const pill = $(ids[0]);
    const stateEl = $(ids[1]);
    if (pill) {
      pill.classList.remove('tl-green', 'tl-mamey', 'tl-red', 'tl-neutral');
      pill.classList.add(`tl-${normalizedColor}`);
      const pillarName = PILLAR_NAMES[pillar] || pillar;
      const ariaState = normalizedColor === 'red'
        ? `problema grave (${cleanLabel})`
        : normalizedColor === 'mamey'
          ? `revisar (${cleanLabel})`
          : cleanLabel;
      pill.setAttribute('aria-label', `${pillarName}: ${ariaState}`);
    }
    if (stateEl) stateEl.textContent = cleanLabel;

    this.renderGlobalStatus();
  }

  renderGlobalStatus() {
    const card = $('globalStatusCard');
    const badge = $('globalStatusBadge');
    const titleEl = $('globalStatusText');
    const actionEl = $('globalStatusAction');
    if (!card && !titleEl) return;

    const entries = Object.entries(this.trafficStates);
    const reds = entries.filter(([, st]) => st.color === 'red');
    const mameys = entries.filter(([, st]) => st.color === 'mamey');
    const greens = entries.filter(([, st]) => st.color === 'green');

    let worst = 'neutral';
    let badgeText = 'EN ESPERA';
    let badgeClass = 'badge badge-neutral';
    let headline = 'Listo para empezar';
    let action = 'Pega arriba el enlace de tu directo para revisar audio, imagen y señal.';

    if (reds.length > 0) {
      worst = 'red';
      badgeText = 'PROBLEMA';
      badgeClass = 'badge badge-err';
      const names = reds.map(([k, st]) => `${PILLAR_NAMES[k]} (${st.label})`).join(' · ');
      headline = `Atención urgente: ${names}`;
      action = 'Toca el botón rojo arriba para ver la causa y solucionarlo al instante.';
    } else if (mameys.length > 0) {
      worst = 'mamey';
      badgeText = 'REVISAR';
      badgeClass = 'badge badge-warn';
      const names = mameys.map(([k, st]) => `${PILLAR_NAMES[k]} (${st.label})`).join(' · ');
      headline = `Detalle por revisar: ${names}`;
      action = 'Toca el botón naranja arriba para ver los detalles.';
    } else if (greens.length > 0) {
      worst = 'green';
      badgeText = 'TODO OK';
      badgeClass = 'badge badge-ok';
      headline = 'Tu directo está funcionando perfecto';
      action = 'Audio claro, imagen fluida y señal estable.';
    }

    if (card) {
      card.classList.remove('status-green', 'status-mamey', 'status-red', 'status-neutral');
      card.classList.add(`status-${worst}`);
    }
    if (badge) {
      badge.textContent = badgeText;
      badge.className = badgeClass;
    }
    if (titleEl) titleEl.textContent = headline;
    if (actionEl) actionEl.textContent = action;
  }

  triggerScreenFlash(color) {
    const overlay = $('screenFlashOverlay');
    if (!overlay) return;
    overlay.className = `screen-flash flash-${color}`;
    clearTimeout(this.flashScreenTimer);
    this.flashScreenTimer = setTimeout(() => {
      overlay.className = 'screen-flash hidden';
    }, 950);
  }

  flashAlert(severity, message) {
    const banner = $('alertBanner');
    if (!banner) return;
    banner.textContent = sanitizeText(message, 180);
    banner.className = `alert-banner ${severity}`;
    clearTimeout(this.alertTimer);
    this.alertTimer = setTimeout(() => banner.classList.add('hidden'), 6500);
  }

  renderAll() {
    this.renderChips();
    this.renderTotals();
    this.renderDiagnostics();
    this.renderGlobalStatus();
  }

  renderChips() {
    const row = $('activeStreamsChips');
    if (!row) return;
    if (store.sources.size === 0) {
      row.replaceChildren();
      return;
    }

    const chips = [];
    for (const rawSrc of store.sources.values()) {
      const vm = sourceViewModel(rawSrc);
      const stClass = vm.status === STATUS.OK ? 'ok' : vm.status === STATUS.ERROR ? 'err' : 'warn';
      const dot = h('span', { className: `dot ${stClass}` });
      const title = h('span', {}, `${vm.platform.toUpperCase()} · ${vm.displayName}`);
      const metaText = vm.viewers !== null ? `${vm.viewers.toLocaleString('es-ES')} espectadores` : vm.status;
      const meta = h('span', { className: 'muted' }, metaText);
      const closeBtn = h('button', {
        type: 'button',
        title: `Desconectar ${vm.displayName}`,
        ariaLabel: `Desconectar ${vm.displayName}`,
        onClick: () => this.h.onRemoveSource(vm.id)
      }, '✕');
      chips.push(h('div', { className: 'stream-chip' }, [dot, title, meta, closeBtn]));
    }
    row.replaceChildren(...chips);
  }

  renderTotals() {
    let total = 0;
    let hasViewers = false;
    for (const s of store.sources.values()) {
      if (typeof s.viewers === 'number') {
        total += s.viewers;
        hasViewers = true;
      }
    }
    const tvEl = $('totalViewers');
    if (tvEl) tvEl.textContent = hasViewers ? total.toLocaleString('es-ES') : '—';
  }

  renderAudioMetrics(m) {
    const badge = $('audioStatusBadge');
    const fill = $('audioMeterFill');

    if (!m || m.status === STATUS.SIN_DATOS) {
      if (badge) {
        badge.textContent = m?.note || 'En espera';
        badge.className = 'badge badge-neutral';
      }
      if ($('rmsDbVal')) $('rmsDbVal').textContent = '— dBFS';
      if ($('peakDbVal')) $('peakDbVal').textContent = '— dBFS';
      if ($('noiseFloorVal')) $('noiseFloorVal').textContent = '— dBFS';
      if ($('voiceStateVal')) $('voiceStateVal').textContent = '—';
      if (fill) {
        fill.style.width = '0%';
        delete fill.dataset.level;
      }
      return;
    }

    const rms = Number(m.rmsDb ?? -60);
    const peak = Number(m.peakDb ?? -60);
    const noise = Number(m.noiseFloorDb ?? -60);

    if ($('rmsDbVal')) $('rmsDbVal').textContent = `${rms.toFixed(1)} dBFS`;
    if ($('peakDbVal')) $('peakDbVal').textContent = `${peak.toFixed(1)} dBFS`;
    if ($('noiseFloorVal')) $('noiseFloorVal').textContent = `${noise.toFixed(1)} dBFS`;
    if ($('voiceStateVal')) $('voiceStateVal').textContent = m.voiceLabel || 'Óptimo';

    const pct = Math.max(0, Math.min(100, ((rms + 60) / 60) * 100));
    if (fill) {
      fill.style.width = `${pct}%`;
      fill.dataset.level = (m.clipping || m.muted)
        ? 'bad'
        : (m.noisy || m.lowVoice)
          ? 'warn'
          : 'ok';
    }

    if (badge) {
      if (m.muted) {
        badge.textContent = 'Silencio / Mute';
        badge.className = 'badge badge-err';
      } else if (m.clipping) {
        badge.textContent = 'Saturando';
        badge.className = 'badge badge-err';
      } else if (m.noisy) {
        badge.textContent = 'Interferencia';
        badge.className = 'badge badge-warn';
      } else if (m.lowVoice) {
        badge.textContent = 'Voz baja';
        badge.className = 'badge badge-warn';
      } else {
        badge.textContent = 'Óptimo OK';
        badge.className = 'badge badge-ok';
      }
    }
  }

  renderVideoDetails(v) {
    const badge = $('videoStatusBadge');
    if (!v) {
      if (badge) {
        badge.textContent = 'En espera';
        badge.className = 'badge badge-neutral';
      }
      if ($('vidResolutionVal')) $('vidResolutionVal').textContent = '—';
      if ($('vidImageStateVal')) $('vidImageStateVal').textContent = '—';
      if ($('vidFpsVal')) $('vidFpsVal').textContent = '—';
      if ($('vidFrameTimeVal')) $('vidFrameTimeVal').textContent = '—';
      if ($('vidDroppedVal')) $('vidDroppedVal').textContent = '—';
      if ($('vidBitrateVal')) $('vidBitrateVal').textContent = '—';
      return;
    }

    if (badge) {
      if (v.status === STATUS.ERROR) {
        badge.textContent = 'Fallo de imagen';
        badge.className = 'badge badge-err';
      } else if (v.status === STATUS.ALERTA) {
        badge.textContent = 'Calidad bajando';
        badge.className = 'badge badge-warn';
      } else {
        badge.textContent = 'Fluida OK';
        badge.className = 'badge badge-ok';
      }
    }

    if ($('vidResolutionVal')) $('vidResolutionVal').textContent = v.resolutionText || '—';
    if ($('vidImageStateVal')) $('vidImageStateVal').textContent = v.imageState || 'Fluida OK';
    if ($('vidFpsVal')) $('vidFpsVal').textContent = typeof v.fps === 'number' ? `${v.fps} fps` : '—';
    if ($('vidFrameTimeVal')) $('vidFrameTimeVal').textContent = typeof v.frameMs === 'number' ? `${v.frameMs} ms` : '—';
    if ($('vidDroppedVal')) $('vidDroppedVal').textContent = String(v.droppedFrames ?? 0);

    const br = typeof v.bitrateKbps === 'number' ? `${v.bitrateKbps} kbps` : '—';
    const buf = typeof v.bufferAheadSec === 'number' ? `${v.bufferAheadSec} s` : '—';
    if ($('vidBitrateVal')) $('vidBitrateVal').textContent = `${br} · ${buf}`;
  }

  renderSignalDetails(s) {
    const badge = $('signalStatusBadge');
    if (!s) {
      if (badge) {
        badge.textContent = 'En espera';
        badge.className = 'badge badge-neutral';
      }
      if ($('sigDetailStatusVal')) $('sigDetailStatusVal').textContent = '—';
      if ($('sigPingVal')) $('sigPingVal').textContent = '—';
      if ($('sigJitterVal')) $('sigJitterVal').textContent = '—';
      if ($('sigBufferVal')) $('sigBufferVal').textContent = '—';
      if ($('sigStabilityVal')) $('sigStabilityVal').textContent = '—';
      if ($('sigChannelVal')) $('sigChannelVal').textContent = '—';
      if ($('sigUptimeVal')) $('sigUptimeVal').textContent = '—';
      if ($('sigChatVal')) $('sigChatVal').textContent = '—';
      return;
    }

    if (badge) {
      if (s.status === STATUS.ERROR) {
        badge.textContent = 'Sin señal';
        badge.className = 'badge badge-err';
      } else if (s.status === STATUS.ALERTA) {
        badge.textContent = 'Inestable';
        badge.className = 'badge badge-warn';
      } else {
        badge.textContent = 'Estable';
        badge.className = 'badge badge-ok';
      }
    }

    if ($('sigDetailStatusVal')) $('sigDetailStatusVal').textContent = s.detailStatus || 'Estable';
    if ($('sigPingVal')) $('sigPingVal').textContent = typeof s.pingMs === 'number' ? `${s.pingMs} ms` : '—';
    if ($('sigJitterVal')) $('sigJitterVal').textContent = typeof s.jitterMs === 'number' ? `${s.jitterMs} ms` : '—';
    if ($('sigBufferVal')) $('sigBufferVal').textContent = typeof s.bufferAheadSec === 'number' ? `${s.bufferAheadSec} s` : '—';
    if ($('sigStabilityVal')) $('sigStabilityVal').textContent = s.stabilityPct || '100%';
    if ($('sigChannelVal')) {
      const vw = typeof s.viewers === 'number' ? ` · ${s.viewers.toLocaleString('es-ES')}` : '';
      $('sigChannelVal').textContent = `${s.channelLabel || '—'}${vw}`;
    }
    if ($('sigUptimeVal')) $('sigUptimeVal').textContent = formatDuration(s.startedAt);
    if ($('sigChatVal')) $('sigChatVal').textContent = s.chatStatus || '—';
  }

  enqueueChatMessage(msg) {
    this.chatQueue.push(msg);
    if (this.chatQueue.length > 200) this.chatQueue.shift();
  }

  appendSystemNotice(text) {
    const feed = $('chatFeed');
    if (!feed) return;
    feed.appendChild(h('div', { className: 'chat-system' }, sanitizeText(text, 200)));
    feed.scrollTop = feed.scrollHeight;
  }

  flushChatQueue() {
    if (!this.chatQueue.length) return;
    const feed = $('chatFeed');
    if (!feed) return;
    const batch = this.chatQueue.splice(0, 30);
    const frag = document.createDocumentFragment();

    for (const m of batch) {
      const plat = h('span', { className: `plat-tag plat-${m.platform}` }, m.platform.slice(0, 2).toUpperCase());
      const rawColor = sanitizeColor(m.color);
      const user = h(
        'strong',
        {
          dataset: { rawColor },
          style: { color: ensureReadableChatColor(rawColor) }
        },
        `${sanitizeText(m.username, 40)}: `
      );
      const bodyNodes = [];

      if (Array.isArray(m.parts) && m.parts.length) {
        for (const p of m.parts) {
          if (p.type === 'emote' && p.url) {
            bodyNodes.push(h('img', {
              className: 'chat-emote',
              src: p.url,
              alt: sanitizeText(p.code, 30),
              loading: 'lazy'
            }));
          } else {
            bodyNodes.push(document.createTextNode(sanitizeText(p.value, 500)));
          }
        }
      } else {
        bodyNodes.push(document.createTextNode(sanitizeText(m.text, 500)));
      }

      frag.appendChild(h('div', { className: 'chat-line' }, [plat, user, ...bodyNodes]));
    }

    feed.appendChild(frag);
    while (feed.children.length > 140) {
      feed.removeChild(feed.firstChild);
    }
    feed.scrollTop = feed.scrollHeight;
  }

  updateRadar(items, stats) {
    this.radarItems = Array.isArray(items) ? items : [];
    const rateEl = $('chatRateBadge');
    if (rateEl && stats) {
      rateEl.textContent = `${stats.msgsPerMin || 0} msg/min`;
    }
    if (this.radarIndex >= this.radarItems.length) {
      this.radarIndex = 0;
    }
    this.renderRadarCard();
  }

  renderRadarCard() {
    const box = $('radarCard');
    const counter = $('radarCounter');
    if (!box) return;

    if (!this.radarItems.length) {
      if (counter) counter.textContent = '0 / 0';
      box.replaceChildren(
        h('p', { className: 'muted' }, 'Sin repeticiones destacadas en el chat todavía.')
      );
      return;
    }

    if (counter) counter.textContent = `${this.radarIndex + 1} / ${this.radarItems.length}`;
    const item = this.radarItems[this.radarIndex];

    const header = h('div', { className: 'radar-top' }, [
      h('span', { className: 'badge badge-ok' }, `${item.count}× en chat · ${item.uniqueUsers} usuarios`),
      h('div', { className: 'inline-actions' }, [
        h('button', {
          type: 'button',
          className: 'btn-ghost btn-xs',
          onClick: () => this.h.onRadarPin(item.key)
        }, item.pinned ? '📌 Fijado' : '📌'),
        h('button', {
          type: 'button',
          className: 'btn-ghost btn-xs',
          onClick: () => this.h.onRadarHide(item.key)
        }, '✕')
      ])
    ]);

    const label = h('p', { className: 'radar-phrase' }, sanitizeText(item.label, 140));
    box.replaceChildren(header, label);
  }

  renderDiagnostics() {
    const box = $('diagList');
    if (!box) return;
    if (!store.diagnostics || store.diagnostics.size === 0) {
      box.replaceChildren(h('p', { className: 'muted' }, 'Aún no hay canales conectados.'));
      return;
    }

    const rows = [];
    for (const d of store.diagnostics.values()) {
      const ok = d.status === STATUS.OK;
      rows.push(
        h('div', { className: 'diag-item' }, [
          h('strong', {}, `${ok ? '🟢' : '🔴'} ${d.name}`),
          h('span', { className: 'muted' }, d.errorCause || d.lastResponse || d.status)
        ])
      );
    }
    box.replaceChildren(...rows);
  }

  updateQuotaUi() {}
}

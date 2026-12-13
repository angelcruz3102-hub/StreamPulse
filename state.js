import {
  SAFE_REGEX,
  parseSingleStreamToken,
  safeStorageGet,
  safeStorageSet,
  sanitizeText
} from './security.js';

export const STATUS = {
  OK: 'OK',
  CONECTANDO: 'CONECTANDO',
  ERROR: 'ERROR',
  SIN_DATOS: 'SIN_DATOS'
};

const DEFAULT_WORKER_URL = 'https://streampulse-worker.angel-j-r-f-c.workers.dev';
const CONFIG_STORAGE_KEY = 'streampulse_config_v2';
const KICK_CHAT_MAP_KEY = 'streampulse_kick_chat_ids';

function loadConfig() {
  const defaults = {
    workerUrl: DEFAULT_WORKER_URL,
    soundEnabled: true,
    voiceEnabled: true,
    criticalOnly: false
  };
  const saved = safeStorageGet(CONFIG_STORAGE_KEY, {});
  if (!saved || typeof saved !== 'object') return defaults;

  return {
    workerUrl: DEFAULT_WORKER_URL,
    soundEnabled: saved.soundEnabled !== false,
    voiceEnabled: saved.voiceEnabled !== false && saved.voiceAlerts !== false,
    criticalOnly: Boolean(saved.criticalOnly)
  };
}

export const store = {
  config: loadConfig(),
  mode: 'studio',
  ecoMode: false,
  demoMode: false,
  adActive: false,
  alertsMutedUntil: 0,
  audioMasterId: 'auto',
  ui: {
    activeTab: 'live',
    drawerOpen: false
  },
  auth: {
    user: null
  },
  sources: new Map(),
  diagnostics: new Map(),
  markers: []
};

export function saveConfig(cfg) {
  store.config = {
    workerUrl: DEFAULT_WORKER_URL,
    soundEnabled: cfg?.soundEnabled !== undefined ? Boolean(cfg.soundEnabled) : store.config.soundEnabled,
    voiceEnabled: cfg?.voiceEnabled !== undefined ? Boolean(cfg.voiceEnabled) : store.config.voiceEnabled,
    criticalOnly: cfg?.criticalOnly !== undefined ? Boolean(cfg.criticalOnly) : store.config.criticalOnly
  };
  const { workerUrl: _ignored, ...userPrefs } = store.config;
  safeStorageSet(CONFIG_STORAGE_KEY, userPrefs);
}

export function setDiagnostic(key, info) {
  const safeKey = sanitizeText(key, 80);
  if (!safeKey) return;
  store.diagnostics.set(safeKey, {
    ...info,
    name: sanitizeText(info?.name || safeKey, 80),
    lastResponse: sanitizeText(info?.lastResponse || '', 180),
    errorCause: sanitizeText(info?.errorCause || '', 180),
    updatedAt: new Date().toLocaleTimeString('es-ES', { hour12: false })
  });
}

export function getSavedKickChatId(slug) {
  const cleanSlug = String(slug || '').toLowerCase();
  if (!SAFE_REGEX.kick.test(cleanSlug)) return null;
  const map = safeStorageGet(KICK_CHAT_MAP_KEY, {});
  const val = Number(map?.[cleanSlug]);
  return Number.isInteger(val) && val > 0 ? val : null;
}

export function saveKickChatId(slug, chatroomId) {
  const cleanSlug = String(slug || '').toLowerCase();
  const numId = Number(chatroomId);
  if (!SAFE_REGEX.kick.test(cleanSlug) || !Number.isInteger(numId) || numId <= 0) return;
  const map = safeStorageGet(KICK_CHAT_MAP_KEY, {});
  map[cleanSlug] = numId;
  safeStorageSet(KICK_CHAT_MAP_KEY, map);
}

export function computeCapabilities(source) {
  const isHls = Boolean(source?.hasHls || source?.videoMetrics?.fps);
  return {
    hls: isHls,
    audio: isHls,
    fps: isHls,
    bitrate: isHls && Boolean(source?.videoMetrics?.bitrateKbps),
    viewers: typeof source?.viewers === 'number',
    uptime: typeof source?.startedAt === 'number' && source.startedAt > 0,
    chat: !source?.ytNoApiKey
  };
}

export function sourceViewModel(source) {
  const caps = computeCapabilities(source);
  return {
    id: source.id,
    platform: source.platform,
    slug: source.slug,
    displayName: sanitizeText(source.displayName || source.slug, 60),
    title: sanitizeText(source.title || '', 140) || null,
    status: source.status,
    viewers: caps.viewers ? source.viewers : null,
    startedAt: caps.uptime ? source.startedAt : null,
    fps: caps.fps ? source.videoMetrics.fps : null,
    bitrateKbps: caps.bitrate ? source.videoMetrics.bitrateKbps : null,
    errorCause: source.errorCause ? sanitizeText(source.errorCause, 180) : null,
    capabilities: caps
  };
}

export function parseStreamInputs(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const tokens = raw
    .split(/[\s,\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const items = [];
  const seen = new Set();

  for (const token of tokens) {
    // Normaliza atajos rápidos (ej. twitch.tv/canal sin https://) antes de validar
    let normalized = token;
    if (/^(?:www\.|m\.)?(?:twitch\.tv|kick\.com|youtube\.com|youtu\.be)\//i.test(token)) {
      normalized = `https://${token}`;
    } else if (/^@[a-zA-Z0-9_.-]{3,30}$/.test(token)) {
      normalized = `youtube:${token}`;
    }

    const res = parseSingleStreamToken(normalized);
    if (res.ok && res.item && !seen.has(res.item.id)) {
      seen.add(res.item.id);
      items.push(res.item);
    }
  }

  return items;
}

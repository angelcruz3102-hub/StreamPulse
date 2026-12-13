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
    criticalOnly: false,
    twitchToken: ''
  };
  try {
    const saved = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || '{}');
    return {
      ...defaults,
      ...saved,
      workerUrl: DEFAULT_WORKER_URL
    };
  } catch {
    return defaults;
  }
}

export const store = {
  config: loadConfig(),
  mode: 'studio',
  ecoMode: false,
  demoMode: false,
  adActive: false,
  audioMasterId: 'auto',
  sources: new Map(),
  diagnostics: new Map(),
  markers: []
};

export function saveConfig(cfg) {
  store.config = {
    ...store.config,
    ...cfg,
    workerUrl: DEFAULT_WORKER_URL
  };
  try {
    const { workerUrl: _ignored, ...userPrefs } = store.config;
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(userPrefs));
  } catch { /* ignore */ }
}

export function setDiagnostic(key, info) {
  store.diagnostics.set(key, {
    ...info,
    updatedAt: new Date().toLocaleTimeString('es-ES', { hour12: false })
  });
}

export function getSavedKickChatId(slug) {
  try {
    const map = JSON.parse(localStorage.getItem(KICK_CHAT_MAP_KEY) || '{}');
    return map[slug.toLowerCase()] || null;
  } catch {
    return null;
  }
}

export function saveKickChatId(slug, chatroomId) {
  try {
    const map = JSON.parse(localStorage.getItem(KICK_CHAT_MAP_KEY) || '{}');
    map[slug.toLowerCase()] = Number(chatroomId);
    localStorage.setItem(KICK_CHAT_MAP_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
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
    let parsed = null;

    // 1. YouTube por ID de video (watch?v=, youtu.be/, /live/, /shorts/)
    const ytIdMatch = token.match(/(?:youtube\.com\/(?:watch\?.*v=|live\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
    if (ytIdMatch) {
      const videoId = ytIdMatch[1];
      parsed = {
        id: `youtube:${videoId}`,
        platform: 'youtube',
        slug: videoId,
        videoId
      };
    }

    // 2. YouTube por @handle
    if (!parsed) {
      const ytHandleMatch = token.match(/(?:youtube\.com\/|^)(@[a-zA-Z0-9_.-]{2,40})/);
      if (ytHandleMatch) {
        const handle = ytHandleMatch[1];
        parsed = {
          id: `youtube:${handle.toLowerCase()}`,
          platform: 'youtube',
          slug: handle,
          handle
        };
      }
    }

    // 3. Twitch
    if (!parsed) {
      const twMatch = token.match(/(?:twitch\.tv\/|^tw:)([a-zA-Z0-9_]{2,30})/i);
      if (twMatch) {
        const slug = twMatch[1].toLowerCase();
        parsed = {
          id: `twitch:${slug}`,
          platform: 'twitch',
          slug
        };
      }
    }

    // 4. Kick
    if (!parsed) {
      const kcMatch = token.match(/(?:kick\.com\/|^kc:)([a-zA-Z0-9_-]{2,40})/i);
      if (kcMatch) {
        const slug = kcMatch[1].toLowerCase();
        parsed = {
          id: `kick:${slug}`,
          platform: 'kick',
          slug
        };
      }
    }

    if (parsed && !seen.has(parsed.id)) {
      seen.add(parsed.id);
      items.push(parsed);
    }
  }

  return items;
}

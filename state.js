export const STATUS = {
  SIN_DATOS: 'SIN_DATOS',
  CONECTANDO: 'CONECTANDO',
  ERROR: 'ERROR',
  OK: 'OK'
};

const STORAGE_KEYS = {
  CONFIG: 'sp_config_v2',
  KICK_IDS: 'sp_kick_chatrooms_v2',
  YT_QUOTA: 'sp_yt_quota_v2'
};

export function loadConfig() {
  try {
    return {
      workerUrl: '',
      ytApiKey: '',
      voiceAlerts: true,
      ntfyTopic: '',
      tgToken: '',
      tgChatId: '',
      twitchToken: '',
      ...JSON.parse(localStorage.getItem(STORAGE_KEYS.CONFIG) || '{}')
    };
  } catch {
    return { workerUrl: '', ytApiKey: '', voiceAlerts: true, ntfyTopic: '', tgToken: '', tgChatId: '', twitchToken: '' };
  }
}

export function saveConfig(cfg) {
  localStorage.setItem(STORAGE_KEYS.CONFIG, JSON.stringify(cfg));
}

export function getSavedKickChatId(slug) {
  try {
    const map = JSON.parse(localStorage.getItem(STORAGE_KEYS.KICK_IDS) || '{}');
    return map[slug.toLowerCase()] || null;
  } catch {
    return null;
  }
}

export function saveKickChatId(slug, chatroomId) {
  try {
    const map = JSON.parse(localStorage.getItem(STORAGE_KEYS.KICK_IDS) || '{}');
    map[slug.toLowerCase()] = Number(chatroomId);
    localStorage.setItem(STORAGE_KEYS.KICK_IDS, JSON.stringify(map));
  } catch { /* ignore */ }
}

export function trackYtQuota(units) {
  const today = new Date().toISOString().slice(0, 10);
  let data = { date: today, used: 0 };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_QUOTA) || 'null');
    if (raw && raw.date === today) data = raw;
  } catch { /* ignore */ }
  data.used += units;
  localStorage.setItem(STORAGE_KEYS.YT_QUOTA, JSON.stringify(data));
  return data;
}

export function getYtQuota() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_QUOTA) || 'null');
    if (raw && raw.date === today) return raw;
  } catch { /* ignore */ }
  return { date: today, used: 0 };
}

export const store = {
  mode: window.innerWidth <= 768 ? 'irl' : 'studio',
  ecoMode: false,
  demoMode: false,
  readOnlyRoom: false,
  config: loadConfig(),
  sources: new Map(), // id -> SourceState
  diagnostics: new Map(), // key -> { name, status, lastResponse, errorCause, retryFn }
  audioMasterId: 'auto',
  adActive: false,
  alertsMutedUntil: 0,
  messages: [],
  markers: []
};

export function parseStreamInputs(rawText) {
  const tokens = rawText
    .split(/[\s,;\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const parsed = [];
  const seen = new Set();

  for (const token of tokens) {
    let urlStr = token;
    if (!/^https?:\/\//i.test(urlStr)) {
      urlStr = 'https://' + urlStr;
    }

    let url;
    try {
      url = new URL(urlStr);
    } catch {
      continue;
    }

    const host = url.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean);

    if (host === 'twitch.tv' && parts[0]) {
      const slug = parts[0].toLowerCase();
      const key = `twitch:${slug}`;
      if (!seen.has(key)) {
        seen.add(key);
        parsed.push({ id: key, platform: 'twitch', slug, rawUrl: token });
      }
    } else if (host === 'kick.com' && parts[0]) {
      const slug = parts[0].toLowerCase();
      const key = `kick:${slug}`;
      if (!seen.has(key)) {
        seen.add(key);
        parsed.push({ id: key, platform: 'kick', slug, rawUrl: token });
      }
    } else if (host === 'youtube.com' || host === 'youtu.be') {
      let videoId = null;
      let handle = null;

      if (host === 'youtu.be' && parts[0]) {
        videoId = parts[0];
      } else if (parts[0] === 'watch' && url.searchParams.get('v')) {
        videoId = url.searchParams.get('v');
      } else if (parts[0] === 'live' && parts[1]) {
        videoId = parts[1];
      } else if (parts[0] && parts[0].startsWith('@')) {
        handle = parts[0];
      }

      if (videoId || handle) {
        const slug = videoId || handle;
        const key = `youtube:${slug}`;
        if (!seen.has(key)) {
          seen.add(key);
          parsed.push({ id: key, platform: 'youtube', slug, videoId, handle, rawUrl: token });
        }
      }
    }
  }

  return parsed;
}

export function setDiagnostic(key, entry) {
  store.diagnostics.set(key, {
    name: entry.name || key,
    status: entry.status || STATUS.SIN_DATOS,
    lastResponse: entry.lastResponse || 'Sin respuesta aún',
    errorCause: entry.errorCause || '',
    retryFn: entry.retryFn || null,
    updatedAt: new Date().toLocaleTimeString('es-ES')
  });
}

export function computeGlobalStatus() {
  if (store.sources.size === 0) return STATUS.SIN_DATOS;
  let hasError = false;
  let hasConnecting = false;
  let hasOk = false;

  for (const src of store.sources.values()) {
    if (src.status === STATUS.ERROR) hasError = true;
    else if (src.status === STATUS.CONECTANDO) hasConnecting = true;
    else if (src.status === STATUS.OK) hasOk = true;
  }

  if (hasError) return STATUS.ERROR;
  if (hasConnecting) return STATUS.CONECTANDO;
  if (hasOk) return STATUS.OK;
  return STATUS.SIN_DATOS;
}

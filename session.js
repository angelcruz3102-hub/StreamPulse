import {
  SAFE_REGEX,
  parseSingleStreamToken,
  safeStorageGet,
  safeStorageSet
} from './security.js';

export const SESSION_STORAGE_KEY = 'streampulse_session_v1';
export const MAX_SAVED_CHANNELS = 6;

const YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

function validateSavedChannel(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const platform = String(raw.platform || '').toLowerCase();
  const slug = String(raw.slug || '').trim();
  const videoId = raw.videoId ? String(raw.videoId).trim() : '';

  if (platform === 'twitch') {
    const clean = slug.toLowerCase();
    if (!SAFE_REGEX.twitch.test(clean)) return null;
    const parsed = parseSingleStreamToken(`twitch:${clean}`);
    return parsed.ok && parsed.item
      ? { id: parsed.item.id, platform: 'twitch', slug: parsed.item.slug }
      : null;
  }

  if (platform === 'kick') {
    const clean = slug.toLowerCase();
    if (!SAFE_REGEX.kick.test(clean)) return null;
    const parsed = parseSingleStreamToken(`kick:${clean}`);
    return parsed.ok && parsed.item
      ? { id: parsed.item.id, platform: 'kick', slug: parsed.item.slug }
      : null;
  }

  if (platform === 'youtube') {
    if (videoId && YT_VIDEO_ID_RE.test(videoId)) {
      const parsed = parseSingleStreamToken(`https://www.youtube.com/watch?v=${videoId}`);
      return parsed.ok && parsed.item
        ? {
            id: parsed.item.id,
            platform: 'youtube',
            slug: parsed.item.slug,
            videoId: parsed.item.videoId || videoId
          }
        : null;
    }
    if (slug && SAFE_REGEX.youtube.test(slug)) {
      const parsed = parseSingleStreamToken(`youtube:${slug}`);
      return parsed.ok && parsed.item
        ? {
            id: parsed.item.id,
            platform: 'youtube',
            slug: parsed.item.slug,
            ...(parsed.item.videoId ? { videoId: parsed.item.videoId } : {})
          }
        : null;
    }
  }

  return null;
}

export function loadSavedSession() {
  const saved = safeStorageGet(SESSION_STORAGE_KEY, null);
  if (!saved || typeof saved !== 'object') {
    return { channels: [], ecoMode: false };
  }

  const rawList = Array.isArray(saved.channels) ? saved.channels : [];
  const channels = [];
  const seen = new Set();

  for (const entry of rawList) {
    const valid = validateSavedChannel(entry);
    if (valid && !seen.has(valid.id)) {
      seen.add(valid.id);
      channels.push(valid);
      if (channels.length >= MAX_SAVED_CHANNELS) break;
    }
  }

  return {
    channels,
    ecoMode: Boolean(saved.ecoMode)
  };
}

export function saveSessionFromStore(store) {
  const channels = [];
  for (const src of store.sources.values()) {
    if (!src || String(src.id || '').startsWith('demo:')) continue;
    const valid = validateSavedChannel(src);
    if (valid) {
      channels.push(valid);
      if (channels.length >= MAX_SAVED_CHANNELS) break;
    }
  }

  safeStorageSet(SESSION_STORAGE_KEY, {
    channels,
    ecoMode: Boolean(store.ecoMode),
    updatedAt: Date.now()
  });
}

export function clearSavedSession() {
  safeStorageSet(SESSION_STORAGE_KEY, {
    channels: [],
    ecoMode: false,
    updatedAt: Date.now()
  });
}

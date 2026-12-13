// security.js — Validación estricta, sanitización DOM/Chat y almacenamiento seguro

export const SAFE_REGEX = {
  twitch: /^[a-z0-9_]{2,25}$/,
  kick: /^[a-z0-9_-]{2,50}$/,
  ytVideo: /^[A-Za-z0-9_-]{11}$/,
  ytChannel: /^UC[A-Za-z0-9_-]{22}$/,
  ytHandle: /^@?[A-Za-z0-9_.-]{3,30}$/,
  ytChat: /^[A-Za-z0-9_-]{10,120}$/,
  hexColor: /^#[0-9A-Fa-f]{6}$/,
  emoteId: /^[A-Za-z0-9_-]{1,64}$/,
  cssVar: /^--[a-z0-9-]{1,40}$/i
};

const ALLOWED_STREAM_HOSTS = new Set([
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
  'kick.com',
  'www.kick.com',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be'
]);

const ALLOWED_IMAGE_HOSTS = new Set([
  'static-cdn.jtvnw.net',
  'files.kick.com',
  'i.ytimg.com',
  'yt3.ggpht.com',
  'www.gstatic.com'
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Elimina caracteres de control, ancho cero y controles bidireccionales Unicode.
 */
export function sanitizeText(raw, maxLen = 200) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function sanitizeHexColor(color, fallback = '#93c5fd') {
  if (typeof color !== 'string') return fallback;
  const trimmed = color.trim();
  return SAFE_REGEX.hexColor.test(trimmed) ? trimmed : fallback;
}

export function buildSafeEmoteUrl(platform, emoteId) {
  const id = String(emoteId || '').trim();
  if (!SAFE_REGEX.emoteId.test(id)) return null;
  if (platform === 'twitch') {
    return `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/1.0`;
  }
  if (platform === 'kick') {
    return `https://files.kick.com/emotes/${encodeURIComponent(id)}/fullsize`;
  }
  return null;
}

export function sanitizeExternalImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    if (!ALLOWED_IMAGE_HOSTS.has(u.hostname.toLowerCase())) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function sanitizeChatMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const platform = ['twitch', 'kick', 'youtube'].includes(msg.platform) ? msg.platform : null;
  if (!platform) return null;

  const username = sanitizeText(msg.username || 'Usuario', 40);
  const text = sanitizeText(msg.text || '', 500);
  if (!text) return null;

  const defaultColor = platform === 'twitch' ? '#a855f7' : platform === 'kick' ? '#53fc18' : '#f87171';
  const color = sanitizeHexColor(msg.color, defaultColor);

  const safeEmotes = Array.isArray(msg.emotes)
    ? msg.emotes
        .slice(0, 12)
        .map((e) => {
          const url = buildSafeEmoteUrl(platform, e?.id);
          return url ? { id: String(e.id), code: sanitizeText(e.code || '', 30), url } : null;
        })
        .filter(Boolean)
    : [];

  return {
    id: sanitizeText(msg.id || `${Date.now()}-${Math.random()}`, 80),
    sourceId: sanitizeText(msg.sourceId || `${platform}:unknown`, 80),
    platform,
    userId: sanitizeText(msg.userId || `${platform}:anon`, 80),
    username,
    color,
    text,
    emotes: safeEmotes,
    timestamp: typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : Date.now()
  };
}

/**
 * Parsea un token individual (URL https:// estricta o prefijo corto platform:id)
 * y devuelve { ok: true, item } o { ok: false, error }.
 */
export function parseSingleStreamToken(rawToken) {
  const token = sanitizeText(rawToken, 300);
  if (!token) return { ok: false, error: 'Entrada vacía' };

  // 1. Prefijo explícito (usado por los botones rápidos de la interfaz: twitch:canal, kick:canal, youtube:@handle)
  const prefixMatch = token.match(/^(twitch|kick|youtube):([^\s]+)$/i);
  if (prefixMatch) {
    const plat = prefixMatch[1].toLowerCase();
    const val = prefixMatch[2].trim();

    if (plat === 'twitch') {
      const slug = val.toLowerCase();
      if (!SAFE_REGEX.twitch.test(slug)) {
        return { ok: false, error: `Canal de Twitch inválido: "${val}"` };
      }
      return { ok: true, item: { id: `twitch:${slug}`, platform: 'twitch', slug } };
    }

    if (plat === 'kick') {
      const slug = val.toLowerCase();
      if (!SAFE_REGEX.kick.test(slug)) {
        return { ok: false, error: `Canal de Kick inválido: "${val}"` };
      }
      return { ok: true, item: { id: `kick:${slug}`, platform: 'kick', slug } };
    }

    if (plat === 'youtube') {
      if (SAFE_REGEX.ytVideo.test(val)) {
        return { ok: true, item: { id: `youtube:${val}`, platform: 'youtube', slug: val, videoId: val } };
      }
      if (SAFE_REGEX.ytChannel.test(val)) {
        return { ok: true, item: { id: `youtube:${val}`, platform: 'youtube', slug: val, channelId: val } };
      }
      if (SAFE_REGEX.ytHandle.test(val)) {
        const handle = val.startsWith('@') ? val : `@${val}`;
        return { ok: true, item: { id: `youtube:${handle.toLowerCase()}`, platform: 'youtube', slug: handle, handle } };
      }
      return { ok: false, error: `Identificador de YouTube inválido: "${val}"` };
    }
  }

  // 2. URL estricta: requiere protocolo https:, sin userinfo ni puerto, y hostname en allowlist
  let parsedUrl;
  try {
    parsedUrl = new URL(token);
  } catch {
    return {
      ok: false,
      error: `Enlace inválido ("${token.slice(0, 40)}"). Usa https://twitch.tv/..., https://kick.com/... o https://youtube.com/...`
    };
  }

  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.port) {
    return { ok: false, error: 'Solo se permiten enlaces HTTPS estándar sin credenciales ni puertos.' };
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (!ALLOWED_STREAM_HOSTS.has(host)) {
    return { ok: false, error: `Dominio no permitido: ${host}` };
  }

  const segments = parsedUrl.pathname.split('/').filter(Boolean);

  // Twitch
  if (host.endsWith('twitch.tv')) {
    const slug = (segments[0] || '').toLowerCase();
    if (!SAFE_REGEX.twitch.test(slug)) {
      return { ok: false, error: 'Nombre de canal de Twitch no válido.' };
    }
    return { ok: true, item: { id: `twitch:${slug}`, platform: 'twitch', slug } };
  }

  // Kick
  if (host.endsWith('kick.com')) {
    const slug = (segments[0] || '').toLowerCase();
    if (!SAFE_REGEX.kick.test(slug)) {
      return { ok: false, error: 'Nombre de canal de Kick no válido.' };
    }
    return { ok: true, item: { id: `kick:${slug}`, platform: 'kick', slug } };
  }

  // YouTube (youtu.be o youtube.com)
  if (host === 'youtu.be') {
    const videoId = segments[0] || '';
    if (!SAFE_REGEX.ytVideo.test(videoId)) {
      return { ok: false, error: 'ID de video de YouTube inválido.' };
    }
    return { ok: true, item: { id: `youtube:${videoId}`, platform: 'youtube', slug: videoId, videoId } };
  }

  if (host.endsWith('youtube.com')) {
    const vParam = parsedUrl.searchParams.get('v');
    if (vParam && SAFE_REGEX.ytVideo.test(vParam)) {
      return { ok: true, item: { id: `youtube:${vParam}`, platform: 'youtube', slug: vParam, videoId: vParam } };
    }
    if ((segments[0] === 'live' || segments[0] === 'shorts') && SAFE_REGEX.ytVideo.test(segments[1] || '')) {
      const videoId = segments[1];
      return { ok: true, item: { id: `youtube:${videoId}`, platform: 'youtube', slug: videoId, videoId } };
    }
    if (segments[0] === 'channel' && SAFE_REGEX.ytChannel.test(segments[1] || '')) {
      const channelId = segments[1];
      return { ok: true, item: { id: `youtube:${channelId}`, platform: 'youtube', slug: channelId, channelId } };
    }
    if ((segments[0] || '').startsWith('@') && SAFE_REGEX.ytHandle.test(segments[0])) {
      const handle = segments[0];
      return { ok: true, item: { id: `youtube:${handle.toLowerCase()}`, platform: 'youtube', slug: handle, handle } };
    }
    return { ok: false, error: 'URL de YouTube no reconocida. Pega el enlace del directo o @canal.' };
  }

  return { ok: false, error: 'Plataforma no soportada.' };
}

/**
 * Construcción segura de iframes de reproductores oficiales.
 */
export function buildSafeEmbedUrl(platform, identifier) {
  if (platform === 'twitch' && SAFE_REGEX.twitch.test(identifier)) {
    const u = new URL('https://player.twitch.tv/');
    u.searchParams.set('channel', identifier);
    u.searchParams.set('parent', location.hostname || 'localhost');
    u.searchParams.set('muted', 'true');
    u.searchParams.set('autoplay', 'true');
    return u.toString();
  }
  if (platform === 'kick' && SAFE_REGEX.kick.test(identifier)) {
    const u = new URL(`https://player.kick.com/${encodeURIComponent(identifier)}`);
    u.searchParams.set('autoplay', 'true');
    u.searchParams.set('muted', 'true');
    return u.toString();
  }
  if (platform === 'youtube' && SAFE_REGEX.ytVideo.test(identifier)) {
    const u = new URL(`https://www.youtube-nocookie.com/embed/${encodeURIComponent(identifier)}`);
    u.searchParams.set('autoplay', '1');
    u.searchParams.set('mute', '1');
    u.searchParams.set('playsinline', '1');
    u.searchParams.set('enablejsapi', '1');
    return u.toString();
  }
  return null;
}

/**
 * Helper seguro para crear elementos DOM sin usar innerHTML.
 */
export function h(tag, props = null, ...children) {
  if (!/^[a-z][a-z0-9-]*$/i.test(tag)) {
    throw new Error(`Etiqueta DOM no permitida: ${tag}`);
  }
  const el = document.createElement(tag);

  if (props && typeof props === 'object') {
    for (const [key, val] of Object.entries(props)) {
      if (val === null || val === undefined || val === false) continue;
      if (DANGEROUS_KEYS.has(key)) continue;

      const lower = key.toLowerCase();
      // Bloquear atributos peligrosos o estilos inline crudos
      if (lower.startsWith('on') || lower === 'innerhtml' || lower === 'outerhtml' || lower === 'srcdoc' || lower === 'style') {
        continue;
      }

      if (key === 'className') {
        el.className = String(val);
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (!DANGEROUS_KEYS.has(dk) && dv !== undefined && dv !== null) {
            el.dataset[dk] = String(dv);
          }
        }
      } else if (key === 'styleVars' && typeof val === 'object') {
        for (const [cssKey, cssVal] of Object.entries(val)) {
          if (SAFE_REGEX.cssVar.test(cssKey) && cssVal !== undefined && cssVal !== null) {
            el.style.setProperty(cssKey, String(cssVal));
          }
        }
      } else if (lower === 'href' || lower === 'src') {
        try {
          const parsed = new URL(String(val), location.origin);
          if (parsed.protocol === 'https:' || (parsed.origin === location.origin && parsed.protocol === location.protocol)) {
            el.setAttribute(key, parsed.toString());
          }
        } catch { /* descartar URL inválida */ }
      } else if (val === true) {
        el.setAttribute(key, '');
      } else {
        el.setAttribute(key, String(val));
      }
    }
  }

  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    if (child instanceof Node) {
      el.appendChild(child);
    } else {
      el.appendChild(document.createTextNode(String(child)));
    }
  }

  return el;
}

/**
 * Almacenamiento seguro en localStorage con prevención de prototype pollution y tope de tamaño.
 */
export function safeStorageGet(key, fallback = null, maxBytes = 16384) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > maxBytes) return fallback;
    const parsed = JSON.parse(raw, (k, v) => (DANGEROUS_KEYS.has(k) ? undefined : v));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function safeStorageSet(key, value, maxBytes = 16384) {
  try {
    const serialized = JSON.stringify(value, (k, v) => (DANGEROUS_KEYS.has(k) ? undefined : v));
    if (serialized.length > maxBytes) return false;
    localStorage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Valida paquetes entrantes de la sala P2P (< 4 KB y esquema estricto).
 */
export function validateRoomSnapshot(rawData) {
  try {
    const text = typeof rawData === 'string' ? rawData : JSON.stringify(rawData);
    if (!text || text.length > 4096) return null;
    const obj = typeof rawData === 'string'
      ? JSON.parse(rawData, (k, v) => (DANGEROUS_KEYS.has(k) ? undefined : v))
      : rawData;

    if (!obj || typeof obj !== 'object') return null;

    const totalViewers = typeof obj.totalViewers === 'string' || typeof obj.totalViewers === 'number'
      ? sanitizeText(String(obj.totalViewers), 20)
      : '—';

    const radarTop = Array.isArray(obj.radarTop)
      ? obj.radarTop.slice(0, 5).map((item) => ({
          key: sanitizeText(item?.key || '', 60),
          category: sanitizeText(item?.category || 'TEMA', 20),
          label: sanitizeText(item?.label || '', 100),
          count: Math.max(0, Math.min(99999, Number(item?.count) || 0))
        }))
      : [];

    const chatStats = {
      msgsPerMin: Math.max(0, Math.min(99999, Number(obj.chatStats?.msgsPerMin) || 0)),
      activeUsers: Math.max(0, Math.min(99999, Number(obj.chatStats?.activeUsers) || 0))
    };

    const latestAlert = obj.latestAlert && typeof obj.latestAlert === 'object'
      ? {
          code: sanitizeText(obj.latestAlert.code || 'ALERTA', 30),
          text: sanitizeText(obj.latestAlert.text || '', 140)
        }
      : null;

    return { totalViewers, radarTop, chatStats, latestAlert };
  } catch {
    return null;
  }
}

/**
 * Neutraliza inyección de fórmulas en exportación CSV (=, +, -, @, tab, CR).
 */
export function sanitizeCsvCell(val) {
  const str = sanitizeText(val, 500);
  const needsPrefix = /^[=+\-@\t\r]/.test(str);
  const safe = needsPrefix ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function sanitizeFilename(name, fallback = 'export') {
  const clean = String(name || fallback).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50);
  return clean || fallback;
}

/**
 * Batería de pruebas de regresión XSS (3.1.l) ejecutable en consola.
 */
export function runSecuritySelfTest() {
  const xssMsg = sanitizeChatMessage({
    platform: 'twitch',
    username: '"><svg onload=alert(1)>',
    text: '<img src=x onerror=alert(1)>'
  });
  const badSlug = parseSingleStreamToken('https://kick.com/../../x');
  const badProto = parseSingleStreamToken('javascript:alert(1)');
  const badChars = parseSingleStreamToken('https://twitch.tv/canal&foo bar');

  const node = h('div', { onClick: 'alert(1)', style: 'color:red' }, xssMsg.text);
  const passed =
    xssMsg.text === '<img src=x onerror=alert(1)>' &&
    node.innerHTML === '&lt;img src=x onerror=alert(1)&gt;' &&
    !node.hasAttribute('onclick') &&
    !node.hasAttribute('style') &&
    !badSlug.ok &&
    !badProto.ok &&
    !badChars.ok;

  return { passed, xssMsg, badSlug, badProto, badChars };
}

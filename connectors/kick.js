import { STATUS, store, setDiagnostic, getSavedKickChatId, saveKickChatId } from '../state.js';
import { SAFE_REGEX, sanitizeChatMessage, sanitizeText } from '../security.js';

const PUSHER_WS_URL = 'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false';
const KICK_EMOTE_RE = /\[emote:([A-Za-z0-9_-]{1,64}):([^\]]{1,30})\]/g;

function buildKickMessageParts(rawText) {
  const cleanText = String(rawText || '');
  const parts = [];
  let lastIdx = 0;
  let match;
  KICK_EMOTE_RE.lastIndex = 0;

  while ((match = KICK_EMOTE_RE.exec(cleanText)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ type: 'text', value: cleanText.slice(lastIdx, match.index) });
    }
    parts.push({
      type: 'emote',
      url: `https://files.kick.com/emotes/${encodeURIComponent(match[1])}/fullsize`,
      code: match[2]
    });
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < cleanText.length) {
    parts.push({ type: 'text', value: cleanText.slice(lastIdx) });
  }

  return parts.length ? parts : [{ type: 'text', value: cleanText }];
}

function detectKickRole(sender) {
  const badges = Array.isArray(sender?.identity?.badges) ? sender.identity.badges : [];
  for (const b of badges) {
    const t = String(b?.type || '').toLowerCase();
    if (t === 'broadcaster') return 'broadcaster';
    if (t === 'moderator') return 'moderator';
  }
  return null;
}

function extractChatroomId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const candidate =
    obj.chatroomId ??
    obj.chatroom_id ??
    obj.chatId ??
    obj.chatroom?.id ??
    obj.data?.chatroom?.id ??
    obj.id;
  const num = Number(candidate);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export class KickConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.connectTimeout = null;
    this.backoffMs = 1500;
    this.closed = false;
    this.apiOk = false;
    this.chatroomId = getSavedKickChatId(source.slug);
    this.seenMessageIds = new Set();
  }

  async start() {
    this.closed = false;
    const slug = String(this.source.slug || '').toLowerCase();
    if (!SAFE_REGEX.kick.test(slug)) {
      this.source.status = STATUS.ERROR;
      this.source.errorCause = 'Canal de Kick no válido';
      this.cb.onStateChange();
      return;
    }

    this.source.slug = slug;
    this.source.status = STATUS.CONECTANDO;
    this.cb.onStateChange();

    await this.resolveChannel(false);

    if (!this.chatroomId) {
      this.chatroomId = await this.fetchChatroomIdDirect(slug);
      if (this.chatroomId) saveKickChatId(slug, this.chatroomId);
    }

    if (this.chatroomId) {
      this.connectPusher(this.chatroomId);
    } else {
      setDiagnostic(`${this.source.id}:chat`, {
        name: `Kick Chat (${slug})`,
        status: STATUS.ERROR,
        errorCause: 'No se encontró ID de sala de chat en Kick',
        retryFn: () => this.start()
      });
      this.cb.onStateChange();
    }

    this.pollTimer = setInterval(() => {
      if (!this.closed) this.resolveChannel(true);
    }, 45000);
  }

  stop() {
    this.closed = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectTimeout);
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  setManualChatroomId(id) {
    const numericId = Number(id);
    if (!Number.isInteger(numericId) || numericId <= 0) return;
    this.chatroomId = numericId;
    saveKickChatId(this.source.slug, numericId);
    this.connectPusher(numericId);
  }

  async fetchChatroomIdDirect(slug) {
    const endpoints = [
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/chatroom`,
      `https://kick.com/api/v1/channels/${encodeURIComponent(slug)}`,
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) continue;
        const json = await res.json();
        const cid = extractChatroomId(json);
        if (cid) return cid;
      } catch {
        // Probar siguiente endpoint
      }
    }
    return null;
  }

  async resolveChannel(isPoll = false) {
    const slug = this.source.slug;
    if (!SAFE_REGEX.kick.test(slug)) return;
    const diagKey = `${this.source.id}:api`;
    let resolved = null;
    let lastErr = '';
    const t0 = performance.now();

    if (store.config.workerUrl) {
      try {
        const base = store.config.workerUrl.replace(/\/$/, '');
        const res = await fetch(`${base}/kick/resolve?slug=${encodeURIComponent(slug)}`, {
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) throw new Error(`Worker HTTP ${res.status}`);
        resolved = await res.json();
      } catch (err) {
        lastErr = `Worker: ${err.message}`;
      }
    }

    const workerChatId = extractChatroomId(resolved);
    if (!resolved || !resolved.playbackUrl || !workerChatId) {
      try {
        const res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10000)
        });
        if (res.ok) {
          const raw = await res.json();
          resolved = {
            chatroomId: extractChatroomId(raw) || workerChatId || null,
            channelId: raw?.id || resolved?.channelId || null,
            live: Boolean(raw?.livestream) || Boolean(resolved?.live),
            title: raw?.livestream?.session_title || resolved?.title || raw?.user?.username || slug,
            viewers: raw?.livestream ? Number(raw.livestream.viewer_count) : (resolved?.viewers ?? null),
            startedAt: raw?.livestream?.created_at ? Date.parse(raw.livestream.created_at) : (resolved?.startedAt || null),
            playbackUrl: raw?.playback_url || resolved?.playbackUrl || null
          };
        } else if (!resolved) {
          throw new Error(`Kick API v2 HTTP ${res.status}`);
        }
      } catch (err) {
        if (!resolved) {
          lastErr = lastErr ? `${lastErr} | Directo: ${err.message}` : err.message;
        }
      }
    }

    if (resolved) {
      this.apiOk = true;
      this.source.lastLatencyMs = Math.round(performance.now() - t0);
      this.source.displayName = sanitizeText(slug, 60);
      this.source.live = Boolean(resolved.live);
      this.source.title = sanitizeText(
        resolved.title || (resolved.live ? `En vivo: ${slug}` : 'Canal offline'),
        140
      );
      if (typeof resolved.viewers === 'number' && !Number.isNaN(resolved.viewers)) {
        this.source.viewers = Math.max(0, resolved.viewers);
      }
      if (resolved.startedAt) this.source.startedAt = resolved.startedAt;

      const cid = extractChatroomId(resolved) || this.chatroomId;
      if (cid) {
        this.chatroomId = cid;
        saveKickChatId(slug, cid);
      }

      if (resolved.playbackUrl && this.source.playbackUrl !== resolved.playbackUrl) {
        this.source.playbackUrl = resolved.playbackUrl;
      }
      this.source.status = STATUS.OK;
      this.source.errorCause = '';

      if (!isPoll) {
        this.cb.onPlaybackReady(this.source);
      }
      if (this.chatroomId && !this.ws) {
        this.connectPusher(this.chatroomId);
      }

      setDiagnostic(diagKey, {
        name: `Kick API (${slug})`,
        status: STATUS.OK,
        lastResponse: `${resolved.live ? 'EN VIVO' : 'Offline'} · Sala: #${this.chatroomId || '—'} · ${this.source.lastLatencyMs} ms`,
        retryFn: () => this.resolveChannel(false)
      });
    } else if (!this.apiOk) {
      this.source.status = STATUS.ERROR;
      this.source.errorCause = 'No se pudo conectar con Kick API.';
      setDiagnostic(diagKey, {
        name: `Kick API (${slug})`,
        status: STATUS.ERROR,
        errorCause: lastErr || 'Bloqueo en Kick API',
        retryFn: () => this.resolveChannel(false)
      });
    }

    this.cb.onStateChange();
  }

  connectPusher(chatroomId) {
    const cid = Number(chatroomId);
    if (this.closed || !Number.isInteger(cid) || cid <= 0) return;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }

    const slug = this.source.slug;
    const diagKey = `${this.source.id}:chat`;
    this.source.chatStatus = STATUS.CONECTANDO;
    setDiagnostic(diagKey, {
      name: `Kick Chat (${slug} · sala #${cid})`,
      status: STATUS.CONECTANDO,
      lastResponse: 'Conectando al WebSocket de chat...',
      retryFn: () => this.connectPusher(cid)
    });
    this.cb.onStateChange();

    clearTimeout(this.connectTimeout);
    this.connectTimeout = setTimeout(() => {
      if (this.source.chatStatus !== STATUS.OK && !this.closed) {
        this.scheduleReconnect(cid);
      }
    }, 12000);

    try {
      this.ws = new WebSocket(PUSHER_WS_URL);
    } catch (err) {
      this.source.chatStatus = STATUS.ERROR;
      setDiagnostic(diagKey, {
        name: `Kick Chat (${slug})`,
        status: STATUS.ERROR,
        errorCause: `WebSocket bloqueado (${err.message})`,
        retryFn: () => this.connectPusher(cid)
      });
      this.cb.onStateChange();
      return;
    }

    this.ws.onmessage = (event) => {
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }

      if (frame.event === 'pusher:connection_established') {
        this.ws.send(JSON.stringify({
          event: 'pusher:subscribe',
          data: { channel: `chatrooms.${cid}.v2` }
        }));
        this.ws.send(JSON.stringify({
          event: 'pusher:subscribe',
          data: { channel: `chatrooms.${cid}` }
        }));
      } else if (frame.event === 'pusher_internal:subscription_succeeded') {
        clearTimeout(this.connectTimeout);
        this.backoffMs = 1500;
        this.source.chatStatus = STATUS.OK;
        if (this.apiOk) {
          this.source.status = STATUS.OK;
          this.source.errorCause = '';
        }
        setDiagnostic(diagKey, {
          name: `Kick Chat (${slug} · sala #${cid})`,
          status: STATUS.OK,
          lastResponse: `Chat conectado en vivo (sala #${cid})`,
          retryFn: () => this.connectPusher(cid)
        });
        this.cb.onStateChange();
      } else if (frame.event === 'pusher:error' || frame.event === 'pusher:subscription_error') {
        this.source.chatStatus = STATUS.ERROR;
        setDiagnostic(diagKey, {
          name: `Kick Chat (${slug} · sala #${cid})`,
          status: STATUS.ERROR,
          errorCause: 'Kick rechazó la suscripción al chat',
          retryFn: () => this.connectPusher(cid)
        });
        this.cb.onStateChange();
      } else if (frame.event === 'pusher:ping') {
        this.ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
      } else if (
        frame.event === 'App\\Events\\ChatMessageEvent' ||
        frame.event === 'App\\Events\\ChatMessageSentEvent' ||
        String(frame.event || '').includes('ChatMessage')
      ) {
        const msg = this.parseKickMessage(frame.data);
        if (msg) this.cb.onChatMessage(msg);
      }
    };

    this.ws.onerror = () => {
      this.source.chatStatus = STATUS.ERROR;
      setDiagnostic(diagKey, {
        name: `Kick Chat (${slug} · sala #${cid})`,
        status: STATUS.ERROR,
        errorCause: 'Error de red en WebSocket Kick',
        retryFn: () => this.connectPusher(cid)
      });
      this.cb.onStateChange();
    };

    this.ws.onclose = () => {
      this.ws = null;
      if (this.closed) return;
      this.scheduleReconnect(cid);
    };
  }

  scheduleReconnect(cid) {
    clearTimeout(this.reconnectTimer);
    const wait = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
    this.reconnectTimer = setTimeout(() => this.connectPusher(cid), wait);
  }

  parseKickMessage(rawData) {
    try {
      const payload = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
      const msgId = String(payload?.id || `${Date.now()}-${Math.random()}`);
      if (this.seenMessageIds.has(msgId)) return null;
      this.seenMessageIds.add(msgId);
      if (this.seenMessageIds.size > 400) {
        const oldest = this.seenMessageIds.values().next().value;
        this.seenMessageIds.delete(oldest);
      }

      const sender = payload?.sender || payload?.user || {};
      const username = sender.username || 'KickUser';
      const color = sender.identity?.color || '#53fc18';
      const content = String(payload?.content || payload?.message || '');

      const emotes = [];
      KICK_EMOTE_RE.lastIndex = 0;
      let m;
      while ((m = KICK_EMOTE_RE.exec(content)) !== null) {
        emotes.push({ id: m[1], code: m[2] });
      }

      const baseMsg = sanitizeChatMessage({
        id: msgId,
        sourceId: this.source.id,
        platform: 'kick',
        userId: `kc:${sender.id || username.toLowerCase()}`,
        username,
        color,
        text: content,
        emotes,
        timestamp: Date.now()
      });

      if (!baseMsg) return null;
      baseMsg.parts = buildKickMessageParts(content);
      baseMsg.role = detectKickRole(sender);
      return baseMsg;
    } catch {
      return null;
    }
  }
}

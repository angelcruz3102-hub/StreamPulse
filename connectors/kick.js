import { STATUS, store, setDiagnostic, getSavedKickChatId, saveKickChatId } from '../state.js';

const PUSHER_WS_URL = 'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false';

export class KickConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.connectTimeout = null;
    this.backoffMs = 1000;
    this.closed = false;
    this.chatroomId = getSavedKickChatId(source.slug);
  }

  async start() {
    this.closed = false;
    this.source.status = STATUS.CONECTANDO;
    this.cb.onStateChange();

    await this.resolveChannel();

    if (this.chatroomId) {
      this.connectPusher(this.chatroomId);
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
    if (!numericId || Number.isNaN(numericId)) return;
    this.chatroomId = numericId;
    saveKickChatId(this.source.slug, numericId);
    this.source.needsManualKickId = false;
    this.connectPusher(numericId);
  }

  async resolveChannel(isPoll = false) {
    const slug = this.source.slug;
    const diagKey = `${this.source.id}:api`;
    let resolved = null;
    let lastErr = '';

    // 1. Intentar primero mediante Cloudflare Worker configurado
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

    // 2. Fallback directo a kick.com/api/v2/channels/{slug} (puede fallar por Cloudflare)
    if (!resolved) {
      try {
        const res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) throw new Error(`Kick API v2 HTTP ${res.status} (bloqueo Cloudflare/CORS)`);
        const raw = await res.json();
        resolved = {
          chatroomId: raw?.chatroom?.id || null,
          channelId: raw?.id || null,
          live: Boolean(raw?.livestream),
          title: raw?.livestream?.session_title || raw?.user?.username || slug,
          viewers: raw?.livestream ? Number(raw.livestream.viewer_count) : null,
          startedAt: raw?.livestream?.created_at ? Date.parse(raw.livestream.created_at) : null,
          playbackUrl: raw?.playback_url || null
        };
      } catch (err) {
        lastErr = lastErr ? `${lastErr} | Directo: ${err.message}` : err.message;
      }
    }

    if (resolved) {
      this.source.displayName = slug;
      this.source.live = Boolean(resolved.live);
      this.source.title = resolved.title || (resolved.live ? `En vivo: ${slug}` : 'Canal offline');
      if (typeof resolved.viewers === 'number' && !Number.isNaN(resolved.viewers)) {
        this.source.viewers = resolved.viewers;
      }
      if (resolved.startedAt) this.source.startedAt = resolved.startedAt;

      if (resolved.chatroomId && !this.chatroomId) {
        this.chatroomId = Number(resolved.chatroomId);
        saveKickChatId(slug, this.chatroomId);
      }

      if (resolved.playbackUrl && !isPoll && this.source.playbackUrl !== resolved.playbackUrl) {
        this.source.playbackUrl = resolved.playbackUrl;
        this.cb.onPlaybackReady(this.source);
      }

      this.source.needsManualKickId = !this.chatroomId;
      this.source.status = this.chatroomId ? STATUS.OK : STATUS.ERROR;
      if (!this.chatroomId) {
        this.source.errorCause = 'Falta Chatroom ID de Kick (Cloudflare bloqueó el endpoint)';
      } else {
        this.source.errorCause = '';
      }

      setDiagnostic(diagKey, {
        name: `Kick API (${slug})`,
        status: STATUS.OK,
        lastResponse: resolved.live ? `EN VIVO (${resolved.viewers ?? '?'} viewers)` : 'Offline',
        retryFn: () => this.resolveChannel()
      });
    } else {
      // Si ya tenemos chatroomId manual guardado, degradamos elegantemente
      if (this.chatroomId) {
        this.source.needsManualKickId = false;
        setDiagnostic(diagKey, {
          name: `Kick API (${slug})`,
          status: STATUS.ERROR,
          errorCause: `${lastErr} (usando Chatroom ID ${this.chatroomId} guardado)`,
          retryFn: () => this.resolveChannel()
        });
      } else {
        this.source.needsManualKickId = true;
        this.source.status = STATUS.ERROR;
        this.source.errorCause = 'Cloudflare bloqueó Kick API. Configura Worker o pega el ID del chat.';
        setDiagnostic(diagKey, {
          name: `Kick API (${slug})`,
          status: STATUS.ERROR,
          errorCause: lastErr || 'Bloqueo CORS/Cloudflare en Kick',
          retryFn: () => this.resolveChannel()
        });
      }
    }

    this.cb.onStateChange();
  }

  connectPusher(chatroomId) {
    if (this.closed || !chatroomId) return;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
    }

    const slug = this.source.slug;
    const diagKey = `${this.source.id}:chat`;
    this.source.chatStatus = STATUS.CONECTANDO;
    this.cb.onStateChange();

    setDiagnostic(diagKey, {
      name: `Kick Pusher Chat (${slug} #${chatroomId})`,
      status: STATUS.CONECTANDO,
      lastResponse: 'Conectando a ws-us2.pusher.com...',
      retryFn: () => this.connectPusher(chatroomId)
    });

    clearTimeout(this.connectTimeout);
    this.connectTimeout = setTimeout(() => {
      if (this.source.chatStatus !== STATUS.OK) {
        this.source.chatStatus = STATUS.ERROR;
        this.source.status = STATUS.ERROR;
        this.source.errorCause = `Timeout 12s suscribiendo a chatrooms.${chatroomId}.v2`;
        setDiagnostic(diagKey, {
          name: `Kick Pusher Chat (${slug})`,
          status: STATUS.ERROR,
          errorCause: 'Timeout 12s esperando confirmación de suscripción Pusher',
          retryFn: () => this.connectPusher(chatroomId)
        });
        this.cb.onStateChange();
      }
    }, 12000);

    try {
      this.ws = new WebSocket(PUSHER_WS_URL);
    } catch (err) {
      this.handlePusherError(`Error creando WebSocket Pusher: ${err.message}`);
      return;
    }

    this.ws.onmessage = (event) => {
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }

      if (frame.event === 'pusher:connection_established') {
        this.ws.send(JSON.stringify({
          event: 'pusher:subscribe',
          data: {
            auth: '',
            channel: `chatrooms.${chatroomId}.v2`
          }
        }));
      } else if (frame.event === 'pusher_internal:subscription_succeeded') {
        clearTimeout(this.connectTimeout);
        this.backoffMs = 1000;
        this.source.chatStatus = STATUS.OK;
        this.source.status = STATUS.OK;
        this.source.errorCause = '';
        setDiagnostic(diagKey, {
          name: `Kick Pusher Chat (${slug} #${chatroomId})`,
          status: STATUS.OK,
          lastResponse: `Suscrito a chatrooms.${chatroomId}.v2`,
          retryFn: () => this.connectPusher(chatroomId)
        });
        this.cb.onStateChange();
      } else if (frame.event === 'pusher:ping') {
        this.ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
      } else if (frame.event === 'App\\Events\\ChatMessageEvent') {
        const msg = this.parseKickMessage(frame.data);
        if (msg) this.cb.onChatMessage(msg);
      }
    };

    this.ws.onerror = () => {
      this.handlePusherError('Error en WebSocket Pusher de Kick');
    };

    this.ws.onclose = () => {
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      const wait = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30000);
      this.reconnectTimer = setTimeout(() => this.connectPusher(chatroomId), wait);
    };
  }

  handlePusherError(cause) {
    clearTimeout(this.connectTimeout);
    this.source.chatStatus = STATUS.ERROR;
    this.source.status = STATUS.ERROR;
    this.source.errorCause = cause;
    setDiagnostic(`${this.source.id}:chat`, {
      name: `Kick Pusher Chat (${this.source.slug})`,
      status: STATUS.ERROR,
      errorCause: cause,
      retryFn: () => this.connectPusher(this.chatroomId)
    });
    this.cb.onStateChange();
  }

  parseKickMessage(rawData) {
    try {
      const payload = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
      const sender = payload?.sender || {};
      const username = sender.username || 'KickUser';
      const color = sender.identity?.color || '#53fc18';
      const content = String(payload?.content || '');

      return {
        id: payload?.id || `${Date.now()}-${Math.random()}`,
        sourceId: this.source.id,
        platform: 'kick',
        userId: `kc:${sender.id || username.toLowerCase()}`,
        username,
        color,
        text: content,
        emotes: [],
        timestamp: Date.now()
      };
    } catch {
      return null;
    }
  }
}

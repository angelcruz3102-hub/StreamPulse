import { STATUS, store, setDiagnostic, getSavedKickChatId, saveKickChatId } from '../state.js';

const PUSHER_HOSTS = [
  'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false',
  'wss://ws-us3.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false'
];

export class KickConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.connectTimeout = null;
    this.backoffMs = 1000;
    this.hostIndex = 0;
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

    // Si el Worker no trajo playbackUrl o chatroomId, intentar directo desde el navegador
    if (!resolved || !resolved.playbackUrl || !resolved.chatroomId) {
      try {
        const res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10000)
        });
        if (res.ok) {
          const raw = await res.json();
          resolved = {
            chatroomId: raw?.chatroom?.id || resolved?.chatroomId || null,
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

      if (resolved.playbackUrl && this.source.playbackUrl !== resolved.playbackUrl) {
        this.source.playbackUrl = resolved.playbackUrl;
      }

      if (!isPoll) {
        this.cb.onPlaybackReady(this.source);
      }

      this.source.needsManualKickId = !this.chatroomId;
      if (!this.chatroomId) {
        this.source.status = STATUS.ERROR;
        this.source.errorCause = 'Falta Chatroom ID de Kick (pega el ID numérico del chat)';
      } else if (this.source.chatStatus === STATUS.OK) {
        this.source.status = STATUS.OK;
        this.source.errorCause = '';
      }

      setDiagnostic(diagKey, {
        name: `Kick API (${slug})`,
        status: STATUS.OK,
        lastResponse: `${resolved.live ? 'EN VIVO' : 'Offline'} · ChatID: ${this.chatroomId || '—'} · HLS: ${this.source.playbackUrl ? 'Sí' : 'Embed'}`,
        retryFn: () => this.resolveChannel()
      });
    } else if (!this.chatroomId) {
      this.source.needsManualKickId = true;
      this.source.status = STATUS.ERROR;
      this.source.errorCause = 'No se pudo obtener el Chatroom ID de Kick. Pégalo abajo.';
      setDiagnostic(diagKey, {
        name: `Kick API (${slug})`,
        status: STATUS.ERROR,
        errorCause: lastErr || 'Bloqueo en Kick API',
        retryFn: () => this.resolveChannel()
      });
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
    const wsUrl = PUSHER_HOSTS[this.hostIndex % PUSHER_HOSTS.length];
    this.source.chatStatus = STATUS.CONECTANDO;
    this.cb.onStateChange();

    setDiagnostic(diagKey, {
      name: `Kick Chat (${slug} · sala #${chatroomId})`,
      status: STATUS.CONECTANDO,
      lastResponse: `Conectando a ${new URL(wsUrl).hostname}...`,
      retryFn: () => this.connectPusher(chatroomId)
    });

    clearTimeout(this.connectTimeout);
    this.connectTimeout = setTimeout(() => {
      if (this.source.chatStatus !== STATUS.OK) {
        if (this.hostIndex === 0) {
          this.hostIndex = 1;
          this.connectPusher(chatroomId);
          return;
        }
        this.handlePusherError(`Timeout 12s en sala #${chatroomId}`);
      }
    }, 6000);

    try {
      this.ws = new WebSocket(wsUrl);
    } catch (err) {
      this.handlePusherError(`WebSocket bloqueado: ${err.message}`);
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
          data: { auth: '', channel: `chatrooms.${chatroomId}.v2` }
        }));
      } else if (frame.event === 'pusher_internal:subscription_succeeded') {
        clearTimeout(this.connectTimeout);
        this.backoffMs = 1000;
        this.source.chatStatus = STATUS.OK;
        this.source.status = STATUS.OK;
        this.source.errorCause = '';
        setDiagnostic(diagKey, {
          name: `Kick Chat (${slug} · sala #${chatroomId})`,
          status: STATUS.OK,
          lastResponse: `Conectado a chatrooms.${chatroomId}.v2`,
          retryFn: () => this.connectPusher(chatroomId)
        });
        this.cb.onStateChange();
      } else if (frame.event === 'pusher:error') {
        const msg = frame.data?.message || JSON.stringify(frame.data);
        this.handlePusherError(`Pusher error: ${msg}`);
      } else if (frame.event === 'pusher:ping') {
        this.ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
      } else if (
        frame.event === 'App\\Events\\ChatMessageEvent' ||
        frame.event === 'App\\Events\\ChatMessageSentEvent'
      ) {
        const msg = this.parseKickMessage(frame.data);
        if (msg) this.cb.onChatMessage(msg);
      }
    };

    this.ws.onerror = () => {
      this.handlePusherError('Error de red en WebSocket Pusher');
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
      name: `Kick Chat (${this.source.slug})`,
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

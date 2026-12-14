import { STATUS, store, setDiagnostic } from '../state.js';
import { SAFE_REGEX, sanitizeChatMessage, sanitizeText } from '../security.js';

export class YouTubeConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.pollTimer = null;
    this.chatTimer = null;
    this.closed = false;
    this.liveChatId = null;
    this.pageToken = '';
    this.seenMessageIds = new Set();
    this.apiUnavailableNotified = false;
  }

  getWorkerBase() {
    return (store.config.workerUrl || '/api').replace(/\/$/, '');
  }

  async start() {
    this.closed = false;
    this.source.status = STATUS.CONECTANDO;
    this.cb.onStateChange();

    await this.resolveStream(false);

    this.pollTimer = setInterval(() => {
      if (!this.closed) this.resolveStream(true);
    }, 35000);
  }

  stop() {
    this.closed = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.chatTimer);
  }

  async resolveStream(isPoll = false) {
    const diagKey = `${this.source.id}:api`;
    const base = this.getWorkerBase();

    try {
      const params = new URLSearchParams();
      if (this.source.videoId && SAFE_REGEX.ytVideo.test(this.source.videoId)) {
        params.set('videoId', this.source.videoId);
      } else if (this.source.handle && SAFE_REGEX.ytHandle.test(this.source.handle)) {
        params.set('handle', this.source.handle);
      } else if (this.source.slug && SAFE_REGEX.ytHandle.test(this.source.slug)) {
        params.set('handle', this.source.slug);
      } else {
        throw new Error('Identificador de YouTube inválido');
      }

      const res = await fetch(`${base}/youtube/resolve?${params.toString()}`, {
        signal: AbortSignal.timeout(12000)
      });
      const data = await res.json();

      if (!res.ok || data.noApiKey || data.degraded || data.error) {
        if (this.source.videoId) {
          this.handleVideoOnlyMode(isPoll, data?.error || 'API de YouTube sin habilitar');
          return;
        }
        throw new Error(data?.error || `HTTP ${res.status}`);
      }

      if (data.videoId && SAFE_REGEX.ytVideo.test(data.videoId)) {
        this.source.videoId = data.videoId;
      }
      this.source.live = Boolean(data.live);
      this.source.title = sanitizeText(data.title || 'Directo en YouTube', 140);
      this.source.displayName = sanitizeText(data.channelTitle || data.displayName || this.source.slug, 60);
      this.source.viewers = typeof data.viewers === 'number' ? data.viewers : null;
      this.source.startedAt = typeof data.startedAt === 'number'
        ? data.startedAt
        : (data.startedAt ? Date.parse(data.startedAt) : null);
      this.source.ytNoApiKey = false;
      this.source.status = STATUS.OK;
      this.source.errorCause = '';

      if (!isPoll) {
        this.cb.onPlaybackReady(this.source);
      }

      setDiagnostic(diagKey, {
        name: `YouTube API (${this.source.displayName})`,
        status: STATUS.OK,
        lastResponse: `${this.source.live ? 'EN VIVO' : 'Offline'} · Espectadores: ${this.source.viewers ?? '—'}`,
        retryFn: () => this.resolveStream(false)
      });

      const chatId = data.activeLiveChatId || data.liveChatId;
      if (chatId && SAFE_REGEX.ytChat.test(chatId) && !this.chatTimer) {
        this.liveChatId = chatId;
        this.pollChat();
      }
    } catch (err) {
      if (this.source.videoId) {
        this.handleVideoOnlyMode(isPoll, err.message);
        return;
      }
      this.source.status = STATUS.ERROR;
      this.source.errorCause = `No se encontró directo activo en YouTube (${sanitizeText(err.message, 80)})`;
      setDiagnostic(diagKey, {
        name: `YouTube (${this.source.slug})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.resolveStream(false)
      });
    }

    this.cb.onStateChange();
  }

  handleVideoOnlyMode(isPoll, note) {
    this.source.ytNoApiKey = true;
    this.source.status = STATUS.OK;
    this.source.errorCause = '';
    if (!isPoll) {
      this.cb.onPlaybackReady(this.source);
    }
    if (!this.apiUnavailableNotified && typeof this.cb.onSystemNotice === 'function') {
      this.apiUnavailableNotified = true;
      this.cb.onSystemNotice(
        'YouTube conectado en video. Activa "YouTube Data API v3" en Google Cloud Console para leer sus mensajes dentro del chat unificado.'
      );
    }
    setDiagnostic(`${this.source.id}:api`, {
      name: `YouTube (${this.source.displayName || this.source.slug})`,
      status: STATUS.OK,
      lastResponse: `Video activo · Chat API pendiente (${sanitizeText(note, 70)})`,
      retryFn: () => this.resolveStream(false)
    });
    this.cb.onStateChange();
  }

  async pollChat() {
    if (this.closed || !this.liveChatId || !SAFE_REGEX.ytChat.test(this.liveChatId)) return;
    const base = this.getWorkerBase();

    try {
      const params = new URLSearchParams({ chatId: this.liveChatId });
      if (this.pageToken) params.set('pageToken', this.pageToken);

      const res = await fetch(`${base}/youtube/chat?${params.toString()}`, {
        signal: AbortSignal.timeout(10000)
      });
      const data = await res.json();

      if (!res.ok || data.noApiKey || data.degraded || data.error) {
        this.handleVideoOnlyMode(false, data?.error || 'Chat API no disponible');
        return;
      }

      const isFirstBatch = !this.pageToken;
      if (typeof data.nextPageToken === 'string') this.pageToken = data.nextPageToken;

      const items = Array.isArray(data.items) ? data.items : [];
      const slice = isFirstBatch ? items.slice(-15) : items;

      for (const item of slice) {
        if (!item?.id || this.seenMessageIds.has(item.id)) continue;
        this.seenMessageIds.add(item.id);
        if (this.seenMessageIds.size > 600) {
          const firstKey = this.seenMessageIds.values().next().value;
          this.seenMessageIds.delete(firstKey);
        }

        const snippet = item.snippet || {};
        const author = item.authorDetails || {};
        const text = snippet.displayMessage || '';
        if (!text) continue;

        const color = author.isChatOwner
          ? '#facc15'
          : author.isChatModerator
            ? '#38bdf8'
            : '#f87171';

        const safeMsg = sanitizeChatMessage({
          id: item.id,
          sourceId: this.source.id,
          platform: 'youtube',
          userId: `yt:${author.channelId || author.displayName || 'user'}`,
          username: author.displayName || 'YouTubeUser',
          color,
          text,
          emotes: [],
          timestamp: snippet.publishedAt ? Date.parse(snippet.publishedAt) : Date.now()
        });

        if (safeMsg) {
          safeMsg.parts = [{ type: 'text', value: safeMsg.text }];
          safeMsg.role = author.isChatOwner ? 'broadcaster' : author.isChatModerator ? 'moderator' : null;
          this.cb.onChatMessage(safeMsg);
        }
      }

      const waitMs = Math.max(6000, Number(data.pollingIntervalMillis) || 6000);
      this.chatTimer = setTimeout(() => this.pollChat(), waitMs);
    } catch {
      this.chatTimer = setTimeout(() => this.pollChat(), 8000);
    }
  }
}

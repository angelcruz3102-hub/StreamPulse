import { STATUS, store, setDiagnostic } from '../state.js';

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
  }

  getWorkerBase() {
    return (store.config.workerUrl || 'https://streampulse-worker.angel-j-r-f-c.workers.dev').replace(/\/$/, '');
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
      if (this.source.videoId) params.set('videoId', this.source.videoId);
      else if (this.source.handle) params.set('handle', this.source.handle);
      else params.set('handle', this.source.slug);

      const res = await fetch(`${base}/youtube/resolve?${params.toString()}`, {
        signal: AbortSignal.timeout(12000)
      });
      const data = await res.json();

      if (!res.ok || data.noApiKey || data.error) {
        if (this.source.videoId) {
          this.enableEmbedFallback(isPoll, data?.error || 'Modo reproductor oficial');
          return;
        }
        throw new Error(data?.error || `HTTP ${res.status}`);
      }

      if (data.videoId) this.source.videoId = data.videoId;
      this.source.live = Boolean(data.live);
      this.source.title = data.title || 'Directo en YouTube';
      this.source.displayName = data.channelTitle || this.source.slug;
      this.source.viewers = typeof data.viewers === 'number' ? data.viewers : null;
      this.source.startedAt = data.startedAt || null;
      this.source.ytNoApiKey = false;
      this.source.status = STATUS.OK;
      this.source.errorCause = '';

      if (!isPoll) {
        this.cb.onPlaybackReady(this.source);
      }

      setDiagnostic(diagKey, {
        name: `YouTube API (${this.source.displayName})`,
        status: STATUS.OK,
        lastResponse: `${this.source.live ? 'EN VIVO' : 'Offline'} · Viewers: ${this.source.viewers ?? '—'}`,
        retryFn: () => this.resolveStream(false)
      });

      if (data.activeLiveChatId && !this.chatTimer) {
        this.liveChatId = data.activeLiveChatId;
        this.pollChat();
      }
    } catch (err) {
      if (this.source.videoId) {
        this.enableEmbedFallback(isPoll, err.message);
        return;
      }
      this.source.status = STATUS.ERROR;
      this.source.errorCause = `No se encontró directo activo en YouTube (${err.message})`;
      setDiagnostic(diagKey, {
        name: `YouTube (${this.source.slug})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.resolveStream(false)
      });
    }

    this.cb.onStateChange();
  }

  enableEmbedFallback(isPoll, note) {
    this.source.ytNoApiKey = true;
    this.source.status = STATUS.OK;
    this.source.errorCause = '';
    if (!isPoll) {
      this.cb.onPlaybackReady(this.source);
    }
    setDiagnostic(`${this.source.id}:api`, {
      name: `YouTube (${this.source.displayName || this.source.slug})`,
      status: STATUS.OK,
      lastResponse: `Reproductor y chat oficial (${note})`,
      retryFn: () => this.resolveStream(false)
    });
    this.cb.onStateChange();
  }

  async pollChat() {
    if (this.closed || !this.liveChatId) return;
    const base = this.getWorkerBase();

    try {
      const params = new URLSearchParams({ chatId: this.liveChatId });
      if (this.pageToken) params.set('pageToken', this.pageToken);

      const res = await fetch(`${base}/youtube/chat?${params.toString()}`, {
        signal: AbortSignal.timeout(10000)
      });
      const data = await res.json();

      if (!res.ok || data.noApiKey || data.error) {
        this.enableEmbedFallback(false, data?.error || 'Cuota diaria alcanzada');
        return;
      }

      const isFirstBatch = !this.pageToken;
      if (data.nextPageToken) this.pageToken = data.nextPageToken;

      const items = Array.isArray(data.items) ? data.items : [];
      const slice = isFirstBatch ? items.slice(-12) : items;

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

        this.cb.onChatMessage({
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
      }

      const waitMs = Math.max(5000, Number(data.pollingIntervalMillis) || 5000);
      this.chatTimer = setTimeout(() => this.pollChat(), waitMs);
    } catch {
      this.chatTimer = setTimeout(() => this.pollChat(), 8000);
    }
  }
}

import { STATUS, store, setDiagnostic, trackYtQuota } from '../state.js';

const YT_API_BASE = 'https://www.googleapis.com/youtube/v3';

export class YouTubeConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.pollTimer = null;
    this.metaTimer = null;
    this.pageToken = null;
    this.activeLiveChatId = null;
    this.closed = false;
  }

  async start() {
    this.closed = false;
    this.source.status = STATUS.CONECTANDO;
    this.cb.onStateChange();

    // 1. Resolver título y canal real inmediato vía oEmbed (0 unidades de cuota)
    if (this.source.videoId) {
      await this.fetchOembed(this.source.videoId);
    }

    const apiKey = store.config.ytApiKey?.trim();
    if (!apiKey) {
      this.source.ytNoApiKey = true;
      this.source.status = this.source.videoId ? STATUS.OK : STATUS.ERROR;
      if (!this.source.videoId) {
        this.source.errorCause = 'Para enlaces @canal sin video ID, configura tu API Key de YouTube';
      }
      setDiagnostic(`${this.source.id}:yt`, {
        name: `YouTube (${this.source.displayName || this.source.slug})`,
        status: this.source.status,
        lastResponse: this.source.videoId
          ? 'Modo embed visual sin API Key (Radar de texto no incluye YouTube)'
          : 'Falta API Key para resolver @handle',
        errorCause: this.source.errorCause || '',
        retryFn: () => this.start()
      });
      this.cb.onPlaybackReady(this.source);
      this.cb.onStateChange();
      return;
    }

    this.source.ytNoApiKey = false;

    if (!this.source.videoId && this.source.handle) {
      await this.resolveHandleToVideoId(this.source.handle, apiKey);
    }

    if (!this.source.videoId) {
      this.source.status = STATUS.ERROR;
      this.source.errorCause = 'No se encontró un directo activo para este canal de YouTube';
      this.cb.onStateChange();
      return;
    }

    this.cb.onPlaybackReady(this.source);
    await this.fetchLiveDetails(apiKey);

    this.metaTimer = setInterval(() => {
      if (!this.closed) this.fetchLiveDetails(apiKey);
    }, 45000);
  }

  stop() {
    this.closed = true;
    clearTimeout(this.pollTimer);
    clearInterval(this.metaTimer);
  }

  async fetchOembed(videoId) {
    try {
      const target = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`, {
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const data = await res.json();
        this.source.title = data.title || `YouTube (${videoId})`;
        this.source.displayName = data.author_name || 'YouTube Live';
      }
    } catch { /* fallback silencioso */ }
  }

  async resolveHandleToVideoId(handle, apiKey) {
    // Evitamos search.list (100 unidades): usamos channels.list (1 u) + playlistItems.list (1 u)
    try {
      const cleanHandle = handle.startsWith('@') ? handle : `@${handle}`;
      const chRes = await fetch(
        `${YT_API_BASE}/channels?part=contentDetails,snippet&forHandle=${encodeURIComponent(cleanHandle)}&key=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      const q1 = trackYtQuota(1);
      this.cb.onQuotaUpdate(q1);
      if (!chRes.ok) throw new Error(`HTTP ${chRes.status} en channels.list`);
      const chJson = await chRes.json();
      const ch = chJson?.items?.[0];
      if (!ch) throw new Error('Canal @handle no encontrado');

      this.source.displayName = ch.snippet?.title || cleanHandle;
      const uploadsId = ch.contentDetails?.relatedPlaylists?.uploads;
      if (!uploadsId) return;

      const plRes = await fetch(
        `${YT_API_BASE}/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsId)}&maxResults=5&key=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      const q2 = trackYtQuota(1);
      this.cb.onQuotaUpdate(q2);
      if (!plRes.ok) return;
      const plJson = await plRes.json();
      const firstVid = plJson?.items?.[0]?.contentDetails?.videoId;
      if (firstVid) this.source.videoId = firstVid;
    } catch (err) {
      setDiagnostic(`${this.source.id}:yt`, {
        name: `YouTube (${handle})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.start()
      });
    }
  }

  async fetchLiveDetails(apiKey) {
    const vid = this.source.videoId;
    const diagKey = `${this.source.id}:yt`;

    try {
      const res = await fetch(
        `${YT_API_BASE}/videos?part=snippet,liveStreamingDetails&id=${encodeURIComponent(vid)}&key=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      const quota = trackYtQuota(1);
      this.cb.onQuotaUpdate(quota);

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.error?.message || `HTTP ${res.status}`);
      }

      const json = await res.json();
      const item = json?.items?.[0];
      if (!item) throw new Error('Video no encontrado o privado');

      this.source.title = item.snippet?.title || this.source.title;
      this.source.displayName = item.snippet?.channelTitle || this.source.displayName;

      const live = item.liveStreamingDetails || {};
      this.source.live = Boolean(live.actualStartTime && !live.actualEndTime);
      if (live.concurrentViewers !== undefined) {
        this.source.viewers = Number(live.concurrentViewers);
      }
      if (live.actualStartTime) {
        this.source.startedAt = Date.parse(live.actualStartTime);
      }

      this.source.status = STATUS.OK;
      this.source.errorCause = '';

      setDiagnostic(diagKey, {
        name: `YouTube API (${this.source.displayName})`,
        status: STATUS.OK,
        lastResponse: `${this.source.live ? 'EN VIVO' : 'VOD/Offline'} · Viewers: ${this.source.viewers ?? '—'}`,
        retryFn: () => this.fetchLiveDetails(apiKey)
      });

      if (live.activeLiveChatId && !this.activeLiveChatId) {
        this.activeLiveChatId = live.activeLiveChatId;
        this.pollLiveChat(apiKey);
      }
    } catch (err) {
      this.source.status = STATUS.ERROR;
      this.source.errorCause = err.message;
      setDiagnostic(diagKey, {
        name: `YouTube API (${this.source.displayName || vid})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.fetchLiveDetails(apiKey)
      });
    }

    this.cb.onStateChange();
  }

  async pollLiveChat(apiKey) {
    if (this.closed || !this.activeLiveChatId) return;

    const params = new URLSearchParams({
      liveChatId: this.activeLiveChatId,
      part: 'snippet,authorDetails',
      key: apiKey
    });
    if (this.pageToken) params.set('pageToken', this.pageToken);

    let nextWaitMs = 5000;

    try {
      const res = await fetch(`${YT_API_BASE}/liveChat/messages?${params.toString()}`, {
        signal: AbortSignal.timeout(12000)
      });
      const quota = trackYtQuota(5);
      this.cb.onQuotaUpdate(quota);

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.error?.message || `HTTP ${res.status}`);
      }

      const json = await res.json();
      this.pageToken = json.nextPageToken || this.pageToken;
      nextWaitMs = Math.max(2000, Number(json.pollingIntervalMillis) || 5000);
      this.source.chatStatus = STATUS.OK;

      for (const item of json.items || []) {
        const msgText = item.snippet?.displayMessage;
        if (!msgText) continue;
        this.cb.onChatMessage({
          id: item.id,
          sourceId: this.source.id,
          platform: 'youtube',
          userId: `yt:${item.authorDetails?.channelId || item.id}`,
          username: item.authorDetails?.displayName || 'YouTubeUser',
          color: item.authorDetails?.isChatModerator ? '#60a5fa' : '#f87171',
          text: msgText,
          emotes: [],
          timestamp: Date.parse(item.snippet?.publishedAt || new Date().toISOString())
        });
      }
    } catch (err) {
      this.source.chatStatus = STATUS.ERROR;
      setDiagnostic(`${this.source.id}:ytchat`, {
        name: `YouTube Chat (${this.source.displayName})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.pollLiveChat(apiKey)
      });
      nextWaitMs = 15000;
    }

    if (!this.closed) {
      this.pollTimer = setTimeout(() => this.pollLiveChat(apiKey), nextWaitMs);
    }
  }
}

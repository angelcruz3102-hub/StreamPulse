import { STATUS, store, setDiagnostic } from '../state.js';

const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

const ADAPTER_FLAGS = {
  enableDirectGql: true,
  enableDirectHls: true
};

export class TwitchConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.ws = null;
    this.metaTimer = null;
    this.reconnectTimer = null;
    this.connectTimeout = null;
    this.backoffMs = 1000;
    this.closed = false;
    this.broadcasterId = null;
  }

  async start() {
    this.closed = false;
    this.source.status = STATUS.CONECTANDO;
    this.cb.onStateChange();

    this.connectChat();
    await this.fetchMetadata();
    await this.resolvePlayback();

    this.metaTimer = setInterval(() => {
      if (!this.closed) this.fetchMetadata();
    }, 30000);
  }

  stop() {
    this.closed = true;
    clearInterval(this.metaTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectTimeout);
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  connectChat() {
    if (this.closed) return;
    const slug = this.source.slug;
    const diagKey = `${this.source.id}:chat`;

    setDiagnostic(diagKey, {
      name: `Twitch Chat (${slug})`,
      status: STATUS.CONECTANDO,
      lastResponse: 'Abriendo WebSocket IRC...',
      retryFn: () => this.connectChat()
    });

    clearTimeout(this.connectTimeout);
    this.connectTimeout = setTimeout(() => {
      if (this.source.chatStatus !== STATUS.OK) {
        this.source.chatStatus = STATUS.ERROR;
        this.source.errorCause = 'Timeout 12s conectando al chat de Twitch';
        setDiagnostic(diagKey, {
          name: `Twitch Chat (${slug})`,
          status: STATUS.ERROR,
          errorCause: 'Timeout de 12 s sin respuesta de irc-ws.chat.twitch.tv',
          retryFn: () => this.connectChat()
        });
        this.cb.onStateChange();
      }
    }, 12000);

    try {
      this.ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    } catch (err) {
      this.handleChatError(`Error creando WebSocket: ${err.message}`);
      return;
    }

    this.ws.onopen = () => {
      const nick = `justinfan${Math.floor(10000 + Math.random() * 89999)}`;
      this.ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      this.ws.send('PASS SCHMOOPIIE');
      this.ws.send(`NICK ${nick}`);
      this.ws.send(`JOIN #${slug}`);
    };

    this.ws.onmessage = (event) => {
      const lines = String(event.data).split('\r\n');
      for (const line of lines) {
        if (!line) continue;
        if (line.startsWith('PING')) {
          this.ws.send('PONG :tmi.twitch.tv');
          continue;
        }
        if (line.includes(' 366 ') || line.includes('JOIN #')) {
          clearTimeout(this.connectTimeout);
          this.backoffMs = 1000;
          this.source.chatStatus = STATUS.OK;
          if (this.source.status === STATUS.CONECTANDO) {
            this.source.status = STATUS.OK;
          }
          setDiagnostic(diagKey, {
            name: `Twitch Chat (${slug})`,
            status: STATUS.OK,
            lastResponse: `Conectado a #${slug}`,
            retryFn: () => this.connectChat()
          });
          this.cb.onStateChange();
        }
        if (line.includes(' PRIVMSG ')) {
          const parsed = this.parseIrcMessage(line);
          if (parsed) this.cb.onChatMessage(parsed);
        }
      }
    };

    this.ws.onerror = () => {
      this.handleChatError('Error de red en WebSocket IRC de Twitch');
    };

    this.ws.onclose = () => {
      if (this.closed) return;
      this.scheduleReconnect();
    };
  }

  handleChatError(cause) {
    clearTimeout(this.connectTimeout);
    this.source.chatStatus = STATUS.ERROR;
    this.source.errorCause = cause;
    setDiagnostic(`${this.source.id}:chat`, {
      name: `Twitch Chat (${this.source.slug})`,
      status: STATUS.ERROR,
      errorCause: cause,
      retryFn: () => this.connectChat()
    });
    this.cb.onStateChange();
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
    this.reconnectTimer = setTimeout(() => this.connectChat(), delay);
  }

  parseIrcMessage(raw) {
    let tagsPart = '';
    let rest = raw;
    if (raw.startsWith('@')) {
      const sp = raw.indexOf(' ');
      tagsPart = raw.slice(1, sp);
      rest = raw.slice(sp + 1);
    }

    const tags = {};
    if (tagsPart) {
      for (const kv of tagsPart.split(';')) {
        const eq = kv.indexOf('=');
        if (eq > -1) tags[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
    }

    const privIdx = rest.indexOf(' PRIVMSG ');
    if (privIdx === -1) return null;
    const msgIdx = rest.indexOf(' :', privIdx);
    if (msgIdx === -1) return null;

    const prefix = rest.slice(1, privIdx);
    const login = prefix.split('!')[0] || 'anon';
    const displayName = tags['display-name'] || login;
    const color = tags['color'] || '#a78bfa';
    const text = rest.slice(msgIdx + 2);
    const emotes = this.parseTwitchEmotes(tags['emotes'] || '');

    return {
      id: tags['id'] || `${Date.now()}-${Math.random()}`,
      sourceId: this.source.id,
      platform: 'twitch',
      userId: `tw:${login.toLowerCase()}`,
      username: displayName,
      color,
      text,
      emotes,
      timestamp: Date.now()
    };
  }

  parseTwitchEmotes(emoteTag) {
    if (!emoteTag) return [];
    const list = [];
    for (const group of emoteTag.split('/')) {
      const [emoteId, ranges] = group.split(':');
      if (!emoteId || !ranges) continue;
      for (const range of ranges.split(',')) {
        const [start, end] = range.split('-').map(Number);
        if (!Number.isNaN(start) && !Number.isNaN(end)) {
          list.push({
            start,
            end,
            url: `https://static-cdn.jtvnw.net/emoticons/v2/${emoteId}/default/dark/1.0`
          });
        }
      }
    }
    return list.sort((a, b) => a.start - b.start);
  }

  async fetchMetadata() {
    const slug = this.source.slug;
    const diagKey = `${this.source.id}:meta`;
    const query = {
      query: `query($login:String!){user(login:$login){id displayName stream{id title viewersCount createdAt game{name}}}}`,
      variables: { login: slug }
    };

    try {
      let user = null;
      if (ADAPTER_FLAGS.enableDirectGql) {
        const res = await fetch(TWITCH_GQL_URL, {
          method: 'POST',
          headers: {
            'Client-ID': TWITCH_CLIENT_ID,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(query),
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        user = json?.data?.user;
      }

      if (!user && store.config.workerUrl) {
        const wRes = await fetch(`${store.config.workerUrl.replace(/\/$/, '')}/twitch/meta?channel=${encodeURIComponent(slug)}`, {
          signal: AbortSignal.timeout(12000)
        });
        if (wRes.ok) user = await wRes.json();
      }

      if (!user) throw new Error('Canal no encontrado en Twitch');

      this.broadcasterId = user.id;
      this.source.displayName = user.displayName || slug;

      if (user.stream) {
        this.source.live = true;
        this.source.title = user.stream.title || 'En vivo en Twitch';
        this.source.viewers = Number(user.stream.viewersCount);
        this.source.startedAt = user.stream.createdAt ? Date.parse(user.stream.createdAt) : null;
        this.source.status = STATUS.OK;
        this.source.errorCause = '';
      } else {
        this.source.live = false;
        this.source.title = 'Canal offline actualmente';
        this.source.viewers = null;
        this.source.status = this.source.chatStatus === STATUS.OK ? STATUS.OK : STATUS.SIN_DATOS;
      }

      setDiagnostic(diagKey, {
        name: `Twitch API (${slug})`,
        status: STATUS.OK,
        lastResponse: user.stream ? `EN VIVO (${this.source.viewers} viewers)` : 'Offline',
        retryFn: () => this.fetchMetadata()
      });
    } catch (err) {
      setDiagnostic(diagKey, {
        name: `Twitch API (${slug})`,
        status: STATUS.ERROR,
        errorCause: `Fallo metadatos Twitch: ${err.message}`,
        retryFn: () => this.fetchMetadata()
      });
      if (this.source.chatStatus !== STATUS.OK) {
        this.source.status = STATUS.ERROR;
        this.source.errorCause = err.message;
      }
    }

    this.cb.onStateChange();
  }

  async resolvePlayback() {
    const slug = this.source.slug;
    const diagKey = `${this.source.id}:hls`;
    const gqlBody = {
      operationName: 'PlaybackAccessToken_Template',
      query: 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature } }',
      variables: {
        isLive: true,
        login: slug,
        isVod: false,
        vodID: '',
        playerType: 'site'
      }
    };

    try {
      let tokenData = null;

      if (ADAPTER_FLAGS.enableDirectGql) {
        const res = await fetch(TWITCH_GQL_URL, {
          method: 'POST',
          headers: {
            'Client-ID': TWITCH_CLIENT_ID,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(gqlBody),
          signal: AbortSignal.timeout(12000)
        });
        if (res.ok) {
          const json = await res.json();
          tokenData = json?.data?.streamPlaybackAccessToken;
        }
      }

      if (!tokenData && store.config.workerUrl) {
        const wRes = await fetch(`${store.config.workerUrl.replace(/\/$/, '')}/twitch/hls?channel=${encodeURIComponent(slug)}`, {
          signal: AbortSignal.timeout(12000)
        });
        if (wRes.ok) {
          const wJson = await wRes.json();
          if (wJson.playbackUrl) {
            this.source.playbackUrl = wJson.playbackUrl;
            this.cb.onPlaybackReady(this.source);
            return;
          }
          tokenData = wJson.tokenData;
        }
      }

      if (!tokenData?.value || !tokenData?.signature) {
        throw new Error('No se obtuvo PlaybackAccessToken (canal offline o bloqueo CORS)');
      }

      const params = new URLSearchParams({
        allow_source: 'true',
        allow_audio_only: 'true',
        fast_bread: 'true',
        p: String(Math.floor(Math.random() * 999999)),
        player_backend: 'mediaplayer',
        sig: tokenData.signature,
        token: tokenData.value
      });

      this.source.playbackUrl = `https://usher.ttvnw.net/api/channel/hls/${slug}.m3u8?${params.toString()}`;
      setDiagnostic(diagKey, {
        name: `Twitch HLS (${slug})`,
        status: STATUS.OK,
        lastResponse: 'Playlist HLS resuelta',
        retryFn: () => this.resolvePlayback()
      });
      this.cb.onPlaybackReady(this.source);
    } catch (err) {
      setDiagnostic(diagKey, {
        name: `Twitch HLS (${slug})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.resolvePlayback()
      });
    }
  }
}

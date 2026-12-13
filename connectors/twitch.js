import { STATUS, store, setDiagnostic } from '../state.js';
import { SAFE_REGEX, sanitizeChatMessage, sanitizeText } from '../security.js';

const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TWITCH_IRC_WS = 'wss://irc-ws.chat.twitch.tv:443';

function randomDeviceId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function buildTwitchMessageParts(rawText, emotesTag) {
  const cleanText = String(rawText || '');
  if (!emotesTag || typeof emotesTag !== 'string') {
    return [{ type: 'text', value: cleanText }];
  }

  const chars = Array.from(cleanText);
  const ranges = [];

  for (const group of emotesTag.split('/')) {
    const colonIdx = group.indexOf(':');
    if (colonIdx <= 0) continue;
    const emoteId = group.slice(0, colonIdx).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(emoteId)) continue;

    for (const pos of group.slice(colonIdx + 1).split(',')) {
      const [startStr, endStr] = pos.split('-');
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        end >= start &&
        end < chars.length
      ) {
        ranges.push({ start, end, emoteId });
      }
    }
  }

  if (!ranges.length) {
    return [{ type: 'text', value: cleanText }];
  }

  ranges.sort((a, b) => a.start - b.start);

  const parts = [];
  let cursor = 0;

  for (const r of ranges) {
    if (r.start < cursor) continue;
    if (r.start > cursor) {
      parts.push({ type: 'text', value: chars.slice(cursor, r.start).join('') });
    }
    const code = chars.slice(r.start, r.end + 1).join('');
    parts.push({
      type: 'emote',
      url: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(r.emoteId)}/default/dark/1.0`,
      code: code || 'emote'
    });
    cursor = r.end + 1;
  }

  if (cursor < chars.length) {
    parts.push({ type: 'text', value: chars.slice(cursor).join('') });
  }

  return parts.length ? parts : [{ type: 'text', value: cleanText }];
}

function detectTwitchRole(badgesTag) {
  const raw = String(badgesTag || '').toLowerCase();
  if (raw.includes('broadcaster/')) return 'broadcaster';
  if (raw.includes('moderator/')) return 'moderator';
  return null;
}

export class TwitchConnector {
  constructor(source, callbacks) {
    this.source = source;
    this.cb = callbacks;
    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.backoffMs = 1000;
    this.closed = false;
    this.apiOk = false;
    this.broadcasterId = null;
    this.deviceId = randomDeviceId();
  }

  async start() {
    this.closed = false;
    const slug = String(this.source.slug || '').toLowerCase();
    if (!SAFE_REGEX.twitch.test(slug)) {
      this.source.status = STATUS.ERROR;
      this.source.errorCause = 'Canal de Twitch no válido';
      this.cb.onStateChange();
      return;
    }

    this.source.slug = slug;
    this.source.status = STATUS.CONECTANDO;
    this.cb.onStateChange();

    await this.resolveStream();
    this.connectIrc();

    this.pollTimer = setInterval(() => {
      if (!this.closed) this.resolveStream(true);
    }, 15000);
  }

  stop() {
    this.closed = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  async resolveStream(isPoll = false) {
    const slug = this.source.slug;
    if (!SAFE_REGEX.twitch.test(slug)) return;
    const apiDiagKey = `${this.source.id}:api`;

    try {
      const gqlBody = [
        {
          operationName: 'StreamMetadata',
          variables: { channelLogin: slug },
          query: 'query StreamMetadata($channelLogin: String!) { user(login: $channelLogin) { id displayName broadcastSettings { title } stream { id title viewersCount createdAt } } }'
        }
      ];

      const t0 = performance.now();
      const res = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: {
          'Client-ID': TWITCH_CLIENT_ID,
          'Device-ID': this.deviceId,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(gqlBody),
        signal: AbortSignal.timeout(10000)
      });
      this.source.lastLatencyMs = Math.max(1, Math.round(performance.now() - t0));

      if (!res.ok) throw new Error(`Twitch GQL HTTP ${res.status}`);
      const json = await res.json();
      const user = json?.[0]?.data?.user;

      if (!user) {
        this.source.status = STATUS.ERROR;
        this.source.errorCause = 'Canal de Twitch no encontrado';
        setDiagnostic(apiDiagKey, {
          name: `Twitch API (${slug})`,
          status: STATUS.ERROR,
          errorCause: 'Canal inexistente',
          retryFn: () => this.resolveStream()
        });
        this.cb.onStateChange();
        return;
      }

      this.apiOk = true;
      this.broadcasterId = sanitizeText(user.id, 40);
      this.source.displayName = sanitizeText(user.displayName || slug, 60);

      if (user.stream) {
        this.source.live = true;
        this.source.title = sanitizeText(
          user.stream.title || user.broadcastSettings?.title || 'En vivo en Twitch',
          140
        );
        this.source.viewers = Math.max(0, Number(user.stream.viewersCount) || 0);
        this.source.startedAt = user.stream.createdAt ? Date.parse(user.stream.createdAt) : Date.now();
        this.source.status = STATUS.OK;
        this.source.errorCause = '';

        setDiagnostic(apiDiagKey, {
          name: `Twitch API (${slug})`,
          status: STATUS.OK,
          lastResponse: `EN VIVO (${this.source.viewers} viewers · ${this.source.lastLatencyMs} ms)`,
          retryFn: () => this.resolveStream()
        });

        if (!isPoll || !this.source.playbackUrl) {
          await this.fetchHlsUrl(slug);
          this.cb.onPlaybackReady(this.source);
        }
      } else {
        this.source.live = false;
        this.source.viewers = 0;
        this.source.title = sanitizeText(user.broadcastSettings?.title || 'Canal offline', 140);
        this.source.status = STATUS.OK;
        this.source.errorCause = '';

        setDiagnostic(apiDiagKey, {
          name: `Twitch API (${slug})`,
          status: STATUS.OK,
          lastResponse: 'Canal offline',
          retryFn: () => this.resolveStream()
        });
      }
    } catch (err) {
      if (!this.apiOk) {
        this.source.status = STATUS.ERROR;
        this.source.errorCause = `Error Twitch API: ${sanitizeText(err.message, 80)}`;
      }
      setDiagnostic(apiDiagKey, {
        name: `Twitch API (${slug})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.resolveStream()
      });
    }

    this.cb.onStateChange();
  }

  async fetchHlsUrl(slug) {
    if (!SAFE_REGEX.twitch.test(slug)) return;
    const hlsDiagKey = `${this.source.id}:hls`;

    // 1. Ruta principal: manifiesto .m3u8 servido con CORS válido desde Cloudflare Worker
    if (store.config.workerUrl) {
      const base = store.config.workerUrl.replace(/\/$/, '');
      const workerM3u8 = `${base}/twitch/m3u8?channel=${encodeURIComponent(slug)}`;
      try {
        const t0 = performance.now();
        const probe = await fetch(workerM3u8, { signal: AbortSignal.timeout(8000) });
        if (probe.ok) {
          const text = await probe.text();
          if (text.includes('#EXTM3U')) {
            this.source.lastLatencyMs = Math.max(1, Math.round(performance.now() - t0));
            this.source.playbackUrl = workerM3u8;
            setDiagnostic(hlsDiagKey, {
              name: `Twitch HLS (${slug})`,
              status: STATUS.OK,
              lastResponse: 'Stream HLS .m3u8 activo',
              retryFn: () => this.resolveStream()
            });
            return;
          }
        }
      } catch { /* fallback directo */ }
    }

    // 2. Respaldo directo si el Worker no estuviera disponible
    let tokenData = null;
    try {
      const res = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: {
          'Client-ID': TWITCH_CLIENT_ID,
          'Device-ID': this.deviceId,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          operationName: 'PlaybackAccessToken_Template',
          query: 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature } }',
          variables: { isLive: true, login: slug, isVod: false, vodID: '', playerType: 'embed' }
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const json = await res.json();
        const td = json?.data?.streamPlaybackAccessToken;
        if (td?.value && td?.signature) tokenData = td;
      }
    } catch { /* ignore */ }

    if (tokenData) {
      const p = Math.floor(Math.random() * 999999);
      const params = new URLSearchParams({
        allow_source: 'true',
        allow_audio_only: 'true',
        allow_spectre: 'true',
        p: String(p),
        player: 'twitchweb',
        segment_preference: '4',
        sig: String(tokenData.signature),
        token: String(tokenData.value)
      });
      this.source.playbackUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(slug)}.m3u8?${params.toString()}`;
      setDiagnostic(hlsDiagKey, {
        name: `Twitch HLS (${slug})`,
        status: STATUS.OK,
        lastResponse: 'Stream HLS directo',
        retryFn: () => this.resolveStream()
      });
    }
  }

  connectIrc() {
    if (this.closed) return;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
    }

    const slug = this.source.slug;
    if (!SAFE_REGEX.twitch.test(slug)) return;
    const diagKey = `${this.source.id}:chat`;
    this.source.chatStatus = STATUS.CONECTANDO;
    this.cb.onStateChange();

    try {
      this.ws = new WebSocket(TWITCH_IRC_WS);
    } catch (err) {
      this.source.chatStatus = STATUS.ERROR;
      setDiagnostic(diagKey, {
        name: `Twitch Chat (${slug})`,
        status: STATUS.ERROR,
        errorCause: err.message,
        retryFn: () => this.connectIrc()
      });
      this.cb.onStateChange();
      return;
    }

    this.ws.onopen = () => {
      this.backoffMs = 1000;
      const nick = `justinfan${Math.floor(10000 + Math.random() * 89999)}`;
      this.ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      this.ws.send('PASS SCHMOOPIIE');
      this.ws.send(`NICK ${nick}`);
      this.ws.send(`JOIN #${slug}`);

      this.source.chatStatus = STATUS.OK;
      if (this.apiOk) {
        this.source.status = STATUS.OK;
        this.source.errorCause = '';
      }

      setDiagnostic(diagKey, {
        name: `Twitch Chat (${slug})`,
        status: STATUS.OK,
        lastResponse: `Conectado a #${slug}`,
        retryFn: () => this.connectIrc()
      });
      this.cb.onStateChange();

      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send('PING :tmi.twitch.tv');
        }
      }, 60000);
    };

    this.ws.onmessage = (event) => {
      const lines = String(event.data || '').split('\r\n');
      for (const line of lines) {
        if (!line) continue;
        if (line.startsWith('PING')) {
          this.ws.send(line.replace('PING', 'PONG'));
          continue;
        }
        if (line.includes(' PRIVMSG ')) {
          const msg = this.parseIrcPrivmsg(line);
          if (msg) this.cb.onChatMessage(msg);
        }
      }
    };

    this.ws.onerror = () => {
      this.source.chatStatus = STATUS.ERROR;
      setDiagnostic(diagKey, {
        name: `Twitch Chat (${slug})`,
        status: STATUS.ERROR,
        errorCause: 'Error de conexión IRC WebSocket',
        retryFn: () => this.connectIrc()
      });
      this.cb.onStateChange();
    };

    this.ws.onclose = () => {
      clearInterval(this.pingTimer);
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      const wait = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30000);
      this.reconnectTimer = setTimeout(() => this.connectIrc(), wait);
    };
  }

  parseIrcPrivmsg(line) {
    try {
      let tags = {};
      let rest = line;
      if (rest.startsWith('@')) {
        const spaceIdx = rest.indexOf(' ');
        const rawTags = rest.slice(1, spaceIdx);
        rest = rest.slice(spaceIdx + 1);
        for (const pair of rawTags.split(';')) {
          const [k, v] = pair.split('=');
          tags[k] = v || '';
        }
      }

      const privIdx = rest.indexOf(' PRIVMSG ');
      if (privIdx === -1) return null;
      const prefix = rest.slice(0, privIdx);
      const afterPriv = rest.slice(privIdx + 9);
      const colonIdx = afterPriv.indexOf(' :');
      if (colonIdx === -1) return null;

      const text = afterPriv.slice(colonIdx + 2);
      const loginMatch = prefix.match(/^:([^!]+)!/);
      const login = loginMatch ? loginMatch[1] : 'twitch_user';
      const username = tags['display-name'] || login;
      const color = tags['color'] || '#a855f7';

      const baseMsg = sanitizeChatMessage({
        id: tags['id'] || `${Date.now()}-${Math.random()}`,
        sourceId: this.source.id,
        platform: 'twitch',
        userId: `tw:${tags['user-id'] || login.toLowerCase()}`,
        username,
        color,
        text,
        emotes: [],
        timestamp: Date.now()
      });

      if (!baseMsg) return null;
      baseMsg.parts = buildTwitchMessageParts(text, tags['emotes']);
      baseMsg.role = detectTwitchRole(tags['badges']);
      return baseMsg;
    } catch {
      return null;
    }
  }
}

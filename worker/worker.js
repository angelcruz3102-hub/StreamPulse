const SLUG_RE = /^[a-z0-9_-]{2,40}$/;
const YT_HANDLE_RE = /^@?[a-zA-Z0-9_.-]{3,30}$/;
const YT_VIDEO_RE = /^[a-zA-Z0-9_-]{11}$/;
const ALLOWED_TTVNW_HOST_RE = /^[a-z0-9-]+\.(?:hls\.)?ttvnw\.net$/i;
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

const ipHits = new Map();
const MAX_IP_ENTRIES = 1000;
const RATE_LIMIT_PER_MIN = 120;

let kickTokenCache = { token: null, expiresAt: 0 };
let ytQuotaUsed = 0;
let ytQuotaDay = '';
const YT_DAILY_QUOTA_LIMIT = 8500;

function checkRateLimit(ip) {
  const now = Date.now();
  if (ipHits.size > MAX_IP_ENTRIES) {
    for (const [k, v] of ipHits.entries()) {
      if (now > v.resetAt) ipHits.delete(k);
    }
  }
  const entry = ipHits.get(ip);
  if (!entry || now > entry.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + 60000 });
    return { ok: true, retryAfter: 0 };
  }
  entry.count++;
  if (entry.count > RATE_LIMIT_PER_MIN) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { ok: true, retryAfter: 0 };
}

function getCorsHeaders(request, env) {
  const reqOrigin = request.headers.get('Origin') || '';
  const allowedList = String(env.ALLOWED_ORIGIN || 'https://angelcruz3102-hub.github.io')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isAllowed = !reqOrigin || allowedList.includes('*') || allowedList.includes(reqOrigin);
  const allowOrigin = reqOrigin && allowedList.includes(reqOrigin) ? reqOrigin : allowedList[0];

  return {
    isAllowed,
    headers: {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
      'Cache-Control': 'no-store'
    }
  };
}

function jsonResponse(data, status, baseHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

async function fetchTwitchToken(channel, playerType = 'embed') {
  const deviceId = crypto.randomUUID().replace(/-/g, '');
  const gqlRes = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: {
      'Client-ID': TWITCH_CLIENT_ID,
      'Device-ID': deviceId,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      operationName: 'PlaybackAccessToken_Template',
      query: 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature } }',
      variables: { isLive: true, login: channel, isVod: false, vodID: '', playerType }
    }),
    signal: AbortSignal.timeout(8000)
  });

  if (!gqlRes.ok) return null;
  const gqlJson = await gqlRes.json();
  const td = gqlJson?.data?.streamPlaybackAccessToken;
  return td?.value && td?.signature ? td : null;
}

function rewriteManifestUrls(manifestText, baseManifestUrl, workerOrigin) {
  return manifestText
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      try {
        const resolved = new URL(trimmed, baseManifestUrl);
        if (
          resolved.protocol === 'https:' &&
          ALLOWED_TTVNW_HOST_RE.test(resolved.hostname) &&
          resolved.pathname.endsWith('.m3u8')
        ) {
          return `${workerOrigin}/twitch/playlist?u=${encodeURIComponent(resolved.toString())}`;
        }
        return resolved.toString();
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function getKickAppToken(env) {
  if (kickTokenCache.token && Date.now() < kickTokenCache.expiresAt - 60000) {
    return kickTokenCache.token;
  }
  if (!env.KICK_CLIENT_ID || !env.KICK_CLIENT_SECRET) return null;

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.KICK_CLIENT_ID,
    client_secret: env.KICK_CLIENT_SECRET
  });

  const res = await fetch('https://id.kick.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(8000)
  });

  if (!res.ok) return null;
  const json = await res.json();
  if (json?.access_token) {
    kickTokenCache = {
      token: json.access_token,
      expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000
    };
    return kickTokenCache.token;
  }
  return null;
}

function trackYtQuota(cost) {
  const today = new Date().toISOString().slice(0, 10);
  if (ytQuotaDay !== today) {
    ytQuotaDay = today;
    ytQuotaUsed = 0;
  }
  ytQuotaUsed += cost;
  return { used: ytQuotaUsed, limit: YT_DAILY_QUOTA_LIMIT };
}

export default {
  async fetch(request, env) {
    const { isAllowed, headers } = getCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: isAllowed ? 204 : 403, headers });
    }
    if (!isAllowed) {
      return jsonResponse({ error: 'Origen no autorizado' }, 403, headers);
    }
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'Método no permitido' }, 405, headers);
    }

    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rl = checkRateLimit(clientIp);
    if (!rl.ok) {
      return jsonResponse(
        { error: 'Demasiadas peticiones' },
        429,
        { ...headers, 'Retry-After': String(rl.retryAfter) }
      );
    }

    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return jsonResponse(
        {
          ok: true,
          kickConfigured: Boolean(env.KICK_CLIENT_ID && env.KICK_CLIENT_SECRET),
          youtubeConfigured: Boolean(env.YOUTUBE_API_KEY)
        },
        200,
        headers
      );
    }

    // 1. Twitch Master M3U8 (evita bloqueo CORS de usher.ttvnw.net)
    if (url.pathname === '/twitch/m3u8') {
      const channel = (url.searchParams.get('channel') || '').toLowerCase();
      if (!SLUG_RE.test(channel)) {
        return jsonResponse({ error: 'Canal inválido' }, 400, headers);
      }

      let tokenData = await fetchTwitchToken(channel, 'embed');
      if (!tokenData) tokenData = await fetchTwitchToken(channel, 'site');
      if (!tokenData) {
        return jsonResponse({ error: 'No se pudo obtener token HLS de Twitch' }, 502, headers);
      }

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

      const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${params.toString()}`;
      const usherRes = await fetch(usherUrl, { signal: AbortSignal.timeout(8000) });

      if (!usherRes.ok) {
        return jsonResponse({ error: `Twitch Usher HTTP ${usherRes.status}` }, usherRes.status, headers);
      }

      const rawManifest = await usherRes.text();
      const rewritten = rewriteManifestUrls(rawManifest, usherUrl, url.origin);

      return new Response(rewritten, {
        status: 200,
        headers: {
          ...headers,
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8'
        }
      });
    }

    // 2. Twitch Sub-Playlist M3U8 (solo hosts *.ttvnw.net)
    if (url.pathname === '/twitch/playlist') {
      const target = url.searchParams.get('u') || '';
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        return jsonResponse({ error: 'URL inválida' }, 400, headers);
      }

      if (
        parsed.protocol !== 'https:' ||
        !ALLOWED_TTVNW_HOST_RE.test(parsed.hostname) ||
        !parsed.pathname.endsWith('.m3u8')
      ) {
        return jsonResponse({ error: 'Host no permitido' }, 403, headers);
      }

      const subRes = await fetch(parsed.toString(), { signal: AbortSignal.timeout(8000) });
      if (!subRes.ok) {
        return jsonResponse({ error: `Playlist HTTP ${subRes.status}` }, subRes.status, headers);
      }

      const rawSub = await subRes.text();
      const rewrittenSub = rewriteManifestUrls(rawSub, parsed.toString(), url.origin);

      return new Response(rewrittenSub, {
        status: 200,
        headers: {
          ...headers,
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8'
        }
      });
    }

    // 3. Compatibilidad /twitch/hls JSON
    if (url.pathname === '/twitch/hls') {
      const channel = (url.searchParams.get('channel') || '').toLowerCase();
      if (!SLUG_RE.test(channel)) {
        return jsonResponse({ error: 'Canal inválido' }, 400, headers);
      }
      const tokenData = await fetchTwitchToken(channel, 'embed');
      return jsonResponse({ tokenData }, 200, headers);
    }

    // 4. Kick Stream
    if (url.pathname === '/kick/stream') {
      const slug = (url.searchParams.get('slug') || '').toLowerCase();
      if (!SLUG_RE.test(slug)) {
        return jsonResponse({ error: 'Slug inválido' }, 400, headers);
      }

      const token = await getKickAppToken(env);
      if (token) {
        const apiRes = await fetch(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(8000)
        });
        if (apiRes.ok) {
          const json = await apiRes.json();
          const ch = json?.data?.[0];
          if (ch) {
            return jsonResponse(
              {
                slug: ch.slug || slug,
                displayName: ch.user?.username || slug,
                live: Boolean(ch.stream?.is_live),
                title: ch.stream_title || '',
                viewers: Number(ch.stream?.viewer_count || 0),
                startedAt: ch.stream?.start_time || null,
                playbackUrl: ch.playback_url || null,
                chatroomId: ch.chatroom?.id || null
              },
              200,
              headers
            );
          }
        }
      }

      const pubRes = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'StreamPulse/3.1' },
        signal: AbortSignal.timeout(8000)
      });
      if (!pubRes.ok) {
        return jsonResponse({ error: `Kick HTTP ${pubRes.status}` }, pubRes.status, headers);
      }
      const data = await pubRes.json();
      return jsonResponse(
        {
          slug: data.slug || slug,
          displayName: data.user?.username || slug,
          live: Boolean(data.livestream),
          title: data.livestream?.session_title || '',
          viewers: Number(data.livestream?.viewer_count || 0),
          startedAt: data.livestream?.created_at || null,
          playbackUrl: data.playback_url || null,
          chatroomId: data.chatroom?.id || null
        },
        200,
        headers
      );
    }

    // 5. YouTube Resolve & Chat
    if (url.pathname === '/youtube/resolve') {
      if (!env.YOUTUBE_API_KEY) {
        return jsonResponse({ degraded: true, reason: 'Sin YOUTUBE_API_KEY' }, 200, headers);
      }
      const today = new Date().toISOString().slice(0, 10);
      if (ytQuotaDay === today && ytQuotaUsed >= YT_DAILY_QUOTA_LIMIT) {
        return jsonResponse({ degraded: true, reason: 'Cuota diaria protegida' }, 200, headers);
      }

      const handle = url.searchParams.get('handle') || '';
      const videoIdParam = url.searchParams.get('videoId') || '';

      if (YT_VIDEO_RE.test(videoIdParam)) {
        const quota = trackYtQuota(1);
        const vRes = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${encodeURIComponent(videoIdParam)}&key=${encodeURIComponent(env.YOUTUBE_API_KEY)}`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (!vRes.ok) return jsonResponse({ degraded: true, quota }, 200, headers);
        const vJson = await vRes.json();
        const item = vJson?.items?.[0];
        if (!item) return jsonResponse({ live: false, quota }, 200, headers);
        return jsonResponse(
          {
            live: Boolean(item.liveStreamingDetails?.actualStartTime && !item.liveStreamingDetails?.actualEndTime),
            videoId: item.id,
            title: item.snippet?.title || '',
            displayName: item.snippet?.channelTitle || '',
            viewers: Number(item.liveStreamingDetails?.concurrentViewers || 0),
            startedAt: item.liveStreamingDetails?.actualStartTime || null,
            liveChatId: item.liveStreamingDetails?.activeLiveChatId || null,
            quota
          },
          200,
          headers
        );
      }

      if (!YT_HANDLE_RE.test(handle)) {
        return jsonResponse({ error: 'Handle inválido' }, 400, headers);
      }
      const cleanHandle = handle.startsWith('@') ? handle : `@${handle}`;
      trackYtQuota(1);
      const chRes = await fetch(
        `https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&forHandle=${encodeURIComponent(cleanHandle)}&key=${encodeURIComponent(env.YOUTUBE_API_KEY)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (!chRes.ok) return jsonResponse({ degraded: true }, 200, headers);
      const chJson = await chRes.json();
      const ch = chJson?.items?.[0];
      const uploadsId = ch?.contentDetails?.relatedPlaylists?.uploads;
      if (!uploadsId) return jsonResponse({ live: false }, 200, headers);

      trackYtQuota(1);
      const plRes = await fetch(
        `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsId)}&maxResults=3&key=${encodeURIComponent(env.YOUTUBE_API_KEY)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      const plJson = await plRes.json();
      const ids = (plJson?.items || []).map((i) => i.contentDetails?.videoId).filter(Boolean);
      if (!ids.length) return jsonResponse({ live: false }, 200, headers);

      const quota = trackYtQuota(1);
      const vidsRes = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${encodeURIComponent(ids.join(','))}&key=${encodeURIComponent(env.YOUTUBE_API_KEY)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      const vidsJson = await vidsRes.json();
      const liveItem = (vidsJson?.items || []).find(
        (v) => v.liveStreamingDetails?.actualStartTime && !v.liveStreamingDetails?.actualEndTime
      );

      if (!liveItem) {
        return jsonResponse({ live: false, displayName: ch.snippet?.title || cleanHandle, quota }, 200, headers);
      }

      return jsonResponse(
        {
          live: true,
          videoId: liveItem.id,
          title: liveItem.snippet?.title || '',
          displayName: liveItem.snippet?.channelTitle || cleanHandle,
          viewers: Number(liveItem.liveStreamingDetails?.concurrentViewers || 0),
          startedAt: liveItem.liveStreamingDetails?.actualStartTime || null,
          liveChatId: liveItem.liveStreamingDetails?.activeLiveChatId || null,
          quota
        },
        200,
        headers
      );
    }

    if (url.pathname === '/youtube/chat') {
      if (!env.YOUTUBE_API_KEY) {
        return jsonResponse({ degraded: true }, 200, headers);
      }
      const chatId = url.searchParams.get('chatId') || '';
      const pageToken = url.searchParams.get('pageToken') || '';
      if (!chatId || chatId.length > 140) {
        return jsonResponse({ error: 'chatId inválido' }, 400, headers);
      }
      const quota = trackYtQuota(5);
      const apiUrl = new URL('https://www.googleapis.com/youtube/v3/liveChat/messages');
      apiUrl.searchParams.set('part', 'snippet,authorDetails');
      apiUrl.searchParams.set('liveChatId', chatId);
      apiUrl.searchParams.set('maxResults', '100');
      apiUrl.searchParams.set('key', env.YOUTUBE_API_KEY);
      if (pageToken) apiUrl.searchParams.set('pageToken', pageToken);

      const res = await fetch(apiUrl.toString(), { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return jsonResponse({ degraded: true, quota }, 200, headers);
      const data = await res.json();
      return jsonResponse({ ...data, quota }, 200, headers);
    }

    return jsonResponse({ error: 'Ruta no encontrada' }, 404, headers);
  }
};

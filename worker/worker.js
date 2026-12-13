const TWITCH_SLUG_RE = /^[a-z0-9_]{2,25}$/;
const KICK_SLUG_RE = /^[a-z0-9_-]{2,50}$/;
const YT_VIDEO_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HANDLE_RE = /^@?[A-Za-z0-9_.-]{3,30}$/;
const YT_CHAT_RE = /^[A-Za-z0-9_-]{10,120}$/;

const TWITCH_PUBLIC_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const ipHits = new Map();
const MAX_IP_ENTRIES = 1000;

function parseAllowedOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

function buildHeaders(origin, allowedList, cacheControl = 'no-store') {
  const cleanOrigin = String(origin || '').replace(/\/$/, '');
  const isWildcard = allowedList.includes('*');
  const matchedOrigin = isWildcard
    ? '*'
    : allowedList.includes(cleanOrigin)
      ? cleanOrigin
      : allowedList[0] || '';

  return {
    'Access-Control-Allow-Origin': matchedOrigin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
    'Content-Type': 'application/json; charset=utf-8'
  };
}

function jsonResponse(payload, status, headers) {
  return new Response(JSON.stringify(payload), { status, headers });
}

function checkRateLimit(ip, limit = 60) {
  const now = Date.now();
  if (ipHits.size > MAX_IP_ENTRIES) {
    for (const [k, v] of ipHits.entries()) {
      if (now > v.resetAt) ipHits.delete(k);
    }
  }

  const entry = ipHits.get(ip) || { count: 0, resetAt: now + 60000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60000;
  }
  entry.count++;
  ipHits.set(ip, entry);

  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  return { allowed: entry.count <= limit, retryAfterSec };
}

function randomHex(bytesLen = 16) {
  const bytes = crypto.getRandomValues(new Uint8Array(bytesLen));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Gobernador diario de cuota YouTube Data API v3
async function consumeYouTubeQuota(cache, env, units) {
  const limit = Math.max(500, Number(env.YT_DAILY_QUOTA_LIMIT) || 8500);
  const dayKey = new Date().toISOString().slice(0, 10);
  const quotaUrl = new Request(`https://internal.cache/yt-quota-${dayKey}`);

  let used = 0;
  const cached = await cache.match(quotaUrl);
  if (cached) {
    try {
      const data = await cached.json();
      used = Number(data.used) || 0;
    } catch { /* ignore */ }
  }

  if (used + units > limit) {
    return { allowed: false, used, limit };
  }

  const nextUsed = used + units;
  await cache.put(
    quotaUrl,
    new Response(JSON.stringify({ used: nextUsed, limit }), {
      headers: { 'Cache-Control': 'public, max-age=86400' }
    })
  );
  return { allowed: true, used: nextUsed, limit };
}

async function getKickAppToken(env, cache) {
  const tokenCacheKey = new Request('https://internal.cache/kick-app-token');
  const cached = await cache.match(tokenCacheKey);
  if (cached) {
    const data = await cached.json();
    return data.access_token;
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
  const tokenJson = await res.json();
  if (tokenJson.access_token) {
    await cache.put(
      tokenCacheKey,
      new Response(JSON.stringify(tokenJson), {
        headers: { 'Cache-Control': `public, max-age=${Math.max(60, (tokenJson.expires_in || 3600) - 120)}` }
      })
    );
  }
  return tokenJson.access_token || null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowedList = parseAllowedOrigins(env.ALLOWED_ORIGIN || 'https://angelcruz3102-hub.github.io');
    const isWildcard = allowedList.includes('*');

    // Bloqueo estricto si la petición viene de un navegador en otro dominio no autorizado
    if (origin && !isWildcard && !allowedList.includes(origin.replace(/\/$/, ''))) {
      return new Response(JSON.stringify({ error: 'Origen no autorizado' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }

    const headers = buildHeaders(origin, allowedList);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'Método no permitido' }, 405, headers);
    }

    // Salud del Worker (sin exponer secretos)
    if (url.pathname === '/health') {
      return jsonResponse(
        {
          ok: true,
          service: 'streampulse-worker',
          kickConfigured: Boolean(env.KICK_CLIENT_ID && env.KICK_CLIENT_SECRET),
          youtubeConfigured: Boolean(env.YOUTUBE_API_KEY)
        },
        200,
        headers
      );
    }

    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rl = checkRateLimit(clientIp, 60);
    if (!rl.allowed) {
      return jsonResponse(
        { error: 'Demasiadas peticiones (60 req/min)' },
        429,
        { ...headers, 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    const cache = caches.default;

    // 1. Kick: /kick/resolve?slug=
    if (url.pathname === '/kick/resolve') {
      const slug = (url.searchParams.get('slug') || '').toLowerCase();
      if (!KICK_SLUG_RE.test(slug)) {
        return jsonResponse({ error: 'Slug de Kick inválido' }, 400, headers);
      }

      const liveCacheKey = new Request(`https://internal.cache/kick-live-${slug}`);
      const cachedLive = await cache.match(liveCacheKey);
      if (cachedLive) {
        return new Response(await cachedLive.text(), {
          status: 200,
          headers: buildHeaders(origin, allowedList, 'public, max-age=30')
        });
      }

      const chatIdKey = new Request(`https://internal.cache/kick-chatid-${slug}`);
      let chatroomId = null;
      const cachedChat = await cache.match(chatIdKey);
      if (cachedChat) {
        try { chatroomId = (await cachedChat.json()).chatroomId; } catch { /* ignore */ }
      }

      let live = false;
      let title = slug;
      let viewers = null;
      let startedAt = null;
      let playbackUrl = null;
      let channelId = null;

      try {
        const appToken = await getKickAppToken(env, cache);
        if (appToken) {
          const offRes = await fetch(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`, {
            headers: { Authorization: `Bearer ${appToken}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(8000)
          });
          if (offRes.ok) {
            const offJson = await offRes.json();
            const ch = offJson?.data?.[0];
            if (ch) {
              channelId = ch.broadcaster_user_id || null;
              title = ch.stream_title || slug;
              live = Boolean(ch.stream?.is_live);
              viewers = typeof ch.stream?.viewer_count === 'number' ? ch.stream.viewer_count : null;
              startedAt = ch.stream?.start_time ? Date.parse(ch.stream.start_time) : null;
            }
          }
        }
      } catch { /* continúa con v2 */ }

      try {
        const v2Res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            Accept: 'application/json'
          },
          signal: AbortSignal.timeout(8000)
        });

        if (v2Res.ok) {
          const v2 = await v2Res.json();
          chatroomId = v2?.chatroom?.id || chatroomId;
          channelId = v2?.id || channelId;
          playbackUrl = v2?.playback_url || null;
          if (v2?.livestream) {
            live = true;
            title = v2.livestream.session_title || title;
            if (viewers === null) viewers = Number(v2.livestream.viewer_count);
            if (!startedAt && v2.livestream.created_at) startedAt = Date.parse(v2.livestream.created_at);
          }
        }
      } catch { /* devuelve datos parciales si existen */ }

      if (chatroomId) {
        ctx.waitUntil(
          cache.put(
            chatIdKey,
            new Response(JSON.stringify({ chatroomId }), {
              headers: { 'Cache-Control': 'public, max-age=86400' }
            })
          )
        );
      }

      const payload = JSON.stringify({ chatroomId, channelId, live, title, viewers, startedAt, playbackUrl });
      ctx.waitUntil(
        cache.put(
          liveCacheKey,
          new Response(payload, { headers: { 'Cache-Control': 'public, max-age=35' } })
        )
      );

      return new Response(payload, { status: 200, headers });
    }

    // 2. Twitch HLS Token: /twitch/hls?channel=
    if (url.pathname === '/twitch/hls') {
      const channel = (url.searchParams.get('channel') || '').toLowerCase();
      if (!TWITCH_SLUG_RE.test(channel)) {
        return jsonResponse({ error: 'Canal de Twitch inválido' }, 400, headers);
      }

      const twCacheKey = new Request(`https://internal.cache/tw-hls-${channel}`);
      const cachedTw = await cache.match(twCacheKey);
      if (cachedTw) {
        return new Response(await cachedTw.text(), { status: 200, headers });
      }

      try {
        const gqlRes = await fetch('https://gql.twitch.tv/gql', {
          method: 'POST',
          headers: {
            'Client-ID': TWITCH_PUBLIC_CLIENT_ID,
            'Device-ID': randomHex(16),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            operationName: 'PlaybackAccessToken_Template',
            query: 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature } }',
            variables: { isLive: true, login: channel, isVod: false, vodID: '', playerType: 'embed' }
          }),
          signal: AbortSignal.timeout(8000)
        });

        if (!gqlRes.ok) {
          return jsonResponse({ error: `Twitch GQL HTTP ${gqlRes.status}` }, 502, headers);
        }

        const gqlJson = await gqlRes.json();
        const tokenData = gqlJson?.data?.streamPlaybackAccessToken || null;
        const body = JSON.stringify({ tokenData });

        if (tokenData) {
          ctx.waitUntil(
            cache.put(
              twCacheKey,
              new Response(body, { headers: { 'Cache-Control': 'public, max-age=20' } })
            )
          );
        }
        return new Response(body, { status: 200, headers });
      } catch {
        return jsonResponse({ error: 'Timeout conectando con Twitch' }, 504, headers);
      }
    }

    // 3. YouTube Resolve (bajo consumo de cuota: 1-3 unidades): /youtube/resolve
    if (url.pathname === '/youtube/resolve') {
      if (!env.YOUTUBE_API_KEY) {
        return jsonResponse({ noApiKey: true, degraded: true, error: 'Sin clave API configurada' }, 200, headers);
      }

      const rawVideoId = url.searchParams.get('videoId') || '';
      const rawHandle = url.searchParams.get('handle') || '';

      let targetKey = '';
      if (rawVideoId) {
        if (!YT_VIDEO_RE.test(rawVideoId)) return jsonResponse({ error: 'videoId inválido' }, 400, headers);
        targetKey = `vid-${rawVideoId}`;
      } else if (rawHandle) {
        if (!YT_HANDLE_RE.test(rawHandle)) return jsonResponse({ error: 'handle inválido' }, 400, headers);
        targetKey = `hdl-${rawHandle.toLowerCase().replace(/^@/, '')}`;
      } else {
        return jsonResponse({ error: 'Falta videoId o handle' }, 400, headers);
      }

      const ytCacheKey = new Request(`https://internal.cache/yt-res-${targetKey}`);
      const cachedYt = await cache.match(ytCacheKey);
      if (cachedYt) {
        return new Response(await cachedYt.text(), { status: 200, headers });
      }

      const cost = rawVideoId ? 1 : 3;
      const quota = await consumeYouTubeQuota(cache, env, cost);
      if (!quota.allowed) {
        return jsonResponse(
          { degraded: true, error: `Cuota diaria protegida (${quota.used}/${quota.limit})` },
          200,
          headers
        );
      }

      try {
        let candidateIds = [];

        if (rawVideoId) {
          candidateIds = [rawVideoId];
        } else {
          const cleanHandle = rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`;
          const chUrl = new URL('https://www.googleapis.com/youtube/v3/channels');
          chUrl.searchParams.set('part', 'contentDetails,snippet');
          chUrl.searchParams.set('forHandle', cleanHandle);
          chUrl.searchParams.set('key', env.YOUTUBE_API_KEY);

          const chRes = await fetch(chUrl.toString(), { signal: AbortSignal.timeout(8000) });
          const chJson = await chRes.json();
          if (!chRes.ok) {
            const reason = chJson?.error?.message || `YouTube HTTP ${chRes.status}`;
            return jsonResponse({ degraded: true, error: reason }, 200, headers);
          }

          const uploadsId = chJson?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
          if (!uploadsId) {
            return jsonResponse({ degraded: true, error: 'Canal de YouTube no encontrado' }, 200, headers);
          }

          const plUrl = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
          plUrl.searchParams.set('part', 'contentDetails');
          plUrl.searchParams.set('playlistId', uploadsId);
          plUrl.searchParams.set('maxResults', '4');
          plUrl.searchParams.set('key', env.YOUTUBE_API_KEY);

          const plRes = await fetch(plUrl.toString(), { signal: AbortSignal.timeout(8000) });
          const plJson = await plRes.json();
          if (!plRes.ok) {
            return jsonResponse({ degraded: true, error: plJson?.error?.message || 'Error leyendo videos' }, 200, headers);
          }

          candidateIds = (plJson.items || [])
            .map((it) => it?.contentDetails?.videoId)
            .filter((id) => YT_VIDEO_RE.test(id || ''));
        }

        if (!candidateIds.length) {
          return jsonResponse({ degraded: true, error: 'Sin directos recientes en el canal' }, 200, headers);
        }

        const vidUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
        vidUrl.searchParams.set('part', 'snippet,liveStreamingDetails');
        vidUrl.searchParams.set('id', candidateIds.join(','));
        vidUrl.searchParams.set('key', env.YOUTUBE_API_KEY);

        const vidRes = await fetch(vidUrl.toString(), { signal: AbortSignal.timeout(8000) });
        const vidJson = await vidRes.json();
        if (!vidRes.ok) {
          return jsonResponse({ degraded: true, error: vidJson?.error?.message || 'Error YouTube Videos API' }, 200, headers);
        }

        const items = vidJson.items || [];
        const picked =
          items.find((v) => v?.snippet?.liveBroadcastContent === 'live') ||
          items[0];

        if (!picked) {
          return jsonResponse({ degraded: true, error: 'Directo no disponible' }, 200, headers);
        }

        const liveDetails = picked.liveStreamingDetails || {};
        const resultObj = {
          videoId: picked.id,
          live: picked.snippet?.liveBroadcastContent === 'live',
          title: picked.snippet?.title || 'Directo en YouTube',
          channelTitle: picked.snippet?.channelTitle || rawHandle || picked.id,
          viewers: liveDetails.concurrentViewers ? Number(liveDetails.concurrentViewers) : null,
          startedAt: liveDetails.actualStartTime ? Date.parse(liveDetails.actualStartTime) : null,
          activeLiveChatId: liveDetails.activeLiveChatId || null,
          quotaUsed: quota.used
        };

        const body = JSON.stringify(resultObj);
        ctx.waitUntil(
          cache.put(
            ytCacheKey,
            new Response(body, { headers: { 'Cache-Control': 'public, max-age=40' } })
          )
        );
        return new Response(body, { status: 200, headers });
      } catch {
        return jsonResponse({ degraded: true, error: 'Timeout YouTube API' }, 200, headers);
      }
    }

    // 4. YouTube Chat: /youtube/chat?chatId=&pageToken=
    if (url.pathname === '/youtube/chat') {
      if (!env.YOUTUBE_API_KEY) {
        return jsonResponse({ noApiKey: true, degraded: true }, 200, headers);
      }

      const chatId = url.searchParams.get('chatId') || '';
      const pageToken = url.searchParams.get('pageToken') || '';
      if (!YT_CHAT_RE.test(chatId) || pageToken.length > 120) {
        return jsonResponse({ error: 'Parámetros de chat inválidos' }, 400, headers);
      }

      const chatCacheKey = new Request(`https://internal.cache/yt-chat-${chatId}-${pageToken}`);
      const cachedChat = await cache.match(chatCacheKey);
      if (cachedChat) {
        return new Response(await cachedChat.text(), { status: 200, headers });
      }

      const quota = await consumeYouTubeQuota(cache, env, 5);
      if (!quota.allowed) {
        return jsonResponse({ degraded: true, error: 'Cuota diaria protegida' }, 200, headers);
      }

      try {
        const chatUrl = new URL('https://www.googleapis.com/youtube/v3/liveChat/messages');
        chatUrl.searchParams.set('part', 'snippet,authorDetails');
        chatUrl.searchParams.set('liveChatId', chatId);
        chatUrl.searchParams.set('maxResults', '50');
        if (pageToken) chatUrl.searchParams.set('pageToken', pageToken);
        chatUrl.searchParams.set('key', env.YOUTUBE_API_KEY);

        const res = await fetch(chatUrl.toString(), { signal: AbortSignal.timeout(8000) });
        const data = await res.json();
        if (!res.ok) {
          return jsonResponse({ degraded: true, error: data?.error?.message || 'Chat API no disponible' }, 200, headers);
        }

        const body = JSON.stringify({
          nextPageToken: data.nextPageToken || '',
          pollingIntervalMillis: Math.max(6000, Number(data.pollingIntervalMillis) || 6000),
          items: Array.isArray(data.items) ? data.items : []
        });

        ctx.waitUntil(
          cache.put(
            chatCacheKey,
            new Response(body, { headers: { 'Cache-Control': 'public, max-age=5' } })
          )
        );
        return new Response(body, { status: 200, headers });
      } catch {
        return jsonResponse({ degraded: true, error: 'Timeout leyendo chat YouTube' }, 200, headers);
      }
    }

    return jsonResponse({ error: 'Ruta no encontrada' }, 404, headers);
  }
};

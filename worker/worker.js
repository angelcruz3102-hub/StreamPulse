const SLUG_RE = /^[a-zA-Z0-9_-]{2,32}$/;
const ipHits = new Map();

function corsHeaders(origin, allowedOrigin) {
  const allow = origin === allowedOrigin ? origin : allowedOrigin;
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = ipHits.get(ip) || { count: 0, resetAt: now + 60000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60000;
  }
  entry.count++;
  ipHits.set(ip, entry);
  return entry.count <= 60;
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
    body: body.toString()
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
    const allowedOrigin = env.ALLOWED_ORIGIN || '*';
    const headers = corsHeaders(origin, allowedOrigin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'GET') {
      return new Response(JSON.stringify({ error: 'Método no permitido' }), { status: 405, headers });
    }

    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!checkRateLimit(clientIp)) {
      return new Response(JSON.stringify({ error: 'Rate limit excedido (60 req/min)' }), { status: 429, headers });
    }

    const cache = caches.default;

    // 1. Endpoint Kick: /kick/resolve?slug=
    if (url.pathname === '/kick/resolve') {
      const slug = (url.searchParams.get('slug') || '').toLowerCase();
      if (!SLUG_RE.test(slug)) {
        return new Response(JSON.stringify({ error: 'Slug inválido' }), { status: 400, headers });
      }

      const liveCacheKey = new Request(`https://internal.cache/kick-live-${slug}`);
      const cachedLive = await cache.match(liveCacheKey);
      if (cachedLive) {
        const body = await cachedLive.text();
        return new Response(body, { status: 200, headers });
      }

      const chatIdKey = new Request(`https://internal.cache/kick-chatid-${slug}`);
      let chatroomId = null;
      const cachedChat = await cache.match(chatIdKey);
      if (cachedChat) {
        chatroomId = (await cachedChat.json()).chatroomId;
      }

      let live = false;
      let title = slug;
      let viewers = null;
      let startedAt = null;
      let playbackUrl = null;
      let channelId = null;

      // API Oficial de Kick (App Token)
      const appToken = await getKickAppToken(env, cache);
      if (appToken) {
        const offRes = await fetch(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`, {
          headers: { Authorization: `Bearer ${appToken}`, Accept: 'application/json' }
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

      // Endpoint v2 para obtener chatroomId y playbackUrl
      const v2Res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/json'
        }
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
          new Response(payload, { headers: { 'Cache-Control': 'public, max-age=45' } })
        )
      );

      return new Response(payload, { status: 200, headers });
    }

    // 2. Endpoint Twitch fallback: /twitch/hls?channel=
    if (url.pathname === '/twitch/hls') {
      const channel = (url.searchParams.get('channel') || '').toLowerCase();
      if (!SLUG_RE.test(channel)) {
        return new Response(JSON.stringify({ error: 'Canal inválido' }), { status: 400, headers });
      }

      const gqlRes = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: {
          'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          operationName: 'PlaybackAccessToken_Template',
          query: 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature } }',
          variables: { isLive: true, login: channel, isVod: false, vodID: '', playerType: 'site' }
        })
      });

      const gqlJson = await gqlRes.json();
      const tokenData = gqlJson?.data?.streamPlaybackAccessToken;
      return new Response(JSON.stringify({ tokenData }), { status: 200, headers });
    }

    return new Response(JSON.stringify({ error: 'Ruta no encontrada' }), { status: 404, headers });
  }
};

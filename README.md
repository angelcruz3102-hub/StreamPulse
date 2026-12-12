# StreamPulse v2.0

Copiloto web progresivo (PWA) para monitorear audio, video, red y radar de chat en **Twitch**, **Kick** y **YouTube** en modo **Estudio (PC)** e **IRL (Móvil)**.

## Despliegue paso a paso (< 10 minutos)

### Paso 1: Publicar el frontend en GitHub Pages (3 min)
1. Sube todos los archivos de la raíz (`index.html`, `styles.css`, `manifest.webmanifest`, `sw.js`, `state.js`, `app.js`, `audio-engine.js`, `video-engine.js`, `radar.js`, `hype.js`, `alerts.js`, `room.js`, `ui.js` y la carpeta `connectors/`) a tu repositorio en GitHub.
2. Ve a **Settings → Pages**, selecciona **Source: GitHub Actions** y publica con el workflow estático.
3. Abre `https://TU-USUARIO.github.io/TU-REPO/`. Twitch ya funciona sin configuración adicional.

### Paso 2: Desplegar el Cloudflare Worker gratuito (4 min — opcional para Kick auto)
1. Registra tu aplicación en [dev.kick.com](https://dev.kick.com) para obtener `KICK_CLIENT_ID` y `KICK_CLIENT_SECRET`.
2. Edita `worker/wrangler.toml` y pon tu dominio exacto en `ALLOWED_ORIGIN = "https://TU-USUARIO.github.io"`.
3. Ejecuta desde la carpeta `worker/`:
   ```bash
   npx wrangler login
   npx wrangler secret put KICK_CLIENT_ID
   npx wrangler secret put KICK_CLIENT_SECRET
   npx wrangler deploy

4. Copia la URL https://streampulse-worker....workers.dev y pégala en ⚙️ Config → Cloudflare Worker dentro de la app.
   
​Paso 3: Configurar YouTube Data API v3 (2 min — opcional)
​1. En Google Cloud Console, habilita YouTube Data API v3 y crea una API Key.
​2. Restringe la clave por Referentes HTTP (https://TU-USUARIO.github.io/*) y por API (YouTube Data API v3).
​3. Pégala en ⚙️ Config → YouTube Data API v3.

## 5. Riesgos conocidos y plan de fallback

1. **Bloqueo de Cloudflare sobre `[kick.com/api/v2/channels/](https://kick.com/api/v2/channels/){slug}` desde IPs de datacenter (Workers):**
   * *Mitigación:* El Worker consulta primero la API oficial `[api.kick.com/public/v1](https://api.kick.com/public/v1)` (que no sufre bloqueo anti-bot) para viewers y estado en vivo, y cachea el `chatroomId` durante 24 h. Si v2 falla, la UI muestra automáticamente el campo **Plan B ("Conectar ID")** para pegar el ID numérico una sola vez y guardarlo en `localStorage`.
2. **Restricción de `AudioContext` y `MediaSource` en Safari iOS:**
   * *Mitigación:* En iOS 17.1+ `hls.js` utiliza `ManagedMediaSource` automáticamente. En iOS anteriores degradamos al reproductor nativo y mostramos `"Solo estado de red (iOS < 17.1)"`. Además, en iOS Safari no existe `navigator.vibrate` y al bloquear la pantalla se suspende JS; por eso se activa Screen Wake Lock y se recomienda usar un segundo dispositivo o la Sala de Moderador P2P.
3. **Extracción directa de audio/video en YouTube:**
   * *Mitigación:* Los iframes de YouTube bloquean el acceso al flujo PCM por política de origen cruzado. La app evita promesas falsas: permite seleccionar el audio de Twitch o Kick como **"fuente de verdad"** en multistream, o usar captura manual como respaldo secundario.
4. **Cambios sin aviso en endpoints internos de Twitch GQL o Pusher de Kick:**
   * *Mitigación:* Ambos conectores están aislados en `connectors/twitch.js` y `connectors/kick.js` con timeouts estrictos de 12 s, backoff exponencial y diagnóstico visible con causa legible para evitar estados colgados en `"Conectando"`.

import { buildSafeEmbedUrl, sanitizeText } from './security.js';

function isValidHttpsStreamUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

function applySecureIframeAttrs(iframe, titleText) {
  iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
  iframe.setAttribute('loading', 'lazy');
  iframe.allow = 'autoplay; fullscreen; picture-in-picture';
  iframe.title = sanitizeText(titleText || 'Reproductor en vivo', 100);
}

export class VideoEngine {
  constructor(onMetricsUpdate, onFault) {
    this.onMetricsUpdate = onMetricsUpdate;
    this.onFault = onFault;
    this.players = new Map();
    this.canvas = document.createElement('canvas');
    this.canvas.width = 32;
    this.canvas.height = 18;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.timer = setInterval(() => this.inspectAll(), 1000);
  }

  mountHlsSource(source, containerEl, ecoMode, onAudioReady, useCors = true) {
    this.unmountSource(source.id);
    if (!isValidHttpsStreamUrl(source.playbackUrl)) return;

    source.hasHls = true;
    const video = document.createElement('video');
    video.playsInline = true;
    video.autoplay = true;
    video.muted = true; // Inicia muteado para evitar sonido en bocinas antes de enlazar el analizador interno
    video.volume = 1.0;
    if (useCors) video.crossOrigin = 'anonymous';
    video.dataset.sourceId = source.id;
    containerEl.appendChild(video);

    const entry = {
      source,
      video,
      hls: null,
      useCors,
      prevFrame: null,
      freezeSeconds: 0,
      blackSeconds: 0,
      waitingCount: 0,
      lastDecodedFrames: 0,
      lastCheckTs: performance.now(),
      fps: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      light: 'gray',
      badStreakSec: 0,
      goodStreakSec: 0,
      adBreak: false
    };

    video.addEventListener('waiting', () => { entry.waitingCount++; });
    video.addEventListener('stalled', () => { entry.waitingCount++; });

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        lowLatencyMode: true,
        maxBufferLength: 12,
        enableWorker: true
      });
      entry.hls = hls;
      hls.loadSource(source.playbackUrl);
      hls.attachMedia(video);

      hls.on(window.Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        const levels = data.levels || [];
        if (levels.length > 0) {
          let chosen = 0;
          if (ecoMode) {
            const audioIdx = levels.findIndex((l) => l.height === 0 || /audio/i.test(l.name || ''));
            chosen = audioIdx > -1 ? audioIdx : 0;
          }
          hls.currentLevel = chosen;
          entry.bitrateKbps = Math.round((levels[chosen]?.bitrate || 0) / 1000);
        }
        video.play().catch(() => {});
        if (useCors && onAudioReady) onAudioReady(source.id, video);
      });

      hls.on(window.Hls.Events.ERROR, (_evt, errData) => {
        if (errData.fatal) {
          if (useCors) {
            this.mountHlsSource(source, containerEl, ecoMode, null, false);
          } else if (source.platform === 'kick') {
            this.mountKickIframe(source, containerEl);
          } else if (source.platform === 'twitch') {
            this.mountTwitchIframe(source, containerEl);
          }
        }
      });

      hls.on(window.Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
        const lvl = hls.levels?.[data.level];
        if (lvl?.bitrate) entry.bitrateKbps = Math.round(lvl.bitrate / 1000);
      });

      hls.on(window.Hls.Events.LEVEL_UPDATED, (_evt, data) => {
        const details = data.details;
        const rawTags = details?.dateRanges || {};
        entry.adBreak = Object.values(rawTags).some((dr) =>
          /ad|stitched|amazon/i.test(String(dr.id || '') + String(dr.class || ''))
        );
      });
    } else {
      video.src = source.playbackUrl;
      video.addEventListener(
        'loadedmetadata',
        () => {
          if (useCors && onAudioReady) onAudioReady(source.id, video);
        },
        { once: true }
      );
      video.play().catch(() => {});
    }

    this.players.set(source.id, entry);
  }

  mountYouTubeIframe(source, containerEl) {
    this.unmountSource(source.id);
    const safeSrc = buildSafeEmbedUrl('youtube', source.videoId);
    if (!safeSrc) return;

    source.hasHls = false;
    const iframe = document.createElement('iframe');
    iframe.src = safeSrc;
    applySecureIframeAttrs(iframe, source.title || 'Directo en YouTube');
    containerEl.appendChild(iframe);

    this.players.set(source.id, {
      source,
      iframe,
      isIframeOnly: true,
      light: 'green',
      fps: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      adBreak: false
    });
  }

  mountKickIframe(source, containerEl) {
    this.unmountSource(source.id);
    const safeSrc = buildSafeEmbedUrl('kick', source.slug);
    if (!safeSrc) return;

    source.hasHls = false;
    const iframe = document.createElement('iframe');
    iframe.src = safeSrc;
    iframe.dataset.kickEmbed = source.slug;
    applySecureIframeAttrs(iframe, `Kick ${source.displayName || source.slug}`);
    containerEl.appendChild(iframe);

    this.players.set(source.id, {
      source,
      iframe,
      isIframeOnly: true,
      light: 'green',
      fps: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      adBreak: false
    });
  }

  mountTwitchIframe(source, containerEl) {
    this.unmountSource(source.id);
    const safeSrc = buildSafeEmbedUrl('twitch', source.slug);
    if (!safeSrc) return;

    source.hasHls = false;
    const iframe = document.createElement('iframe');
    iframe.src = safeSrc;
    iframe.dataset.twitchEmbed = source.slug;
    applySecureIframeAttrs(iframe, `Twitch ${source.displayName || source.slug}`);
    containerEl.appendChild(iframe);

    this.players.set(source.id, {
      source,
      iframe,
      isIframeOnly: true,
      light: 'green',
      fps: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      adBreak: false
    });
  }

  unmountSource(sourceId) {
    const entry = this.players.get(sourceId);
    if (!entry) return;
    if (entry.source) entry.source.hasHls = false;
    if (entry.hls) {
      try { entry.hls.destroy(); } catch { /* ignore */ }
    }
    if (entry.video) {
      try {
        entry.video.pause();
        entry.video.removeAttribute('src');
        entry.video.load();
        entry.video.remove();
      } catch { /* ignore */ }
    }
    if (entry.iframe) {
      entry.iframe.remove();
    }
    this.players.delete(sourceId);
  }

  inspectAll() {
    for (const [sourceId, entry] of this.players.entries()) {
      if (entry.isIframeOnly) {
        this.onMetricsUpdate(sourceId, {
          light: 'green',
          freeze: false,
          blackScreen: false,
          fps: null,
          droppedFrames: 0,
          bitrateKbps: null,
          latencySec: null,
          adBreak: false
        });
        continue;
      }

      const v = entry.video;
      const now = performance.now();
      const dtSec = Math.max(0.5, (now - entry.lastCheckTs) / 1000);
      entry.lastCheckTs = now;

      if (v.getVideoPlaybackQuality) {
        const q = v.getVideoPlaybackQuality();
        const deltaFrames = q.totalVideoFrames - entry.lastDecodedFrames;
        entry.lastDecodedFrames = q.totalVideoFrames;
        entry.fps = Math.max(0, Math.round(deltaFrames / dtSec));
        entry.droppedFrames = q.droppedVideoFrames;
      }

      if (entry.hls && typeof entry.hls.latency === 'number') {
        entry.latencySec = Number(entry.hls.latency.toFixed(1));
      }

      let freeze = false;
      let blackScreen = false;

      if (!v.paused && !v.ended && v.readyState >= 2 && v.videoWidth > 0 && !entry.adBreak && entry.useCors) {
        try {
          this.ctx.drawImage(v, 0, 0, 32, 18);
          const pixels = this.ctx.getImageData(0, 0, 32, 18).data;
          let lumaSum = 0;
          let diffSum = 0;
          const totalPx = 32 * 18;

          for (let i = 0; i < pixels.length; i += 4) {
            const luma = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
            lumaSum += luma;
            if (entry.prevFrame) {
              diffSum += Math.abs(pixels[i] - entry.prevFrame[i]) +
                         Math.abs(pixels[i + 1] - entry.prevFrame[i + 1]) +
                         Math.abs(pixels[i + 2] - entry.prevFrame[i + 2]);
            }
          }

          const meanLuma = lumaSum / totalPx;
          const meanDiff = entry.prevFrame ? diffSum / (totalPx * 3) : 99;
          entry.prevFrame = new Uint8ClampedArray(pixels);

          entry.freezeSeconds = meanDiff < 1.2 ? entry.freezeSeconds + 1 : 0;
          entry.blackSeconds = meanLuma < 8 ? entry.blackSeconds + 1 : 0;

          freeze = entry.freezeSeconds >= 6;
          blackScreen = entry.blackSeconds >= 5;
        } catch { /* cross-origin canvas fallback */ }
      }

      if (freeze) this.onFault(sourceId, 'VIDEO_FREEZE', 'Imagen congelada en directo (>6 s)');
      if (blackScreen) this.onFault(sourceId, 'VIDEO_BLACK', 'Pantalla negra detectada (>5 s)');

      const hasCritical = freeze || blackScreen;
      const hasWarning = entry.waitingCount > 2 || (entry.fps !== null && entry.fps < 15);

      if (hasCritical || hasWarning) {
        entry.badStreakSec++;
        entry.goodStreakSec = 0;
        if (hasCritical && entry.badStreakSec >= 5) entry.light = 'red';
        else if (entry.badStreakSec >= 3 && entry.light !== 'red') entry.light = 'amber';
      } else {
        entry.goodStreakSec++;
        entry.badStreakSec = 0;
        if (entry.goodStreakSec >= 4) {
          entry.light = 'green';
          entry.waitingCount = 0;
        }
      }

      this.onMetricsUpdate(sourceId, {
        light: entry.light,
        freeze,
        blackScreen,
        fps: entry.fps,
        droppedFrames: entry.droppedFrames,
        bitrateKbps: entry.bitrateKbps,
        latencySec: entry.latencySec,
        adBreak: entry.adBreak
      });
    }
  }
}

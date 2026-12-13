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

function pickBestQualityLevel(levels, ecoMode) {
  if (!Array.isArray(levels) || levels.length === 0) return 0;
  if (ecoMode) {
    const audioIdx = levels.findIndex((l) => l.height === 0 || /audio/i.test(l.name || ''));
    return audioIdx > -1 ? audioIdx : 0;
  }
  let bestIdx = levels.length - 1;
  let bestScore = -1;
  levels.forEach((lvl, idx) => {
    const h = Number(lvl.height || 0);
    const br = Number(lvl.bitrate || 0);
    const score = h * 100000 + br;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });
  return bestIdx;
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
    this.timer = setInterval(() => this.inspectAll(), 500);
  }

  mountHlsSource(source, containerEl, ecoMode, onAudioReady, useCors = true) {
    this.unmountSource(source.id);
    if (!isValidHttpsStreamUrl(source.playbackUrl)) return;

    source.hasHls = true;
    const video = document.createElement('video');
    video.playsInline = true;
    video.autoplay = true;
    video.muted = true;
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
      frameMs: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      bufferAheadSec: null,
      width: 0,
      height: 0,
      light: 'gray',
      badStreakTicks: 0,
      goodStreakTicks: 0,
      adBreak: false,
      audioLinked: false
    };

    const linkAudioOnce = () => {
      if (!entry.audioLinked && onAudioReady) {
        entry.audioLinked = true;
        onAudioReady(source.id, video);
      }
    };

    video.addEventListener('waiting', () => { entry.waitingCount++; });
    video.addEventListener('stalled', () => { entry.waitingCount++; });
    video.addEventListener('playing', linkAudioOnce, { once: true });

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        lowLatencyMode: true,
        maxBufferLength: 12,
        enableWorker: true,
        capLevelToPlayerSize: false
      });
      entry.hls = hls;
      hls.loadSource(source.playbackUrl);
      hls.attachMedia(video);

      hls.on(window.Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        const levels = data.levels || [];
        if (levels.length > 0) {
          const chosen = pickBestQualityLevel(levels, ecoMode);
          hls.currentLevel = chosen;
          hls.loadLevel = chosen;
          const lvl = levels[chosen];
          if (lvl?.bitrate) entry.bitrateKbps = Math.round(lvl.bitrate / 1000);
          if (lvl?.width) entry.width = lvl.width;
          if (lvl?.height) entry.height = lvl.height;
        }
        video.play().then(linkAudioOnce).catch(() => {});
      });

      hls.on(window.Hls.Events.FRAG_LOADED, (_evt, data) => {
        const stats = data?.frag?.stats;
        if (stats && typeof stats.loading?.end === 'number' && typeof stats.loading?.start === 'number') {
          const fragMs = Math.max(1, Math.round(stats.loading.end - stats.loading.start));
          source.lastLatencyMs = fragMs;
        }
      });

      hls.on(window.Hls.Events.ERROR, (_evt, errData) => {
        if (errData.fatal) {
          if (useCors) {
            this.mountHlsSource(source, containerEl, ecoMode, onAudioReady, false);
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
        if (lvl?.width) entry.width = lvl.width;
        if (lvl?.height) entry.height = lvl.height;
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
      video.addEventListener('loadedmetadata', linkAudioOnce, { once: true });
      video.play().then(linkAudioOnce).catch(() => {});
    }

    this.players.set(source.id, entry);
  }

  setEcoMode(ecoMode) {
    for (const entry of this.players.values()) {
      if (entry.hls && Array.isArray(entry.hls.levels) && entry.hls.levels.length > 0) {
        const chosen = pickBestQualityLevel(entry.hls.levels, ecoMode);
        entry.hls.currentLevel = chosen;
        entry.hls.loadLevel = chosen;
      }
    }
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
      frameMs: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      bufferAheadSec: null,
      width: 0,
      height: 0,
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
      frameMs: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      bufferAheadSec: null,
      width: 0,
      height: 0,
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
      frameMs: null,
      droppedFrames: 0,
      bitrateKbps: null,
      latencySec: null,
      bufferAheadSec: null,
      width: 0,
      height: 0,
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
          frameMs: null,
          droppedFrames: 0,
          bitrateKbps: null,
          latencySec: null,
          bufferAheadSec: null,
          width: 0,
          height: 0,
          adBreak: false
        });
        continue;
      }

      const v = entry.video;
      const now = performance.now();
      const dtSec = Math.max(0.25, (now - entry.lastCheckTs) / 1000);
      entry.lastCheckTs = now;
      if (v.videoWidth > 0) entry.width = v.videoWidth;
      if (v.videoHeight > 0) entry.height = v.videoHeight;

      if (v.buffered && v.buffered.length > 0) {
        const end = v.buffered.end(v.buffered.length - 1);
        entry.bufferAheadSec = Number(Math.max(0, end - v.currentTime).toFixed(1));
      }

      if (v.getVideoPlaybackQuality) {
        const q = v.getVideoPlaybackQuality();
        const deltaFrames = q.totalVideoFrames - entry.lastDecodedFrames;
        entry.lastDecodedFrames = q.totalVideoFrames;
        const rawFps = Math.max(0, Math.round(deltaFrames / dtSec));
        entry.fps = rawFps;
        entry.frameMs = rawFps > 0 ? Number((1000 / rawFps).toFixed(1)) : null;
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

          entry.freezeSeconds = meanDiff < 1.2 ? entry.freezeSeconds + dtSec : 0;
          entry.blackSeconds = meanLuma < 8 ? entry.blackSeconds + dtSec : 0;

          freeze = entry.freezeSeconds >= 6;
          blackScreen = entry.blackSeconds >= 5;
        } catch { /* cross-origin canvas fallback */ }
      }

      if (freeze) this.onFault(sourceId, 'VIDEO_FREEZE', 'Imagen congelada en directo (>6 s)');
      if (blackScreen) this.onFault(sourceId, 'VIDEO_BLACK', 'Pantalla negra detectada (>5 s)');

      const hasCritical = freeze || blackScreen;
      const hasWarning = entry.waitingCount > 2 || (entry.fps !== null && entry.fps > 0 && entry.fps < 15);

      if (hasCritical || hasWarning) {
        entry.badStreakTicks++;
        entry.goodStreakTicks = 0;
        if (hasCritical && entry.badStreakTicks >= 10) entry.light = 'red';
        else if (entry.badStreakTicks >= 6 && entry.light !== 'red') entry.light = 'amber';
      } else {
        entry.goodStreakTicks++;
        entry.badStreakTicks = 0;
        if (entry.goodStreakTicks >= 8) {
          entry.light = 'green';
          entry.waitingCount = 0;
        }
      }

      this.onMetricsUpdate(sourceId, {
        light: entry.light,
        freeze,
        blackScreen,
        fps: entry.fps,
        frameMs: entry.frameMs,
        droppedFrames: entry.droppedFrames,
        bitrateKbps: entry.bitrateKbps,
        latencySec: entry.latencySec,
        bufferAheadSec: entry.bufferAheadSec,
        width: entry.width,
        height: entry.height,
        adBreak: entry.adBreak
      });
    }
  }
}

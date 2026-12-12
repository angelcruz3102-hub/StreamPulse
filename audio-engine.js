import { STATUS } from './state.js';

export class AudioEngine {
  constructor(onMetricsUpdate, onFault) {
    this.onMetricsUpdate = onMetricsUpdate;
    this.onFault = onFault;
    this.ctx = null;
    this.analyser = null;
    this.sourceNodes = new Map();
    this.videoElements = new Map();
    this.manualStreamNode = null;
    this.activeSourceId = null;
    this.timer = null;
    this.demoPhase = 0;

    this.rmsHistory = [];
    this.silenceMs = 0;
    this.lowVoiceMs = 0;
    this.clipMs = 0;
    this.hadRecentSpeech = false;
    this.lastSpeechAt = 0;
    this.iosUnsupported = this.detectLegacyIos();

    const unlockAudio = () => {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      if (this.activeSourceId && this.videoElements.has(this.activeSourceId)) {
        const v = this.videoElements.get(this.activeSourceId);
        v.muted = false;
        v.volume = 0.05;
        v.play().catch(() => {});
      }
    };
    document.addEventListener('pointerdown', unlockAudio, { passive: true });
    document.addEventListener('keydown', unlockAudio, { passive: true });
  }

  detectLegacyIos() {
    const ua = navigator.userAgent || '';
    const isIos = /iPad|iPhone|iPod/.test(ua);
    if (!isIos) return false;
    const match = ua.match(/OS (\d+)_(\d+)/);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major < 17 || (major === 17 && minor < 1);
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.25;
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  attachVideoElement(sourceId, videoEl) {
    if (this.iosUnsupported) {
      this.onMetricsUpdate({
        status: STATUS.SIN_DATOS,
        note: 'Solo estado de red (iOS < 17.1)',
        rmsDb: null,
        peakDb: null,
        noiseFloorDb: null
      });
      return;
    }

    this.ensureContext();
    this.videoElements.set(sourceId, videoEl);
    if (!this.sourceNodes.has(sourceId)) {
      try {
        const node = this.ctx.createMediaElementSource(videoEl);
        this.sourceNodes.set(sourceId, node);
      } catch {
        return;
      }
    }
    this.selectSource(sourceId);
  }

  detachSource(sourceId) {
    const node = this.sourceNodes.get(sourceId);
    if (node) {
      try { node.disconnect(); } catch { /* ignore */ }
      this.sourceNodes.delete(sourceId);
    }
    this.videoElements.delete(sourceId);
    if (this.activeSourceId === sourceId) {
      this.activeSourceId = null;
      const next = this.sourceNodes.keys().next().value;
      if (next) this.selectSource(next);
    }
  }

  selectSource(sourceId) {
    if (!this.ctx || !this.analyser) return;
    for (const [id, node] of this.sourceNodes.entries()) {
      try { node.disconnect(); } catch { /* ignore */ }
      const v = this.videoElements.get(id);
      if (v) v.muted = id !== sourceId;
    }
    const target = this.sourceNodes.get(sourceId);
    if (target) {
      target.connect(this.analyser);
      this.activeSourceId = sourceId;
      const activeVid = this.videoElements.get(sourceId);
      if (activeVid) {
        activeVid.muted = false;
        activeVid.volume = 0.05;
        activeVid.play().catch(() => {
          activeVid.muted = true;
          activeVid.play().catch(() => {});
        });
      }
      this.resetWindows();
      this.startLoop();
    }
  }

  async attachManualCapture() {
    this.ensureContext();
    let stream;
    if (navigator.mediaDevices?.getDisplayMedia) {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    if (this.manualStreamNode) {
      try { this.manualStreamNode.disconnect(); } catch { /* ignore */ }
    }
    this.manualStreamNode = this.ctx.createMediaStreamSource(stream);
    this.manualStreamNode.connect(this.analyser);
    this.activeSourceId = 'manual';
    this.resetWindows();
    this.startLoop();
  }

  resetWindows() {
    this.rmsHistory = [];
    this.silenceMs = 0;
    this.lowVoiceMs = 0;
    this.clipMs = 0;
  }

  startLoop() {
    if (this.timer) return;
    this.timer = setInterval(() => this.sample(), 100);
  }

  stopLoop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  sampleDemo() {
    this.demoPhase += 0.25;
    const rmsDb = -18 + Math.sin(this.demoPhase) * 4.5;
    const peakDb = rmsDb + 5.2;
    const noiseFloorDb = -52;
    this.onMetricsUpdate({
      status: STATUS.OK,
      sourceId: 'demo',
      rmsDb,
      peakDb,
      noiseFloorDb,
      muted: false,
      lowVoice: false,
      clipping: false,
      noisy: false
    });
  }

  sample() {
    if (!this.analyser || !this.activeSourceId) return;

    const len = this.analyser.fftSize;
    const timeData = new Float32Array(len);
    const freqData = new Float32Array(this.analyser.frequencyBinCount);
    this.analyser.getFloatTimeDomainData(timeData);
    this.analyser.getFloatFrequencyData(freqData);

    let sumSq = 0;
    let peak = 0;
    let clippedSamples = 0;

    for (let i = 0; i < len; i++) {
      const s = timeData[i];
      const abs = Math.abs(s);
      sumSq += s * s;
      if (abs > peak) peak = abs;
      if (abs >= 0.99) clippedSamples++;
    }

    const rms = Math.sqrt(sumSq / len);
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -100;
    const peakDb = peak > 1e-6 ? 20 * Math.log10(peak) : -100;
    const clipRatio = clippedSamples / len;

    this.rmsHistory.push(rmsDb);
    if (this.rmsHistory.length > 300) this.rmsHistory.shift();

    if (rmsDb > -30) {
      this.hadRecentSpeech = true;
      this.lastSpeechAt = Date.now();
    } else if (Date.now() - this.lastSpeechAt > 300000) {
      this.hadRecentSpeech = false;
    }

    this.silenceMs = rmsDb < -80 ? this.silenceMs + 100 : 0;
    const muted = this.silenceMs >= 5000;

    const recent150 = this.rmsHistory.slice(-150);
    const mean15s = recent150.reduce((a, b) => a + b, 0) / Math.max(1, recent150.length);
    this.lowVoiceMs = (this.hadRecentSpeech && !muted && mean15s < -35) ? this.lowVoiceMs + 100 : 0;
    const lowVoice = this.lowVoiceMs >= 15000;

    this.clipMs = (peakDb >= -1 || clipRatio >= 0.005) ? this.clipMs + 100 : 0;
    const clipping = this.clipMs >= 2000;

    const sorted = [...this.rmsHistory].sort((a, b) => a - b);
    const p10Index = Math.floor(sorted.length * 0.1);
    const noiseFloorDb = sorted.length >= 30 ? sorted[p10Index] : -60;
    const spectralFlatness = this.computeSpectralFlatness(freqData);
    const noisy = (sorted.length >= 100 && noiseFloorDb > -40) || spectralFlatness > 0.68;

    if (muted) this.onFault(this.activeSourceId, 'AUDIO_MUTED', 'Audio muteado o en silencio total (>5 s)');
    if (clipping) this.onFault(this.activeSourceId, 'AUDIO_CLIPPING', 'Micrófono saturando / distorsión');
    if (lowVoice) this.onFault(this.activeSourceId, 'AUDIO_LOW', 'Volumen de voz muy bajo (<-35 dBFS)');
    if (noisy) this.onFault(this.activeSourceId, 'AUDIO_NOISE', 'Ruido de fondo o interferencia detectada');

    this.onMetricsUpdate({
      status: STATUS.OK,
      sourceId: this.activeSourceId,
      rmsDb,
      peakDb,
      noiseFloorDb,
      muted,
      lowVoice,
      clipping,
      noisy
    });
  }

  computeSpectralFlatness(freqDb) {
    const sampleRate = this.ctx?.sampleRate || 48000;
    const binHz = sampleRate / (freqDb.length * 2);
    let logSum = 0;
    let linSum = 0;
    let count = 0;
    let voiceEnergy = 0;

    for (let i = 1; i < freqDb.length; i++) {
      const hz = i * binHz;
      if (hz > 12000) break;
      const mag = Math.pow(10, freqDb[i] / 20);
      logSum += Math.log(mag + 1e-12);
      linSum += mag;
      count++;
      if (hz >= 300 && hz <= 3400) voiceEnergy += mag;
    }

    if (!count || linSum <= 0) return 0;
    const geoMean = Math.exp(logSum / count);
    const ariMean = linSum / count;
    const voiceShare = voiceEnergy / linSum;
    return voiceShare < 0.35 ? geoMean / ariMean : 0;
  }
}

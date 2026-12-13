import { store } from './state.js';
import { sanitizeText } from './security.js';

const COOLDOWN_MS = 60000;
const NTFY_TOPIC_RE = /^[a-zA-Z0-9_-]{3,64}$/;

export class AlertManager {
  constructor(onVisualFlash) {
    this.onVisualFlash = onVisualFlash;
    this.lastSentAt = new Map();
    this.firstSeenAt = new Map();
    this.wakeLock = null;
  }

  async requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
    } catch { /* requiere interacción de usuario en algunos navegadores */ }
  }

  muteFor(minutes = 5) {
    store.alertsMutedUntil = Date.now() + minutes * 60000;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }

  trigger(sourceLabel, code, shortSpokenText, severity = 'critical') {
    if (store.adActive) return;
    if (Date.now() < (store.alertsMutedUntil || 0)) return;
    if (store.config.criticalOnly && severity !== 'critical') return;

    const safeSource = sanitizeText(sourceLabel, 60);
    const safeCode = sanitizeText(code, 40);
    const safeText = sanitizeText(shortSpokenText, 180);
    if (!safeText) return;

    const key = `${safeSource}:${safeCode}`;
    const now = Date.now();
    const last = this.lastSentAt.get(key) || 0;

    if (!this.firstSeenAt.has(key)) this.firstSeenAt.set(key, now);
    if (now - last < COOLDOWN_MS) return;

    this.lastSentAt.set(key, now);
    const persisting = now - this.firstSeenAt.get(key) > 180000;
    const message = persisting ? `Persiste: ${safeText}` : safeText;

    // 1. Flash visual + ARIA live
    if (this.onVisualFlash && store.config.soundEnabled !== false) {
      this.onVisualFlash(severity, message);
    } else if (this.onVisualFlash) {
      this.onVisualFlash(severity, message);
    }

    // 2. Vibración donde exista (Android Chrome)
    if (navigator.vibrate) {
      navigator.vibrate(severity === 'critical' ? [250, 100, 250, 100, 300] : [180, 80, 180]);
    }

    // 3. Voz sintetizada en español
    const voiceActive = store.config.voiceEnabled !== false && store.config.voiceAlerts !== false;
    if (voiceActive && 'speechSynthesis' in window) {
      const utter = new SpeechSynthesisUtterance(message);
      utter.lang = 'es-ES';
      utter.pitch = severity === 'critical' ? 1.2 : 0.95;
      utter.rate = 1.08;
      window.speechSynthesis.speak(utter);
    }

    // 4. Push externo opcional solo si hay tópico ntfy válido (sin tokens secretos en cliente)
    this.sendExternalPush(message);
  }

  clearFault(sourceLabel, code) {
    const safeSource = sanitizeText(sourceLabel, 60);
    const safeCode = sanitizeText(code, 40);
    this.firstSeenAt.delete(`${safeSource}:${safeCode}`);
  }

  async sendExternalPush(text) {
    const topic = String(store.config.ntfyTopic || '').trim();
    if (topic && NTFY_TOPIC_RE.test(topic)) {
      fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        body: `StreamPulse: ${sanitizeText(text, 200)}`
      }).catch(() => {});
    }
  }
}

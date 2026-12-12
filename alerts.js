import { store } from './state.js';

const COOLDOWN_MS = 60000;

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
    if (Date.now() < store.alertsMutedUntil) return;

    const key = `${sourceLabel}:${code}`;
    const now = Date.now();
    const last = this.lastSentAt.get(key) || 0;

    if (!this.firstSeenAt.has(key)) this.firstSeenAt.set(key, now);
    if (now - last < COOLDOWN_MS) return;

    this.lastSentAt.set(key, now);
    const persisting = now - this.firstSeenAt.get(key) > 180000;
    const message = persisting ? `Persiste: ${shortSpokenText}` : shortSpokenText;

    // 1. Flash visual + ARIA live
    if (this.onVisualFlash) this.onVisualFlash(severity, message);

    // 2. Vibración donde exista (Android Chrome)
    if (navigator.vibrate) {
      navigator.vibrate(severity === 'critical' ? [250, 100, 250, 100, 300] : [180, 80, 180]);
    }

    // 3. Voz sintetizada en español
    if (store.config.voiceAlerts && 'speechSynthesis' in window) {
      const utter = new SpeechSynthesisUtterance(message);
      utter.lang = 'es-ES';
      utter.pitch = severity === 'critical' ? 1.2 : 0.95;
      utter.rate = 1.08;
      window.speechSynthesis.speak(utter);
    }

    // 4. Push externo opcional (ntfy.sh / Telegram)
    this.sendExternalPush(message);
  }

  clearFault(sourceLabel, code) {
    this.firstSeenAt.delete(`${sourceLabel}:${code}`);
  }

  async sendExternalPush(text) {
    const { ntfyTopic, tgToken, tgChatId } = store.config;

    if (ntfyTopic?.trim()) {
      fetch(`https://ntfy.sh/${encodeURIComponent(ntfyTopic.trim())}`, {
        method: 'POST',
        body: `StreamPulse: ${text}`
      }).catch(() => {});
    }

    if (tgToken?.trim() && tgChatId?.trim()) {
      fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken.trim())}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: tgChatId.trim(), text: `⚡ StreamPulse: ${text}` })
      }).catch(() => {});
    }
  }
}

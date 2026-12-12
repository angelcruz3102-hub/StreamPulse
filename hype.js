export class HypeEngine {
  constructor(onAutoMarker) {
    this.onAutoMarker = onAutoMarker;
    this.buckets = []; // 10s buckets over 5 min (30 buckets)
    this.currentBucket = this.newBucket();
    this.highStreakSec = 0;
    this.lastAutoMarkerAt = 0;
    this.score = 0;

    setInterval(() => this.rotateBucket(), 10000);
  }

  newBucket() {
    return {
      msgs: 0,
      users: new Set(),
      emotes: 0,
      rmsSamples: [],
      viewersDelta: 0
    };
  }

  recordMessage(msg) {
    this.currentBucket.msgs++;
    this.currentBucket.users.add(msg.userId);
    if (msg.emotes?.length) this.currentBucket.emotes += msg.emotes.length;
  }

  recordLoudness(rmsDb) {
    if (typeof rmsDb === 'number' && rmsDb > -90) {
      this.currentBucket.rmsSamples.push(rmsDb);
    }
  }

  recordViewersDelta(delta) {
    if (typeof delta === 'number') {
      this.currentBucket.viewersDelta += delta;
    }
  }

  rotateBucket() {
    this.buckets.push(this.currentBucket);
    if (this.buckets.length > 30) this.buckets.shift();
    this.currentBucket = this.newBucket();
    this.computeScore();
  }

  zScore(val, arr) {
    if (arr.length < 3) return 0;
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
    const std = Math.sqrt(variance);
    return std > 0.01 ? (val - mean) / std : 0;
  }

  computeScore() {
    if (this.buckets.length < 2) {
      this.score = 0;
      return 0;
    }
    const latest = this.buckets[this.buckets.length - 1];
    const msgsArr = this.buckets.map((b) => b.msgs * 6);
    const uniqArr = this.buckets.map((b) => b.users.size * 6);
    const emoteArr = this.buckets.map((b) => b.emotes / Math.max(1, b.msgs));
    const loudArr = this.buckets.map((b) =>
      b.rmsSamples.length ? b.rmsSamples.reduce((a, c) => a + c, 0) / b.rmsSamples.length : -30
    );
    const viewArr = this.buckets.map((b) => b.viewersDelta);

    const zMsgs = this.zScore(latest.msgs * 6, msgsArr);
    const zUniq = this.zScore(latest.users.size * 6, uniqArr);
    const zEmote = this.zScore(latest.emotes / Math.max(1, latest.msgs), emoteArr);
    const latestLoud = latest.rmsSamples.length
      ? latest.rmsSamples.reduce((a, c) => a + c, 0) / latest.rmsSamples.length
      : -30;
    const zLoud = this.zScore(latestLoud, loudArr);
    const zView = this.zScore(latest.viewersDelta, viewArr);

    const composite = 0.35 * zMsgs + 0.20 * zUniq + 0.20 * zEmote + 0.15 * zLoud + 0.10 * zView;
    const scaled = Math.round(Math.max(0, Math.min(100, 50 + composite * 18)));
    this.score = scaled;

    if (scaled >= 75) {
      this.highStreakSec += 10;
      if (this.highStreakSec >= 10 && Date.now() - this.lastAutoMarkerAt > 45000) {
        this.lastAutoMarkerAt = Date.now();
        if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
        this.onAutoMarker(`Pico de Hype (${scaled}/100)`);
      }
    } else {
      this.highStreakSec = 0;
    }

    return scaled;
  }
}

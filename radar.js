import { sanitizeText } from './security.js';

const WINDOW_MS = 45000;

const SONG_RE = /\b(pon|ponme|play|cancion|tema|musica|rolon|pide|escuchar)\b/;
const QUESTION_START_RE = /^(que|como|cuando|donde|quien|quienes|por que|porque|cual|cuales|cuanto|cuantos|a que hora)\b/;

export function normalizeText(text) {
  return sanitizeText(text, 500)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\[emote:[^\]]+\]/g, '')
    .replace(/[^\p{L}\p{N}\s?]/gu, ' ')
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function getBigrams(str) {
  const set = new Set();
  if (str.length < 2) {
    if (str) set.add(str);
    return set;
  }
  for (let i = 0; i < str.length - 1; i++) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function jaccardSimilarity(a, b) {
  if (a === b) return 1;
  const setA = getBigrams(a);
  const setB = getBigrams(b);
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const bg of setA) {
    if (setB.has(bg)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function classifyTopic(normText, rawText) {
  const cleanNoQ = normText.replace(/\?/g, '').trim();
  if (cleanNoQ.length > 0 && cleanNoQ.length <= 3) return 'VOTO';
  if (SONG_RE.test(cleanNoQ)) return 'CANCIÓN/PEDIDO';
  if (rawText.includes('?') || rawText.includes('¿') || QUESTION_START_RE.test(cleanNoQ)) return 'PREGUNTA';
  return 'SPAM/EMOTE';
}

export class ChatRadar {
  constructor() {
    this.events = [];
    this.previousCounts = new Map();
    this.pinnedKeys = new Set();
    this.hiddenKeys = new Set();
    this.currentIndex = 0;
  }

  clear() {
    this.events = [];
    this.previousCounts.clear();
  }

  removeSource(sourceId) {
    this.events = this.events.filter((e) => e.sourceId !== sourceId);
  }

  ingest(msg) {
    if (!msg || typeof msg !== 'object') return;
    const rawClean = sanitizeText(msg.text, 500);
    const normText = normalizeText(rawClean);
    const userId = sanitizeText(msg.userId || 'anon', 80);
    if (!normText || !userId) return;

    this.events.push({
      sourceId: msg.sourceId || '',
      userId,
      rawText: rawClean,
      normText,
      timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : Date.now()
    });
    this.prune();
  }

  prune() {
    const cutoff = Date.now() - WINDOW_MS;
    while (this.events.length && this.events[0].timestamp < cutoff) {
      this.events.shift();
    }
  }

  pin(key) {
    const safeKey = sanitizeText(key, 120);
    if (!safeKey) return;
    if (this.pinnedKeys.has(safeKey)) this.pinnedKeys.delete(safeKey);
    else this.pinnedKeys.add(safeKey);
  }

  hide(key) {
    const safeKey = sanitizeText(key, 120);
    if (!safeKey) return;
    this.hiddenKeys.add(safeKey);
    this.pinnedKeys.delete(safeKey);
  }

  getStats() {
    this.prune();
    const activeUsers = new Set(this.events.map((e) => e.userId)).size;
    const msgsPerMin = Math.round((this.events.length / (WINDOW_MS / 1000)) * 60);
    return { activeUsers, msgsPerMin };
  }

  computeTrends() {
    this.prune();
    const activeChatters = new Set(this.events.map((e) => e.userId)).size;
    const threshold = Math.max(5, Math.ceil(activeChatters * 0.03));

    const clusters = [];

    for (const ev of this.events) {
      let matched = null;
      for (const cl of clusters) {
        if (cl.norm === ev.normText || (ev.normText.length > 3 && jaccardSimilarity(cl.norm, ev.normText) >= 0.7)) {
          matched = cl;
          break;
        }
      }
      if (!matched) {
        matched = {
          key: ev.normText,
          norm: ev.normText,
          sample: ev.rawText,
          users: new Set()
        };
        clusters.push(matched);
      }
      matched.users.add(ev.userId);
    }

    const nextCounts = new Map();
    const results = [];

    for (const cl of clusters) {
      if (this.hiddenKeys.has(cl.key)) continue;
      const count = cl.users.size;
      const isPinned = this.pinnedKeys.has(cl.key);
      if (!isPinned && count < threshold) continue;

      nextCounts.set(cl.key, count);
      const prev = this.previousCounts.get(cl.key) || 0;
      const trend = count > prev ? '↑' : count < prev ? '↓' : '•';

      results.push({
        key: cl.key,
        text: cl.sample,
        label: cl.sample,
        usersCount: count,
        count,
        category: classifyTopic(cl.norm, cl.sample),
        trend,
        pinned: isPinned
      });
    }

    this.previousCounts = nextCounts;
    results.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.usersCount - a.usersCount);
    return { items: results, threshold, activeChatters };
  }
}

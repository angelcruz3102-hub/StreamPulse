// room.js — Sala P2P cifrada E2E (AES-GCM) de solo lectura para moderadores
import { validateRoomSnapshot } from './security.js';

const ROOM_ID_RE = /^sp-[a-z0-9]{4,16}$/;
const BASE64_KEY_RE = /^[A-Za-z0-9+/=]{22,44}$/;
const MAX_ENCRYPTED_DATA_LEN = 6000;
const MAX_MODERATOR_PEERS = 15;

async function importAesKey(base64Key) {
  if (typeof base64Key !== 'string' || !BASE64_KEY_RE.test(base64Key)) {
    throw new Error('Formato de clave de sala inválido');
  }
  const raw = Uint8Array.from(atob(base64Key), (c) => c.charCodeAt(0));
  if (raw.byteLength !== 16 && raw.byteLength !== 32) {
    throw new Error('Longitud de clave AES inválida');
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function generateKeyBase64() {
  const raw = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...raw));
}

async function encryptJson(obj, cryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, encoded);
  return {
    iv: btoa(String.fromCharCode(...iv)),
    data: btoa(String.fromCharCode(...new Uint8Array(cipher)))
  };
}

async function decryptJson(packet, cryptoKey) {
  if (!packet || typeof packet !== 'object') return null;
  if (typeof packet.iv !== 'string' || packet.iv.length > 32) return null;
  if (typeof packet.data !== 'string' || packet.data.length > MAX_ENCRYPTED_DATA_LEN) return null;

  const iv = Uint8Array.from(atob(packet.iv), (c) => c.charCodeAt(0));
  if (iv.byteLength !== 12) return null;

  const cipher = Uint8Array.from(atob(packet.data), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, cipher);
  const rawParsed = JSON.parse(new TextDecoder().decode(plain));

  // Sanitiza y valida esquema (< 4 KB) antes de entregar a la UI
  return validateRoomSnapshot(rawParsed);
}

export class ModeratorRoom {
  constructor(onSnapshotReceived) {
    this.onSnapshotReceived = onSnapshotReceived;
    this.peer = null;
    this.connections = new Set();
    this.cryptoKey = null;
    this.broadcastTimer = null;
    this.isHost = false;
  }

  async createHostRoom(getSnapshotFn) {
    if (!window.Peer) throw new Error('PeerJS no cargó todavía');
    const randBytes = crypto.getRandomValues(new Uint8Array(5));
    const suffix = Array.from(randBytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
    const roomId = `sp-${suffix}`;
    const keyB64 = await generateKeyBase64();
    this.cryptoKey = await importAesKey(keyB64);
    this.isHost = true;

    return new Promise((resolve, reject) => {
      this.peer = new window.Peer(roomId);
      this.peer.on('open', () => {
        this.peer.on('connection', (conn) => {
          if (this.connections.size >= MAX_MODERATOR_PEERS) {
            try { conn.close(); } catch { /* ignore */ }
            return;
          }
          // Canal estrictamente de solo lectura: ignorar cualquier dato enviado por invitados
          this.connections.add(conn);
          conn.on('close', () => this.connections.delete(conn));
          conn.on('error', () => this.connections.delete(conn));
        });

        clearInterval(this.broadcastTimer);
        this.broadcastTimer = setInterval(async () => {
          if (!this.connections.size) return;
          const snapshot = validateRoomSnapshot(getSnapshotFn());
          if (!snapshot) return;
          const encrypted = await encryptJson(snapshot, this.cryptoKey);
          for (const conn of this.connections) {
            if (conn.open) conn.send(encrypted);
          }
        }, 2000);

        const shareUrl = `${location.origin}${location.pathname}#room=${encodeURIComponent(roomId)}&k=${encodeURIComponent(keyB64)}`;
        resolve(shareUrl);
      });
      this.peer.on('error', (err) => reject(err));
    });
  }

  async joinFromHash() {
    const hash = location.hash.replace(/^#/, '');
    if (!hash) return false;
    const params = new URLSearchParams(hash);
    const roomId = params.get('room') || '';
    const keyB64 = params.get('k') || '';

    if (!ROOM_ID_RE.test(roomId) || !BASE64_KEY_RE.test(keyB64) || !window.Peer) {
      return false;
    }

    this.cryptoKey = await importAesKey(keyB64);
    this.isHost = false;

    this.peer = new window.Peer();
    this.peer.on('open', () => {
      const conn = this.peer.connect(roomId, { reliable: true });
      conn.on('data', async (packet) => {
        try {
          const snapshot = await decryptJson(packet, this.cryptoKey);
          if (snapshot && typeof this.onSnapshotReceived === 'function') {
            this.onSnapshotReceived(snapshot);
          }
        } catch {
          // Descarta paquetes corruptos o con clave inválida sin filtrar detalles
        }
      });
    });

    return true;
  }

  close() {
    clearInterval(this.broadcastTimer);
    for (const conn of this.connections) {
      try { conn.close(); } catch { /* ignore */ }
    }
    this.connections.clear();
    if (this.peer) {
      try { this.peer.destroy(); } catch { /* ignore */ }
      this.peer = null;
    }
  }
}

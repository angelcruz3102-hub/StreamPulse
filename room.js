// Sala P2P cifrada de extremo a extremo para moderadores (la clave vive solo en #k=)
async function importAesKey(base64Key) {
  const raw = Uint8Array.from(atob(base64Key), (c) => c.charCodeAt(0));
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
  const iv = Uint8Array.from(atob(packet.iv), (c) => c.charCodeAt(0));
  const cipher = Uint8Array.from(atob(packet.data), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, cipher);
  return JSON.parse(new TextDecoder().decode(plain));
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
    const roomId = `sp-${Math.random().toString(36).slice(2, 10)}`;
    const keyB64 = await generateKeyBase64();
    this.cryptoKey = await importAesKey(keyB64);
    this.isHost = true;

    return new Promise((resolve, reject) => {
      this.peer = new window.Peer(roomId);
      this.peer.on('open', () => {
        this.peer.on('connection', (conn) => {
          this.connections.add(conn);
          conn.on('close', () => this.connections.delete(conn));
        });

        clearInterval(this.broadcastTimer);
        this.broadcastTimer = setInterval(async () => {
          if (!this.connections.size) return;
          const snapshot = getSnapshotFn();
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
    const roomId = params.get('room');
    const keyB64 = params.get('k');
    if (!roomId || !keyB64 || !window.Peer) return false;

    this.cryptoKey = await importAesKey(keyB64);
    this.isHost = false;

    this.peer = new window.Peer();
    this.peer.on('open', () => {
      const conn = this.peer.connect(roomId, { reliable: true });
      conn.on('data', async (packet) => {
        try {
          const snapshot = await decryptJson(packet, this.cryptoKey);
          this.onSnapshotReceived(snapshot);
        } catch { /* clave inválida */ }
      });
    });

    return true;
  }
}

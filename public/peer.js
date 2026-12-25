// Collegamento WebRTC diretto con un amico.
// Usa lo schema "perfect negotiation": entrambi i lati possono rinegoziare
// (es. quando parte una videochiamata) senza conflitti.
const CHUNK = 16 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;

export class PeerLink extends EventTarget {
  // passive: non fa la prima offerta, aspetta quella dell'altro lato (usato dagli
  // ospiti delle riunioni, per evitare offerte incrociate all'avvio).
  constructor({ polite, iceServers, sendSignal, passive = false }) {
    super();
    this.polite = polite;
    this.sendSignal = sendSignal;
    this.sid = crypto.randomUUID();
    this.remoteSid = null;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.queue = Promise.resolve();
    this.senders = [];
    this.closed = false;

    const pc = (this.pc = new RTCPeerConnection({ iceServers }));
    // Canali "negoziati": stessi id su entrambi i lati, nessuna asimmetria.
    this.chat = pc.createDataChannel('chat', { negotiated: true, id: 0 });
    this.file = pc.createDataChannel('file', { negotiated: true, id: 1 });
    this.file.binaryType = 'arraybuffer';
    this.file.bufferedAmountLowThreshold = 1024 * 1024;

    // Se dopo un po' il canale non si e' aperto (negoziazione incastrata),
    // avvisiamo l'app che ricomincera' da capo. Tempi diversi per i due lati.
    this.watchdog = setTimeout(() => !this.closed && !this.isOpen && this.emit('stuck'), polite ? 20000 : 9000);
    this.chat.onopen = () => {
      clearTimeout(this.watchdog);
      this.emit('open');
    };
    this.chat.onclose = () => this.emit('close');
    this.chat.onmessage = (e) => this.emit('message', e.data);
    this.file.onmessage = (e) => {
      const view = new DataView(e.data);
      this.emit('chunk', { transfer: view.getUint32(0), data: e.data.slice(4) });
    };

    pc.onnegotiationneeded = async () => {
      if (passive && !pc.remoteDescription) return;
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        this.signal({ description: pc.localDescription.toJSON() });
      } catch (e) {
        console.warn('negoziazione', e);
      } finally {
        this.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal({ candidate: candidate.toJSON() });
    };
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') pc.restartIce();
    };
    pc.onconnectionstatechange = () => this.emit('state', pc.connectionState);
    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      this.emit('track', { track: e.track, stream });
    };
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  signal(payload) {
    if (!this.closed) this.sendSignal({ ...payload, sid: this.sid });
  }

  get isOpen() {
    return this.chat.readyState === 'open';
  }

  // I segnali vanno elaborati in ordine: li accodiamo.
  handleSignal(msg) {
    this.queue = this.queue.then(() => this._handle(msg)).catch((e) => console.warn('segnale', e));
    return this.queue;
  }

  async _handle({ description, candidate, sid }) {
    if (this.closed) return;
    this.remoteSid = sid;
    const pc = this.pc;
    if (description) {
      const collision = description.type === 'offer' && (this.makingOffer || pc.signalingState !== 'stable');
      this.ignoreOffer = !this.polite && collision;
      if (this.ignoreOffer) return;
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription();
        this.signal({ description: pc.localDescription.toJSON() });
      }
    } else if (candidate) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (e) {
        if (!this.ignoreOffer) throw e;
      }
    }
  }

  send(str) {
    if (!this.isOpen) return false;
    this.chat.send(str);
    return true;
  }

  // ------------------------------------------------------------ chiamate
  addMedia(stream) {
    for (const track of stream.getTracks()) this.senders.push(this.pc.addTrack(track, stream));
  }
  removeMedia() {
    for (const s of this.senders) {
      try {
        this.pc.removeTrack(s);
      } catch {}
    }
    this.senders = [];
  }
  replaceVideo(track) {
    const s = this.senders.find((x) => x.track && x.track.kind === 'video');
    if (s) return s.replaceTrack(track);
  }

  // ------------------------------------------------------------ file
  async sendFile(transfer, blob, onProgress) {
    let sent = 0;
    while (sent < blob.size) {
      if (this.closed || this.file.readyState !== 'open') throw new Error('Connessione chiusa');
      if (this.file.bufferedAmount > HIGH_WATER) {
        await new Promise((r) => (this.file.onbufferedamountlow = r));
        continue;
      }
      const part = await blob.slice(sent, sent + CHUNK).arrayBuffer();
      const buf = new Uint8Array(part.byteLength + 4);
      new DataView(buf.buffer).setUint32(0, transfer);
      buf.set(new Uint8Array(part), 4);
      this.file.send(buf.buffer);
      sent += part.byteLength;
      if (onProgress && onProgress(sent / blob.size) === false) throw new Error('Invio annullato');
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.watchdog);
    try {
      this.pc.close();
    } catch {}
    this.emit('close');
  }
}

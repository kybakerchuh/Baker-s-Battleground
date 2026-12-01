import {
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  db,
  extractFirstName,
  handleFirestoreError
} from './firebaseSave';

export type CoopRole = 'none' | 'host' | 'guest';
export type CoopTransportMode = 'none' | 'firestore' | 'webrtc';

export interface SyncShot {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  d: number;
  p: number;
  c: string;
  g: number; // 1 = gold
  k: number; // 1 = crit
  ch: number; // 1 = chill
  hm: number; // 1 = homing
  bn: number; // 1 = bounce
  ex: number; // explode radius
}

export interface SyncEnemy {
  id?: number;
  lv: number;
  ar: string;
  b?: number;
  bl?: string;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  r: number;
  hp: number;
  mhp: number;
  st?: number;
  ch?: number;
  hf?: number;
  lp: number;
}

export interface SyncCrate {
  x: number;
  y: number;
  pu: number;
}

export interface SyncGem {
  x: number;
  y: number;
  xp: number;
  g: number;
  b: number;
}

export interface SyncEnemyProj {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  d: number;
  c: string;
}

export interface HostSyncFrame {
  seq: number;
  wave: number;
  timer: number;
  victory?: boolean;
  ended?: boolean;
  reason?: string;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  ang?: number;
  hp: number;
  maxHp: number;
  deaths?: number;
  heroId?: string;
  wId?: string;
  wTier?: number;
  ult?: number;
  kills?: number;
  bossT?: number;
  bossB?: number;
  solving?: boolean;
  dash?: boolean;
  downed?: boolean;
  teamPulse?: number;
  enemies?: SyncEnemy[];
  crates?: SyncCrate[];
  gems?: SyncGem[];
  eProj?: SyncEnemyProj[];
  shots?: SyncShot[];
}

export interface HostPosFrame {
  seq: number;
  timer: number;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  ang?: number;
  hp: number;
  maxHp: number;
  dash?: boolean;
  downed?: boolean;
  solving?: boolean;
  wTier?: number;
}

export interface GuestSyncFrame {
  seq: number;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  ang?: number;
  hp: number;
  maxHp: number;
  deaths?: number;
  heroId?: string;
  wId?: string;
  wTier?: number;
  ult?: number;
  kills?: number;
  solving?: boolean;
  dash?: boolean;
  downed?: boolean;
  teamPulse?: number;
  reviveReq?: number;
  ultPulse?: number;
  shots?: SyncShot[];
}

export interface CoopRoomDoc {
  roomCode: string;
  hostUid: string;
  hostFirstName: string;
  hostHeroId: string;
  guestUid?: string;
  guestFirstName?: string;
  guestHeroId?: string;
  status: 'waiting' | 'playing' | 'ended';
  topicId: string;
  intensity: 'easy' | 'medium' | 'hard' | 'extreme';
  offer?: { type: 'offer'; sdp: string };
  answer?: { type: 'answer'; sdp: string };
  hostIce?: string[];
  guestIce?: string[];
  hostSync?: HostSyncFrame;
  guestSync?: GuestSyncFrame;
}

export interface CoopStateSnapshot {
  role: CoopRole;
  roomCode: string | null;
  room: CoopRoomDoc | null;
  transport: CoopTransportMode;
  error: string | null;
  busy: boolean;
}

const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  }
  return code;
}

function sanitizeHeroOrTopicId(val: string, fallback: string): string {
  const cleaned = (val || fallback).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return cleaned || fallback;
}

const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' }
  ],
  iceCandidatePoolSize: 4
};

type WebRtcWirePacket =
  | { kind: 'host'; data: HostSyncFrame }
  | { kind: 'hostPos'; data: HostPosFrame }
  | { kind: 'guest'; data: GuestSyncFrame }
  | { kind: 'shots'; from: 'host' | 'guest'; shots: SyncShot[] }
  | { kind: 'ping'; t: number }
  | { kind: 'pong'; t: number };

export class CoopRoomManager {
  private state: CoopStateSnapshot = {
    role: 'none',
    roomCode: null,
    room: null,
    transport: 'none',
    error: null,
    busy: false
  };

  private roomListeners = new Set<(snap: CoopStateSnapshot) => void>();
  private hostFrameListeners = new Set<(frame: HostSyncFrame) => void>();
  private hostPosFrameListeners = new Set<(frame: HostPosFrame) => void>();
  private guestFrameListeners = new Set<(frame: GuestSyncFrame) => void>();
  private shotsListeners = new Set<(fromRole: 'host' | 'guest', shots: SyncShot[]) => void>();

  private unsubRoom: (() => void) | null = null;
  private unsubSync: (() => void) | null = null;
  private pc: RTCPeerConnection | null = null;
  private dcFast: RTCDataChannel | null = null;
  private dcReliable: RTCDataChannel | null = null;
  private webrtcPeerConfirmed = false;
  private pingTimer: number | null = null;

  private offeredGuestUid: string | null = null;
  private appliedAnswerSdp: string | null = null;
  private appliedOfferSdp: string | null = null;
  private remoteDescSet = false;
  private pendingRemoteIce: RTCIceCandidateInit[] = [];
  private appliedRemoteIceCount = 0;
  private localIceQueue: string[] = [];
  private iceFlushTimer: number | null = null;
  private firstIceFlushed = false;

  private lastFirestoreSyncSentMs = 0;
  private lastWebRtcSentMs = 0;
  private lastHostFullRtcSentMs = 0;
  private lastProcessedHostSeq = -1;
  private lastProcessedGuestSeq = -1;
  private firestoreWriteInFlight = false;
  private pendingForcedWrite = false;
  private pendingShots: SyncShot[] = [];

  public subscribe(cb: (snap: CoopStateSnapshot) => void): () => void {
    this.roomListeners.add(cb);
    cb(this.state);
    return () => {
      this.roomListeners.delete(cb);
    };
  }

  public onHostFrame(cb: (frame: HostSyncFrame) => void): () => void {
    this.hostFrameListeners.add(cb);
    return () => {
      this.hostFrameListeners.delete(cb);
    };
  }

  public onHostPosFrame(cb: (frame: HostPosFrame) => void): () => void {
    this.hostPosFrameListeners.add(cb);
    return () => {
      this.hostPosFrameListeners.delete(cb);
    };
  }

  public onGuestFrame(cb: (frame: GuestSyncFrame) => void): () => void {
    this.guestFrameListeners.add(cb);
    return () => {
      this.guestFrameListeners.delete(cb);
    };
  }

  public onShotsReceived(cb: (fromRole: 'host' | 'guest', shots: SyncShot[]) => void): () => void {
    this.shotsListeners.add(cb);
    return () => {
      this.shotsListeners.delete(cb);
    };
  }

  public getSnapshot(): CoopStateSnapshot {
    return this.state;
  }

  public isWebRtcConfirmed(): boolean {
    return this.webrtcPeerConfirmed;
  }

  private notify(): void {
    for (const cb of this.roomListeners) {
      cb(this.state);
    }
  }

  private setError(msg: string | null): void {
    this.state = { ...this.state, error: msg, busy: false };
    this.notify();
  }

  private emitHostFrame(frame: HostSyncFrame): void {
    if (typeof frame.seq === 'number' && frame.seq > this.lastProcessedHostSeq) {
      this.lastProcessedHostSeq = frame.seq;
      for (const cb of this.hostFrameListeners) {
        cb(frame);
      }
    }
  }

  private emitHostPosFrame(frame: HostPosFrame): void {
    if (typeof frame.seq === 'number' && frame.seq > this.lastProcessedHostSeq) {
      this.lastProcessedHostSeq = frame.seq;
      for (const cb of this.hostPosFrameListeners) {
        cb(frame);
      }
    }
  }

  private emitGuestFrame(frame: GuestSyncFrame): void {
    if (typeof frame.seq === 'number' && frame.seq > this.lastProcessedGuestSeq) {
      this.lastProcessedGuestSeq = frame.seq;
      for (const cb of this.guestFrameListeners) {
        cb(frame);
      }
    }
  }

  private confirmWebRtcPeer(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (!this.webrtcPeerConfirmed && this.state.role !== 'none') {
      this.webrtcPeerConfirmed = true;
      this.state = { ...this.state, transport: 'webrtc' };
      this.notify();
      // Flush any buffered shots immediately over the newly confirmed reliable channel
      this.flushReliableShots();
    }
  }

  private handleWebRtcDisconnect(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.webrtcPeerConfirmed) {
      this.webrtcPeerConfirmed = false;
      if (this.state.role !== 'none') {
        this.state = { ...this.state, transport: 'firestore' };
        this.notify();
      }
    }
  }

  private teardownConnection(): void {
    if (this.iceFlushTimer !== null) {
      window.clearTimeout(this.iceFlushTimer);
      this.iceFlushTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.dcFast) {
      try {
        this.dcFast.close();
      } catch {
        // ignore close errors
      }
      this.dcFast = null;
    }
    if (this.dcReliable) {
      try {
        this.dcReliable.close();
      } catch {
        // ignore close errors
      }
      this.dcReliable = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore close errors
      }
      this.pc = null;
    }
    if (this.unsubSync) {
      this.unsubSync();
      this.unsubSync = null;
    }
    if (this.unsubRoom) {
      this.unsubRoom();
      this.unsubRoom = null;
    }
    this.webrtcPeerConfirmed = false;
    this.offeredGuestUid = null;
    this.appliedAnswerSdp = null;
    this.appliedOfferSdp = null;
    this.remoteDescSet = false;
    this.pendingRemoteIce = [];
    this.appliedRemoteIceCount = 0;
    this.localIceQueue = [];
    this.firstIceFlushed = false;
    this.lastProcessedHostSeq = -1;
    this.lastProcessedGuestSeq = -1;
    this.lastFirestoreSyncSentMs = 0;
    this.lastWebRtcSentMs = 0;
    this.lastHostFullRtcSentMs = 0;
    this.firestoreWriteInFlight = false;
    this.pendingForcedWrite = false;
    this.pendingShots = [];
  }

  public async createRoom(
    hostHeroId: string,
    topicId: string,
    intensity: 'easy' | 'medium' | 'hard' | 'extreme'
  ): Promise<string | null> {
    const user = auth.currentUser;
    if (!user) {
      this.setError('Please sign in with Google first to host a Co-op Arena.');
      return null;
    }

    await this.leaveRoom();
    this.state = {
      role: 'host',
      roomCode: null,
      room: null,
      transport: 'firestore',
      error: null,
      busy: true
    };
    this.notify();

    let chosenCode = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateRoomCode();
      const ref = doc(db, 'coopRooms', candidate);
      try {
        const snap = await getDoc(ref);
        if (!snap.exists()) {
          chosenCode = candidate;
          break;
        }
      } catch (err) {
        this.state = { ...this.state, role: 'none', busy: false, transport: 'none' };
        this.notify();
        handleFirestoreError(err, OperationType.GET, `coopRooms/${candidate}`);
      }
    }

    if (!chosenCode) {
      this.setError('Could not allocate an open room code. Please try again.');
      this.state = { ...this.state, role: 'none', transport: 'none' };
      this.notify();
      return null;
    }

    const roomPath = `coopRooms/${chosenCode}`;
    const roomRef = doc(db, 'coopRooms', chosenCode);
    const payload = {
      roomCode: chosenCode,
      hostUid: user.uid,
      hostFirstName: extractFirstName(user),
      hostHeroId: sanitizeHeroOrTopicId(hostHeroId, 'nova'),
      status: 'waiting' as const,
      topicId: sanitizeHeroOrTopicId(topicId, 'all'),
      intensity,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    };

    try {
      await setDoc(roomRef, payload);
    } catch (err) {
      this.state = { ...this.state, role: 'none', transport: 'none', busy: false };
      this.notify();
      handleFirestoreError(err, OperationType.CREATE, roomPath);
    }

    this.subscribeToRoom(chosenCode, 'host');
    return chosenCode;
  }

  public async joinRoom(rawCode: string, guestHeroId: string): Promise<boolean> {
    const user = auth.currentUser;
    if (!user) {
      this.setError('Please sign in with Google first to join a Co-op Arena.');
      return false;
    }

    const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      this.setError('Enter a valid 6-character room code (letters & numbers).');
      return false;
    }

    await this.leaveRoom();
    this.state = {
      role: 'guest',
      roomCode: code,
      room: null,
      transport: 'firestore',
      error: null,
      busy: true
    };
    this.notify();

    const roomPath = `coopRooms/${code}`;
    const roomRef = doc(db, 'coopRooms', code);
    let joinFailureReason: string | null = null;

    try {
      await runTransaction(db, async tx => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) {
          joinFailureReason = `Room "${code}" does not exist. Check the code with your teammate.`;
          return;
        }
        const data = snap.data() as CoopRoomDoc;
        if (data.status !== 'waiting') {
          joinFailureReason = `Room "${code}" has already started or ended.`;
          return;
        }
        if (data.guestUid && data.guestUid !== user.uid) {
          joinFailureReason = `Room "${code}" is already full (2/2 players).`;
          return;
        }
        if (!data.guestUid) {
          tx.update(roomRef, {
            guestUid: user.uid,
            guestFirstName: extractFirstName(user),
            guestHeroId: sanitizeHeroOrTopicId(guestHeroId, 'nova'),
            updatedAt: serverTimestamp()
          });
        }
      });
    } catch (err) {
      this.state = { ...this.state, role: 'none', roomCode: null, transport: 'none', busy: false };
      this.notify();
      handleFirestoreError(err, OperationType.UPDATE, roomPath);
    }

    if (joinFailureReason) {
      this.state = {
        role: 'none',
        roomCode: null,
        room: null,
        transport: 'none',
        error: joinFailureReason,
        busy: false
      };
      this.notify();
      return false;
    }

    this.subscribeToRoom(code, 'guest');
    return true;
  }

  private enqueueOrApplyRemoteIce(candidates: RTCIceCandidateInit[]): void {
    for (const parsed of candidates) {
      if (this.remoteDescSet && this.pc) {
        void this.pc.addIceCandidate(parsed).catch(() => {});
      } else {
        this.pendingRemoteIce.push(parsed);
      }
    }
  }

  private async flushPendingRemoteIce(pc: RTCPeerConnection): Promise<void> {
    if (this.pc !== pc) return;
    const queued = this.pendingRemoteIce.splice(0);
    for (const cand of queued) {
      if (this.pc !== pc) return;
      await pc.addIceCandidate(cand).catch(() => {});
    }
  }

  private subscribeToRoom(roomCode: string, role: CoopRole): void {
    const roomPath = `coopRooms/${roomCode}`;
    const roomRef = doc(db, 'coopRooms', roomCode);

    // Subscribe to dedicated partner sync sub-document for contention-free real-time Firestore relay
    const partnerChannel = role === 'host' ? 'guest' : 'host';
    const partnerSyncRef = doc(db, 'coopRooms', roomCode, 'sync', partnerChannel);
    this.unsubSync = onSnapshot(
      partnerSyncRef,
      snap => {
        if (!snap.exists()) return;
        const data = snap.data() as { frame?: HostSyncFrame | GuestSyncFrame } | undefined;
        if (!data?.frame) return;
        if (role === 'host') {
          this.emitGuestFrame(data.frame as GuestSyncFrame);
        } else if (role === 'guest') {
          this.emitHostFrame(data.frame as HostSyncFrame);
        }
      },
      err => {
        if (this.state.roomCode === roomCode) {
          console.warn('[CoopSync] Partner sync listener warning:', err.message);
        }
      }
    );

    this.unsubRoom = onSnapshot(
      roomRef,
      snap => {
        if (!snap.exists()) {
          this.teardownConnection();
          this.state = {
            role: 'none',
            roomCode: null,
            room: null,
            transport: 'none',
            error: 'Host closed the co-op room.',
            busy: false
          };
          this.notify();
          return;
        }

        const room = snap.data() as CoopRoomDoc;
        this.state = {
          ...this.state,
          role,
          roomCode,
          room,
          busy: false,
          error: null
        };
        this.notify();

        if (role === 'host') {
          if (room.guestUid && this.offeredGuestUid !== room.guestUid) {
            this.offeredGuestUid = room.guestUid;
            void this.startHostWebRtcOffer(roomCode);
          }
          if (room.answer && room.answer.sdp !== this.appliedAnswerSdp && this.pc) {
            this.appliedAnswerSdp = room.answer.sdp;
            void this.applyHostRemoteAnswer(this.pc, room.answer);
          }
          if (room.guestIce && room.guestIce.length > this.appliedRemoteIceCount) {
            const fresh = room.guestIce.slice(this.appliedRemoteIceCount);
            this.appliedRemoteIceCount = room.guestIce.length;
            const parsedList: RTCIceCandidateInit[] = [];
            fresh.forEach(c => {
              try {
                parsedList.push(JSON.parse(c) as RTCIceCandidateInit);
              } catch {
                // ignore malformed ice
              }
            });
            this.enqueueOrApplyRemoteIce(parsedList);
          }
          if (room.guestSync) {
            this.emitGuestFrame(room.guestSync);
          }
        } else if (role === 'guest') {
          if (room.offer && room.offer.sdp !== this.appliedOfferSdp) {
            this.appliedOfferSdp = room.offer.sdp;
            void this.acceptGuestWebRtcOffer(roomCode, room.offer);
          }
          if (room.hostIce && room.hostIce.length > this.appliedRemoteIceCount) {
            const fresh = room.hostIce.slice(this.appliedRemoteIceCount);
            this.appliedRemoteIceCount = room.hostIce.length;
            const parsedList: RTCIceCandidateInit[] = [];
            fresh.forEach(c => {
              try {
                parsedList.push(JSON.parse(c) as RTCIceCandidateInit);
              } catch {
                // ignore malformed ice
              }
            });
            this.enqueueOrApplyRemoteIce(parsedList);
          }
          if (room.hostSync) {
            this.emitHostFrame(room.hostSync);
          }
        }
      },
      err => {
        if (this.state.roomCode === roomCode) {
          handleFirestoreError(err, OperationType.GET, roomPath);
        }
      }
    );
  }

  private startWebRtcPingHandshake(): void {
    const sendPing = (): void => {
      if (this.webrtcPeerConfirmed || this.state.role === 'none') {
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        return;
      }
      const pkt = JSON.stringify({ kind: 'ping', t: Date.now() } satisfies WebRtcWirePacket);
      try {
        if (this.dcReliable?.readyState === 'open') this.dcReliable.send(pkt);
        else if (this.dcFast?.readyState === 'open') this.dcFast.send(pkt);
      } catch {
        // ignore ping errors while negotiating
      }
    };

    sendPing();
    if (this.pingTimer === null) {
      this.pingTimer = window.setInterval(sendPing, 180);
    }
  }

  private bindDataChannel(dc: RTCDataChannel, kind: 'fast' | 'reliable'): void {
    if (kind === 'reliable') {
      this.dcReliable = dc;
    } else {
      this.dcFast = dc;
    }

    dc.onopen = () => {
      this.startWebRtcPingHandshake();
    };
    dc.onclose = () => {
      const bothClosed =
        (!this.dcFast || this.dcFast.readyState !== 'open') &&
        (!this.dcReliable || this.dcReliable.readyState !== 'open');
      if (bothClosed) {
        this.handleWebRtcDisconnect();
      }
    };
    dc.onerror = () => {
      if (this.dcFast?.readyState !== 'open' && this.dcReliable?.readyState !== 'open') {
        this.handleWebRtcDisconnect();
      }
    };
    dc.onmessage = ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as WebRtcWirePacket;
        this.confirmWebRtcPeer();

        if (msg.kind === 'ping') {
          const pong = JSON.stringify({ kind: 'pong', t: msg.t } satisfies WebRtcWirePacket);
          try {
            if (dc.readyState === 'open') dc.send(pong);
          } catch {
            // ignore pong send error
          }
          return;
        }
        if (msg.kind === 'pong') {
          return;
        }
        if (msg.kind === 'shots' && Array.isArray(msg.shots) && msg.shots.length > 0) {
          for (const cb of this.shotsListeners) {
            cb(msg.from, msg.shots);
          }
          return;
        }
        if (msg.kind === 'hostPos') {
          this.emitHostPosFrame(msg.data);
        } else if (msg.kind === 'host') {
          this.emitHostFrame(msg.data);
        } else if (msg.kind === 'guest') {
          this.emitGuestFrame(msg.data);
        }
      } catch {
        // ignore malformed packet
      }
    };
  }

  private monitorPeerConnection(pc: RTCPeerConnection): void {
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'disconnected' || st === 'failed' || st === 'closed') {
        this.handleWebRtcDisconnect();
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const st = pc.iceConnectionState;
      if (st === 'disconnected' || st === 'failed' || st === 'closed') {
        this.handleWebRtcDisconnect();
      }
    };
  }

  private queueLocalIce(roomCode: string, field: 'hostIce' | 'guestIce', candStr: string): void {
    if (this.localIceQueue.length >= 25 || candStr.length > 580) return;
    this.localIceQueue.push(candStr);
    if (this.iceFlushTimer !== null) return;
    const delayMs = this.firstIceFlushed ? 40 : 15;
    this.iceFlushTimer = window.setTimeout(() => {
      this.iceFlushTimer = null;
      if (this.state.roomCode !== roomCode) return;
      this.firstIceFlushed = true;
      const batch = [...this.localIceQueue].slice(0, 25);
      const roomRef = doc(db, 'coopRooms', roomCode);
      void updateDoc(roomRef, {
        [field]: batch,
        updatedAt: serverTimestamp()
      }).catch(() => {});
    }, delayMs);
  }

  private async startHostWebRtcOffer(roomCode: string): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') return;
    try {
      const pc = new RTCPeerConnection(ICE_SERVERS);
      this.pc = pc;
      this.remoteDescSet = false;
      this.pendingRemoteIce = [];
      this.monitorPeerConnection(pc);

      const dcFast = pc.createDataChannel('arena-fast', { ordered: false, maxRetransmits: 0 });
      this.bindDataChannel(dcFast, 'fast');

      const dcReliable = pc.createDataChannel('arena-reliable', { ordered: true });
      this.bindDataChannel(dcReliable, 'reliable');

      pc.onicecandidate = e => {
        if (e.candidate) {
          this.queueLocalIce(roomCode, 'hostIce', JSON.stringify(e.candidate.toJSON()));
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (offer.sdp && offer.sdp.length <= 12000 && this.state.roomCode === roomCode && this.pc === pc) {
        const roomRef = doc(db, 'coopRooms', roomCode);
        await updateDoc(roomRef, {
          offer: { type: 'offer', sdp: offer.sdp },
          updatedAt: serverTimestamp()
        });
      }
    } catch {
      // Fall back transparently to split Firestore sync
    }
  }

  private async applyHostRemoteAnswer(
    pc: RTCPeerConnection,
    answer: { type: 'answer'; sdp: string }
  ): Promise<void> {
    try {
      if (this.pc !== pc) return;
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      if (this.pc !== pc) return;
      this.remoteDescSet = true;
      await this.flushPendingRemoteIce(pc);
    } catch {
      // Fall back transparently to split Firestore sync
    }
  }

  private async acceptGuestWebRtcOffer(
    roomCode: string,
    offer: { type: 'offer'; sdp: string }
  ): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') return;
    try {
      const pc = new RTCPeerConnection(ICE_SERVERS);
      this.pc = pc;
      this.remoteDescSet = false;
      this.monitorPeerConnection(pc);

      pc.ondatachannel = ev => {
        if (ev.channel.label === 'arena-reliable') {
          this.bindDataChannel(ev.channel, 'reliable');
        } else {
          this.bindDataChannel(ev.channel, 'fast');
        }
      };
      pc.onicecandidate = e => {
        if (e.candidate) {
          this.queueLocalIce(roomCode, 'guestIce', JSON.stringify(e.candidate.toJSON()));
        }
      };

      await pc.setRemoteDescription(offer);
      if (this.pc !== pc) return;
      this.remoteDescSet = true;
      await this.flushPendingRemoteIce(pc);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (answer.sdp && answer.sdp.length <= 12000 && this.state.roomCode === roomCode && this.pc === pc) {
        const roomRef = doc(db, 'coopRooms', roomCode);
        await updateDoc(roomRef, {
          answer: { type: 'answer', sdp: answer.sdp },
          updatedAt: serverTimestamp()
        });
      }
    } catch {
      // Fall back transparently to split Firestore sync
    }
  }

  public async updateLobbyHostSettings(params: {
    hostHeroId: string;
    topicId: string;
    intensity: 'easy' | 'medium' | 'hard' | 'extreme';
  }): Promise<void> {
    if (this.state.role !== 'host' || !this.state.roomCode || !auth.currentUser) return;
    const roomPath = `coopRooms/${this.state.roomCode}`;
    try {
      await updateDoc(doc(db, 'coopRooms', this.state.roomCode), {
        hostHeroId: sanitizeHeroOrTopicId(params.hostHeroId, 'nova'),
        topicId: sanitizeHeroOrTopicId(params.topicId, 'all'),
        intensity: params.intensity,
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, roomPath);
    }
  }

  public async updateLobbyGuestHero(guestHeroId: string): Promise<void> {
    if (this.state.role !== 'guest' || !this.state.roomCode || !auth.currentUser) return;
    const roomPath = `coopRooms/${this.state.roomCode}`;
    try {
      await updateDoc(doc(db, 'coopRooms', this.state.roomCode), {
        guestHeroId: sanitizeHeroOrTopicId(guestHeroId, 'nova'),
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, roomPath);
    }
  }

  public async startCoopMatch(): Promise<boolean> {
    if (this.state.role !== 'host' || !this.state.roomCode || !this.state.room?.guestUid) {
      return false;
    }
    const roomPath = `coopRooms/${this.state.roomCode}`;
    try {
      await updateDoc(doc(db, 'coopRooms', this.state.roomCode), {
        status: 'playing',
        updatedAt: serverTimestamp()
      });
      return true;
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, roomPath);
    }
  }

  public queueLocalShot(shot: SyncShot): void {
    if (this.state.role === 'none' || !this.state.roomCode) return;
    if (this.pendingShots.length >= 45) {
      this.pendingShots.shift();
    }
    this.pendingShots.push(shot);
  }

  public flushReliableShots(): void {
    if (
      (this.state.role !== 'host' && this.state.role !== 'guest') ||
      !this.state.roomCode ||
      this.pendingShots.length === 0
    ) {
      return;
    }
    if (!this.webrtcPeerConfirmed || this.dcReliable?.readyState !== 'open') {
      return;
    }
    const batch = this.pendingShots.splice(0, 45);
    try {
      this.dcReliable.send(
        JSON.stringify({
          kind: 'shots',
          from: this.state.role,
          shots: batch
        } satisfies WebRtcWirePacket)
      );
    } catch {
      // Restore shots so Firestore relay delivers them reliably on next flush
      this.pendingShots = [...batch, ...this.pendingShots].slice(-45);
      this.handleWebRtcDisconnect();
    }
  }

  public sendHostFrame(
    buildFrame: (shots: SyncShot[], compact?: boolean) => HostSyncFrame,
    forceFirestore = false,
    buildPosFrame?: () => HostPosFrame
  ): void {
    if (this.state.role !== 'host' || !this.state.roomCode) return;
    const roomCode = this.state.roomCode;
    const now = performance.now();

    // If WebRTC is confirmed bi-directionally, flush shots at 0ms over reliable channel
    const webrtcReady = this.webrtcPeerConfirmed && this.dcFast?.readyState === 'open';
    if (this.webrtcPeerConfirmed && this.dcReliable?.readyState === 'open') {
      this.flushReliableShots();
    }

    if (webrtcReady) {
      if (forceFirestore || now - this.lastHostFullRtcSentMs >= 45) {
        this.lastHostFullRtcSentMs = now;
        this.lastWebRtcSentMs = now;
        const shotsForFast =
          this.dcReliable?.readyState === 'open' ? [] : this.pendingShots.splice(0, 45);
        const rtcFrame = buildFrame(shotsForFast, false);
        try {
          this.dcFast?.send(
            JSON.stringify({ kind: 'host', data: rtcFrame } satisfies WebRtcWirePacket)
          );
        } catch {
          if (shotsForFast.length > 0) {
            this.pendingShots = [...shotsForFast, ...this.pendingShots].slice(-45);
          }
          this.handleWebRtcDisconnect();
        }
      } else if (buildPosFrame && now - this.lastWebRtcSentMs >= 16) {
        this.lastWebRtcSentMs = now;
        try {
          this.dcFast?.send(
            JSON.stringify({ kind: 'hostPos', data: buildPosFrame() } satisfies WebRtcWirePacket)
          );
        } catch {
          this.handleWebRtcDisconnect();
        }
      }
    }

    // Firestore sub-document channel (/coopRooms/{roomCode}/sync/host): self-paced without dead idle gaps
    const hasShots = this.pendingShots.length > 0;
    const fsMinInterval = this.webrtcPeerConfirmed ? 1500 : hasShots ? 25 : 42;

    if (forceFirestore && this.firestoreWriteInFlight) {
      this.pendingForcedWrite = true;
    }

    if (
      (forceFirestore || this.pendingForcedWrite || now - this.lastFirestoreSyncSentMs >= fsMinInterval) &&
      !this.firestoreWriteInFlight
    ) {
      this.lastFirestoreSyncSentMs = now;
      this.pendingForcedWrite = false;
      this.firestoreWriteInFlight = true;

      // Only drain pendingShots into Firestore when reliable WebRTC is NOT delivering them
      const shotsForFs =
        this.webrtcPeerConfirmed && this.dcReliable?.readyState === 'open'
          ? []
          : this.pendingShots.splice(0, 45);
      const fsFrame = buildFrame(shotsForFs, true);
      const syncRef = doc(db, 'coopRooms', roomCode, 'sync', 'host');

      void setDoc(syncRef, {
        frame: fsFrame,
        updatedAt: serverTimestamp()
      })
        .catch(err => {
          if (shotsForFs.length > 0) {
            this.pendingShots = [...shotsForFs, ...this.pendingShots].slice(-45);
          }
          if (this.state.roomCode === roomCode) {
            console.warn('[CoopSync] Host sync write warning:', err?.message || err);
          }
        })
        .finally(() => {
          this.firestoreWriteInFlight = false;
          if (this.pendingForcedWrite && this.state.roomCode === roomCode) {
            this.sendHostFrame(buildFrame, true, buildPosFrame);
          }
        });
    }
  }

  public sendGuestFrame(
    buildFrame: (shots: SyncShot[]) => GuestSyncFrame,
    forceFirestore = false
  ): void {
    if (this.state.role !== 'guest' || !this.state.roomCode) return;
    const roomCode = this.state.roomCode;
    const now = performance.now();

    // If WebRTC is confirmed bi-directionally, flush shots at 0ms over reliable channel
    const webrtcReady = this.webrtcPeerConfirmed && this.dcFast?.readyState === 'open';
    if (this.webrtcPeerConfirmed && this.dcReliable?.readyState === 'open') {
      this.flushReliableShots();
    }

    if (webrtcReady && (forceFirestore || now - this.lastWebRtcSentMs >= 16)) {
      this.lastWebRtcSentMs = now;
      const shotsForFast =
        this.dcReliable?.readyState === 'open' ? [] : this.pendingShots.splice(0, 45);
      const rtcFrame = buildFrame(shotsForFast);
      try {
        this.dcFast?.send(
          JSON.stringify({ kind: 'guest', data: rtcFrame } satisfies WebRtcWirePacket)
        );
      } catch {
        if (shotsForFast.length > 0) {
          this.pendingShots = [...shotsForFast, ...this.pendingShots].slice(-45);
        }
        this.handleWebRtcDisconnect();
      }
    }

    // Firestore sub-document channel (/coopRooms/{roomCode}/sync/guest): self-paced without dead idle gaps
    const hasShots = this.pendingShots.length > 0;
    const fsMinInterval = this.webrtcPeerConfirmed ? 1500 : hasShots ? 0 : 28;

    if (forceFirestore && this.firestoreWriteInFlight) {
      this.pendingForcedWrite = true;
    }

    if (
      (forceFirestore || this.pendingForcedWrite || now - this.lastFirestoreSyncSentMs >= fsMinInterval) &&
      !this.firestoreWriteInFlight
    ) {
      this.lastFirestoreSyncSentMs = now;
      this.pendingForcedWrite = false;
      this.firestoreWriteInFlight = true;

      const shotsForFs =
        this.webrtcPeerConfirmed && this.dcReliable?.readyState === 'open'
          ? []
          : this.pendingShots.splice(0, 45);
      const fsFrame = buildFrame(shotsForFs);
      const syncRef = doc(db, 'coopRooms', roomCode, 'sync', 'guest');

      void setDoc(syncRef, {
        frame: fsFrame,
        updatedAt: serverTimestamp()
      })
        .catch(err => {
          if (shotsForFs.length > 0) {
            this.pendingShots = [...shotsForFs, ...this.pendingShots].slice(-45);
          }
          if (this.state.roomCode === roomCode) {
            console.warn('[CoopSync] Guest sync write warning:', err?.message || err);
          }
        })
        .finally(() => {
          this.firestoreWriteInFlight = false;
          if (this.pendingForcedWrite && this.state.roomCode === roomCode) {
            this.sendGuestFrame(buildFrame, true);
          }
        });
    }
  }

  public async endCoopMatch(): Promise<void> {
    if (!this.state.roomCode || this.state.role === 'none') return;
    const roomCode = this.state.roomCode;
    const roomRef = doc(db, 'coopRooms', roomCode);
    try {
      await updateDoc(roomRef, {
        status: 'ended',
        updatedAt: serverTimestamp()
      });
    } catch {
      // ignore if room was already deleted
    }
  }

  public async leaveRoom(): Promise<void> {
    const prevRole = this.state.role;
    const prevCode = this.state.roomCode;
    const prevStatus = this.state.room?.status;
    this.teardownConnection();

    this.state = {
      role: 'none',
      roomCode: null,
      room: null,
      transport: 'none',
      error: null,
      busy: false
    };
    this.notify();

    if (!prevCode || !auth.currentUser) return;
    const roomRef = doc(db, 'coopRooms', prevCode);
    try {
      if (prevRole === 'host') {
        if (prevStatus === 'waiting') {
          const syncHostRef = doc(db, 'coopRooms', prevCode, 'sync', 'host');
          const syncGuestRef = doc(db, 'coopRooms', prevCode, 'sync', 'guest');
          await Promise.allSettled([deleteDoc(syncHostRef), deleteDoc(syncGuestRef)]);
          await deleteDoc(roomRef);
        } else {
          await updateDoc(roomRef, {
            status: 'ended',
            updatedAt: serverTimestamp()
          });
        }
      } else if (prevRole === 'guest') {
        if (prevStatus === 'waiting') {
          await updateDoc(roomRef, {
            guestUid: deleteField(),
            guestFirstName: deleteField(),
            guestHeroId: deleteField(),
            answer: deleteField(),
            guestIce: deleteField(),
            guestSync: deleteField(),
            updatedAt: serverTimestamp()
          });
        } else {
          await updateDoc(roomRef, {
            status: 'ended',
            updatedAt: serverTimestamp()
          });
        }
      }
    } catch {
      // ignore cleanup error on exit
    }
  }
}

export const coopManager = new CoopRoomManager();

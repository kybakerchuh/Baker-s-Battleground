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
  lv: number;
  ar: string;
  b?: number;
  bl?: string;
  x: number;
  y: number;
  r: number;
  hp: number;
  mhp: number;
  st: number;
  ch: number;
  hf: number;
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
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
};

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
  private guestFrameListeners = new Set<(frame: GuestSyncFrame) => void>();

  private unsubRoom: (() => void) | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private offeredGuestUid: string | null = null;
  private appliedAnswerSdp: string | null = null;
  private appliedOfferSdp: string | null = null;
  private appliedRemoteIceCount = 0;
  private localIceQueue: string[] = [];
  private iceFlushTimer: number | null = null;
  private lastFirestoreSyncSentMs = 0;
  private lastWebRtcSentMs = 0;
  private lastProcessedHostSeq = -1;
  private lastProcessedGuestSeq = -1;
  private firestoreWriteInFlight = false;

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

  public onGuestFrame(cb: (frame: GuestSyncFrame) => void): () => void {
    this.guestFrameListeners.add(cb);
    return () => {
      this.guestFrameListeners.delete(cb);
    };
  }

  public getSnapshot(): CoopStateSnapshot {
    return this.state;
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

  private teardownConnection(): void {
    if (this.iceFlushTimer !== null) {
      window.clearTimeout(this.iceFlushTimer);
      this.iceFlushTimer = null;
    }
    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        // ignore close errors
      }
      this.dc = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore close errors
      }
      this.pc = null;
    }
    if (this.unsubRoom) {
      this.unsubRoom();
      this.unsubRoom = null;
    }
    this.offeredGuestUid = null;
    this.appliedAnswerSdp = null;
    this.appliedOfferSdp = null;
    this.appliedRemoteIceCount = 0;
    this.localIceQueue = [];
    this.lastProcessedHostSeq = -1;
    this.lastProcessedGuestSeq = -1;
    this.firestoreWriteInFlight = false;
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

  private subscribeToRoom(roomCode: string, role: CoopRole): void {
    const roomPath = `coopRooms/${roomCode}`;
    const roomRef = doc(db, 'coopRooms', roomCode);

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
            void this.pc.setRemoteDescription({ type: 'answer', sdp: room.answer.sdp }).catch(() => {});
          }
          if (room.guestIce && room.guestIce.length > this.appliedRemoteIceCount && this.pc) {
            const fresh = room.guestIce.slice(this.appliedRemoteIceCount);
            this.appliedRemoteIceCount = room.guestIce.length;
            fresh.forEach(c => {
              try {
                const parsed = JSON.parse(c) as RTCIceCandidateInit;
                void this.pc?.addIceCandidate(parsed).catch(() => {});
              } catch {
                // ignore malformed ice
              }
            });
          }
          if (room.guestSync && room.guestSync.seq > this.lastProcessedGuestSeq) {
            this.lastProcessedGuestSeq = room.guestSync.seq;
            for (const cb of this.guestFrameListeners) {
              cb(room.guestSync);
            }
          }
        } else if (role === 'guest') {
          if (room.offer && room.offer.sdp !== this.appliedOfferSdp) {
            this.appliedOfferSdp = room.offer.sdp;
            void this.acceptGuestWebRtcOffer(roomCode, room.offer);
          }
          if (room.hostIce && room.hostIce.length > this.appliedRemoteIceCount && this.pc) {
            const fresh = room.hostIce.slice(this.appliedRemoteIceCount);
            this.appliedRemoteIceCount = room.hostIce.length;
            fresh.forEach(c => {
              try {
                const parsed = JSON.parse(c) as RTCIceCandidateInit;
                void this.pc?.addIceCandidate(parsed).catch(() => {});
              } catch {
                // ignore malformed ice
              }
            });
          }
          if (room.hostSync && room.hostSync.seq > this.lastProcessedHostSeq) {
            this.lastProcessedHostSeq = room.hostSync.seq;
            for (const cb of this.hostFrameListeners) {
              cb(room.hostSync);
            }
          }
        }
      },
      err => {
        handleFirestoreError(err, OperationType.GET, roomPath);
      }
    );
  }

  private setupDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.onopen = () => {
      this.state = { ...this.state, transport: 'webrtc' };
      this.notify();
    };
    dc.onclose = () => {
      if (this.state.role !== 'none') {
        this.state = { ...this.state, transport: 'firestore' };
        this.notify();
      }
    };
    dc.onmessage = ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as
          | { kind: 'host'; data: HostSyncFrame }
          | { kind: 'guest'; data: GuestSyncFrame };
        if (msg.kind === 'host' && msg.data.seq > this.lastProcessedHostSeq) {
          this.lastProcessedHostSeq = msg.data.seq;
          for (const cb of this.hostFrameListeners) cb(msg.data);
        } else if (msg.kind === 'guest' && msg.data.seq > this.lastProcessedGuestSeq) {
          this.lastProcessedGuestSeq = msg.data.seq;
          for (const cb of this.guestFrameListeners) cb(msg.data);
        }
      } catch {
        // ignore malformed packet
      }
    };
  }

  private queueLocalIce(roomCode: string, field: 'hostIce' | 'guestIce', candStr: string): void {
    if (this.localIceQueue.length >= 25 || candStr.length > 580) return;
    this.localIceQueue.push(candStr);
    if (this.iceFlushTimer !== null) return;
    this.iceFlushTimer = window.setTimeout(() => {
      this.iceFlushTimer = null;
      if (this.state.roomCode !== roomCode) return;
      const batch = [...this.localIceQueue].slice(0, 25);
      const roomRef = doc(db, 'coopRooms', roomCode);
      void updateDoc(roomRef, {
        [field]: batch,
        updatedAt: serverTimestamp()
      }).catch(() => {});
    }, 350);
  }

  private async startHostWebRtcOffer(roomCode: string): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') return;
    try {
      const pc = new RTCPeerConnection(ICE_SERVERS);
      this.pc = pc;
      const dc = pc.createDataChannel('arena', { ordered: false, maxRetransmits: 0 });
      this.setupDataChannel(dc);

      pc.onicecandidate = e => {
        if (e.candidate) {
          this.queueLocalIce(roomCode, 'hostIce', JSON.stringify(e.candidate.toJSON()));
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (offer.sdp && offer.sdp.length <= 12000 && this.state.roomCode === roomCode) {
        const roomRef = doc(db, 'coopRooms', roomCode);
        await updateDoc(roomRef, {
          offer: { type: 'offer', sdp: offer.sdp },
          updatedAt: serverTimestamp()
        });
      }
    } catch {
      // Fall back transparently to Firestore state sync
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
      pc.ondatachannel = ev => {
        this.setupDataChannel(ev.channel);
      };
      pc.onicecandidate = e => {
        if (e.candidate) {
          this.queueLocalIce(roomCode, 'guestIce', JSON.stringify(e.candidate.toJSON()));
        }
      };

      await pc.setRemoteDescription(offer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (answer.sdp && answer.sdp.length <= 12000 && this.state.roomCode === roomCode) {
        const roomRef = doc(db, 'coopRooms', roomCode);
        await updateDoc(roomRef, {
          answer: { type: 'answer', sdp: answer.sdp },
          updatedAt: serverTimestamp()
        });
      }
    } catch {
      // Fall back transparently to Firestore state sync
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

  public sendHostFrame(frame: HostSyncFrame, forceFirestore = false): void {
    if (this.state.role !== 'host' || !this.state.roomCode) return;
    const now = performance.now();
    const dcOpen = this.dc?.readyState === 'open';
    if (dcOpen && now - this.lastWebRtcSentMs >= 42) {
      this.lastWebRtcSentMs = now;
      try {
        this.dc?.send(JSON.stringify({ kind: 'host', data: frame }));
      } catch {
        // fallback below
      }
    }

    const fsMinInterval = dcOpen ? 1200 : 210;
    if ((forceFirestore || now - this.lastFirestoreSyncSentMs >= fsMinInterval) && !this.firestoreWriteInFlight) {
      this.lastFirestoreSyncSentMs = now;
      this.firestoreWriteInFlight = true;
      const roomRef = doc(db, 'coopRooms', this.state.roomCode);
      void updateDoc(roomRef, {
        hostSync: frame,
        updatedAt: serverTimestamp()
      })
        .catch(() => {})
        .finally(() => {
          this.firestoreWriteInFlight = false;
        });
    }
  }

  public sendGuestFrame(frame: GuestSyncFrame, forceFirestore = false): void {
    if (this.state.role !== 'guest' || !this.state.roomCode) return;
    const now = performance.now();
    const dcOpen = this.dc?.readyState === 'open';
    if (dcOpen && now - this.lastWebRtcSentMs >= 42) {
      this.lastWebRtcSentMs = now;
      try {
        this.dc?.send(JSON.stringify({ kind: 'guest', data: frame }));
      } catch {
        // fallback below
      }
    }

    const fsMinInterval = dcOpen ? 1200 : 210;
    if ((forceFirestore || now - this.lastFirestoreSyncSentMs >= fsMinInterval) && !this.firestoreWriteInFlight) {
      this.lastFirestoreSyncSentMs = now;
      this.firestoreWriteInFlight = true;
      const roomRef = doc(db, 'coopRooms', this.state.roomCode);
      void updateDoc(roomRef, {
        guestSync: frame,
        updatedAt: serverTimestamp()
      })
        .catch(() => {})
        .finally(() => {
          this.firestoreWriteInFlight = false;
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

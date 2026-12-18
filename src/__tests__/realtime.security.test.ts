import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  PersistedMessage,
  RealtimePersistence,
  RealtimeUser,
} from '../config/firebase';
import { buildIceServers, createRealtimeServer } from '../server';

class FakeRealtimePersistence implements RealtimePersistence {
  public savedMessages: PersistedMessage[] = [];
  private tokens = new Map<string, RealtimeUser>([
    [
      'valid-firebase-token-ana-12345678',
      {
        uid: 'uid-ana',
        email: 'ana@univalle.edu.co',
        username: 'ana_torres',
        fullName: 'Ana Torres',
        avatarUrl: '',
      },
    ],
    [
      'valid-firebase-token-carlos-12345',
      {
        uid: 'uid-carlos',
        email: 'carlos@univalle.edu.co',
        username: 'carlos_dev',
        fullName: 'Carlos Ramírez',
        avatarUrl: '',
      },
    ],
  ]);

  private memberships = new Map<string, Set<string>>([
    ['crew-room-1', new Set(['uid-ana', 'uid-carlos'])],
    ['crew-room-2', new Set(['uid-carlos'])],
  ]);

  async verifyTokenAndLoadUser(idToken: string): Promise<RealtimeUser> {
    const user = this.tokens.get(idToken);
    if (!user) throw new Error('Invalid token');
    return user;
  }

  async verifyRoomAccess(roomId: string, user: RealtimeUser) {
    const allowed = this.memberships.get(roomId)?.has(user.uid) ?? false;
    return {
      allowed,
      isHost: roomId === 'crew-room-1' && user.uid === 'uid-ana',
      reason: allowed ? undefined : 'No tienes acceso a esta sala.',
    };
  }

  async isRoomHost(roomId: string, uid: string): Promise<boolean> {
    return roomId === 'crew-room-1' && uid === 'uid-ana';
  }

  async getRoomSnapshot(roomId: string): Promise<Record<string, unknown> | null> {
    if (!this.memberships.has(roomId)) return null;
    return {
      id: roomId,
      name: 'Sala Sincronizada en Vivo',
      participants: Array.from(this.memberships.get(roomId) || []),
      subchannels: [{ id: 'general', name: 'general', deletedAt: null }],
    };
  }

  async saveRoomMessage(
    roomId: string,
    user: RealtimeUser,
    content: string,
    subchannel = 'general'
  ): Promise<PersistedMessage> {
    const msg: PersistedMessage = {
      id: `msg-${this.savedMessages.length + 1}`,
      roomId,
      subchannel,
      senderUid: user.uid,
      senderUsername: user.username,
      senderFullName: user.fullName,
      content,
      createdAt: new Date().toISOString(),
    };
    this.savedMessages.push(msg);
    return msg;
  }
}

describe('CREW backend-realtime — Socket.IO Auth, Room Isolation, Chat & WebRTC Tests', () => {
  let port: number;
  let closeServer: () => Promise<void>;
  let persistence: FakeRealtimePersistence;
  const openClients: ClientSocket[] = [];

  beforeEach(async () => {
    persistence = new FakeRealtimePersistence();
    const { httpServer, io } = createRealtimeServer(persistence);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
    closeServer = async () => {
      for (const c of openClients.splice(0)) {
        c.disconnect();
      }
      await new Promise<void>((resolve) => io.close(() => resolve()));
    };
  });

  afterEach(async () => {
    await closeServer();
  });

  function connectClient(token?: string): ClientSocket {
    const client = createClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      autoConnect: true,
      reconnection: false,
      auth: token ? { token } : {},
    });
    openClients.push(client);
    return client;
  }

  it('Security: rejects unauthenticated and forged Socket.IO connections during handshake', async () => {
    const unauth = connectClient();
    const err1 = await new Promise<Error>((resolve) => unauth.once('connect_error', resolve));
    expect(err1.message).toContain('UNAUTHORIZED');

    const forged = connectClient('forged-token-that-is-long-enough-123456');
    const err2 = await new Promise<Error>((resolve) => forged.once('connect_error', resolve));
    expect(err2.message).toContain('UNAUTHORIZED');
  });

  it('T2 & T3: isolates rooms, persists chat, syncs AV state to late joiners, and blocks cross-room WebRTC signaling', async () => {
    const ana = connectClient('valid-firebase-token-ana-12345678');
    await new Promise<void>((resolve) => ana.once('connect', resolve));

    // Ana cannot join crew-room-2 (not a member)
    const denied = await new Promise<any>((resolve) =>
      ana.emit('room:join', { roomId: 'crew-room-2' }, resolve)
    );
    expect(denied.ok).toBe(false);

    // Ana joins crew-room-1 and mutes her mic BEFORE Carlos joins
    const joinAna = await new Promise<any>((resolve) =>
      ana.emit('room:join', { roomId: 'crew-room-1', micEnabled: true, camEnabled: true }, resolve)
    );
    expect(joinAna.ok).toBe(true);
    const firstUrls = Array.isArray(joinAna.iceServers[0].urls)
      ? joinAna.iceServers[0].urls.join(',')
      : joinAna.iceServers[0].urls;
    expect(firstUrls).toContain('expressturn.com');

    await new Promise<any>((resolve) =>
      ana.emit('media:toggle', { roomId: 'crew-room-1', micEnabled: false, camEnabled: true }, resolve)
    );

    // Carlos joins crew-room-1 AFTER Ana muted -> receives Ana's updated micEnabled=false state!
    const carlos = connectClient('valid-firebase-token-carlos-12345');
    await new Promise<void>((resolve) => carlos.once('connect', resolve));

    const joinCarlos = await new Promise<any>((resolve) =>
      carlos.emit('room:join', { roomId: 'crew-room-1' }, resolve)
    );
    expect(joinCarlos.ok).toBe(true);
    expect(joinCarlos.participants).toHaveLength(1);
    expect(joinCarlos.participants[0].username).toBe('ana_torres');
    expect(joinCarlos.participants[0].micEnabled).toBe(false);

    // Chat message is received by Carlos and persisted in store
    const msgPromise = new Promise<PersistedMessage>((resolve) =>
      carlos.once('chat:message', resolve)
    );
    const sendAck = await new Promise<any>((resolve) =>
      ana.emit('chat:send', { roomId: 'crew-room-1', content: 'Hola equipo Univalle!' }, resolve)
    );
    expect(sendAck.ok).toBe(true);
    const received = await msgPromise;
    expect(received.content).toBe('Hola equipo Univalle!');
    expect(persistence.savedMessages).toHaveLength(1);

    // WebRTC signaling reaches peer in SAME room
    const signalPromise = new Promise<any>((resolve) =>
      carlos.once('webrtc:signal', resolve)
    );
    const sigAck = await new Promise<any>((resolve) =>
      ana.emit(
        'webrtc:signal',
        { roomId: 'crew-room-1', targetSocketId: carlos.id, signal: { type: 'offer', sdp: 'v=0' } },
        resolve
      )
    );
    expect(sigAck.ok).toBe(true);
    const sigPayload = await signalPromise;
    expect(sigPayload.fromUid).toBe('uid-ana');
    expect(sigPayload.signal.type).toBe('offer');

    // Live room:sync broadcasts authoritative room metadata (name/subchannels/members) to all peers
    const roomUpdatedPromise = new Promise<any>((resolve) =>
      carlos.once('room:updated', resolve)
    );
    const syncAck = await new Promise<any>((resolve) =>
      ana.emit('room:sync', { roomId: 'crew-room-1' }, resolve)
    );
    expect(syncAck.ok).toBe(true);
    const updatedPayload = await roomUpdatedPromise;
    expect(updatedPayload.room.name).toBe('Sala Sincronizada en Vivo');

    // Non-host Carlos cannot end the meeting; host Ana ends meeting -> Carlos receives room:ended in real time!
    const guestEnd = await new Promise<any>((resolve) =>
      carlos.emit('room:end', { roomId: 'crew-room-1' }, resolve)
    );
    expect(guestEnd.ok).toBe(false);

    const endedPromise = new Promise<any>((resolve) => carlos.once('room:ended', resolve));
    const hostEnd = await new Promise<any>((resolve) =>
      ana.emit('room:end', { roomId: 'crew-room-1', reason: 'Fin de la sesión de estudio' }, resolve)
    );
    expect(hostEnd.ok).toBe(true);
    const endedEvent = await endedPromise;
    expect(endedEvent.roomId).toBe('crew-room-1');
    expect(endedEvent.reason).toBe('Fin de la sesión de estudio');
  });

  it('WebRTC ICE safety: normalizes bare ExpressTURN hostnames with UDP+TCP and drops invalid ICE URLs', () => {
    const bareTurn = buildIceServers({
      stunUrl: 'free.expressturn.com:3478',
      turnUrl: 'relay1.expressturn.com:3478',
      turnUsername: 'demoUser',
      turnCredential: 'demoPass',
    });
    expect(bareTurn).toHaveLength(2);
    expect(bareTurn[0].urls).toContain('stun:free.expressturn.com:3478');
    expect(bareTurn[1].urls).toEqual([
      'turn:relay1.expressturn.com:3478?transport=udp',
      'turn:relay1.expressturn.com:3478?transport=tcp',
    ]);

    const malformed = buildIceServers({
      stunUrl: 'https://not-a-stun-url.example.com',
      turnUrl: '48b770ec7ac07bfd554db7f1c3591370',
      turnUsername: 'demoUser',
      turnCredential: 'demoPass',
    });
    // Malformed TURN is dropped safely; reliable STUN fallbacks remain intact
    expect(malformed).toHaveLength(1);
    expect(malformed[0].urls).toContain('stun:free.expressturn.com:3478');
    expect(malformed[0].urls).toContain('stun:stun.l.google.com:19302');
  });
});

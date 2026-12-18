import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import http from 'http';
import { Server } from 'socket.io';
import { z } from 'zod';
import { env } from './config/env';
import {
  FirebaseRealtimePersistence,
  initFirebaseAdmin,
  type RealtimePersistence,
} from './config/firebase';
import {
  createSocketAuthMiddleware,
  type AuthenticatedSocket,
} from './middleware/socketAuth.middleware';

export interface RoomParticipantState {
  socketId: string;
  uid: string;
  username: string;
  fullName: string;
  avatarUrl: string;
  micEnabled: boolean;
  camEnabled: boolean;
  joinedAt: string;
}

const joinRoomPayloadSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  micEnabled: z.boolean().optional().default(true),
  camEnabled: z.boolean().optional().default(true),
});

const chatSendSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  subchannel: z.string().trim().toLowerCase().min(2).max(28).regex(/^[a-z0-9-_]+$/).optional().default('general'),
  content: z.string().trim().min(1, 'El mensaje no puede estar vacío.').max(1000, 'Máximo 1000 caracteres.'),
});

const directMessageSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  targetSocketId: z.string().trim().min(1).max(128),
  content: z.string().trim().min(1, 'El mensaje privado no puede estar vacío.').max(1000, 'Máximo 1000 caracteres.'),
});

const webrtcSignalSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  targetSocketId: z.string().trim().min(1).max(128),
  signal: z.unknown(),
});

const mediaToggleSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  micEnabled: z.boolean(),
  camEnabled: z.boolean(),
});

const roomEndSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  reason: z.string().trim().max(160).optional(),
});

const roomScheduleBroadcastSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  scheduleMode: z.enum(['free', 'scheduled']),
  scheduledStartAt: z.string().nullable().optional(),
  scheduledEndAt: z.string().nullable().optional(),
  extendedMinutes: z.number().int().min(1).max(180).optional(),
});

const roomSyncSchema = z.object({
  roomId: z.string().trim().min(4).max(64).regex(/^[a-zA-Z0-9_-]+$/),
});

const VERCEL_PREVIEW_REGEX = /^https:\/\/[a-z0-9-]+\.vercel\.app$/i;
const LOCAL_DEV_ORIGIN_REGEX = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (env.corsAllowedOrigins.includes(origin)) return true;
  if (env.NODE_ENV === 'development' && LOCAL_DEV_ORIGIN_REGEX.test(origin)) return true;
  if (env.CORS_ALLOW_VERCEL_PREVIEWS && VERCEL_PREVIEW_REGEX.test(origin)) return true;
  return false;
}

const VALID_ICE_URL_REGEX =
  /^(stuns?|turns?):[a-z0-9.-]+(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i;
const BARE_HOST_PORT_REGEX =
  /^[a-z0-9.-]+\.[a-z]{2,}(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i;

export function normalizeIceUrls(raw: string | undefined, defaultScheme: 'stun' | 'turn'): string[] {
  if (!raw) return [];
  const tokens = raw
    .split(/[\s,;]+/)
    .map((item) => item.trim().replace(/^['"]+|['"]+$/g, ''))
    .filter(Boolean);

  const valid: string[] = [];
  for (const token of tokens) {
    let candidate = token;
    if (BARE_HOST_PORT_REGEX.test(candidate)) {
      candidate = `${defaultScheme}:${candidate}`;
    }
    if (VALID_ICE_URL_REGEX.test(candidate) && !valid.includes(candidate)) {
      valid.push(candidate);
    }
  }
  return valid;
}

export function buildIceServers(config?: {
  stunUrl?: string;
  turnUrl?: string;
  turnUsername?: string;
  turnCredential?: string;
}) {
  const stunInput = config ? config.stunUrl : env.STUN_SERVER_URL;
  const turnInput = config ? config.turnUrl : env.TURN_SERVER_URL;
  const turnUsername = (config ? config.turnUsername : env.TURN_USERNAME)?.trim();
  const turnCredential = (config ? config.turnCredential : env.TURN_CREDENTIAL)?.trim();

  const stunUrls = Array.from(
    new Set([
      ...normalizeIceUrls(stunInput, 'stun'),
      'stun:free.expressturn.com:3478',
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
    ])
  );

  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
    { urls: stunUrls },
  ];

  const rawTurnUrls = normalizeIceUrls(turnInput, 'turn').filter((u) => /^turns?:/i.test(u));
  const turnUrls: string[] = [];
  for (const url of rawTurnUrls) {
    if (/^turn:/i.test(url) && !/\?transport=/i.test(url)) {
      const udpUrl = `${url}?transport=udp`;
      const tcpUrl = `${url}?transport=tcp`;
      if (!turnUrls.includes(udpUrl)) turnUrls.push(udpUrl);
      if (!turnUrls.includes(tcpUrl)) turnUrls.push(tcpUrl);
    } else {
      if (!turnUrls.includes(url)) turnUrls.push(url);
      if (/^turn:.*\?transport=udp$/i.test(url)) {
        const tcpSibling = url.replace(/\?transport=udp$/i, '?transport=tcp');
        if (!turnUrls.includes(tcpSibling)) turnUrls.push(tcpSibling);
      }
    }
  }

  if (turnUrls.length > 0 && turnUsername && turnCredential) {
    iceServers.push({
      urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
      username: turnUsername,
      credential: turnCredential,
    });
  }
  return iceServers;
}

export function createRealtimeServer(persistence: RealtimePersistence = new FirebaseRealtimePersistence()) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin(origin, cb) {
        if (isAllowedOrigin(origin)) return cb(null, true);
        cb(new Error('CORS origin not allowed'));
      },
      credentials: true,
    })
  );

  // Room state registry: roomId -> Map<socketId, RoomParticipantState>
  const activeRooms = new Map<string, Map<string, RoomParticipantState>>();

  app.get('/health', (_req, res) => {
    const iceServers = buildIceServers();
    const turnEntry = iceServers[1];
    const turnUrls = turnEntry
      ? Array.isArray(turnEntry.urls)
        ? turnEntry.urls
        : [turnEntry.urls]
      : [];
    res.status(200).json({
      status: 'ok',
      service: 'crew-backend-realtime',
      firebaseConfigured: initFirebaseAdmin(),
      activeRooms: activeRooms.size,
      stunServer: env.STUN_SERVER_URL,
      iceServerCount: iceServers.length,
      turnConfigured: turnUrls.length > 0,
      turnEndpoints: turnUrls,
      timestamp: new Date().toISOString(),
    });
  });

  // Authenticated ICE/STUN/TURN config endpoint (keeps ExpressTURN credentials off the public frontend bundle)
  app.get('/api/ice-servers', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Token Bearer requerido.' } });
        return;
      }
      const token = authHeader.slice('Bearer '.length).trim();
      await persistence.verifyTokenAndLoadUser(token);
      res.status(200).json({ iceServers: buildIceServers() });
    } catch {
      res.status(401).json({ error: { code: 'INVALID_TOKEN', message: 'Token de sesión inválido.' } });
    }
  });

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin(origin, cb) {
        if (isAllowedOrigin(origin)) return cb(null, true);
        cb(new Error('CORS origin not allowed'));
      },
      credentials: true,
    },
    // Resilient keepalive for Render proxies & background browser tab throttling
    pingInterval: 15_000,
    pingTimeout: 60_000,
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: false,
    },
    maxHttpBufferSize: 1e5, // 100 KB limit per WS packet to prevent memory abuse
  });

  // Enforce Firebase Auth token verification on EVERY Socket.IO handshake
  io.use(createSocketAuthMiddleware(persistence));

  function leaveCurrentRoom(socket: AuthenticatedSocket) {
    const roomId = socket.data.currentRoomId;
    if (!roomId) return;

    const participants = activeRooms.get(roomId);
    if (participants) {
      participants.delete(socket.id);
      if (participants.size === 0) {
        activeRooms.delete(roomId);
      }
    }

    socket.leave(`room:${roomId}`);
    socket.data.currentRoomId = undefined;

    io.to(`room:${roomId}`).emit('room:user-left', {
      roomId,
      socketId: socket.id,
      uid: socket.data.user.uid,
      username: socket.data.user.username,
    });
  }

  io.on('connection', (rawSocket) => {
    const socket = rawSocket as AuthenticatedSocket;

    // T2/T3: Join study room & sync live AV states to late joiners
    socket.on('room:join', async (rawPayload, ack?: (res: unknown) => void) => {
      try {
        const parsed = joinRoomPayloadSchema.safeParse(rawPayload);
        if (!parsed.success) {
          ack?.({ ok: false, error: 'Datos de ingreso a sala inválidos.' });
          return;
        }

        const { roomId, micEnabled, camEnabled } = parsed.data;
        const access = await persistence.verifyRoomAccess(roomId, socket.data.user);
        if (!access.allowed) {
          ack?.({
            ok: false,
            error: access.reason || 'No tienes permiso para entrar a esta sala.',
          });
          return;
        }

        if (socket.data.currentRoomId && socket.data.currentRoomId !== roomId) {
          leaveCurrentRoom(socket);
        }

        if (!activeRooms.has(roomId)) {
          activeRooms.set(roomId, new Map());
        }
        const roomMap = activeRooms.get(roomId)!;

        // Prune any disconnected ghost sockets from this room before returning participants
        for (const existingSocketId of Array.from(roomMap.keys())) {
          if (existingSocketId !== socket.id && !io.sockets.sockets.has(existingSocketId)) {
            roomMap.delete(existingSocketId);
          }
        }

        const existingParticipants = Array.from(roomMap.values()).filter(
          (participant) => participant.socketId !== socket.id
        );

        const selfState: RoomParticipantState = {
          socketId: socket.id,
          uid: socket.data.user.uid,
          username: socket.data.user.username,
          fullName: socket.data.user.fullName,
          avatarUrl: socket.data.user.avatarUrl,
          micEnabled,
          camEnabled,
          joinedAt: new Date().toISOString(),
        };

        roomMap.set(socket.id, selfState);
        socket.data.currentRoomId = roomId;
        await socket.join(`room:${roomId}`);

        // 1. Return current participants + full ICE/TURN config to the joiner FIRST
        //    so their browser already has TURN credentials before peers send WebRTC offers!
        ack?.({
          ok: true,
          roomId,
          participants: existingParticipants,
          iceServers: buildIceServers(),
        });

        // 2. Notify existing peers in the same room so they initiate WebRTC / update grid
        socket.to(`room:${roomId}`).emit('room:user-joined', {
          roomId,
          participant: selfState,
        });

        // 3. Push fresh room metadata (participants list / subchannels) to everyone in room
        if (persistence.getRoomSnapshot) {
          void persistence
            .getRoomSnapshot(roomId)
            .then((room) => {
              if (room) {
                io.to(`room:${roomId}`).emit('room:updated', { roomId, room });
              }
            })
            .catch(() => {});
        }
      } catch {
        ack?.({ ok: false, error: 'No fue posible unirse a la sala en tiempo real.' });
      }
    });

    socket.on('room:leave', (_payload, ack?: (res: unknown) => void) => {
      leaveCurrentRoom(socket);
      ack?.({ ok: true });
    });

    // T2 (US-10 & US-11): Room-scoped real-time chat persisted to Firestore + per-socket rate limiting
    socket.on('chat:send', async (rawPayload, ack?: (res: unknown) => void) => {
      try {
        const parsed = chatSendSchema.safeParse(rawPayload);
        if (!parsed.success) {
          ack?.({ ok: false, error: 'Mensaje inválido o demasiado largo.' });
          return;
        }

        const { roomId, subchannel, content } = parsed.data;
        if (socket.data.currentRoomId !== roomId) {
          ack?.({ ok: false, error: 'Debes estar conectado en la sala para enviar mensajes.' });
          return;
        }

        // Per-socket anti-spam burst limiter: max 12 messages per 10 seconds
        const now = Date.now();
        const recent = (socket.data.messageTimestamps || []).filter((ts) => now - ts < 10_000);
        if (recent.length >= 12) {
          ack?.({ ok: false, error: 'Estás enviando mensajes muy rápido. Espera unos segundos.' });
          return;
        }
        recent.push(now);
        socket.data.messageTimestamps = recent;

        const saved = await persistence.saveRoomMessage(roomId, socket.data.user, content, subchannel);
        io.to(`room:${roomId}`).emit('chat:message', saved);
        ack?.({ ok: true, message: saved });
      } catch {
        ack?.({ ok: false, error: 'No se pudo enviar el mensaje.' });
      }
    });

    // Private 1-to-1 DM between two participants inside the SAME active room
    socket.on('chat:direct', (rawPayload, ack?: (res: unknown) => void) => {
      const parsed = directMessageSchema.safeParse(rawPayload);
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Mensaje privado inválido.' });
        return;
      }

      const { roomId, targetSocketId, content } = parsed.data;
      if (socket.data.currentRoomId !== roomId) {
        ack?.({ ok: false, error: 'Debes estar conectado en la sala.' });
        return;
      }

      const roomMap = activeRooms.get(roomId);
      const target = roomMap?.get(targetSocketId);
      if (!target || targetSocketId === socket.id) {
        ack?.({ ok: false, error: 'El destinatario no está conectado en esta sala.' });
        return;
      }

      const dm = {
        id: `dm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        roomId,
        fromSocketId: socket.id,
        fromUid: socket.data.user.uid,
        fromUsername: socket.data.user.username,
        fromFullName: socket.data.user.fullName,
        toSocketId: targetSocketId,
        toUid: target.uid,
        toUsername: target.username,
        content,
        createdAt: new Date().toISOString(),
      };

      io.to(targetSocketId).emit('chat:direct', dm);
      ack?.({ ok: true, message: dm });
    });

    // T3 (TS-03 & US-12): WebRTC signaling for simple-peer (strictly verified same-room peer isolation!)
    socket.on('webrtc:signal', (rawPayload, ack?: (res: unknown) => void) => {
      const parsed = webrtcSignalSchema.safeParse(rawPayload);
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Señal WebRTC inválida.' });
        return;
      }

      const { roomId, targetSocketId, signal } = parsed.data;
      if (socket.data.currentRoomId !== roomId) {
        ack?.({ ok: false, error: 'No perteneces a la sala indicada.' });
        return;
      }

      const roomMap = activeRooms.get(roomId);
      if (!roomMap || !roomMap.has(targetSocketId) || targetSocketId === socket.id) {
        ack?.({ ok: false, error: 'El participante destino no está en esta sala.' });
        return;
      }

      io.to(targetSocketId).emit('webrtc:signal', {
        roomId,
        fromSocketId: socket.id,
        fromUid: socket.data.user.uid,
        fromUsername: socket.data.user.username,
        signal,
      });
      ack?.({ ok: true });
    });

    // T3 (US-13): Sync mic/camera mute state across all participants (and persist for late joiners)
    socket.on('media:toggle', (rawPayload, ack?: (res: unknown) => void) => {
      const parsed = mediaToggleSchema.safeParse(rawPayload);
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Estado AV inválido.' });
        return;
      }

      const { roomId, micEnabled, camEnabled } = parsed.data;
      if (socket.data.currentRoomId !== roomId) {
        ack?.({ ok: false, error: 'No estás conectado a esta sala.' });
        return;
      }

      const roomMap = activeRooms.get(roomId);
      const current = roomMap?.get(socket.id);
      if (!current) {
        ack?.({ ok: false, error: 'Participante no encontrado en la sala.' });
        return;
      }

      current.micEnabled = micEnabled;
      current.camEnabled = camEnabled;

      io.to(`room:${roomId}`).emit('media:state-updated', {
        roomId,
        socketId: socket.id,
        uid: socket.data.user.uid,
        micEnabled,
        camEnabled,
      });
      ack?.({ ok: true });
    });

    // Host-only: End meeting in real time for ALL participants in the room
    socket.on('room:end', async (rawPayload, ack?: (res: unknown) => void) => {
      const parsed = roomEndSchema.safeParse(rawPayload);
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Solicitud inválida para terminar reunión.' });
        return;
      }

      const { roomId, reason } = parsed.data;
      const isHost = await persistence.isRoomHost(roomId, socket.data.user.uid);
      if (!isHost) {
        ack?.({ ok: false, error: 'Solo el anfitrión puede terminar la reunión para todos.' });
        return;
      }

      const message = reason || `El anfitrión (@${socket.data.user.username}) finalizó la reunión.`;
      io.to(`room:${roomId}`).emit('room:ended', {
        roomId,
        endedByUid: socket.data.user.uid,
        endedByUsername: socket.data.user.username,
        reason: message,
        endedAt: new Date().toISOString(),
      });

      // Disconnect all sockets from that room channel cleanly
      const socketsInRoom = await io.in(`room:${roomId}`).fetchSockets();
      for (const s of socketsInRoom) {
        s.leave(`room:${roomId}`);
        if (s.data) s.data.currentRoomId = undefined;
      }
      activeRooms.delete(roomId);
      ack?.({ ok: true });
    });

    // Host-only: Sync live schedule changes / +30 min extension across all room participants
    socket.on('room:schedule-update', async (rawPayload, ack?: (res: unknown) => void) => {
      const parsed = roomScheduleBroadcastSchema.safeParse(rawPayload);
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Datos de horario inválidos.' });
        return;
      }

      const { roomId, scheduleMode, scheduledStartAt, scheduledEndAt, extendedMinutes } = parsed.data;
      const isHost = await persistence.isRoomHost(roomId, socket.data.user.uid);
      if (!isHost) {
        ack?.({ ok: false, error: 'Solo el anfitrión puede modificar o extender el horario.' });
        return;
      }

      io.to(`room:${roomId}`).emit('room:schedule-updated', {
        roomId,
        scheduleMode,
        scheduledStartAt: scheduledStartAt ?? null,
        scheduledEndAt: scheduledEndAt ?? null,
        extendedMinutes,
        updatedByUsername: socket.data.user.username,
        updatedAt: new Date().toISOString(),
      });
      ack?.({ ok: true });
    });

    // Live sync for room edits (name, whitelist, subchannels create/delete/restore)
    socket.on('room:sync', async (rawPayload, ack?: (res: unknown) => void) => {
      try {
        const parsed = roomSyncSchema.safeParse(rawPayload);
        if (!parsed.success) {
          ack?.({ ok: false, error: 'Identificador de sala inválido.' });
          return;
        }
        const { roomId } = parsed.data;
        if (socket.data.currentRoomId !== roomId) {
          ack?.({ ok: false, error: 'Debes estar conectado en la sala para sincronizar cambios.' });
          return;
        }
        const room = persistence.getRoomSnapshot
          ? await persistence.getRoomSnapshot(roomId)
          : null;
        if (room) {
          io.to(`room:${roomId}`).emit('room:updated', {
            roomId,
            room,
            updatedByUsername: socket.data.user.username,
          });
        }
        ack?.({ ok: true, room });
      } catch {
        ack?.({ ok: false, error: 'No fue posible sincronizar los cambios de la sala.' });
      }
    });

    socket.on('disconnect', () => {
      leaveCurrentRoom(socket);
    });
  });

  return { app, httpServer, io, activeRooms };
}

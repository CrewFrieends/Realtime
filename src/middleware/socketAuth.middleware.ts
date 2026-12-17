import type { Socket } from 'socket.io';
import type { RealtimePersistence, RealtimeUser } from '../config/firebase';

export interface AuthenticatedSocket extends Socket {
  data: {
    user: RealtimeUser;
    currentRoomId?: string;
    messageTimestamps?: number[];
  };
}

export function createSocketAuthMiddleware(persistence: RealtimePersistence) {
  return async (socket: Socket, next: (err?: Error) => void): Promise<void> => {
    try {
      const authHeader = socket.handshake.headers.authorization;
      const bearerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : '';
      const handshakeToken =
        typeof socket.handshake.auth?.token === 'string'
          ? socket.handshake.auth.token.trim()
          : '';

      const token = handshakeToken || bearerToken;
      if (!token || token.length < 20) {
        return next(new Error('UNAUTHORIZED: Se requiere un token válido de Firebase Auth.'));
      }

      const user = await persistence.verifyTokenAndLoadUser(token);
      socket.data.user = user;
      socket.data.messageTimestamps = [];
      next();
    } catch {
      next(new Error('UNAUTHORIZED: Token de sesión inválido, expirado o revocado.'));
    }
  };
}

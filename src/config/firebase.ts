import crypto from 'crypto';
import admin from 'firebase-admin';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { env } from './env';

export interface RealtimeUser {
  uid: string;
  email: string;
  username: string;
  fullName: string;
  avatarUrl: string;
}

export interface RoomAccessCheck {
  allowed: boolean;
  isHost: boolean;
  reason?: string;
}

export interface PersistedMessage {
  id: string;
  roomId: string;
  subchannel: string;
  senderUid: string;
  senderUsername: string;
  senderFullName: string;
  content: string;
  createdAt: string;
}

export interface RealtimePersistence {
  verifyTokenAndLoadUser(idToken: string): Promise<RealtimeUser>;
  verifyRoomAccess(roomId: string, user: RealtimeUser): Promise<RoomAccessCheck>;
  isRoomHost(roomId: string, uid: string): Promise<boolean>;
  getRoomSnapshot?(roomId: string): Promise<Record<string, unknown> | null>;
  saveRoomMessage(
    roomId: string,
    user: RealtimeUser,
    content: string,
    subchannel?: string
  ): Promise<PersistedMessage>;
}

let initialized = false;

function parseServiceAccount(): admin.ServiceAccount | null {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
    const decoded = raw.startsWith('{')
      ? raw
      : Buffer.from(raw, 'base64').toString('utf8');
    const json = JSON.parse(decoded) as {
      project_id?: string;
      client_email?: string;
      private_key?: string;
    };
    if (json.project_id && json.client_email && json.private_key) {
      return {
        projectId: json.project_id,
        clientEmail: json.client_email,
        privateKey: json.private_key.replace(/\\n/g, '\n'),
      };
    }
  }

  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
    return {
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    };
  }

  return null;
}

export function initFirebaseAdmin(): boolean {
  if (initialized || admin.apps.length > 0) {
    initialized = true;
    return true;
  }
  try {
    const serviceAccount = parseServiceAccount();
    if (!serviceAccount) return false;
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: serviceAccount.projectId,
    });
    initialized = true;
    return true;
  } catch {
    return false;
  }
}

export class FirebaseRealtimePersistence implements RealtimePersistence {
  async verifyTokenAndLoadUser(idToken: string): Promise<RealtimeUser> {
    if (!initFirebaseAdmin()) {
      throw new Error('Firebase Admin no configurado en backend-realtime.');
    }

    const decoded = await getAuth().verifyIdToken(idToken, true);
    const db = getFirestore();
    const userSnap = await db.collection('users').doc(decoded.uid).get();
    const profile = userSnap.exists
      ? (userSnap.data() as Partial<RealtimeUser> & { deletedAt?: string | null })
      : undefined;

    if (profile?.deletedAt) {
      throw new Error('Cuenta desactivada temporalmente.');
    }

    return {
      uid: decoded.uid,
      email: (decoded.email || '').toLowerCase(),
      username: profile?.username || (decoded.email || 'usuario').split('@')[0],
      fullName: profile?.fullName || decoded.name || 'Estudiante CREW',
      avatarUrl: profile?.avatarUrl || decoded.picture || '',
    };
  }

  async verifyRoomAccess(roomId: string, user: RealtimeUser): Promise<RoomAccessCheck> {
    if (!initFirebaseAdmin()) {
      return { allowed: false, isHost: false, reason: 'Firestore no configurado.' };
    }
    const db = getFirestore();
    const snap = await db.collection('rooms').doc(roomId).get();
    if (!snap.exists) {
      return { allowed: false, isHost: false, reason: 'La sala no existe.' };
    }

    const data = snap.data() as {
      hostUid?: string;
      participants?: string[];
      deletedAt?: string | null;
      meetingStatus?: string;
      whitelistEnabled?: boolean;
      whitelist?: string[];
    };

    if (data.deletedAt) {
      return { allowed: false, isHost: false, reason: 'Esta sala fue eliminada.' };
    }
    if (data.meetingStatus === 'ended') {
      return {
        allowed: false,
        isHost: data.hostUid === user.uid,
        reason: 'Esta reunión ya fue finalizada por el anfitrión.',
      };
    }

    const isHost = data.hostUid === user.uid;
    if (data.whitelistEnabled && !isHost) {
      const normalized = new Set(
        (data.whitelist || []).map((entry) => entry.trim().toLowerCase().replace(/^@/, ''))
      );
      if (!normalized.has(user.email.toLowerCase()) && !normalized.has(user.username.toLowerCase())) {
        return {
          allowed: false,
          isHost: false,
          reason: 'No estás autorizado en la lista blanca de esta reunión.',
        };
      }
    }

    const isParticipant = isHost || (Array.isArray(data.participants) && data.participants.includes(user.uid));
    if (!isParticipant) {
      return {
        allowed: false,
        isHost: false,
        reason: 'Debes unirte a la sala primero mediante el código.',
      };
    }

    return { allowed: true, isHost };
  }

  async isRoomHost(roomId: string, uid: string): Promise<boolean> {
    if (!initFirebaseAdmin()) return false;
    const snap = await getFirestore().collection('rooms').doc(roomId).get();
    if (!snap.exists) return false;
    return (snap.data() as { hostUid?: string })?.hostUid === uid;
  }

  async getRoomSnapshot(roomId: string): Promise<Record<string, unknown> | null> {
    if (!initFirebaseAdmin()) return null;
    const snap = await getFirestore().collection('rooms').doc(roomId).get();
    if (!snap.exists) return null;
    return { ...(snap.data() as Record<string, unknown>), id: snap.id };
  }

  async saveRoomMessage(
    roomId: string,
    user: RealtimeUser,
    content: string,
    subchannel = 'general'
  ): Promise<PersistedMessage> {
    if (!initFirebaseAdmin()) {
      throw new Error('Firestore no configurado.');
    }
    const db = getFirestore();
    const id = crypto.randomUUID();
    const message: PersistedMessage = {
      id,
      roomId,
      subchannel: subchannel.trim().toLowerCase() || 'general',
      senderUid: user.uid,
      senderUsername: user.username,
      senderFullName: user.fullName,
      content,
      createdAt: new Date().toISOString(),
    };

    await db.collection('rooms').doc(roomId).collection('messages').doc(id).set(message);
    return message;
  }
}

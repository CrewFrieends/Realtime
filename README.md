# CREW — `backend-realtime` (Node.js + TypeScript + Socket.IO + WebRTC + ExpressTURN)

Servicio independiente de comunicación en tiempo real para **CREW** (`750018C Proyecto Integrador I — Universidad del Valle`). Gestiona presencia, chat por `#subcanales`, mensajes privados 1-a-1, sincronización audiovisual, horario/cierre en vivo y señalización WebRTC P2P.

> Consulta el contrato completo de eventos, payloads y diagramas de secuencia en **[../REALTIME_EVENTS.md](../REALTIME_EVENTS.md)**.

---

## 1. Requisitos Previos

- **Node.js 20+** y **npm 10+** (o **Docker**).
- Mismas credenciales de cuenta de servicio **Firebase Admin SDK** que `backend-api` (para verificar tokens, lista blanca y persistir mensajes en Firestore).
- Servidor STUN/TURN (**ExpressTURN**: `stun:free.expressturn.com:3478`, más fallbacks STUN integrados y soporte opcional TURN autenticado).

---

## 2. Variables de Entorno

Copia `.env.example` a `.env`:

```bash
cp .env.example .env
```

| Variable | Requerida | Ejemplo | Descripción |
|---|---|---|---|
| `NODE_ENV` | Sí | `development` / `production` | Entorno de ejecución. |
| `PORT` | Sí | `4001` | Puerto HTTP / WebSocket. |
| `CORS_ALLOWED_ORIGINS` | Sí | `http://localhost:5173,https://crew.vercel.app` | Lista blanca de orígenes permitidos para HTTP y Socket.IO. |
| `CORS_ALLOW_VERCEL_PREVIEWS` | No | `false` | Permite previews `*.vercel.app` si es `true`. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Sí *(Opción A)* | `{"type":"service_account",...}` o Base64 | Cuenta de servicio de Firebase Admin (recomendado en Render). |
| `FIREBASE_PROJECT_ID` / `CLIENT_EMAIL` / `PRIVATE_KEY` | Sí *(Opción B)* | — | Alternativa por variables separadas. |
| `STUN_SERVER_URL` | No | `stun:free.expressturn.com:3478` | Servidor STUN principal de ExpressTURN. |
| `TURN_SERVER_URL` | No | `turn:relay1.expressturn.com:3478` | Servidor TURN opcional para redes corporativas/simétricas estrictas. |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | No | — | Credenciales TURN (nunca expuestas en el bundle público del frontend). |

---

## 3. Cómo Ejecutar el Servicio

### Modo desarrollo local
```bash
cd backend-realtime
npm install
npm run dev
```

### Modo producción compilado (Node.js)
```bash
cd backend-realtime
npm install
npm run build
npm start
```

### Modo contenedor Docker
```bash
cd backend-realtime
docker build -t crew-backend-realtime .
docker run -p 4001:4001 --env-file .env crew-backend-realtime
```

---

## 4. Endpoints HTTP y Eventos Principales

| Canal | Ruta / Evento | Seguridad | Propósito |
|---|---|---|---|
| HTTP | `GET /health` | Pública | Estado del servicio, salas activas y servidor STUN. |
| HTTP | `GET /api/ice-servers` | Bearer Token | Entrega configuración `iceServers` (STUN/TURN) solo a usuarios autenticados. |
| Socket.IO | Handshake `io.use` | `verifyIdToken(token, true)` | Bloquea cualquier cliente sin Firebase ID Token válido y no revocado. |
| Socket.IO | `room:join` / `room:leave` / `room:user-joined` / `room:user-left` | Membresía + Whitelist | Gestión de presencia en vivo dentro de `room:<roomId>`. |
| Socket.IO | `room:end` / `room:ended` / `room:schedule-update` / `room:schedule-updated` | Solo Anfitrión | Finalización global y sincronización en vivo de horario / extensión +30 min. |
| Socket.IO | `chat:send` / `chat:message` / `chat:direct` | Aislamiento por sala + 12 msg/10s | Chat persistente en Firestore por `#subcanal` y mensajes directos 1-a-1. |
| Socket.IO | `webrtc:signal` / `media:toggle` / `media:state-updated` | Aislamiento por sala | Señalización SDP/ICE (W3C Perfect Negotiation) y sincronización de mic/cámara. |

---

## 5. Pruebas y Build

```bash
# Pruebas de seguridad de handshake, aislamiento de sala y señalización WebRTC
npm test

# Compilación TypeScript (genera dist/)
npm run build
```

---

## 6. Despliegue en Render (Docker)

Definido en [../render.yaml](../render.yaml) (`crew-backend-realtime`, `runtime: docker`, `dockerfilePath: ./backend-realtime/Dockerfile`, `healthCheckPath: /health`).
Configura `FIREBASE_SERVICE_ACCOUNT_JSON`, `CORS_ALLOWED_ORIGINS` (URL exacta de Vercel) y, si aplica, credenciales TURN de ExpressTURN.

import { env } from './config/env';
import { initFirebaseAdmin } from './config/firebase';
import { createRealtimeServer } from './server';

initFirebaseAdmin();

const { httpServer, io } = createRealtimeServer();

httpServer.listen(env.PORT, '0.0.0.0', () => {
  console.log(`[crew-backend-realtime] Socket.IO listening on http://0.0.0.0:${env.PORT}`);
});

function shutdown(signal: string) {
  console.log(`[crew-backend-realtime] Received ${signal}, shutting down gracefully...`);
  io.close(() => {
    httpServer.close(() => process.exit(0));
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

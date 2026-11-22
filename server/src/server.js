import { createServer } from 'node:http';
import { app } from './app.js';
import { ConfigurationError, config } from './config.js';
import { firestore } from './firebase.js';
import { CANONICAL_TRIP_ID } from './settingsSchema.js';
import { startWhatsAppWorker } from './whatsapp.js';

async function verifyProductionBootstrap() {
  if (!firestore) {
    throw new Error('Firestore is not initialized. Check Firebase Admin SDK credentials.');
  }
  const [adminSettingsSnap, tripSnap, seatsSnap, adminsSnap] = await Promise.all([
    firestore.collection('settings').doc('admin').get(),
    firestore.collection('trips').doc(CANONICAL_TRIP_ID).get(),
    firestore.collection('trips').doc(CANONICAL_TRIP_ID).collection('seats').get(),
    firestore.collection('admins').where('role', '==', 'ADMIN').where('active', '==', true).get()
  ]);

  const hasSettings = adminSettingsSnap.exists;
  const hasTrip = tripSnap.exists && tripSnap.data()?.capacity === 21;
  const hasExpectedSeats = seatsSnap.size === 21;
  const hasAdmin = !adminsSnap.empty;

  if (!hasSettings || !hasTrip || !hasExpectedSeats || !hasAdmin) {
    throw new Error('Production Firestore database bootstrap is incomplete. Run firestoreBootstrap.');
  }
}

async function start() {
  if (config.nodeEnv === 'production') {
    await verifyProductionBootstrap();
  }

  const server = createServer(app);
  let shuttingDown = false;
  let stopWhatsAppWorker = async () => undefined;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`${signal} received; closing API server.`);
    stopWhatsAppWorker();
    const forceCloseTimer = setTimeout(() => {
      console.error('API shutdown timed out; closing remaining connections.');
      server.closeAllConnections();
    }, 10_000);
    forceCloseTimer.unref();
    server.close((error) => {
      clearTimeout(forceCloseTimer);
      if (error) {
        const rawCode = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
        const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : undefined;
        console.error('API server close failed.', { name: error.name, ...(code ? { code } : {}) });
        process.exitCode = 1;
      }
      void (async () => {
        await stopWhatsAppWorker();
      })().catch((disconnectError) => {
        const name = disconnectError instanceof Error ? disconnectError.name : 'UnknownError';
        console.error('API shutdown cleanup failed.', { name });
        process.exitCode = 1;
      });
    });
  };

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(config.port);
  });

  server.on('error', (error) => {
    const code = error.code && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : undefined;
    console.error('API server error.', { name: error.name, ...(code ? { code } : {}) });
    if (!shuttingDown) shutdown('SERVER_ERROR');
  });
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  stopWhatsAppWorker = startWhatsAppWorker();
  console.info(`MK JOURNEYS API listening on port ${config.port}`);
}

void start().catch(async (error) => {
  const name = error instanceof Error ? error.name : 'UnknownError';
  const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
  const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : undefined;
  console.error('API startup failed.', {
    name,
    ...(code ? { code } : {}),
    ...(error instanceof ConfigurationError ? { message: error.message } : {})
  });

  process.exitCode = 1;
});

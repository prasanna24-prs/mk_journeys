import { createServer } from 'node:http';
import { app } from './app.js';
import { ConfigurationError, config } from './config.js';
import { prisma } from './db.js';
import { seedInitialRecords } from './seed.js';
import { startWhatsAppWorker } from './whatsapp.js';

async function verifyProductionBootstrap(): Promise<void> {
  const [trip, administratorCount] = await Promise.all([
    prisma.trip.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { capacity: true, seats: { select: { number: true }, orderBy: { number: 'asc' } } }
    }),
    prisma.user.count({ where: { role: 'ADMIN', emailVerified: true } })
  ]);
  const hasExpectedSeats = Boolean(
    trip &&
    trip.capacity === 21 &&
    trip.seats.length === 21 &&
    trip.seats.every((seat, index) => seat.number === index + 1)
  );
  if (!hasExpectedSeats || administratorCount === 0) {
    throw new Error('Production database bootstrap is incomplete. Apply migrations and run the database seed command.');
  }
}

async function start(): Promise<void> {
  await prisma.$connect();
  if (config.nodeEnv === 'production') {
    await verifyProductionBootstrap();
  } else {
    await seedInitialRecords();
  }

  const server = createServer(app);
  let shuttingDown = false;
  let stopWhatsAppWorker: () => Promise<void> = async () => undefined;
  const shutdown = (signal: string): void => {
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
        await prisma.$disconnect();
      })().catch((disconnectError: unknown) => {
        const name = disconnectError instanceof Error ? disconnectError.name : 'UnknownError';
        console.error('API shutdown cleanup failed.', { name });
        process.exitCode = 1;
      });
    });
  };

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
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

  server.on('error', (error: NodeJS.ErrnoException) => {
    const code = error.code && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : undefined;
    console.error('API server error.', { name: error.name, ...(code ? { code } : {}) });
    if (!shuttingDown) shutdown('SERVER_ERROR');
  });
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  stopWhatsAppWorker = startWhatsAppWorker();
  console.info(`MK JOURNEYS API listening on port ${config.port}`);
}

void start().catch(async (error: unknown) => {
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
  try {
    await prisma.$disconnect();
  } catch {
    console.error('Database disconnect failed after startup error.');
  }
  process.exitCode = 1;
});

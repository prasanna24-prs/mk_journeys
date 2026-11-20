import argon2 from 'argon2';
import { prisma } from './db.js';

export async function seedInitialRecords(): Promise<void> {
  const trip = await prisma.trip.findFirst({ orderBy: { createdAt: 'asc' } });
  const activeTrip = trip ?? await prisma.trip.create({ data: { name: 'MK JOURNEYS Strangers Trip', capacity: 21 } });

  await prisma.seat.createMany({
    data: Array.from({ length: 21 }, (_, index) => ({ tripId: activeTrip.id, number: index + 1 })),
    skipDuplicates: true
  });

  const email = process.env.INITIAL_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.INITIAL_ADMIN_PASSWORD;
  if (email && password) {
    if (password.length < 12) throw new Error('INITIAL_ADMIN_PASSWORD must contain at least 12 characters.');
    const existing = await prisma.user.findUnique({ where: { email } });
    if (!existing) {
      const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
      await prisma.user.create({
        data: {
          name: process.env.INITIAL_ADMIN_NAME?.trim() || 'MK JOURNEYS Administrator',
          email,
          phone: process.env.INITIAL_ADMIN_PHONE?.trim() || 'not-configured',
          passwordHash,
          role: 'ADMIN',
          emailVerified: true
        }
      });
    }
  }
}

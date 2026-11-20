import './config.js';
import { prisma } from './db.js';
import { seedInitialRecords } from './seed.js';

try {
  await seedInitialRecords();
} finally {
  await prisma.$disconnect();
}

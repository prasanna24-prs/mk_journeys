const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const dotenv = require(path.join(__dirname, 'server', 'node_modules', 'dotenv'));
const puppeteer = require('puppeteer');

const root = __dirname;
const serverDirectory = path.join(root, 'server');
const webPort = Number(process.env.E2E_WEB_PORT || 5180);
const apiPort = Number(process.env.E2E_API_PORT || 3100);
const webUrl = `http://127.0.0.1:${webPort}`;
const apiUrl = `http://127.0.0.1:${apiPort}`;

dotenv.config({ path: path.join(serverDirectory, '.env') });

function requireTestDatabaseUrl() {
  const value = process.env.TEST_DATABASE_URL;
  if (!value) throw new Error('Set TEST_DATABASE_URL to a dedicated local PostgreSQL database whose name contains "test".');
  const url = new URL(value);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname) || !database.toLowerCase().includes('test')) {
    throw new Error('For safety, browser tests only run against a local PostgreSQL database with "test" in its name.');
  }
  return value;
}

function runMigrations(databaseUrl) {
  const result = spawnSync(process.execPath, [
    path.join(serverDirectory, 'node_modules', 'prisma', 'build', 'index.js'),
    'migrate',
    'deploy'
  ], {
    cwd: serverDirectory,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error(`Test database migrations failed.\n${result.stdout || ''}\n${result.stderr || ''}`);
  }
}

async function waitFor(url, childProcesses, logs) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (childProcesses.some((child) => child.exitCode !== null)) {
      throw new Error(`A test server exited before becoming ready.\n${logs.join('')}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Timed out waiting for ${url}.\n${logs.join('')}`);
}

async function setValue(page, selector, value) {
  await page.$eval(selector, (element, inputValue) => {
    element.value = inputValue;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function login(page, email, password, admin = false) {
  await page.type('input[name="email"]', email);
  await page.type('input[name="password"]', password);
  await page.click('.form-submit');
  await page.waitForSelector(admin ? '.admin-stat-grid' : '.seat-selection-page', { timeout: 15000 });
}

async function fillPassengerForm(page, passengerCount, suffix, includeAadhaar = false) {
  for (let index = 0; index < passengerCount; index += 1) {
    const prefix = `passengers[${index}]`;
    await setValue(page, `[name="${prefix}.fullName"]`, `E2E Passenger ${suffix} ${index + 1}`);
    await setValue(page, `[name="${prefix}.email"]`, `passenger-${suffix}-${index + 1}@example.test`);
    await setValue(page, `[name="${prefix}.phone"]`, `+15551234${String(index + 1).padStart(3, '0')}`);
    await setValue(page, `[name="${prefix}.address"]`, '100 Test Avenue, Test City');
    await setValue(page, `[name="${prefix}.emergencyName"]`, `Emergency Contact ${index + 1}`);
    await setValue(page, `[name="${prefix}.emergencyPhone"]`, `+15559876${String(index + 1).padStart(3, '0')}`);
    if (includeAadhaar && index === 0) await setValue(page, `[name="${prefix}.aadhaarNumber"]`, '123456789012');
  }
}

async function submitRequest(page, passengerCount, suffix, includeAadhaar = false, whatsappConsent = false) {
  await page.click('.desktop-continue-btn');
  await page.waitForSelector('.passenger-form');
  assert.ok(await page.$$eval('.passenger-form :invalid', (fields) => fields.length > 0), 'Passenger fields should be required.');
  await fillPassengerForm(page, passengerCount, suffix, includeAadhaar);
  if (whatsappConsent) await page.click('[name="whatsappConsent"]');
  assert.equal(await page.$eval('.passenger-form', (form) => form.checkValidity()), true, 'Valid passenger details should pass browser validation.');
  await page.click('.passenger-form .form-submit');
  await page.waitForSelector('.status-top strong', { timeout: 15000 });
  return page.$eval('.status-top strong', (element) => element.textContent.trim());
}

async function postJson(pathname, body) {
  return fetch(`${apiUrl}${pathname}`, {
    method: 'POST',
    headers: { Origin: webUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function findBookingRow(page, reference) {
  await page.waitForFunction((value) => [...document.querySelectorAll('.admin-table tbody tr')].some((row) => row.innerText.includes(value)), {}, reference);
  const rows = await page.$$('.admin-table tbody tr');
  for (const row of rows) {
    if ((await row.evaluate((element) => element.innerText)).includes(reference)) return row;
  }
  throw new Error(`Admin booking table did not contain ${reference}.`);
}

async function findSeatRow(page, seatNumber) {
  await page.waitForFunction((number) => [...document.querySelectorAll('.admin-table tbody tr')].some((row) => row.querySelector('td')?.textContent.trim() === String(number)), {}, seatNumber);
  const rows = await page.$$('.admin-table tbody tr');
  for (const row of rows) {
    if (Number((await row.$eval('td', (cell) => cell.textContent.trim()))) === seatNumber) return row;
  }
  throw new Error(`Admin seat table did not contain seat ${seatNumber}.`);
}

async function createBooking(page, seatNumbers, suffix) {
  await page.goto(`${webUrl}/seats`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.seat-selection-page');
  await page.waitForFunction(() => document.querySelector('.nav-account')?.innerText.includes('My account'), { timeout: 15000 });
  for (const number of seatNumbers) {
    await page.waitForFunction((seatNumber) => {
      const seat = document.querySelector(`[aria-label^="Seat ${seatNumber},"]`);
      return seat && seat.getAttribute('aria-label').endsWith('available');
    }, {}, number);
    await page.click(`[aria-label^="Seat ${number},"]`);
  }
  await page.waitForFunction((count) => document.querySelectorAll('.interactive-seat-wrapper.seat-selected').length === count, {}, seatNumbers.length);
  return submitRequest(page, seatNumbers.length, suffix);
}

async function main() {
  const databaseUrl = requireTestDatabaseUrl();
  process.env.DATABASE_URL = databaseUrl;
  runMigrations(databaseUrl);

  const { PrismaClient } = require(path.join(serverDirectory, 'node_modules', '@prisma', 'client'));
  const argon2 = require(path.join(serverDirectory, 'node_modules', 'argon2'));
  const prisma = new PrismaClient();
  const suffix = crypto.randomBytes(6).toString('hex');
  const password = `E2E!${crypto.randomBytes(20).toString('hex')}`;
  const userIds = [];
  const verificationEmails = [];
  const children = [];
  const logs = [];
  const downloadDirectory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mk-journeys-e2e-'));
  let browser;

  try {
    await prisma.$connect();
    let trip = await prisma.trip.findFirst({ orderBy: { createdAt: 'asc' } });
    if (!trip) trip = await prisma.trip.create({ data: { name: 'MK JOURNEYS E2E Test Trip', capacity: 21, bookingOpen: true } });
    if (!trip.bookingOpen) await prisma.trip.update({ where: { id: trip.id }, data: { bookingOpen: true } });
    await prisma.seat.createMany({
      data: Array.from({ length: 21 }, (_, index) => ({ tripId: trip.id, number: index + 1 })),
      skipDuplicates: true
    });

    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const customer = await prisma.user.create({
      data: { name: 'E2E Customer', email: `customer-${suffix}@example.test`, phone: '+15550000001', passwordHash, emailVerified: true }
    });
    const administrator = await prisma.user.create({
      data: { name: 'E2E Administrator', email: `admin-${suffix}@example.test`, phone: '+15550000002', passwordHash, emailVerified: true, role: 'ADMIN' }
    });
    const lockOwner = await prisma.user.create({
      data: { name: 'E2E Lock Owner', email: `lock-${suffix}@example.test`, phone: '+15550000003', passwordHash, emailVerified: true }
    });
    const verificationUser = await prisma.user.create({
      data: { name: 'E2E Verification User', email: `verify-${suffix}@example.test`, phone: '+15550000005', passwordHash }
    });
    verificationEmails.push(verificationUser.email);
    userIds.push(customer.id, administrator.id, lockOwner.id, verificationUser.id);

    const freeSeats = await prisma.seat.findMany({
      where: {
        tripId: trip.id,
        assignments: { none: {} },
        locks: { none: { expiresAt: { gt: new Date() } } }
      },
      orderBy: { number: 'asc' }
    });
    assert.ok(freeSeats.length >= 6, 'The test trip needs at least six unallocated seats.');
    const [firstSeat, secondSeat, lockedSeat, rejectedSeat, cancellationSeat, adminDisabledSeat] = freeSeats.map((seat) => seat.number);
    const lockedSeatRecord = freeSeats[2];
    await prisma.seatLock.create({
      data: { tripId: trip.id, seatId: lockedSeatRecord.id, userId: lockOwner.id, expiresAt: new Date(Date.now() + 5 * 60 * 1000) }
    });

    const environment = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      NODE_ENV: 'test',
      PORT: String(apiPort),
      WEB_ORIGIN: webUrl,
      PUBLIC_APP_URL: webUrl,
      SESSION_SECURE: 'false',
      SMTP_HOST: '',
      MAIL_FROM: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      VITE_API_BASE_URL: '',
      AADHAAR_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
      VITE_API_PROXY_TARGET: apiUrl
    };
    const apiServer = spawn(process.execPath, [path.join(serverDirectory, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/server.ts'], {
      cwd: serverDirectory, env: environment, stdio: ['ignore', 'pipe', 'pipe']
    });
    const webServer = spawn(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
      cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe']
    });
    children.push(apiServer, webServer);
    for (const child of children) {
      child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
      child.stderr.on('data', (chunk) => logs.push(chunk.toString()));
    }

    await waitFor(`${apiUrl}/api/health`, children, logs);
    const rootHealth = await fetch(`${apiUrl}/health`);
    assert.equal(rootHealth.status, 200, 'The root health check should verify database connectivity.');
    assert.deepEqual(await rootHealth.json(), { status: 'ok' });
    const unknownRecovery = await postJson('/api/auth/forgot-password', { email: `missing-${suffix}@example.test` });
    assert.equal(unknownRecovery.status, 200, 'Password recovery should not reveal whether an account exists.');
    assert.ok((await unknownRecovery.json()).message.includes('if they arrive'), 'Password recovery must not claim an email was sent.');
    const unavailableResend = await postJson('/api/auth/resend-verification', { email: verificationUser.email });
    assert.equal(unavailableResend.status, 503, 'Verification resend must report missing SMTP configuration.');

    const verificationToken = crypto.randomBytes(32).toString('base64url');
    const verificationHash = crypto.createHash('sha256').update(verificationToken).digest('hex');
    await prisma.emailVerificationToken.create({
      data: { email: verificationUser.email, tokenHash: verificationHash, expiresAt: new Date(Date.now() + 60_000) }
    });
    const verified = await postJson('/api/auth/verify-email', { token: verificationToken });
    assert.equal(verified.status, 200, 'A valid one-time email verification token should be accepted.');
    const replayedVerification = await postJson('/api/auth/verify-email', { token: verificationToken });
    assert.equal(replayedVerification.status, 400, 'An email verification token must not be reusable.');
    assert.equal((await prisma.user.findUnique({ where: { id: verificationUser.id } })).emailVerified, true);

    const resetToken = crypto.randomBytes(32).toString('base64url');
    const resetHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const resetPassword = `Reset!${crypto.randomBytes(18).toString('hex')}`;
    await prisma.passwordResetToken.create({
      data: { userId: verificationUser.id, tokenHash: resetHash, expiresAt: new Date(Date.now() + 60_000) }
    });
    const reset = await postJson('/api/auth/reset-password', { token: resetToken, password: resetPassword });
    assert.equal(reset.status, 200, 'A valid one-time password reset token should be accepted.');
    const replayedReset = await postJson('/api/auth/reset-password', { token: resetToken, password: resetPassword });
    assert.equal(replayedReset.status, 400, 'A password reset token must not be reusable.');
    await waitFor(webUrl, children, logs);
    browser = await puppeteer.launch({
      headless: true,
      executablePath: fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
        ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
        : puppeteer.executablePath(),
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(webUrl, { waitUntil: 'domcontentloaded' });
    await page.click('.hero-actions .button');
    await page.waitForSelector('.seat-selection-page');
    assert.equal(await page.$$eval('.interactive-seat-wrapper', (seats) => seats.length), 21, 'The seat page should show exactly 21 seats.');
    assert.equal(await page.$$eval('.interactive-seat-wrapper', (seats) => new Set(seats.map((seat) => seat.getAttribute('aria-label')?.match(/^Seat (\d+),/)?.[1])).size), 21, 'Each passenger seat should have a unique interaction target.');
    await page.click(`[aria-label^="Seat ${firstSeat},"]`);
    await page.waitForSelector('input[name="email"]');
    await login(page, customer.email, password);
    const customerAdminStatus = await page.evaluate(async () => (await fetch('/api/admin/dashboard', { credentials: 'include' })).status);
    assert.equal(customerAdminStatus, 403, 'An authenticated customer must be denied administrator APIs.');
    await page.waitForFunction(() => document.querySelectorAll('.interactive-seat-wrapper.seat-selected').length === 1);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('.interactive-seat-wrapper.seat-selected').length === 1, { timeout: 15000 });

    await page.waitForFunction((number) => {
      const seat = document.querySelector(`[aria-label^="Seat ${number},"]`);
      return seat?.getAttribute('aria-label').endsWith('locked');
    }, { timeout: 15000 }, lockedSeat);
    const unavailableSeat = await page.$(`[aria-label^="Seat ${lockedSeat},"]`);
    assert.equal(await unavailableSeat.evaluate((element) => element.classList.contains('seat-locked')), true, 'A seat held by another traveller must display as locked.');
    assert.equal(await unavailableSeat.evaluate((element) => element.getAttribute('aria-disabled')), 'true', 'A seat held by another traveller must not be selectable.');
    await prisma.seatLock.update({
      where: { tripId_seatId: { tripId: trip.id, seatId: lockedSeatRecord.id } },
      data: { expiresAt: new Date(Date.now() + 1000) }
    });
    await page.waitForFunction((number) => document.querySelector(`[aria-label^="Seat ${number},"]`)?.getAttribute('aria-label').endsWith('available'), { timeout: 20000 }, lockedSeat);

    await page.click(`[aria-label^="Seat ${secondSeat},"]`);
    await page.waitForFunction(() => document.querySelectorAll('.interactive-seat-wrapper.seat-selected').length === 2);
    await page.click(`[aria-label="Remove seat ${secondSeat}"]`);
    await page.waitForFunction(() => document.querySelectorAll('.interactive-seat-wrapper.seat-selected').length === 1);
    await page.click(`[aria-label^="Seat ${secondSeat},"]`);
    await page.waitForFunction(() => document.querySelectorAll('.interactive-seat-wrapper.seat-selected').length === 2);
    const firstReference = await submitRequest(page, 2, `first-${suffix}`, true, true);
    assert.ok(firstReference, 'The customer booking request should receive a reference.');
    const bookingWithPassenger = await prisma.booking.findUnique({ where: { reference: firstReference }, include: { passengers: true } });
    assert.ok(bookingWithPassenger, 'The submitted booking should persist in PostgreSQL.');
    assert.ok(bookingWithPassenger.whatsappConsentAt, 'WhatsApp consent should be stored only when explicitly selected.');
    assert.equal(await prisma.whatsAppNotification.count({ where: { bookingId: bookingWithPassenger.id } }), 0, 'Test mode must not enqueue live WhatsApp messages.');
    const storedAadhaar = bookingWithPassenger.passengers.find((passenger) => passenger.aadhaarEncrypted)?.aadhaarEncrypted;
    assert.ok(storedAadhaar && storedAadhaar.startsWith('v1:') && !storedAadhaar.includes('123456789012'), 'Optional Aadhaar must be encrypted at rest.');
    await page.goto(`${webUrl}/seats`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.seat-selection-page');
    await page.waitForFunction(() => document.querySelector('.nav-account')?.innerText.includes('My account'), { timeout: 15000 });
    const bookedSeat = await page.$(`[aria-label^="Seat ${firstSeat},"]`);
    assert.equal(await bookedSeat.evaluate((element) => element.classList.contains('seat-booked')), true, 'A seat with a submitted booking must show as unavailable.');
    assert.equal(await bookedSeat.evaluate((element) => element.getAttribute('aria-disabled')), 'true', 'A seat with a submitted booking must not be selectable.');

    await page.goto(`${webUrl}/profile`, { waitUntil: 'domcontentloaded' });
    try {
      await page.waitForFunction((reference) => document.body.innerText.includes(reference), { timeout: 15000 }, firstReference);
    } catch (reason) {
      const state = await page.evaluate(async (reference) => {
        const [authResponse, bookingsResponse] = await Promise.all([
          fetch('/api/auth/me', { credentials: 'include' }),
          fetch('/api/bookings/my-bookings', { credentials: 'include' })
        ]);
        const bookings = bookingsResponse.ok ? (await bookingsResponse.json()).bookings : [];
        return {
          profileRendered: Boolean(document.querySelector('.profile-wrap')),
          accessPromptRendered: Boolean(document.querySelector('.access-prompt')),
          bookingCards: document.querySelectorAll('.profile-booking-item').length,
          referenceReturnedByApi: bookings.some((booking) => booking.reference === reference),
          authStatus: authResponse.status,
          bookingsStatus: bookingsResponse.status
        };
      }, firstReference);
      throw new Error(`Profile booking diagnostic: ${JSON.stringify(state)}; ${reason.message}`);
    }

    const rejectedReference = await createBooking(page, [rejectedSeat], `rejected-${suffix}`);
    assert.notEqual(rejectedReference, firstReference);
    const cancellationReference = await createBooking(page, [cancellationSeat], `cancel-${suffix}`);
    await page.goto(`${webUrl}/profile`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((reference) => [...document.querySelectorAll('.profile-booking-item')].some((item) => item.innerText.includes(reference)), { timeout: 15000 }, cancellationReference);
    const cancellationItems = await page.$$('.profile-booking-item');
    let cancellationRow;
    for (const item of cancellationItems) {
      if ((await item.evaluate((element) => element.innerText)).includes(cancellationReference)) {
        cancellationRow = item;
        break;
      }
    }
    assert.ok(cancellationRow);
    await (await cancellationRow.$('.cancel-link')).click();
    await page.waitForFunction((reference) => {
      const item = [...document.querySelectorAll('.profile-booking-item')].find((entry) => entry.innerText.includes(reference));
      return item?.innerText.includes('CANCELLATION REQUESTED');
    }, { timeout: 15000 }, cancellationReference);

    const deniedContext = await browser.createBrowserContext();
    const deniedPage = await deniedContext.newPage();
    await deniedPage.goto(`${webUrl}/admin/bookings`, { waitUntil: 'domcontentloaded' });
    await deniedPage.waitForSelector('input[name="email"]', { timeout: 15000 });
    assert.ok(deniedPage.url().includes('/admin/login'), 'Unauthenticated administrators should be redirected to sign in.');

    const adminContext = await browser.createBrowserContext();
    const adminPage = await adminContext.newPage();
    await adminPage.goto(`${webUrl}/admin/login`, { waitUntil: 'domcontentloaded' });
    await login(adminPage, administrator.email, password, true);
    for (const label of ['Available seats', 'Seats booked', 'Temporarily locked', 'Cancelled', 'Disabled seats']) {
      assert.ok(await adminPage.$(`.admin-stat span`), `The dashboard should show ${label}.`);
      assert.ok(await adminPage.$$eval('.admin-stat span', (labels, expected) => labels.some((item) => item.textContent.trim() === expected), label));
    }
    const passengerResponse = await adminPage.evaluate(async () => (await fetch('/api/admin/passengers', { credentials: 'include' })).json());
    assert.equal(JSON.stringify(passengerResponse).includes('123456789012'), false, 'Administrator passenger APIs must not expose Aadhaar values.');

    await adminPage.goto(`${webUrl}/admin/seats`, { waitUntil: 'domcontentloaded' });
    const disabledSeatRow = await findSeatRow(adminPage, adminDisabledSeat);
    await (await disabledSeatRow.$('button')).click();
    await adminPage.waitForFunction((number) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.querySelector('td')?.textContent.trim() === String(number));
      return row?.innerText.includes('UNAVAILABLE');
    }, {}, adminDisabledSeat);
    await page.goto(`${webUrl}/seats`, { waitUntil: 'domcontentloaded' });
    const disabledSeatButton = await page.waitForSelector(`[aria-label^="Seat ${adminDisabledSeat},"][aria-disabled="true"]`, { timeout: 15000 });
    assert.equal(await disabledSeatButton.evaluate((element) => element.classList.contains('seat-unavailable')), true, 'An administratively disabled seat should be visibly unavailable.');
    const disabledLockStatus = await page.evaluate(async (seatNumber) => {
      const response = await fetch('/api/seats/lock', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seatNumber })
      });
      return response.status;
    }, adminDisabledSeat);
    assert.equal(disabledLockStatus, 409, 'The API must reject holds for administratively disabled seats.');
    const unavailableSeatRow = await findSeatRow(adminPage, adminDisabledSeat).catch(async () => {
      await adminPage.goto(`${webUrl}/admin/seats`, { waitUntil: 'domcontentloaded' });
      return findSeatRow(adminPage, adminDisabledSeat);
    });
    await (await unavailableSeatRow.$('button')).click();
    await adminPage.waitForFunction((number) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.querySelector('td')?.textContent.trim() === String(number));
      return row?.innerText.includes('AVAILABLE');
    }, {}, adminDisabledSeat);
    const blockedAssignedSeat = await adminPage.evaluate(async (seatNumber) => {
      const response = await fetch(`/api/admin/seats/${seatNumber}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false })
      });
      return response.status;
    }, firstSeat);
    assert.equal(blockedAssignedSeat, 409, 'An administrator must not disable a seat with an active booking request.');

    await adminPage.goto(`${webUrl}/admin/bookings`, { waitUntil: 'domcontentloaded' });
    const approvedRow = await findBookingRow(adminPage, firstReference);
    await (await approvedRow.$('button')).click();
    await adminPage.waitForFunction((reference) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.innerText.includes(reference));
      return row?.innerText.includes('CONFIRMED');
    }, {}, firstReference);
    const rejectedRow = await findBookingRow(adminPage, rejectedReference);
    await (await rejectedRow.$('button:nth-of-type(2)')).click();
    await adminPage.waitForFunction((reference) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.innerText.includes(reference));
      return row?.innerText.includes('REJECTED');
    }, {}, rejectedReference);

    await adminPage.goto(`${webUrl}/admin/bookings`, { waitUntil: 'domcontentloaded' });
    const cancellationAdminRow = await findBookingRow(adminPage, cancellationReference);
    const cancellationButtons = await cancellationAdminRow.$$('button');
    let cancelButton;
    for (const button of cancellationButtons) {
      if ((await button.evaluate((element) => element.textContent)).includes('Cancel booking')) {
        cancelButton = button;
        break;
      }
    }
    assert.ok(cancelButton);
    await cancelButton.click();
    await adminPage.waitForFunction((reference) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.innerText.includes(reference));
      return row?.innerText.includes('CANCELLED');
    }, {}, cancellationReference);
    const cancelledAdminRow = await findBookingRow(adminPage, cancellationReference);
    const cancelledButtons = await cancelledAdminRow.$$('button');
    let startRefundButton;
    for (const button of cancelledButtons) {
      if ((await button.evaluate((element) => element.textContent)).includes('Start refund')) {
        startRefundButton = button;
        break;
      }
    }
    assert.ok(startRefundButton);
    await startRefundButton.click();
    await adminPage.waitForFunction((reference) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.innerText.includes(reference));
      return row?.innerText.includes('REFUND_PENDING');
    }, {}, cancellationReference);

    await adminPage.goto(`${webUrl}/admin/payments`, { waitUntil: 'domcontentloaded' });
    const paymentRow = await findBookingRow(adminPage, firstReference);
    await (await paymentRow.$('button')).click();
    await adminPage.waitForFunction((reference) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.innerText.includes(reference));
      return row?.innerText.includes('INSTRUCTIONS_SENT');
    }, {}, firstReference);
    const approvedBookingRecord = await prisma.booking.findUnique({ where: { reference: firstReference }, select: { id: true } });
    assert.ok(approvedBookingRecord);
    assert.equal(await prisma.ticket.count({ where: { bookingId: approvedBookingRecord.id } }), 0, 'Approval alone must not issue a ticket before payment verification.');
    const instructionsRow = await findBookingRow(adminPage, firstReference);
    let verifyPaymentButton;
    for (const button of await instructionsRow.$$('button')) {
      if ((await button.evaluate((element) => element.textContent)).includes('Verify payment')) {
        verifyPaymentButton = button;
        break;
      }
    }
    assert.ok(verifyPaymentButton);
    await verifyPaymentButton.click();
    await adminPage.waitForFunction((reference) => {
      const row = [...document.querySelectorAll('.admin-table tbody tr')].find((item) => item.innerText.includes(reference));
      return row?.innerText.includes('VERIFIED');
    }, {}, firstReference);
    assert.equal(await prisma.ticket.count({ where: { bookingId: approvedBookingRecord.id } }), 1, 'Verifying offline payment after approval must issue the ticket.');

    await adminPage.goto(`${webUrl}/admin/reports`, { waitUntil: 'domcontentloaded' });
    const csvResponse = adminPage.waitForResponse((response) => response.url().includes('/api/admin/reports/export'));
    await adminPage.click('.admin-data-heading .outline-button');
    const csv = await csvResponse;
    assert.equal(csv.status(), 200, 'The admin passenger CSV export should succeed.');
    assert.match(csv.headers()['content-type'] || '', /text\/csv/, 'The export should be served as CSV.');
    const csvDownload = await adminPage.evaluate(async () => {
      const response = await fetch('/api/admin/reports/export?format=csv', { credentials: 'include' });
      return { status: response.status, contents: await response.text() };
    });
    assert.equal(csvDownload.status, 200);
    assert.ok(csvDownload.contents.startsWith('"Booking reference","Booking status"'), 'The exported CSV should have the expected header.');

    const approvedStatus = await prisma.booking.findUnique({ where: { reference: firstReference }, select: { status: true } });
    assert.equal(approvedStatus?.status, 'CONFIRMED', 'Admin approval should persist the confirmed status in PostgreSQL.');
    await page.goto(`${webUrl}/booking/${encodeURIComponent(firstReference)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.status-info', { timeout: 15000 });
    const bookingStatus = await page.waitForFunction(() => {
      const status = document.querySelector('.status-info')?.textContent?.toLowerCase() || '';
      return status.includes('current status: confirmed') ? status : false;
    }, { timeout: 15000 }).catch(() => null);
    assert.ok(bookingStatus, `The customer booking page should show the approved status; API says ${approvedStatus.status}.`);
    assert.ok(await page.$('.ticket-download'), 'An approved booking should expose its digital ticket.');
    const ticket = await page.evaluate(async (reference) => {
      const response = await fetch(`/api/tickets/${encodeURIComponent(reference)}/download`, { credentials: 'include' });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        disposition: response.headers.get('content-disposition'),
        signature: String.fromCharCode(...bytes.slice(0, 4)),
        size: bytes.length
      };
    }, firstReference);
    assert.equal(ticket.status, 200, 'The customer should be able to download the issued ticket.');
    assert.match(ticket.contentType || '', /application\/pdf/, 'The ticket endpoint should return a PDF.');
    assert.ok((ticket.disposition || '').includes(`mk-ticket-${firstReference.replace(/[^A-Z0-9-]/gi, '')}.pdf`));
    assert.equal(ticket.signature, '%PDF', 'The existing ticket endpoint should return a valid PDF document.');
    assert.ok(ticket.size > 1000, 'The PDF should include the digital ticket content.');

    await page.goto(`${webUrl}/profile`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((reference) => [...document.querySelectorAll('.profile-booking-item')].some((item) => item.innerText.includes(reference)), { timeout: 15000 }, firstReference);
    const historyItems = await page.$$('.profile-booking-item');
    let confirmedItem;
    let cancelledItem;
    let rejectedItem;
    for (const item of historyItems) {
      const text = await item.evaluate((element) => element.innerText);
      if (text.includes(firstReference)) confirmedItem = item;
      if (text.includes(cancellationReference)) cancelledItem = item;
      if (text.includes(rejectedReference)) rejectedItem = item;
    }
    assert.ok(confirmedItem && cancelledItem && rejectedItem, 'Booking history should keep multiple confirmed, cancelled, and rejected requests.');
    const containsGetTicket = async (item) => (await item.$$eval('.booking-action-button', (buttons) => buttons.some((button) => button.textContent.includes('Get Ticket'))));
    assert.equal(await containsGetTicket(cancelledItem), false, 'A cancelled booking must not expose Get Ticket.');
    assert.equal(await containsGetTicket(rejectedItem), false, 'A rejected booking must not expose Get Ticket.');
    let getTicketButton;
    for (const button of await confirmedItem.$$('.booking-action-button')) {
      if ((await button.evaluate((element) => element.textContent)).includes('Get Ticket')) getTicketButton = button;
    }
    assert.ok(getTicketButton, 'Only the issued ticket should expose Get Ticket.');
    await page._client().send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDirectory });

    const openTicketPreview = async () => {
      const previewResponsePromise = page.waitForResponse((response) => response.url().includes(`/api/tickets/${encodeURIComponent(firstReference)}/preview`), { timeout: 15000 });
      await getTicketButton.click();
      const previewResponse = await previewResponsePromise;
      assert.equal(previewResponse.status(), 200, 'Get Ticket should load the selected booking preview from the secure endpoint.');
      await page.waitForFunction(() => document.querySelector('.ticket-preview-stage')?.classList.contains('is-revealed'), { timeout: 15000 });
      return previewResponse;
    };
    const previewResponse = await openTicketPreview();
    assert.match(previewResponse.headers()['content-type'] || '', /text\/html/);
    const previewDocument = await page.$eval('.ticket-preview-document iframe', (frame) => frame.srcdoc);
    assert.ok(previewDocument.includes(firstReference), 'The preview must display the selected booking reference.');
    assert.ok(previewDocument.includes(`E2E Passenger first-${suffix} 1`), 'The preview must display passenger details from the selected booking.');
    assert.ok(previewDocument.includes('data:image/png;base64,') && previewDocument.includes('Secure ticket verification QR code'), 'The original verification QR image must remain in the ticket preview.');
    assert.equal(await page.$eval('.ticket-download-button', (button) => button.textContent.includes('Download your ticket')), true, 'The modal should expose only the requested ticket download action.');
    const previewFrame = await (await page.$('.ticket-preview-document iframe')).contentFrame();
    const ticketBounds = await previewFrame.evaluate(() => {
      const ticket = document.querySelector('.ticket').getBoundingClientRect();
      const qr = document.querySelector('.qr-frame').getBoundingClientRect();
      const qrImage = document.querySelector('.qr-frame img');
      return {
        ticket: { left: ticket.left, top: ticket.top, right: ticket.right, bottom: ticket.bottom },
        qr: { width: qr.width, height: qr.height, bottom: qr.bottom },
        viewport: { width: innerWidth, height: innerHeight },
        qrImageLoaded: qrImage.complete && qrImage.naturalWidth > 0
      };
    });
    assert.ok(ticketBounds.ticket.left >= -1 && ticketBounds.ticket.top >= -1, 'The ticket should not be cropped at its top or left edges.');
    assert.ok(ticketBounds.ticket.right <= ticketBounds.viewport.width + 1 && ticketBounds.ticket.bottom <= ticketBounds.viewport.height + 1, 'The full ticket should fit within the preview viewport.');
    assert.ok(Math.abs(ticketBounds.qr.width - ticketBounds.qr.height) < 1 && ticketBounds.qr.bottom <= ticketBounds.ticket.bottom, 'The square QR code should remain undistorted and fully visible.');
    assert.equal(ticketBounds.qrImageLoaded, true, 'The original verification QR code should load in the preview.');
    assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden', 'Opening the ticket should prevent background scrolling.');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.ticket-preview-modal'));
    assert.notEqual(await page.evaluate(() => document.body.style.overflow), 'hidden', 'Closing the ticket should restore background scrolling.');

    await openTicketPreview();
    await page.click('.ticket-preview-close');
    await page.waitForFunction(() => !document.querySelector('.ticket-preview-modal'));

    await openTicketPreview();
    await page.mouse.click(4, 4);
    await page.waitForFunction(() => !document.querySelector('.ticket-preview-modal'));
    await openTicketPreview();
    const pdfResponsePromise = page.waitForResponse((response) => response.url().includes(`/api/tickets/${encodeURIComponent(firstReference)}/download`), { timeout: 15000 });
    await page.click('.ticket-download-button');
    const pdfResponse = await pdfResponsePromise;
    assert.equal(pdfResponse.status(), 200, 'Download Ticket should use the existing secure PDF endpoint.');
    const expectedPdfName = `mk-ticket-${firstReference.replace(/[^A-Z0-9-]/gi, '')}.pdf`;
    assert.ok((pdfResponse.headers()['content-disposition'] || '').includes(expectedPdfName), 'The downloaded PDF must belong to the displayed booking.');
    const downloadDeadline = Date.now() + 10000;
    const downloadedFile = path.join(downloadDirectory, expectedPdfName);
    while (!fs.existsSync(downloadedFile) && Date.now() < downloadDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(fs.existsSync(downloadedFile), 'Clicking Download Ticket should save the generated PDF.');
    const downloadedPdf = fs.readFileSync(downloadedFile);
    assert.equal(downloadedPdf.subarray(0, 4).toString(), '%PDF', 'The downloaded file should be a valid PDF.');
    assert.ok(downloadedPdf.length > 1000, 'The generated booking ticket PDF should contain ticket content.');
    assert.equal(await page.$('.ticket-download-error'), null, 'A successful PDF download should not show an error.');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.ticket-preview-modal'));

    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    for (const width of [375, 410]) {
      await page.setViewport({ width, height: 844 });
      await page.goto(`${webUrl}/profile`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction((reference) => [...document.querySelectorAll('.profile-booking-item')].some((item) => item.innerText.includes(reference)), { timeout: 15000 }, firstReference);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `Booking history should fit at ${width}px.`);
      let mobileTicketButton;
      for (const item of await page.$$('.profile-booking-item')) {
        if ((await item.evaluate((element) => element.innerText)).includes(firstReference)) {
          for (const button of await item.$$('.booking-action-button')) {
            if ((await button.evaluate((element) => element.textContent)).includes('Get Ticket')) mobileTicketButton = button;
          }
        }
      }
      assert.ok(mobileTicketButton, `The confirmed booking should remain actionable at ${width}px.`);
      const mobilePreviewResponsePromise = page.waitForResponse((response) => response.url().includes(`/api/tickets/${encodeURIComponent(firstReference)}/preview`), { timeout: 15000 });
      await mobileTicketButton.click();
      await mobilePreviewResponsePromise;
      await page.waitForFunction(() => document.querySelector('.ticket-preview-stage')?.classList.contains('is-revealed'), { timeout: 15000 });
      const mobileLayout = await page.evaluate(() => {
        const modal = document.querySelector('.ticket-preview-modal').getBoundingClientRect();
        const button = document.querySelector('.ticket-download-button').getBoundingClientRect();
        return {
          viewportWidth: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          modalLeft: modal.left,
          modalRight: modal.right,
          buttonLeft: button.left,
          buttonRight: button.right,
          transitionDuration: getComputedStyle(document.querySelector('.ticket-preview-flipper')).transitionDuration,
          reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches
        };
      });
      assert.equal(mobileLayout.documentWidth <= width, true, `The preview should not overflow horizontally at ${width}px.`);
      assert.ok(mobileLayout.modalLeft >= 0 && mobileLayout.modalRight <= width, `The folder should remain centered within ${width}px.`);
      assert.ok(mobileLayout.buttonLeft >= mobileLayout.modalLeft && mobileLayout.buttonRight <= mobileLayout.modalRight, `The download action should fit inside the folder at ${width}px.`);
      assert.equal(mobileLayout.reducedMotion, true, 'The reduced-motion preference should be respected.');
      assert.ok(Number.parseFloat(mobileLayout.transitionDuration) <= 0.00001, 'The flip transition should be disabled for reduced motion.');
      if (width === 375) await page.click('.ticket-preview-close');
      else await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.ticket-preview-modal'));
    }
    await page.emulateMediaFeatures([]);

    const approvedBooking = await prisma.booking.findUnique({ where: { reference: firstReference }, include: { ticket: true } });
    assert.ok(approvedBooking?.ticket, 'Admin approval should persist a digital ticket in PostgreSQL.');
    assert.ok(await prisma.ticketVerificationToken.count({ where: { ticketId: approvedBooking.ticket.id } }) > 0, 'Ticket download should issue a QR verification token.');

    await page.goto(`${webUrl}/booking/${encodeURIComponent(rejectedReference)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.innerText.includes('Current status: rejected'), { timeout: 15000 });
    const rejectedBooking = await prisma.booking.findUnique({ where: { reference: rejectedReference }, select: { id: true } });
    assert.ok(rejectedBooking);
    assert.equal(await prisma.ticket.count({ where: { bookingId: rejectedBooking.id } }), 0, 'Rejected bookings must not receive tickets.');

    await page.goto(`${webUrl}/register`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.auth-form-wrap');
    await setValue(page, '[name="name"]', 'E2E Registration');
    await setValue(page, '[name="email"]', `register-${suffix}@example.test`);
    await setValue(page, '[name="phone"]', '+15550000004');
    await setValue(page, '[name="password"]', password);
    await page.click('.password-visibility-toggle');
    assert.equal(await page.$eval('[name="password"]', (input) => input.type), 'text', 'Password visibility should be toggleable.');
    await page.click('.password-visibility-toggle');
    await setValue(page, '[name="confirmPassword"]', password);
    await page.click('.form-submit');
    await page.waitForFunction(() => document.querySelector('.form-error')?.innerText.includes('email delivery is configured'));

    const logoutContext = await browser.createBrowserContext();
    const logoutPage = await logoutContext.newPage();
    await logoutPage.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded' });
    await logoutPage.type('input[name="email"]', customer.email);
    await logoutPage.type('input[name="password"]', password);
    await logoutPage.click('.form-submit');
    await logoutPage.waitForSelector('.profile-wrap', { timeout: 15000 });
    await logoutPage.click('.profile-card button:last-of-type');
    await logoutPage.waitForFunction(() => document.querySelector('.nav-account')?.innerText.includes('Sign in'));
    const loggedOutStatus = await logoutPage.evaluate(async () => (await fetch('/api/auth/me', { credentials: 'include' })).status);
    assert.equal(loggedOutStatus, 401, 'Logout should revoke the customer session.');
    await logoutContext.close();

    await page.setViewport({ width: 390, height: 844 });
    await page.goto(webUrl, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'The home page should not overflow a mobile viewport.');
    console.log(JSON.stringify({
      result: 'passed',
      checks: ['health and database connectivity', 'one-time email verification and password reset', 'generic password recovery and SMTP failure handling', 'home navigation', 'seat authentication and restoration', 'seat availability and expiry', 'multi-seat selection and removal', 'passenger validation and submission', 'WhatsApp consent persistence without test notifications', 'multiple-booking history and cancellation states', 'admin authorization', 'admin approval and rejection', 'manual payment status', 'CSV export', 'selected ticket preview, QR preservation, modal closing, PDF download and mobile layout']
    }, null, 2));
  } finally {
    if (browser) await browser.close();
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
    if (userIds.length) {
      await prisma.booking.deleteMany({ where: { userId: { in: userIds } } }).catch(() => undefined);
      await prisma.adminActivityLog.deleteMany({ where: { actorId: { in: userIds } } }).catch(() => undefined);
      await prisma.seatLock.deleteMany({ where: { userId: { in: userIds } } }).catch(() => undefined);
      if (verificationEmails.length) {
        await prisma.emailVerificationToken.deleteMany({ where: { email: { in: verificationEmails } } }).catch(() => undefined);
      }
      await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
    }
    fs.rmSync(downloadDirectory, { recursive: true, force: true });
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('Browser booking workflow failed:', error);
  process.exitCode = 1;
});

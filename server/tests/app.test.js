import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app.js';

describe('API security boundaries', () => {
  it('returns 410 Gone for decommissioned legacy authentication endpoints', async () => {
    const response = await request(app).get('/api/auth/me');
    expect(response.status).toBe(410);
    expect(response.body).toMatchObject({ message: expect.stringContaining('decommissioned') });
  });

  it('requires an authenticated customer before creating a seat lock', async () => {
    const response = await request(app)
      .post('/api/seats/lock')
      .set('Origin', 'http://localhost:5173')
      .send({ seatNumber: 1 });
    expect(response.status).toBe(401);
  });

  it('requires an authenticated customer before creating bookings or releasing seat locks', async () => {
    const [booking, unlock] = await Promise.all([
      request(app).post('/api/bookings').set('Origin', 'http://localhost:5173').send({}),
      request(app).delete('/api/seats/lock').set('Origin', 'http://localhost:5173').send({ seatNumber: 1 })
    ]);
    expect(booking.status).toBe(401);
    expect(unlock.status).toBe(401);
  });

  it('requires an authenticated customer for profile and booking-history endpoints', async () => {
    const [profile, profileUpdate, history, booking] = await Promise.all([
      request(app).get('/api/profile'),
      request(app).put('/api/profile').set('Origin', 'http://localhost:5173').send({ name: 'Profile User', phone: '+919876543210' }),
      request(app).get('/api/bookings/my-bookings'),
      request(app).get('/api/bookings/MK-TEST000000')
    ]);
    expect([profile.status, profileUpdate.status, history.status, booking.status]).toEqual([401, 401, 401, 401]);
  });

  it('does not expose the removed reusable passenger-profile API', async () => {
    const [list, create, update, remove] = await Promise.all([
      request(app).get('/api/passengers'),
      request(app).post('/api/passengers').set('Origin', 'http://localhost:5173').send({}),
      request(app).put('/api/passengers/00000000-0000-4000-8000-000000000000')
        .set('Origin', 'http://localhost:5173')
        .send({}),
      request(app).delete('/api/passengers/00000000-0000-4000-8000-000000000000')
        .set('Origin', 'http://localhost:5173')
        .send({})
    ]);
    expect([list.status, create.status, update.status, remove.status]).toEqual([404, 404, 404, 404]);
  });

  it('requires administrator authorization for dashboard data', async () => {
    const response = await request(app).get('/api/admin/dashboard');
    expect(response.status).toBe(401);
  });

  it('requires administrator authorization for settings and security management', async () => {
    const responses = await Promise.all([
      request(app).get('/api/admin/settings'),
      request(app).put('/api/admin/settings').set('Origin', 'http://localhost:5173').send({}),
      request(app).get('/api/admin/security'),
      request(app).post('/api/admin/security/password').set('Origin', 'http://localhost:5173').send({}),
      request(app).delete('/api/admin/security/sessions/00000000-0000-4000-8000-000000000000')
        .set('Origin', 'http://localhost:5173')
        .send({})
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
  });

  it('requires administrator authorization for passenger ticket verification', async () => {
    const response = await request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', 'http://localhost:5173')
      .send({ reference: 'MK-TEST000000' });
    expect(response.status).toBe(401);
  });

  it('requires an authenticated ticket owner or administrator for ticket previews and PDFs', async () => {
    const preview = await request(app).get('/api/tickets/MK-TEST000000/preview');
    const download = await request(app).get('/api/tickets/MK-TEST000000/download');
    expect(preview.status).toBe(401);
    expect(download.status).toBe(401);
  });

  it('rejects state-changing requests without an allowed origin', async () => {
    const response = await request(app)
      .post('/api/seats/lock')
      .set('Origin', 'https://untrusted.example')
      .send({});
    expect(response.status).toBe(403);
  });
});

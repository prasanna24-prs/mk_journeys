import { apiUrl, getCustomerAuthHeaders } from './api';

const seatCoordinates = [
  [24.6, 33.9], [37.1, 33.9], [63.4, 33.9], [76, 33.9],
  [23.8, 43.2], [37.2, 43.2], [63.5, 43.2], [76.2, 43.2],
  [23.7, 52.5], [37.2, 52.5], [63.5, 52.5], [76.5, 52.5],
  [23.5, 61.8], [37, 61.8], [63.7, 61.8], [77, 61.8],
  [19.7, 77.1], [34.8, 77.1], [50, 77.1], [65.2, 77.1], [80.3, 77.1]
];

export const SEAT_LAYOUT = seatCoordinates.map(([x, y], index) => {
  const number = index + 1;
  const rear = number >= 17;
  const positionInRow = (number - 1) % 4;
  const side = rear
    ? number < 19 ? 'left' : number === 19 ? 'center' : 'right'
    : positionInRow < 2 ? 'left' : 'right';
  const type = rear
    ? number === 19 ? 'center' : 'rear'
    : positionInRow === 0 || positionInRow === 3 ? 'window' : 'aisle';
  return {
    id: number,
    number,
    row: rear ? 5 : Math.ceil(number / 4),
    side,
    type,
    status: 'unknown',
    x,
    y,
    width: 12.2,
    height: 9.2
  };
});

async function request(path, init) {
  const authHeaders = await getCustomerAuthHeaders();
  const response = await fetch(apiUrl(path), {
    ...init,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...authHeaders, ...init?.headers }
  });
  if (response.status === 204) return undefined;
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('json')) {
    throw new Error(`The booking API returned a non-JSON response (HTTP ${response.status}). Verify that the API service is running and configured.`);
  }
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(typeof payload.message === 'string' ? payload.message : 'Seat service is unavailable.');
  }
  return payload;
}

class SeatService {
  async fetchTripSeats() {
    const result = await request('/api/seats');
    if (!Array.isArray(result.seats)) throw new Error('The seat availability service returned an invalid response.');
    return result;
  }

  async lockSeat(seatNumber) {
    return await request('/api/seats/lock', {
      method: 'POST',
      body: JSON.stringify({ seatNumber })
    });
  }

  async releaseSeatLock(seatNumber) {
    await request('/api/seats/lock', {
      method: 'DELETE',
      body: JSON.stringify({ seatNumber })
    });
  }
}

export const seatService = new SeatService();

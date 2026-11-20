export type SeatStatus = 'available' | 'selected' | 'booked' | 'locked' | 'unavailable' | 'unknown';

export type SeatSide = 'left' | 'center' | 'right';

export type SeatType = 'window' | 'aisle' | 'center' | 'rear';

export interface Seat {
  id: number;
  number: number;
  row: number;
  side: SeatSide;
  type: SeatType;
  status: SeatStatus;
  x: number; // percentage (0 - 100)
  y: number; // percentage (0 - 100)
  width?: number; // percentage width
  height?: number; // percentage height
  lockedUntil?: number; // timestamp ms
}


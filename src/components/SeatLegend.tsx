import React from 'react';
import { Seat } from '../types/seat';
import { Lock, Check, X, Sparkles, Ban } from 'lucide-react';

interface SeatLegendProps {
  seats: Seat[];
  selectedCount: number;
}

export const SeatLegend: React.FC<SeatLegendProps> = ({ seats, selectedCount }) => {
  const bookedCount = seats.filter((s) => s.status === 'booked').length;
  const lockedCount = seats.filter((s) => s.status === 'locked').length;
  const unavailableCount = seats.filter((s) => s.status === 'unavailable').length;
  const availableCount = seats.filter((s) => s.status === 'available').length;
  const availabilityKnown = seats.some((seat) => seat.status !== 'unknown');

  return (
    <div className="seat-legend-card">
      <div className="legend-title-row">
        <Sparkles className="legend-sparkle" />
        <span className="legend-title">SEAT STATUS & AVAILABILITY</span>
      </div>

      <div className="legend-items-grid">
        {/* Available */}
        <div className="legend-item">
          <div className="legend-swatch available-swatch">
            <span className="swatch-number">01</span>
          </div>
          <div className="legend-text-col">
            <span className="legend-label">Available</span>
            <span className="legend-count">{availabilityKnown ? `${availableCount} seats` : 'Not loaded'}</span>
          </div>
        </div>

        {/* Selected */}
        <div className="legend-item">
          <div className="legend-swatch selected-swatch">
            <Check className="swatch-icon check" />
          </div>
          <div className="legend-text-col">
            <span className="legend-label selected-text">Selected</span>
            <span className="legend-count">{selectedCount} seats</span>
          </div>
        </div>

        {/* Booked */}
        <div className="legend-item">
          <div className="legend-swatch booked-swatch">
            <X className="swatch-icon booked" />
          </div>
          <div className="legend-text-col">
            <span className="legend-label booked-text">Booked</span>
            <span className="legend-count">{bookedCount} seats</span>
          </div>
        </div>

        {/* Temporarily Locked */}
        <div className="legend-item">
          <div className="legend-swatch locked-swatch">
            <Lock className="swatch-icon locked" />
          </div>
          <div className="legend-text-col">
            <span className="legend-label locked-text">Locked</span>
            <span className="legend-count">{lockedCount} seats</span>
          </div>
        </div>

        <div className="legend-item">
          <div className="legend-swatch unavailable-swatch">
            <Ban className="swatch-icon unavailable" />
          </div>
          <div className="legend-text-col">
            <span className="legend-label unavailable-text">Unavailable</span>
            <span className="legend-count">{unavailableCount} seats</span>
          </div>
        </div>
      </div>
    </div>
  );
};


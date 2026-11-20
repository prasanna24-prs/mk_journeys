import React from 'react';
import { Seat } from '../types/seat';
import { InteractiveSeat } from './InteractiveSeat';
import { Compass, ShieldAlert } from 'lucide-react';

interface VehicleLayoutProps {
  seats: Seat[];
  selectedSeatNumbers: number[];
  onSeatSelect: (seat: Seat) => void;
  onDisabledClick: (seat: Seat, reason: 'booked' | 'locked' | 'unavailable' | 'unknown') => void;
}

export const VehicleLayout: React.FC<VehicleLayoutProps> = ({
  seats,
  selectedSeatNumbers,
  onSeatSelect,
  onDisabledClick
}) => {
  return (
    <div className="vehicle-layout-wrapper">
      {/* Visual orientation indicator bar */}
      <div className="vehicle-direction-bar">
        <span className="direction-badge front">
          <Compass className="direction-icon" />
          <span>FRONT (DRIVER CABIN)</span>
        </span>
      </div>

      {/* The correctly proportioned Vehicle Container */}
      <div
        className="vehicle-container"
        role="group"
        aria-label="Top-down 21-seat vehicle layout. Front is at the top; seats 19, 20, and 21 are in the rear row."
        style={{
          backgroundImage: `url('/reference/21-seat-layout-neon.png')`
        }}
      >
        {/* Subtle grid ambience overlay that matches futuristic dark navy */}
        <div className="vehicle-ambient-mesh" />

        {/* Central Aisle Guide (pure visual guidance, zero click blocking) */}
        <div className="central-aisle-guide" aria-hidden="true" />

        {/* 21 Interactive Passenger Seat Overlays */}
        {seats.map((seat) => (
          <InteractiveSeat
            key={seat.id}
            seat={seat}
            isSelected={selectedSeatNumbers.includes(seat.number)}
            onSelect={onSeatSelect}
            onDisabledClick={onDisabledClick}
          />
        ))}

      </div>

      {/* Rear Orientation indicator */}
      <div className="vehicle-direction-bar rear-bar">
        <span className="direction-badge rear">
          <span>BACK ROW (EMERGENCY EXIT)</span>
          <ShieldAlert className="direction-icon" />
        </span>
      </div>
    </div>
  );
};


import React from 'react';
import { ArrowRight, Clock, Trash2 } from 'lucide-react';

interface BookingSummaryProps {
  selectedSeats: number[];
  onRemoveSeat: (seatNumber: number) => void;
  onContinue: () => void;
  lockTimerRemaining?: string;
  isSubmitting?: boolean;
}

export const BookingSummary: React.FC<BookingSummaryProps> = ({
  selectedSeats, onRemoveSeat, onContinue, lockTimerRemaining, isSubmitting = false
}) => {
  const sortedSeats = [...selectedSeats].sort((a, b) => a - b);
  return (
    <aside className="booking-summary-panel">
      <div className="summary-card-content">
        <div className="summary-header">
          <div className="trip-badge-chip">MK JOURNEYS · STRANGERS TRIP</div>
          <h2 className="trip-title-heading">Your seat request</h2>
          <p className="summary-description">Select seats to request. Our team will review availability and follow up with trip information.</p>
        </div>
        <div className="summary-divider" />
        <div className="selected-seats-section">
          <div className="section-label-row"><span className="section-label">SELECTED SEATS</span><span className="section-badge">{sortedSeats.length} / 21</span></div>
          {sortedSeats.length ? <div className="selected-seat-chips-grid">{sortedSeats.map((seat) => (
            <div key={seat} className="selected-seat-chip"><span className="chip-label">Seat {seat}</span><button type="button" className="chip-remove-btn" onClick={() => onRemoveSeat(seat)} aria-label={`Remove seat ${seat}`}><Trash2 size={13} /></button></div>
          ))}</div> : <div className="empty-seat-state"><p className="empty-text">No seats selected</p><span className="empty-subtext">Choose an available seat from the layout.</span></div>}
        </div>
        {sortedSeats.length > 0 && lockTimerRemaining && <div className="lock-expiration-banner"><Clock size={16} /><div className="banner-text"><strong>Temporary seat hold</strong><span>Time remaining: <strong>{lockTimerRemaining}</strong></span></div></div>}
        <div className="summary-divider" />
        <div className="request-policy"><strong>No payment on this website</strong><span>Booking and payment arrangements are confirmed by the MK JOURNEYS team.</span></div>
        <button type="button" className="btn-continue desktop-continue-btn" disabled={!sortedSeats.length || isSubmitting} onClick={onContinue}>
          <span>{isSubmitting ? 'Please wait…' : 'Continue to passenger details'}</span><ArrowRight size={18} />
        </button>
        {!sortedSeats.length && <span className="cta-disabled-helper">Select at least one available seat to continue.</span>}
      </div>
    </aside>
  );
};

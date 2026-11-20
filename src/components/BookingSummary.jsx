import React, { useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Clock, Trash2 } from 'lucide-react';

export const BookingSummary = ({
  selectedSeats,
  onRemoveSeat,
  onContinue,
  lockTimerRemaining,
  isSubmitting = false
}) => {
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const sortedSeats = [...selectedSeats].sort((a, b) => a - b);
  const hasSeats = sortedSeats.length > 0;

  const toggleMobileExpanded = () => {
    setMobileExpanded((prev) => !prev);
  };

  return (
    <aside className={`booking-summary-panel${mobileExpanded ? ' mobile-expanded' : ''}`}>
      {/* Dedicated Mobile Action Area - Sticky at bottom on viewports < 1024px */}
      <div className="mobile-summary-bar">
        <div
          className="mobile-bar-info"
          onClick={toggleMobileExpanded}
          role="button"
          tabIndex={0}
          aria-expanded={mobileExpanded}
          aria-label={mobileExpanded ? 'Collapse seat selection details' : 'Expand seat selection details'}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleMobileExpanded();
            }
          }}
        >
          <div className="mobile-bar-seats">
            {hasSeats ? (
              <>
                <span className="seats-count-badge">
                  {sortedSeats.length} {sortedSeats.length === 1 ? 'SEAT' : 'SEATS'} SELECTED
                </span>
                <span className="mobile-seat-tags" title={sortedSeats.map((s) => `Seat ${s}`).join(', ')}>
                  Seat {sortedSeats.join(', ')}
                </span>
              </>
            ) : (
              <>
                <span className="seats-count-badge">SEAT SELECTION</span>
                <span className="mobile-no-seats">No seats selected</span>
              </>
            )}
          </div>
          {hasSeats && lockTimerRemaining && (
            <div className="mobile-bar-timer" title="Temporary seat hold remaining">
              <Clock size={13} />
              <span>{lockTimerRemaining}</span>
            </div>
          )}
          <button
            type="button"
            className="mobile-toggle-btn"
            aria-label={mobileExpanded ? 'Collapse details' : 'Expand details'}
            tabIndex={-1}
          >
            {mobileExpanded ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
          </button>
        </div>

        <button
          type="button"
          className="btn-continue mobile-continue-cta"
          disabled={!hasSeats || isSubmitting}
          onClick={onContinue}
          aria-label="Continue to passenger details"
        >
          <span>{isSubmitting ? 'Please wait…' : 'Continue'}</span>
          <ArrowRight size={16} />
        </button>
      </div>

      {/* Main Summary Content (Desktop sidebar & Mobile expandable drawer) */}
      <div className="summary-card-content">
        <div className="summary-header">
          <div className="trip-badge-chip">MK JOURNEYS · STRANGERS TRIP</div>
          <h2 className="trip-title-heading">Your seat request</h2>
          <p className="summary-description">
            Select seats to request. Our team will review availability and follow up with trip information.
          </p>
        </div>
        <div className="summary-divider" />
        <div className="selected-seats-section">
          <div className="section-label-row">
            <span className="section-label">SELECTED SEATS</span>
            <span className="section-badge">{sortedSeats.length} / 21</span>
          </div>
          {hasSeats ? (
            <div className="selected-seat-chips-grid">
              {sortedSeats.map((seat) => (
                <div key={seat} className="selected-seat-chip">
                  <span className="chip-label">Seat {seat}</span>
                  <button
                    type="button"
                    className="chip-remove-btn"
                    onClick={() => onRemoveSeat(seat)}
                    aria-label={`Remove seat ${seat}`}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-seat-state">
              <p className="empty-text">No seats selected</p>
              <span className="empty-subtext">Choose an available seat from the layout.</span>
            </div>
          )}
        </div>
        {hasSeats && lockTimerRemaining && (
          <div className="lock-expiration-banner">
            <Clock size={16} />
            <div className="banner-text">
              <strong>Temporary seat hold</strong>
              <span>Time remaining: <strong>{lockTimerRemaining}</strong></span>
            </div>
          </div>
        )}
        <div className="summary-divider" />
        <div className="request-policy">
          <strong>No payment on this website</strong>
          <span>Booking and payment arrangements are confirmed by the MK JOURNEYS team.</span>
        </div>
        <div className="desktop-cta-wrapper">
          <button
            type="button"
            className="btn-continue desktop-continue-btn"
            disabled={!hasSeats || isSubmitting}
            onClick={onContinue}
          >
            <span>{isSubmitting ? 'Please wait…' : 'Continue to passenger details'}</span>
            <ArrowRight size={18} />
          </button>
          {!hasSeats && (
            <span className="cta-disabled-helper">Select at least one available seat to continue.</span>
          )}
        </div>
      </div>
    </aside>
  );
};

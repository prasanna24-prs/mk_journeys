import React, { useId, useState, useEffect } from 'react';
import { Seat, SeatStatus } from '../types/seat';
import { Lock, Check, X, Ban } from 'lucide-react';

interface InteractiveSeatProps {
  seat: Seat;
  isSelected: boolean;
  onSelect: (seat: Seat) => void;
  onDisabledClick: (seat: Seat, reason: 'booked' | 'locked' | 'unavailable' | 'unknown') => void;
}

export const InteractiveSeat: React.FC<InteractiveSeatProps> = ({
  seat,
  isSelected,
  onSelect,
  onDisabledClick
}) => {
  const [remainingTime, setRemainingTime] = useState<string>('');
  const [isHovered, setIsHovered] = useState<boolean>(false);
  const glowId = useId();

  // Timer for temporarily locked seats
  useEffect(() => {
    if (seat.status !== 'locked' || !seat.lockedUntil) {
      setRemainingTime('');
      return;
    }

    const updateTimer = () => {
      const diff = Math.max(0, seat.lockedUntil! - Date.now());
      if (diff <= 0) {
        setRemainingTime('0:00');
        return;
      }
      const mins = Math.floor(diff / 60000);
      const secs = Math.floor((diff % 60000) / 1000);
      setRemainingTime(`${mins}:${secs < 10 ? '0' : ''}${secs}`);
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [seat.status, seat.lockedUntil]);

  const effectiveStatus: SeatStatus = isSelected ? 'selected' : seat.status;
  const isClickable = seat.status === 'available' || isSelected;

  const activate = () => {
    if (isSelected) {
      onSelect(seat);
      return;
    }
    if (seat.status === 'booked') {
      onDisabledClick(seat, 'booked');
      return;
    }
    if (seat.status === 'locked' && !isSelected) {
      onDisabledClick(seat, 'locked');
      return;
    }
    if (seat.status === 'unavailable') {
      onDisabledClick(seat, 'unavailable');
      return;
    }
    if (seat.status === 'unknown') {
      onDisabledClick(seat, 'unknown');
      return;
    }
    onSelect(seat);
  };

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    activate();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  };

  // Color schemes based on visual states
  let strokeColor = '#38bdf8'; // Cyan futuristic
  let fillColor = 'rgba(14, 165, 233, 0.12)';
  let glowColor = 'rgba(0, 229, 255, 0.45)';
  let accentColor = '#00e5ff';

  if (effectiveStatus === 'selected') {
    strokeColor = '#F48C06'; // Approved MK Orange
    fillColor = 'rgba(244, 140, 6, 0.32)';
    glowColor = 'rgba(244, 140, 6, 0.85)';
    accentColor = '#FFA200';
  } else if (effectiveStatus === 'booked') {
    strokeColor = '#475569'; // Muted dark grey
    fillColor = 'rgba(30, 41, 59, 0.55)';
    glowColor = 'transparent';
    accentColor = '#64748b';
  } else if (effectiveStatus === 'locked') {
    strokeColor = '#eab308'; // Amber gold
    fillColor = 'rgba(234, 179, 8, 0.18)';
    glowColor = 'rgba(234, 179, 8, 0.6)';
    accentColor = '#facc15';
  } else if (effectiveStatus === 'unknown') {
    strokeColor = '#788181';
    fillColor = 'rgba(107, 118, 118, 0.1)';
    glowColor = 'transparent';
    accentColor = '#a0aaaa';
  } else if (effectiveStatus === 'unavailable') {
    strokeColor = '#dc2f02';
    fillColor = 'rgba(220, 47, 2, 0.2)';
    glowColor = 'rgba(220, 47, 2, 0.4)';
    accentColor = '#ff7755';
  }

  const ariaLabel = `Seat ${seat.number}, Row ${seat.row}, ${seat.type} seat, ${effectiveStatus}`;

  return (
    <div
      className={`interactive-seat-wrapper seat-${effectiveStatus} ${isClickable ? 'is-clickable' : 'is-disabled'}`}
      style={{
        left: `${seat.x}%`,
        top: `${seat.y}%`,
        width: `${seat.width || 12.2}%`,
        height: `${seat.height || 6.9}%`
      }}
      role="button"
      tabIndex={isClickable ? 0 : -1}
      aria-label={ariaLabel}
      aria-pressed={isSelected}
      aria-disabled={!isClickable}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      title={ariaLabel}
    >
      <svg
        className="seat-svg"
        viewBox="0 0 100 85"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <filter id={`glow-${glowId}`} x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation={isSelected ? 3.5 : 2} result="blur" />
            <feComposite in="SourceGraphic" in2="blur" operator="over" />
          </filter>

          <linearGradient id={`grad-${glowId}`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={strokeColor} stopOpacity={effectiveStatus === 'selected' ? 0.45 : 0.25} />
            <stop offset="100%" stopColor={strokeColor} stopOpacity={0.05} />
          </linearGradient>
        </defs>

        {/* Outer Glow Halo when selected or hovered */}
        {(effectiveStatus === 'selected' || (effectiveStatus === 'available' && isHovered)) && (
          <path
            d="M 22 24 C 22 10, 78 10, 78 24 C 84 26, 90 38, 88 56 C 87 68, 80 80, 50 81 C 20 80, 13 68, 12 56 C 10 38, 16 26, 22 24 Z"
            fill="none"
            stroke={glowColor}
            strokeWidth={isSelected ? 6 : 4}
            opacity={isSelected ? 0.85 : 0.65}
            filter={`url(#glow-${glowId})`}
          />
        )}

        {/* Headrest Contour */}
        <path
          d="M 28 18 C 28 8, 72 8, 72 18 C 72 26, 28 26, 28 18 Z"
          fill={fillColor}
          stroke={strokeColor}
          strokeWidth="2.2"
          strokeLinejoin="round"
        />

        {/* Headrest Internal Rib Line */}
        <line
          x1="38"
          y1="16"
          x2="62"
          y2="16"
          stroke={accentColor}
          strokeWidth="1.2"
          strokeOpacity="0.75"
        />

        {/* Seat Cushion Body */}
        <path
          d="M 20 28 C 20 26, 80 26, 80 28 C 86 32, 88 44, 86 60 C 85 73, 76 80, 50 80 C 24 80, 15 73, 14 60 C 12 44, 14 32, 20 28 Z"
          fill={`url(#grad-${glowId})`}
          stroke={strokeColor}
          strokeWidth={isSelected ? 2.8 : 2}
          strokeLinejoin="round"
        />

        {/* Seat Bolster Curves (Side contours matching reference) */}
        <path
          d="M 22 34 C 18 42, 19 58, 24 68"
          fill="none"
          stroke={strokeColor}
          strokeWidth="1.5"
          strokeOpacity="0.8"
        />
        <path
          d="M 78 34 C 82 42, 81 58, 76 68"
          fill="none"
          stroke={strokeColor}
          strokeWidth="1.5"
          strokeOpacity="0.8"
        />

        {/* Center Seat Base Contour */}
        <path
          d="M 28 42 C 34 38, 66 38, 72 42 C 73 54, 70 66, 50 68 C 30 66, 27 54, 28 42 Z"
          fill={fillColor}
          stroke={strokeColor}
          strokeWidth="1.2"
          strokeOpacity="0.7"
        />
      </svg>

      {/* Center Interactive Seat Badge & Number */}
      <div className={`seat-badge ${effectiveStatus}`}>
        {effectiveStatus === 'selected' ? (
          <span className="badge-inner selected">
            <Check className="badge-icon check-icon" />
            <span className="badge-number">{seat.number}</span>
          </span>
        ) : effectiveStatus === 'booked' ? (
          <span className="badge-inner booked">
            <X className="badge-icon booked-icon" />
            <span className="badge-number">{seat.number}</span>
          </span>
        ) : effectiveStatus === 'locked' ? (
          <span className="badge-inner locked">
            <Lock className="badge-icon lock-icon" />
            <span className="badge-number">{seat.number}</span>
            {remainingTime && <span className="lock-timer">{remainingTime}</span>}
          </span>
        ) : effectiveStatus === 'unavailable' ? (
          <span className="badge-inner unavailable">
            <Ban className="badge-icon unavailable-icon" />
            <span className="badge-number">{seat.number}</span>
          </span>
        ) : effectiveStatus === 'unknown' ? (
          <span className="badge-inner unknown">
            <span className="badge-number">{seat.number}</span>
          </span>
        ) : (
          <span className="badge-inner available">
            <span className="badge-number">{seat.number}</span>
          </span>
        )}
      </div>

      {/* Floating Tooltip on Hover */}
      {isHovered && (
        <div className="seat-tooltip">
          <div className="tooltip-header">
            <strong>Seat {seat.number}</strong>
            <span className={`tooltip-status ${effectiveStatus}`}>
              {effectiveStatus.toUpperCase()}
            </span>
          </div>
          <div className="tooltip-body">
            <span>Row {seat.row} · {seat.side.toUpperCase()} ({seat.type})</span>
          </div>
          {effectiveStatus === 'booked' && (
            <div className="tooltip-note booked-note">Already booked</div>
          )}
          {effectiveStatus === 'locked' && (
            <div className="tooltip-note locked-note">Held ({remainingTime || 'locking...'})</div>
          )}
          {effectiveStatus === 'unavailable' && (
            <div className="tooltip-note unavailable-note">Disabled by administrator</div>
          )}
          {effectiveStatus === 'unknown' && (
            <div className="tooltip-note">Availability unavailable</div>
          )}
        </div>
      )}
    </div>
  );
};


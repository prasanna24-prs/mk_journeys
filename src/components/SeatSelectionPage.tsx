import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, Info, RefreshCw } from 'lucide-react';
import { Seat } from '../types/seat';
import { SEAT_LAYOUT, seatService } from '../services/seatService';
import { VehicleLayout } from './VehicleLayout';
import { SeatLegend } from './SeatLegend';
import { BookingSummary } from './BookingSummary';

type Customer = { id: string; name: string; email: string; phone?: string };
type Notice = { kind: 'success' | 'error' | 'info'; text: string };
interface SeatSelectionPageProps {
  user: Customer | null;
  onNavigate: (path: string) => void;
  onNotice: (notice: Notice) => void;
}

export const SeatSelectionPage: React.FC<SeatSelectionPageProps> = ({ user, onNavigate, onNotice }) => {
  const [seats, setSeats] = useState<Seat[]>([]);
  const [selected, setSelected] = useState<number[]>(() => (sessionStorage.getItem('mk:selectedSeats') || '').split(',').filter(Boolean).map(Number));
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [lockSeconds, setLockSeconds] = useState(300);
  const [maxLockSeconds, setMaxLockSeconds] = useState(300);
  const [bookingOpen, setBookingOpen] = useState(true);
  const [announcement, setAnnouncement] = useState('');
  const [cancellationPolicy, setCancellationPolicy] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [maxPassengersPerBooking, setMaxPassengersPerBooking] = useState(21);
  const restoredSeat = useRef(false);
  const displaySeats = useMemo(() => SEAT_LAYOUT.map((layout) => {
    const liveSeat = seats.find((seat) => seat.number === layout.number);
    return liveSeat ? { ...layout, ...liveSeat } : layout;
  }), [seats]);

  const loadSeats = useCallback(async () => {
    try {
      const current = await seatService.fetchTripSeats();
      setSeats(current.seats);
      setBookingOpen(current.bookingOpen);
      setAnnouncement(current.announcement);
      setCancellationPolicy(current.cancellationPolicy);
      setContactEmail(current.contactEmail);
      setContactPhone(current.contactPhone);
      setMaxPassengersPerBooking(current.maxPassengersPerBooking);
      setMaxLockSeconds(current.seatLockMinutes * 60);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Seat availability could not be loaded.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    loadSeats();
    const interval = window.setInterval(loadSeats, 15000);
    return () => window.clearInterval(interval);
  }, [loadSeats]);

  useEffect(() => {
    if (!selected.length) { setLockSeconds(maxLockSeconds); return; }
    const updateRemaining = () => {
      const deadlines = selected
        .map((number) => displaySeats.find((seat) => seat.number === number)?.lockedUntil)
        .filter((deadline): deadline is number => typeof deadline === 'number');
      if (deadlines.length) {
        setLockSeconds(Math.max(0, Math.floor((Math.min(...deadlines) - Date.now()) / 1000)));
      } else {
        setLockSeconds((seconds) => Math.max(0, seconds - 1));
      }
    };
    updateRemaining();
    const interval = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(interval);
  }, [displaySeats, maxLockSeconds, selected]);

  useEffect(() => {
    if (lockSeconds !== 0 || !selected.length) return;
    const expired = [...selected];
    setSelected([]);
    sessionStorage.removeItem('mk:selectedSeats');
    void Promise.all(expired.map(async (number) => {
      try {
        await seatService.releaseSeatLock(number);
      } catch (reason) {
        onNotice({ kind: 'error', text: reason instanceof Error ? reason.message : `Seat ${number} could not be released.` });
      }
    }));
    onNotice({ kind: 'error', text: 'Your temporary seat hold expired. Please select seats again.' });
  }, [lockSeconds, onNotice, selected]);

  useEffect(() => {
    const target = Number(new URLSearchParams(window.location.search).get('seat'));
    if (!user || !target || restoredSeat.current || loading) return;
    restoredSeat.current = true;
    const seat = displaySeats.find((item) => item.number === target);
    if (!seat || seat.status !== 'available') {
      onNotice({ kind: 'info', text: 'That seat is no longer available. Please choose another one.' });
      return;
    }
    seatService.lockSeat(target).then(() => {
      setSelected((current) => {
        const updated = current.includes(target) ? current : [...current, target].sort((a, b) => a - b);
        sessionStorage.setItem('mk:selectedSeats', updated.join(','));
        return updated;
      });
      onNotice({ kind: 'success', text: `Seat ${target} is held for your request.` });
      loadSeats();
    }).catch((reason: unknown) => onNotice({ kind: 'error', text: reason instanceof Error ? reason.message : 'That seat could not be held.' }));
  }, [displaySeats, loading, loadSeats, onNotice, user]);

  const selectSeat = async (seat: Seat) => {
    if (!bookingOpen) {
      onNotice({ kind: 'info', text: 'Booking is currently unavailable. Please check back later.' });
      return;
    }
    if (!user) {
      onNavigate(`/login?next=${encodeURIComponent(`/seats?seat=${seat.number}`)}`);
      return;
    }
    if (selected.includes(seat.number)) {
      try {
        await seatService.releaseSeatLock(seat.number);
        const remaining = selected.filter((number) => number !== seat.number);
        setSelected(remaining);
        sessionStorage.setItem('mk:selectedSeats', remaining.join(','));
        await loadSeats();
      } catch (reason) {
        onNotice({ kind: 'error', text: reason instanceof Error ? reason.message : 'Seat could not be released.' });
      }
      return;
    }
    if (selected.length >= maxPassengersPerBooking) {
      onNotice({ kind: 'info', text: `A booking can include at most ${maxPassengersPerBooking} passenger${maxPassengersPerBooking === 1 ? '' : 's'}.` });
      return;
    }
    try {
      await seatService.lockSeat(seat.number);
      const updated = [...selected, seat.number].sort((a, b) => a - b);
      setSelected(updated);
      sessionStorage.setItem('mk:selectedSeats', updated.join(','));
      await loadSeats();
    } catch (reason) {
      onNotice({ kind: 'error', text: reason instanceof Error ? reason.message : 'That seat is no longer available.' });
      await loadSeats();
    }
  };

  const removeSeat = async (number: number) => {
    try {
      await seatService.releaseSeatLock(number);
      const remaining = selected.filter((seat) => seat !== number);
      setSelected(remaining);
      sessionStorage.setItem('mk:selectedSeats', remaining.join(','));
      await loadSeats();
    } catch (reason) {
      onNotice({ kind: 'error', text: reason instanceof Error ? reason.message : 'Seat could not be released.' });
    }
  };

  const disabledSeat = (seat: Seat, reason: 'booked' | 'locked' | 'unavailable' | 'unknown') => {
    const text = reason === 'booked'
      ? `Seat ${seat.number} has already been booked.`
      : reason === 'locked'
        ? `Seat ${seat.number} is temporarily held by another traveller.`
        : reason === 'unavailable'
          ? `Seat ${seat.number} has been disabled by the administrator.`
          : 'Seat availability is currently unavailable. Please try again shortly.';
    onNotice({ kind: 'info', text });
  };

  const continueToDetails = () => {
    if (!bookingOpen) {
      onNotice({ kind: 'info', text: 'Booking is currently unavailable. Please check back later.' });
      return;
    }
    if (!user) {
      onNavigate(`/login?next=${encodeURIComponent('/seats')}`);
      return;
    }
    if (!selected.length) return;
    sessionStorage.setItem('mk:selectedSeats', [...selected].sort((a, b) => a - b).join(','));
    onNavigate('/passenger-details');
  };

  const formatTimer = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  return <main className="seat-selection-page">
    <div className="seat-page-heading">
      <button className="back-link" type="button" onClick={() => onNavigate('/')}><ArrowLeft size={16} /> Back to home</button>
      <div className="section-kicker">MK JOURNEYS · STRANGERS TRIP</div>
      <h1>Choose your seats</h1>
      <p>Explore the 21-seat layout. Seats are held temporarily while you complete your request.</p>
      {announcement && <div className="booking-announcement" role="status">{announcement}</div>}
      {!bookingOpen && <div className="booking-closed-message" role="status">New booking requests are temporarily unavailable.</div>}
      {cancellationPolicy && <p className="booking-policy-note">{cancellationPolicy}</p>}
      {(contactPhone || contactEmail) && <p className="booking-contact-note">Questions? {contactPhone && <a href={`tel:${contactPhone}`}>{contactPhone}</a>}{contactPhone && contactEmail ? ' · ' : ''}{contactEmail && <a href={`mailto:${contactEmail}`}>{contactEmail}</a>}</p>}
    </div>
    <div className="seat-selection-main-grid">
      <section className="vehicle-column">
        <div className="vehicle-stage-card">
          <VehicleLayout seats={displaySeats} selectedSeatNumbers={selected} onSeatSelect={selectSeat} onDisabledClick={disabledSeat} />
        </div>
        <SeatLegend seats={displaySeats} selectedCount={selected.length} />
      </section>
      <section className="summary-column">
        {error && <div className="seat-service-error" role="alert"><AlertCircle size={18} /><span>{error}</span><button type="button" onClick={loadSeats} aria-label="Retry seat availability"><RefreshCw size={16} /></button></div>}
        {!error && loading && <div className="seat-loading"><RefreshCw size={16} className="spin" /> Loading seat availability…</div>}
        <BookingSummary selectedSeats={selected} onRemoveSeat={removeSeat} onContinue={continueToDetails} lockTimerRemaining={selected.length ? formatTimer(lockSeconds) : undefined} isSubmitting={false} />
        {!user && <div className="auth-required-note"><Info size={16} /><span>Sign in is required before a seat can be held. Your selection will be checked again after sign-in.</span></div>}
        {user && <div className="auth-required-note"><Info size={16} /><span>Seat availability is verified by the booking service each time you select a seat.</span></div>}
      </section>
    </div>
  </main>;
};

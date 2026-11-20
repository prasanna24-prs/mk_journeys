import React, { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowRight, ArrowUpRight, BadgeCheck, BusFront, Eye, EyeOff,
  Building2, CalendarDays, Check, ChevronRight, CircleHelp, Compass,
  CreditCard, HeartHandshake, LockKeyhole, LogOut, Menu,
  Settings, ShieldCheck, Sparkles, Ticket, TicketCheck, UserRound, Users, X
} from 'lucide-react';
import { SeatSelectionPage } from './components/SeatSelectionPage';
import { IntroLoader } from './components/IntroLoader';
import { apiUrl } from './services/api';
import './styles/SeatSelection.css';
import './styles/Site.css';

type Customer = { id: string; name: string; email: string; phone?: string; role?: 'CUSTOMER' | 'ADMIN' };
type RouteState = { path: string; search: string };
type Notice = { kind: 'success' | 'error' | 'info'; text: string };
type PaymentStatus = 'PENDING' | 'INSTRUCTIONS_SENT' | 'REPORTED' | 'VERIFIED' | 'REFUND_PENDING' | 'REFUNDED';
const paymentStatuses: PaymentStatus[] = ['PENDING', 'INSTRUCTIONS_SENT', 'REPORTED', 'VERIFIED', 'REFUND_PENDING', 'REFUNDED'];
const paymentActionLabels: Record<PaymentStatus, string> = {
  PENDING: 'Pending',
  INSTRUCTIONS_SENT: 'Instructions sent',
  REPORTED: 'Payment reported',
  VERIFIED: 'Verify payment',
  REFUND_PENDING: 'Refund pending',
  REFUNDED: 'Refunded'
};

const adminRoutePaths = new Set([
  '/admin/dashboard', '/admin/bookings', '/admin/passengers', '/admin/scan', '/admin/seats',
  '/admin/payments', '/admin/reports', '/admin/activity-logs', '/admin/settings', '/admin/trips'
]);

const AdminTicketScanner = React.lazy(() =>
  import('./components/AdminTicketScanner').then(({ AdminTicketScanner: Scanner }) => ({ default: Scanner }))
);

class ApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(url), {
    ...init,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('json')) {
    throw new ApiError(`The booking API returned a non-JSON response (HTTP ${response.status}). Verify that the API service is running and configured.`, response.status);
  }
  const payload = await response.json();
  if (!response.ok) {
    throw new ApiError(typeof payload.message === 'string' ? payload.message : 'The service is temporarily unavailable.', response.status);
  }
  return payload as T;
}

function routeNow(): RouteState {
  return { path: window.location.pathname, search: window.location.search };
}

function safeAdminDestination(value: string | null): string | null {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  try {
    const destination = new URL(value, window.location.origin);
    if (destination.origin !== window.location.origin || !adminRoutePaths.has(destination.pathname) || destination.hash) return null;
    return `${destination.pathname}${destination.search}`;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseProfileBookings(value: unknown): Array<Record<string, unknown>> {
  if (!isRecord(value) || !Array.isArray(value.bookings)) {
    throw new Error('Booking history returned invalid data. Please reload and try again.');
  }
  return value.bookings.map((booking) => {
    if (
      !isRecord(booking) ||
      typeof booking.id !== 'string' ||
      typeof booking.reference !== 'string' ||
      typeof booking.status !== 'string' ||
      typeof booking.ticketAvailable !== 'boolean' ||
      !Array.isArray(booking.seats) ||
      booking.seats.some((seat) => typeof seat !== 'number' || !Number.isInteger(seat))
    ) {
      throw new Error('Booking history returned invalid data. Please reload and try again.');
    }
    return booking;
  });
}

function isPaymentStatus(value: unknown): value is PaymentStatus {
  return paymentStatuses.some((status) => status === value);
}

function parseAdminListResponse(value: unknown, key: string, title: string, paginated: boolean) {
  if (!isRecord(value) || !Array.isArray(value[key])) {
    throw new Error(`${title} returned an invalid response. Please reload and try again.`);
  }
  const items = value[key] as unknown[];
  if (items.some((item) => !isRecord(item))) {
    throw new Error(`${title} returned an invalid response. Please reload and try again.`);
  }
  if (key === 'payments' && items.some((item) => {
    if (!isRecord(item) || !isPaymentStatus(item.status) || !Array.isArray(item.allowedTransitions)) return true;
    return item.allowedTransitions.some((status: unknown) => !isPaymentStatus(status));
  })) {
    throw new Error(`${title} returned invalid payment transitions. Please reload and try again.`);
  }
  if (!paginated) return { records: value[key] as Array<Record<string, unknown>>, pageInfo: null };
  const { page, pageSize, total } = value;
  if (![page, pageSize, total].every((item) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0) || Number(page) < 1 || Number(pageSize) < 1) {
    throw new Error(`${title} returned invalid pagination data. Please reload and try again.`);
  }
  return {
    records: value[key] as Array<Record<string, unknown>>,
    pageInfo: { page: Number(page), pageSize: Number(pageSize), total: Number(total) }
  };
}

function AppHeader({ user, routeKey, onNavigate }: { user: Customer | null; routeKey: string; onNavigate: (path: string) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [adminAccessVisible, setAdminAccessVisible] = useState(false);
  const logoAreaRef = useRef<HTMLDivElement>(null);
  const logoButtonRef = useRef<HTMLButtonElement>(null);
  const adminAccessButtonRef = useRef<HTMLButtonElement>(null);
  const navigationTimerRef = useRef<number | null>(null);
  const touchClickTimerRef = useRef<number | null>(null);
  const lastTouchTapRef = useRef(0);
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const suppressTouchClickRef = useRef(false);

  const clearNavigationTimer = () => {
    if (navigationTimerRef.current !== null) {
      window.clearTimeout(navigationTimerRef.current);
      navigationTimerRef.current = null;
    }
  };
  const dismissAdminAccess = () => setAdminAccessVisible(false);
  const go = (path: string) => {
    setMenuOpen(false);
    dismissAdminAccess();
    clearNavigationTimer();
    onNavigate(path);
  };

  const handleLogoClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (suppressTouchClickRef.current && event.detail !== 0) {
      event.preventDefault();
      suppressTouchClickRef.current = false;
      if (touchClickTimerRef.current !== null) {
        window.clearTimeout(touchClickTimerRef.current);
        touchClickTimerRef.current = null;
      }
      return;
    }
    if (event.detail === 0) {
      clearNavigationTimer();
      go('/');
      return;
    }
    if (event.detail >= 2) {
      clearNavigationTimer();
      setAdminAccessVisible(true);
      return;
    }
    clearNavigationTimer();
    navigationTimerRef.current = window.setTimeout(() => {
      navigationTimerRef.current = null;
      go('/');
    }, 500);
  };

  const handleLogoTouchStart = (event: React.TouchEvent<HTMLButtonElement>) => {
    const touch = event.touches[0];
    if (touch) touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
  };

  const handleLogoTouchEnd = (event: React.TouchEvent<HTMLButtonElement>) => {
    const touch = event.changedTouches[0];
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!touch || !start || Date.now() - start.time > 350 ||
      Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 12) return;

    suppressTouchClickRef.current = true;
    if (touchClickTimerRef.current !== null) window.clearTimeout(touchClickTimerRef.current);
    touchClickTimerRef.current = window.setTimeout(() => {
      suppressTouchClickRef.current = false;
      touchClickTimerRef.current = null;
    }, 700);

    const now = Date.now();
    if (now - lastTouchTapRef.current <= 320) {
      lastTouchTapRef.current = 0;
      clearNavigationTimer();
      setAdminAccessVisible(true);
      return;
    }
    lastTouchTapRef.current = now;
    clearNavigationTimer();
    navigationTimerRef.current = window.setTimeout(() => {
      navigationTimerRef.current = null;
      go('/');
    }, 320);
  };

  useEffect(() => {
    if (!adminAccessVisible) return;
    const handleOutsidePointerDown = (event: PointerEvent) => {
      if (!logoAreaRef.current?.contains(event.target as Node)) dismissAdminAccess();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismissAdminAccess();
        logoButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handleOutsidePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    adminAccessButtonRef.current?.focus();
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [adminAccessVisible]);

  useEffect(() => {
    dismissAdminAccess();
    clearNavigationTimer();
    lastTouchTapRef.current = 0;
  }, [routeKey]);

  useEffect(() => () => {
    if (navigationTimerRef.current !== null) window.clearTimeout(navigationTimerRef.current);
    if (touchClickTimerRef.current !== null) window.clearTimeout(touchClickTimerRef.current);
  }, []);

  return (
    <header className="site-header">
      <div className="site-header-inner">
        <div className="brand-access-area" ref={logoAreaRef}>
          <button
            ref={logoButtonRef}
            className="brand-lockup"
            type="button"
            onClick={handleLogoClick}
            onTouchStart={handleLogoTouchStart}
            onTouchEnd={handleLogoTouchEnd}
            aria-label="MK Journeys home"
            aria-expanded={adminAccessVisible}
            aria-controls="logo-admin-access"
          >
            <img className="brand-logo-image" src="/images/mk-journeys-logo.png" alt="MK JOURNEYS Logo" />
          </button>
          <button
            ref={adminAccessButtonRef}
            id="logo-admin-access"
            type="button"
            className={`button button-small logo-admin-access${adminAccessVisible ? ' is-visible' : ''}`}
            onClick={() => go('/admin/login')}
            aria-hidden={!adminAccessVisible}
            tabIndex={adminAccessVisible ? 0 : -1}
          >
            <ShieldCheck size={16} aria-hidden="true" /> Admin Access
          </button>
        </div>
        <button className="mobile-menu-toggle" onClick={() => setMenuOpen((open) => !open)} aria-label="Toggle navigation">
          {menuOpen ? <X size={20} /> : <Menu size={20} />}
        </button>
        <nav className={`site-nav ${menuOpen ? 'is-open' : ''}`} aria-label="Main navigation">
          <button type="button" onClick={() => go('/')}>Home</button>
          <button type="button" onClick={() => go('/#experience')}>The experience</button>
          <button type="button" onClick={() => go('/seats')}>Seat selection</button>
          <button type="button" className="nav-account" onClick={() => go(user ? '/profile' : '/login')}>
            <UserRound size={16} /> {user ? 'My account' : 'Sign in'}
          </button>
          <button type="button" className="button button-small" onClick={() => go('/seats')}>
            Book your seat <ArrowRight size={16} />
          </button>
        </nav>
      </div>
    </header>
  );
}

function HomePage({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <>
      <main>
        <section className="home-hero">
          <div className="hero-image" aria-hidden="true" />
          <div className="hero-shade" />
          <div className="hero-content">
            <span className="eyebrow"><span className="eyebrow-dot" /> A DIFFERENT KIND OF GETAWAY</span>
            <h1>Travel together.<br /><em>Meet new people.</em><br />Make it memorable.</h1>
            <p>Good journeys begin with an open seat and a hello. Join an MK JOURNEYS Strangers Trip and share the road with people you have yet to meet.</p>
            <div className="hero-actions">
              <button type="button" className="button" onClick={() => onNavigate('/seats')}>Find your seat <ArrowRight size={18} /></button>
              <a className="text-link" href="#experience">Discover the experience <ArrowDown size={16} /></a>
            </div>
            <div className="hero-proof"><span className="proof-icon"><HeartHandshake size={18} /></span><span>Come as strangers.<br /><strong>Leave with stories.</strong></span></div>
          </div>
          <div className="hero-caption"><span>THE JOURNEY IS BETTER TOGETHER</span><span>MK — STRANGERS TRIP</span></div>
        </section>

        <section className="intro-section content-wrap" id="experience">
          <div className="section-kicker">A seat at the table. A place on the journey.</div>
          <div className="intro-grid">
            <h2>More than a trip.<br /><span>A shared experience.</span></h2>
            <div className="intro-copy">
              <p>MK JOURNEYS brings people together through thoughtfully organised group travel. You may arrive solo, but the road has a way of turning new faces into familiar company.</p>
              <p>Choose your seat, share the details needed for your booking request, and our team will follow up with trip updates and arrangements directly.</p>
              <button type="button" className="inline-link" onClick={() => onNavigate('/seats')}>Explore the seat layout <ArrowUpRight size={17} /></button>
            </div>
          </div>
        </section>

        <section className="values-section">
          <div className="content-wrap">
            <div className="values-heading"><div><div className="section-kicker">THE MK JOURNEYS WAY</div><h2>Good company.<br /><span>Every step of the way.</span></h2></div>
              <p>We take care of the details so you can be present for the moments that matter.</p></div>
            <div className="value-grid">
              <article className="value-card"><span className="value-icon"><Users /></span><small>01 — CONNECTION</small><h3>Group travel, naturally</h3><p>Share the journey with an open, welcoming group of fellow travellers.</p></article>
              <article className="value-card"><span className="value-icon"><ShieldCheck /></span><small>02 — CARE</small><h3>Comfort comes first</h3><p>A carefully planned experience with passenger wellbeing in mind.</p></article>
              <article className="value-card"><span className="value-icon"><Compass /></span><small>03 — DISCOVERY</small><h3>Room for the unexpected</h3><p>Make new connections and collect the little stories along the way.</p></article>
              <article className="value-card"><span className="value-icon"><TicketCheck /></span><small>04 — CLARITY</small><h3>Simple booking journey</h3><p>Choose seats online; our team confirms requests and shares updates.</p></article>
            </div>
          </div>
        </section>

        <section className="steps-section content-wrap">
          <div className="steps-copy"><div className="section-kicker">YOUR JOURNEY STARTS HERE</div><h2>Three steps.<br /><span>One great story.</span></h2>
            <p>Booking requests are reviewed by the MK JOURNEYS team. Trip updates and any arrangements are shared directly with you.</p>
            <button type="button" className="button" onClick={() => onNavigate('/seats')}>Choose a seat <ArrowRight size={18} /></button>
          </div>
          <div className="steps-list">
            <div className="step-row"><span>01</span><div><h3>Pick your seats</h3><p>Explore the 21-seat layout and choose the seats you would like to request.</p></div><ChevronRight /></div>
            <div className="step-row"><span>02</span><div><h3>Share passenger details</h3><p>Tell us who is travelling so our team can review your request.</p></div><ChevronRight /></div>
            <div className="step-row"><span>03</span><div><h3>Hear from our team</h3><p>We will follow up with your booking status and relevant trip information.</p></div><ChevronRight /></div>
          </div>
        </section>

        <section className="closing-cta">
          <div className="closing-ornament"><Sparkles size={20} /></div>
          <div className="section-kicker">YOUR NEXT HELLO IS OUT THERE</div>
          <h2>Come for the journey.<br /><em>Stay for the people.</em></h2>
          <button type="button" className="button" onClick={() => onNavigate('/seats')}>Book your seat <ArrowRight size={18} /></button>
        </section>
      </main>
      <SiteFooter onNavigate={onNavigate} />
    </>
  );
}

function SiteFooter({ onNavigate }: { onNavigate: (path: string) => void }) {
  return <footer className="site-footer"><div className="footer-main content-wrap">
    <div><button className="brand-lockup footer-brand" onClick={() => onNavigate('/')} aria-label="MK Journeys home"><img className="brand-logo-image footer-brand-logo" src="/images/mk-journeys-logo.png" alt="MK JOURNEYS Logo" /></button><p>Shared roads. New connections. Stories that stay with you.</p></div>
    <div className="footer-links"><span>EXPLORE</span><button onClick={() => onNavigate('/seats')}>Choose seats</button><button onClick={() => onNavigate('/booking')}>Booking status</button><button onClick={() => onNavigate('/profile')}>Your profile</button><button onClick={() => onNavigate('/privacy')}>Privacy</button><button onClick={() => onNavigate('/terms')}>Terms</button></div>
    <div className="footer-note"><span>NEED A HAND?</span><p>For trip information and booking updates, our team will contact you through the details on your request.</p><button className="inline-link" onClick={() => onNavigate('/booking')}>Check a booking <ArrowRight size={16} /></button></div>
  </div><div className="footer-bottom content-wrap"><span>© {new Date().getFullYear()} MK JOURNEYS</span><span>Thoughtfully travelling, together.</span><button onClick={() => onNavigate('/admin/login')}>Admin</button></div></footer>;
}

function AuthPage({ admin = false, onNavigate, onLogin, onNotice }: {
  admin?: boolean; onNavigate: (path: string) => void; onLogin: (user: Customer) => void; onNotice: (notice: Notice) => void;
}) {
  const [register, setRegister] = useState(!admin && window.location.pathname === '/register');
  const [forgot, setForgot] = useState(!admin && window.location.pathname === '/forgot-password');
  const reset = !admin && window.location.pathname === '/reset-password';
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true); setError('');
    const form = new FormData(event.currentTarget);
    const body = Object.fromEntries(form.entries());
    if ((register || reset) && body.password !== body.confirmPassword) {
      setLoading(false);
      setError('The passwords do not match.');
      return;
    }
    try {
      if (forgot) {
        await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email: body.email }) });
        onNotice({ kind: 'info', text: 'If that account exists, password reset instructions will be sent to its email address.' });
        return;
      }
      if (reset) {
        await api('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({ token: new URLSearchParams(window.location.search).get('token'), password: body.password }) });
        onNotice({ kind: 'success', text: 'Your password has been updated. Sign in with your new password.' });
        onNavigate('/login');
        return;
      }
      const result = await api<{ user?: Customer; verificationRequired?: boolean }>(admin ? '/api/admin/auth/login' : register ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST', body: JSON.stringify(body)
      });
      if (register && result.verificationRequired) {
        sessionStorage.setItem('mk:verificationEmail', String(body.email || ''));
        onNotice({ kind: 'info', text: 'Check your email for a verification link before signing in.' });
        onNavigate('/verify-email');
        return;
      }
      if (!result.user) throw new Error('The authentication service returned an invalid response.');
      onLogin(result.user);
      onNotice({ kind: 'success', text: register ? 'Your account request was received.' : 'You are signed in.' });
      const next = new URLSearchParams(window.location.search).get('next');
      onNavigate(admin ? safeAdminDestination(next) || '/admin/dashboard' : (next?.startsWith('/') && !next.startsWith('//') ? next : '/profile'));
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to sign in right now.'); }
    finally { setLoading(false); }
  };
  return <main className="auth-page">
    <div className="auth-art"><div className="auth-art-copy"><span className="eyebrow"><span className="eyebrow-dot" /> MK JOURNEYS</span><h1>{admin ? 'The people behind the journey.' : 'Your next story starts here.'}</h1><p>{admin ? 'A private workspace for authorised team members.' : 'Sign in to manage your details and continue with a booking request.'}</p></div></div>
    <div className="auth-panel"><button className="back-link" onClick={() => onNavigate('/')}><ArrowDown className="back-arrow" size={16} /> Back to home</button>
      <div className="auth-form-wrap"><div className="section-kicker">{admin ? 'TEAM ACCESS' : reset || forgot ? 'ACCOUNT RECOVERY' : register ? 'JOIN THE JOURNEY' : 'WELCOME BACK'}</div><h2>{admin ? 'Admin sign in' : reset ? 'Choose a new password' : forgot ? 'Reset your password' : register ? 'Create your account' : 'Sign in to continue'}</h2><p className="auth-helper">{admin ? 'Administrator access is limited to authorised MK JOURNEYS staff.' : reset ? 'Choose a strong password that you do not use elsewhere.' : forgot ? 'Enter your email and we will send reset instructions if an account is associated with it.' : 'Your account keeps your booking requests and passenger information together.'}</p>
        <form className="site-form" onSubmit={submit}>
          {register && !forgot && <label>Full name<input name="name" autoComplete="name" required maxLength={100} /></label>}
          {!reset && <label>Email address<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>}
          {register && !forgot && <label>Mobile number<input name="phone" type="tel" autoComplete="tel" inputMode="tel" required maxLength={20} /></label>}
          {!forgot && <label>Password<span className="password-input-wrap"><input name="password" type={passwordVisible ? 'text' : 'password'} autoComplete={register || reset ? 'new-password' : 'current-password'} required minLength={12} /><button type="button" className="password-visibility-toggle" aria-label={passwordVisible ? 'Hide password' : 'Show password'} aria-pressed={passwordVisible} onClick={() => setPasswordVisible((visible) => !visible)}>{passwordVisible ? <EyeOff size={16} /> : <Eye size={16} />}</button></span></label>}
          {reset && <label>Confirm password<span className="password-input-wrap"><input name="confirmPassword" type={passwordVisible ? 'text' : 'password'} autoComplete="new-password" required minLength={12} /></span></label>}
          {register && !forgot && <label>Confirm password<span className="password-input-wrap"><input name="confirmPassword" type={passwordVisible ? 'text' : 'password'} autoComplete="new-password" required minLength={12} /></span></label>}
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="button form-submit" type="submit" disabled={loading}>{loading ? 'Please wait…' : reset ? 'Update password' : forgot ? 'Send reset instructions' : admin ? 'Sign in securely' : register ? 'Create account' : 'Sign in'} <ArrowRight size={18} /></button>
        </form>
        {!admin && !forgot && <div className="auth-switch">{register ? 'Already have an account?' : 'New to MK JOURNEYS?'} <button onClick={() => { setRegister(!register); setError(''); }}>{register ? 'Sign in' : 'Create an account'}</button></div>}
        {!admin && !forgot && !register && <button className="forgot-link" onClick={() => { setForgot(true); setError(''); }}>Forgot password?</button>}
        {!admin && forgot && <button className="forgot-link" onClick={() => { setForgot(false); setError(''); }}>Back to sign in</button>}
        <div className="auth-security"><LockKeyhole size={15} /> Your account is protected with secure sign-in.</div>
      </div>
    </div>
  </main>;
}

function PassengerDetailsPage({ user, onNavigate, onNotice }: { user: Customer | null; onNavigate: (path: string) => void; onNotice: (notice: Notice) => void }) {
  const seats = (sessionStorage.getItem('mk:selectedSeats') || '').split(',').filter(Boolean).map(Number);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const idempotencyKey = useRef<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user) { onNavigate(`/login?next=${encodeURIComponent('/passenger-details')}`); return; }
    setPending(true); setError('');
    const form = new FormData(event.currentTarget);
    const passengers = seats.map((seatNumber, index) => ({
      seatNumber,
      fullName: form.get(`passengers[${index}].fullName`),
      email: form.get(`passengers[${index}].email`),
      phone: form.get(`passengers[${index}].phone`),
      address: form.get(`passengers[${index}].address`),
      emergencyName: form.get(`passengers[${index}].emergencyName`),
      emergencyPhone: form.get(`passengers[${index}].emergencyPhone`),
      aadhaarNumber: form.get(`passengers[${index}].aadhaarNumber`)
    }));
    try {
      const result = await api<{ booking: { id: string; reference: string } }>('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          seats,
          passengers,
          whatsappConsent: form.get('whatsappConsent') === 'on',
          idempotencyKey: idempotencyKey.current || (idempotencyKey.current = crypto.randomUUID())
        })
      });
      sessionStorage.setItem('mk:lastBooking', result.booking.reference);
      sessionStorage.removeItem('mk:selectedSeats');
      onNavigate(`/booking/${encodeURIComponent(result.booking.reference)}`);
      onNotice({ kind: 'success', text: 'Your booking request has been submitted for review.' });
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to submit your request.'); }
    finally { setPending(false); }
  };
  return <main className="subpage-shell"><div className="content-wrap subpage-content">
    <button className="back-link" onClick={() => onNavigate('/seats')}><ArrowDown className="back-arrow" size={16} /> Back to seats</button>
    <div className="page-heading"><div className="section-kicker">BOOKING REQUEST</div><h1>Passenger details</h1><p>Share the details our team needs to review your request. No payment is collected on this website.</p></div>
    {!seats.length ? <div className="empty-panel"><TicketCheck /><h2>No seats selected yet</h2><p>Choose one or more available seats to begin a booking request.</p><button className="button" onClick={() => onNavigate('/seats')}>Choose seats <ArrowRight size={17} /></button></div> :
      <div className="passenger-grid"><section className="form-card"><div className="form-card-heading"><span className="number-tag">01</span><div><h2>Passenger information</h2><p>Add the details for each selected seat.</p></div></div>
        <div className="assigned-seat-list">{seats.sort((a,b) => a-b).map((seat, index) => <span key={seat}><Check size={14} /> Seat {seat}{seats.length > 1 ? ` · Passenger ${index + 1}` : ''}</span>)}</div>
        <form className="site-form passenger-form" onSubmit={submit}>
          {seats.map((seat, index) => <fieldset className="passenger-fields" key={seat}>
            <legend>Passenger {index + 1} · Seat {seat}</legend>
            <div className="form-fields-grid">
              <label>Full name *<input name={`passengers[${index}].fullName`} autoComplete={index === 0 ? 'name' : 'off'} required maxLength={100} defaultValue={index === 0 ? user?.name : ''} /></label>
              <label>Email address *<input name={`passengers[${index}].email`} type="email" autoComplete={index === 0 ? 'email' : 'off'} required maxLength={254} defaultValue={index === 0 ? user?.email : ''} /></label>
              <label>Mobile number 1*<input name={`passengers[${index}].phone`} type="tel" autoComplete={index === 0 ? 'tel' : 'off'} required maxLength={20} defaultValue={index === 0 ? user?.phone : ''} /></label>
              <label>Aadhaar number (optional)<input name={`passengers[${index}].aadhaarNumber`} type="text" inputMode="numeric" autoComplete="off" maxLength={12} pattern="[0-9]{12}" aria-describedby={`aadhaar-help-${index}`} /><span className="field-help" id={`aadhaar-help-${index}`}>Stored encrypted and never shown in passenger lists.</span></label>
              <label>Emergency contact name *<input name={`passengers[${index}].emergencyName`} required maxLength={100} /></label>
              <label>Emergency contact phone *<input name={`passengers[${index}].emergencyPhone`} type="tel" required maxLength={20} /></label>
              <label className="form-span">Residential address *<textarea name={`passengers[${index}].address`} autoComplete={index === 0 ? 'street-address' : 'off'} required maxLength={500} rows={3} /></label>
            </div>
          </fieldset>)}
          <p className="privacy-note"><ShieldCheck size={16} /> We only collect information needed to manage your booking request. Avoid sending identity document numbers.</p>
          <label className="consent-check"><input type="checkbox" name="whatsappConsent" /><span>I agree to receive booking, payment-status, and ticket updates by WhatsApp. This is optional, is not marketing consent, and uses my account mobile number in international format (with +country code).</span></label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="button form-submit" disabled={pending}>{pending ? 'Submitting request…' : 'Submit booking request'} <ArrowRight size={18} /></button>
        </form>
      </section><aside className="request-summary"><div className="section-kicker">YOUR REQUEST</div><h3>Seats selected</h3><div className="request-seat-numbers">{seats.sort((a,b) => a-b).map((seat) => <span key={seat}>{seat}</span>)}</div><div className="summary-rule" /><p>Requests are reviewed by the MK JOURNEYS team. Payment arrangements and trip updates are handled directly by the administrator.</p><div className="pending-pill"><span /> Pending admin review</div></aside></div>}
  </div></main>;
}

function BookingPage({ route, onNavigate }: { route: RouteState; onNavigate: (path: string) => void }) {
  const reference = route.path.split('/').filter(Boolean)[1] || new URLSearchParams(route.search).get('ref') || sessionStorage.getItem('mk:lastBooking') || '';
  const [booking, setBooking] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState('');
  const status = typeof booking?.status === 'string' ? booking.status : '';
  const confirmed = status === 'CONFIRMED';
  const ticketAvailable = booking?.ticketAvailable === true;
  const rejected = status === 'REJECTED' || status === 'CANCELLED';
  useEffect(() => {
    if (!reference) return;
    let active = true;
    const loadBooking = () => api<{ booking: Record<string, unknown> }>(`/api/bookings/${encodeURIComponent(reference)}`)
      .then((result) => { if (active) { setBooking(result.booking); setError(''); } })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Unable to load booking.'); });
    loadBooking();
    const interval = window.setInterval(loadBooking, 5000);
    return () => { active = false; window.clearInterval(interval); };
  }, [reference]);
  return <main className="subpage-shell"><div className="content-wrap booking-status-wrap"><div className="status-icon"><TicketCheck size={28} /></div><div className="section-kicker">BOOKING STATUS</div><h1>{reference ? 'Your request is in.' : 'Find your booking'}</h1><p className="status-lead">{reference ? 'The MK JOURNEYS team will review your request and follow up with the next steps.' : 'Sign in to view your booking requests and their latest status.'}</p>
    {reference && <div className="status-card"><div className="status-top"><span>BOOKING REFERENCE</span><strong>{reference}</strong></div><div className="status-timeline"><div className="timeline-step done"><span><Check size={15} /></span><div><strong>Request submitted</strong><small>Your request has been received.</small></div></div><div className={`timeline-step ${confirmed || rejected ? 'done' : booking ? 'current' : ''}`}><span>{confirmed || rejected ? <Check size={15} /> : '02'}</span><div><strong>Admin review</strong><small>{rejected ? 'The booking request is not confirmed.' : confirmed ? 'The booking request has been approved.' : 'Seat availability and request details are being reviewed.'}</small></div></div><div className={`timeline-step ${ticketAvailable ? 'current' : 'muted'}`}><span>{ticketAvailable ? <TicketCheck size={15} /> : '03'}</span><div><strong>Payment verification and ticket</strong><small>{ticketAvailable ? 'Payment was verified and your digital ticket is ready.' : confirmed ? 'Waiting for the administrator to verify offline payment.' : 'A digital ticket is issued after booking approval and payment verification.'}</small></div></div></div>
      <div className="status-info"><CircleHelp size={17} /><span>{error || (booking ? `Current status: ${String(booking.status || 'PENDING').replaceAll('_', ' ').toLowerCase()}.` : 'Loading the latest booking status…')} Booking updates and arrangements are handled directly by our team.</span></div>
      {ticketAvailable && <div className="ticket-status-actions"><a className="button ticket-download" href={apiUrl(`/api/tickets/${encodeURIComponent(reference)}/download`)} download>Download ticket PDF <ArrowRight size={17} /></a><a className="outline-button" href={apiUrl(`/api/tickets/${encodeURIComponent(reference)}/preview`)} target="_blank" rel="noreferrer">Preview ticket</a></div>}
    </div>}
    <div className="status-actions"><button className="button" onClick={() => onNavigate('/profile')}>My bookings <ArrowRight size={17} /></button><button className="outline-button" onClick={() => onNavigate('/seats')}>Explore seats</button></div>
  </div></main>;
}

interface TicketVerification {
  valid: boolean;
  reference: string;
  ticketId: string;
  status: string;
  paymentStatus: string;
  bookedAt: string;
  passengers: { name: string; seatNumber: number }[];
}

function TicketVerificationPage({ token }: { token: string }) {
  const [ticket, setTicket] = useState<TicketVerification | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api<TicketVerification>(`/api/tickets/verify/${encodeURIComponent(token)}`)
      .then((result) => { if (active) { setTicket(result); setError(''); } })
      .catch((reason: unknown) => {
        if (active) {
          setError(reason instanceof Error
            ? reason.message
            : 'This ticket is invalid, revoked, cancelled, or unavailable.');
        }
      });
    return () => { active = false; };
  }, [token]);

  return <main className="subpage-shell"><div className="content-wrap ticket-verification-wrap">
    <div className={`ticket-verification-mark ${ticket?.valid ? 'is-valid' : ''}`}><TicketCheck size={27} /></div>
    <div className="section-kicker">MK JOURNEYS · STRANGERS TRIP</div>
    <h1>Ticket verification</h1>
    {!ticket && !error && <p className="ticket-verification-message">Checking this ticket…</p>}
    {error && <div className="ticket-verification-result is-invalid" role="status"><strong>Ticket not valid</strong><p>{error}</p></div>}
    {ticket?.valid && <section className="ticket-verification-result is-valid" aria-label="Verified ticket details">
      <div className="ticket-valid-heading"><BadgeCheck size={19} /><strong>Ticket valid</strong></div>
      <dl>
        <div><dt>Booking ID</dt><dd>{ticket.reference}</dd></div>
        <div><dt>Ticket ID</dt><dd className="ticket-verification-id">{ticket.ticketId}</dd></div>
        <div><dt>Passenger and seat</dt><dd>{ticket.passengers.map((passenger) => <span className="verified-passenger" key={`${passenger.seatNumber}-${passenger.name}`}>{passenger.name} · Seat {passenger.seatNumber}</span>)}</dd></div>
        <div><dt>Booked time and date</dt><dd>{ticket.bookedAt}</dd></div>
        <div><dt>Booking status</dt><dd>{ticket.status.replaceAll('_', ' ')}</dd></div>
        <div><dt>Payment status</dt><dd>{ticket.paymentStatus}</dd></div>
      </dl>
      <p className="ticket-privacy-note">This verification page does not display contact, address, emergency-contact, or identity information.</p>
    </section>}
  </div></main>;
}

function VerifyEmailPage({ onNavigate, onNotice }: { onNavigate: (path: string) => void; onNotice: (notice: Notice) => void }) {
  const [message, setMessage] = useState('Verifying your email address…');
  const [email, setEmail] = useState(() => sessionStorage.getItem('mk:verificationEmail') || '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('token');
    if (!token) {
      setMessage('Use the link in your email, or request a new verification email below.');
      return;
    }
    api('/api/auth/verify-email', { method: 'POST', body: JSON.stringify({ token }) })
      .then(() => {
        sessionStorage.removeItem('mk:verificationEmail');
        setMessage('Your email address is verified. You can now sign in.');
      })
      .catch((reason: unknown) => setMessage(reason instanceof Error ? reason.message : 'Email verification could not be completed.'));
  }, []);
  const resend = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSending(true);
    setError('');
    try {
      const result = await api<{ message: string }>('/api/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify({ email })
      });
      setMessage(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Verification email could not be requested.');
    } finally {
      setSending(false);
    }
  };
  return <main className="subpage-shell"><div className="access-prompt"><span className="status-icon"><BadgeCheck /></span><div className="section-kicker">EMAIL VERIFICATION</div><h1>Verify your account</h1><p role="status">{message}</p><form className="site-form" onSubmit={resend}><label>Email address<input name="email" type="email" autoComplete="email" maxLength={254} required value={email} onChange={(event) => setEmail(event.target.value)} /></label>{error && <div className="form-error" role="alert">{error}</div>}<button className="button" type="submit" disabled={sending}>{sending ? 'Requesting…' : 'Resend verification email'} <ArrowRight size={17} /></button></form><button className="outline-button" onClick={() => { onNotice({ kind: 'info', text: 'Sign in using your verified email address.' }); onNavigate('/login'); }}>Continue to sign in</button></div></main>;
}

function PolicyPage({ privacy, onNavigate }: { privacy: boolean; onNavigate: (path: string) => void }) {
  return <main className="subpage-shell"><div className="content-wrap policy-wrap">
    <button className="back-link" onClick={() => onNavigate('/')}><ArrowDown className="back-arrow" size={16} /> Back to home</button>
    <div className="page-heading"><div className="section-kicker">MK JOURNEYS</div><h1>{privacy ? 'Privacy information' : 'Booking terms'}</h1><p>{privacy ? 'How information is used within the Strangers Trip booking experience.' : 'Important information about requesting a place on an MK JOURNEYS Strangers Trip.'}</p></div>
    {privacy ? <div className="policy-card"><h2>Information you provide</h2><p>When you submit a booking request, the information provided is used to review the request and coordinate with the passengers. Do not enter Aadhaar or other identity document numbers into this website.</p><h2>Access and handling</h2><p>Booking and passenger information should only be available to the customer and authorised MK JOURNEYS staff. Authentication, storage, retention and deletion are handled by the booking service.</p><h2>Trip communication</h2><p>If you opt in on a booking form, the official WhatsApp Business Platform may be used for booking, payment-status and ticket updates only. WhatsApp credentials remain on the server. You can leave the option unchecked and still submit a booking request.</p><p>Trip updates and other arrangements are also shared by the administrator through the configured communication channels.</p></div> :
      <div className="policy-card"><h2>Booking requests</h2><p>Submitting a request does not confirm a booking. Requests are reviewed manually by the MK JOURNEYS administrator. A confirmed digital ticket is issued only after approval.</p><h2>Trip details and arrangements</h2><p>Trip locations, updates and arrangements are communicated by the administrator. The website does not process online payments; any payment coordination is handled directly by the administrator.</p><h2>Seat availability</h2><p>Seat selection is subject to server-side availability and temporary reservation expiry. The administrator's confirmation is required to complete the booking.</p></div>}
  </div></main>;
}

function TicketPreviewModal({ reference, onClose }: { reference: string; onClose: () => void }) {
  const [ticketHtml, setTicketHtml] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [previewLoading, setPreviewLoading] = useState(true);
  const [ticketReady, setTicketReady] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [closing, setClosing] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(onClose, 220);
  }, [onClose]);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const opener = document.activeElement;
    document.body.style.overflow = 'hidden';
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [requestClose]);

  useEffect(() => {
    const controller = new AbortController();
    setTicketHtml('');
    setPreviewError('');
    setPreviewLoading(true);
    setTicketReady(false);

    const loadTicketPreview = async () => {
      try {
        const response = await fetch(apiUrl(`/api/tickets/${encodeURIComponent(reference)}/preview`), {
          credentials: 'include',
          headers: { Accept: 'text/html' },
          signal: controller.signal
        });
        const contentType = response.headers.get('content-type') || '';
        if (!response.ok) {
          let message = 'The ticket preview could not be loaded.';
          if (contentType.includes('json')) {
            const payload = await response.json();
            if (typeof payload.message === 'string') message = payload.message;
          }
          throw new Error(message);
        }
        if (!contentType.includes('text/html')) {
          throw new Error('The ticket preview returned an unexpected response.');
        }
        const html = await response.text();
        const baseUrl = new URL(apiUrl('/'), window.location.href).href
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;');
        const previewFit = `<style>
          html, body { width: 100%; height: 100%; min-height: 0; margin: 0; padding: 0; overflow: hidden; background: #101319; }
          body { display: grid; place-items: center; }
          .preview { position: relative; display: block; margin: auto; gap: 0; }
          .ticket { position: absolute; top: 0; left: 0; width: 440px; max-width: none; margin: 0; transform-origin: top left; }
          .ticket-actions { display: none; }
        </style>
        <script>
          (() => {
            const fitTicket = () => {
              const ticket = document.querySelector('.ticket');
              const preview = document.querySelector('.preview');
              if (!ticket || !preview) return;
              ticket.style.transform = 'none';
              const width = ticket.offsetWidth;
              const height = ticket.offsetHeight;
              if (!width || !height) return;
              const scale = Math.min(1, window.innerWidth / width, window.innerHeight / height);
              ticket.style.transform = 'scale(' + scale + ')';
              preview.style.width = (width * scale) + 'px';
              preview.style.height = (height * scale) + 'px';
            };
            window.addEventListener('resize', fitTicket);
            window.addEventListener('load', fitTicket);
            new ResizeObserver(fitTicket).observe(document.documentElement);
            fitTicket();
          })();
        </script>`;
        const htmlWithApiBase = html.replace(/<\/head>/i, `<base href="${baseUrl}">${previewFit}</head>`);
        setTicketHtml(htmlWithApiBase);
      } catch (reason) {
        if (controller.signal.aborted) return;
        setPreviewError(reason instanceof Error ? reason.message : 'The ticket preview could not be loaded.');
      } finally {
        if (!controller.signal.aborted) setPreviewLoading(false);
      }
    };

    void loadTicketPreview();
    return () => controller.abort();
  }, [reference, retryCount]);

  const downloadTicket = async () => {
    setDownloading(true);
    setDownloadError('');
    try {
      const response = await fetch(apiUrl(`/api/tickets/${encodeURIComponent(reference)}/download`), {
        credentials: 'include',
        headers: { Accept: 'application/pdf' }
      });
      if (!response.ok) {
        let message = 'The ticket PDF could not be downloaded.';
        if ((response.headers.get('content-type') || '').includes('json')) {
          const payload = await response.json();
          if (typeof payload.message === 'string') message = payload.message;
        }
        throw new Error(message);
      }
      if (!(response.headers.get('content-type') || '').includes('application/pdf')) {
        throw new Error('The ticket download returned an unexpected file.');
      }

      const blobUrl = URL.createObjectURL(await response.blob());
      const disposition = response.headers.get('content-disposition') || '';
      const filename = /filename="?([^";]+)"?/i.exec(disposition)?.[1]
        || `mk-ticket-${reference.replace(/[^A-Z0-9-]/gi, '')}.pdf`;
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch (reason) {
      setDownloadError(reason instanceof Error ? reason.message : 'The ticket PDF could not be downloaded.');
    } finally {
      setDownloading(false);
    }
  };

  return <div
    className={`ticket-modal-backdrop${closing ? ' is-closing' : ''}`}
    onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}
  >
    <section className="ticket-preview-modal" role="dialog" aria-modal="true" aria-labelledby="ticket-preview-title" aria-busy={previewLoading}>
      <header className="ticket-preview-header">
        <h2 id="ticket-preview-title">Your ticket</h2>
        <button ref={closeButtonRef} className="ticket-preview-close" type="button" onClick={requestClose} aria-label="Close ticket preview"><X size={20} /></button>
      </header>
      <div className={`ticket-preview-stage${ticketReady ? ' is-revealed' : ''}`}>
        <div className="ticket-preview-flipper">
          <div className="ticket-preview-face ticket-preview-cover" aria-live="polite">
            <span className="ticket-preview-mark"><TicketCheck size={30} /></span>
            <span className="section-kicker">MK JOURNEYS</span>
            <strong>{previewLoading ? 'Preparing your ticket' : 'Ticket preview unavailable'}</strong>
            <p>{previewLoading ? 'Loading your original secure digital ticket…' : previewError}</p>
            {previewError && <button className="ticket-preview-retry" type="button" onClick={() => setRetryCount((count) => count + 1)}>Try again</button>}
          </div>
          <div className="ticket-preview-face ticket-preview-document">
            {ticketHtml && <iframe
              title={`MK JOURNEYS ticket preview for ${reference}`}
              srcDoc={ticketHtml}
              sandbox="allow-scripts allow-same-origin allow-modals"
              onLoad={() => setTicketReady(true)}
            />}
          </div>
        </div>
      </div>
      <div className="ticket-preview-download">
        {downloadError && <p className="ticket-download-error" role="alert">{downloadError}</p>}
        <button className="button ticket-download-button" type="button" onClick={downloadTicket} disabled={downloading}>
          {downloading ? 'Preparing download…' : 'Download your ticket'} <ArrowDown size={17} />
        </button>
      </div>
    </section>
  </div>;
}

function ProfilePage({ user, authReady, authError, onNavigate, onLogout, onUserUpdate }: { user: Customer | null; authReady: boolean; authError: string; onNavigate: (path: string) => void; onLogout: () => void; onUserUpdate: (user: Customer) => void }) {
  const [bookings, setBookings] = useState<Array<Record<string, unknown>>>([]);
  const [bookingsLoading, setBookingsLoading] = useState(true);
  const [bookingError, setBookingError] = useState('');
  const [profileError, setProfileError] = useState('');
  const [ticketPreviewReference, setTicketPreviewReference] = useState<string | null>(null);
  const [cancellationPending, setCancellationPending] = useState<string | null>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [saving, setSaving] = useState(false);
  const userId = user?.id;
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setBookings([]);
    setBookingError('');
    setBookingsLoading(Boolean(userId));
    if (!userId) {
      setBookingsLoading(false);
      return () => {
        active = false;
        controller.abort();
      };
    }
    const loadBookings = async () => {
      try {
        const result = await api<unknown>('/api/bookings/my-bookings', { signal: controller.signal });
        if (active) setBookings(parseProfileBookings(result));
      } catch (reason) {
        if (active && !controller.signal.aborted) {
          setBookingError(reason instanceof Error ? reason.message : 'Unable to load bookings.');
        }
      } finally {
        if (active) setBookingsLoading(false);
      }
    };
    void loadBookings();
    return () => {
      active = false;
      controller.abort();
    };
  }, [userId]);
  const closeTicketPreview = useCallback(() => setTicketPreviewReference(null), []);
  if (!authReady) return <main className="subpage-shell"><div className="content-wrap profile-wrap"><p className="profile-lead" role="status">Loading your account…</p></div></main>;
  if (!user) return <AccessPrompt onNavigate={onNavigate} error={authError} />;
  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setSaving(true); setProfileError('');
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<unknown>('/api/profile', { method: 'PUT', body: JSON.stringify({ name: form.get('name'), phone: form.get('phone') }) });
      if (
        !isRecord(result) ||
        !isRecord(result.profile) ||
        result.profile.id !== user.id ||
        typeof result.profile.name !== 'string' ||
        typeof result.profile.email !== 'string' ||
        typeof result.profile.phone !== 'string'
      ) {
        throw new Error('Profile update returned invalid data. Please reload and try again.');
      }
      onUserUpdate({ ...user, name: result.profile.name, email: result.profile.email, phone: result.profile.phone });
      setEditingProfile(false);
    } catch (reason) { setProfileError(reason instanceof Error ? reason.message : 'Profile could not be updated.'); }
    finally { setSaving(false); }
  };
  const requestCancellation = async (reference: string) => {
    setBookingError('');
    setCancellationPending(reference);
    try {
      const result = await api<unknown>(`/api/bookings/${encodeURIComponent(reference)}/cancel`, { method: 'POST', body: JSON.stringify({}) });
      if (!isRecord(result) || !isRecord(result.booking) || typeof result.booking.status !== 'string') {
        throw new Error('Cancellation request returned invalid data. Please reload and try again.');
      }
      const status = result.booking.status;
      setBookings((items) => items.map((item) => item.reference === reference ? { ...item, status } : item));
    } catch (reason) { setBookingError(reason instanceof Error ? reason.message : 'Cancellation request could not be submitted.'); }
    finally { setCancellationPending(null); }
  };
  return <main className="subpage-shell"><div className="content-wrap profile-wrap"><div className="section-kicker">YOUR ACCOUNT</div><h1>Welcome back, {user.name.split(' ')[0]}.</h1><p className="profile-lead">Your details and booking requests, all in one place.</p>
    <div className="profile-grid">
      <section className="profile-card">
        <div className="profile-avatar">{user.name.slice(0,1).toUpperCase()}</div><div><h2>{user.name}</h2><p>{user.email}</p>{user.phone && <p>{user.phone}</p>}</div><span className="verified-badge"><BadgeCheck size={15} /> Customer</span>
        <button className="outline-button" onClick={() => { setProfileError(''); setEditingProfile((editing) => !editing); }}>{editingProfile ? 'Cancel edit' : 'Edit profile'}</button><button className="outline-button" onClick={onLogout}>Sign out</button>
        {profileError && <div className="inline-error" role="alert">{profileError}</div>}
        {editingProfile && <form className="site-form profile-edit-form" onSubmit={saveProfile} aria-busy={saving}><label>Full name<input name="name" required maxLength={100} defaultValue={user.name} /></label><label>Mobile number<input name="phone" type="tel" required maxLength={20} defaultValue={user.phone || ''} /></label><button className="button" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save profile'} <Check size={15} /></button></form>}
      </section>
      <section className="profile-bookings" aria-busy={bookingsLoading}>
        <div className="profile-section-title"><div><div className="section-kicker">BOOKING HISTORY</div><h2>Your requests</h2></div><button className="inline-link" onClick={() => onNavigate('/seats')}>New request <ArrowRight size={16} /></button></div>
        {bookingError && <div className="inline-error" role="alert">{bookingError}</div>}
        {bookingsLoading ? <div className="profile-empty" role="status">Loading your booking requests…</div> : bookings.length ? bookings.map((booking) => {
          const reference = String(booking.reference || booking.id);
          const status = String(booking.status || 'PENDING');
          const seats = Array.isArray(booking.seats) ? booking.seats.join(', ') : '';
          return <article className="profile-booking-item" key={reference}>
            <div className="booking-row">
              <span className="booking-row-icon"><BusFront size={24} /></span>
              <span className="booking-details"><strong>{reference}</strong><small>{seats ? `Seats ${seats}` : 'Strangers Trip booking request'}</small></span>
              <span className={`status-label status-${status.toLowerCase().replaceAll('_', '-')}`}>{status.replaceAll('_',' ')}</span>
            </div>
            <div className="booking-actions">
              <button className="booking-action-button" type="button" onClick={() => onNavigate(`/booking/${encodeURIComponent(reference)}`)}>View Status <ChevronRight size={16} /></button>
              {booking.ticketAvailable === true && <button className="booking-action-button" type="button" onClick={() => setTicketPreviewReference(reference)}>Get Ticket <TicketCheck size={16} /></button>}
              {['PENDING','UNDER_REVIEW','CONFIRMED'].includes(status) && <button className="booking-action-button cancel-link" type="button" disabled={cancellationPending !== null} onClick={() => requestCancellation(reference)}>{cancellationPending === reference ? 'Requesting cancellation…' : 'Request Cancellation'} <X size={15} /></button>}
            </div>
          </article>;
        }) : !bookingError && <div className="profile-empty"><TicketCheck size={24} /><p>Your booking requests will appear here.</p><button className="inline-link" onClick={() => onNavigate('/seats')}>Choose seats <ArrowRight size={16} /></button></div>}
      </section>
    </div>
    {ticketPreviewReference && <TicketPreviewModal reference={ticketPreviewReference} onClose={closeTicketPreview} />}
  </div></main>;
}

function AccessPrompt({ onNavigate, error }: { onNavigate: (path: string) => void; error?: string }) {
  return <main className="subpage-shell"><div className="access-prompt"><span className="status-icon"><LockKeyhole /></span><div className="section-kicker">ACCOUNT ACCESS</div><h1>Sign in to continue</h1><p>Your account is required to view personal booking information.</p>{error && <div className="inline-error" role="alert">{error}</div>}<button className="button" onClick={() => onNavigate('/login')}>Sign in <ArrowRight size={17} /></button></div></main>;
}

function AdminPage({ route, onNavigate, user, onLogout, onUserUpdate }: {
  route: RouteState;
  onNavigate: (path: string) => void;
  user: Customer | null;
  onLogout: () => void | Promise<void>;
  onUserUpdate: (user: Customer) => void;
}) {
  const [stats, setStats] = useState<Record<string, unknown> | null>(null);
  const [records, setRecords] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [pendingId, setPendingId] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [pageInfo, setPageInfo] = useState<{ page: number; pageSize: number; total: number } | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const requestedSection = route.path.split('/')[2] || 'dashboard';
  const section = requestedSection === 'trips' ? 'dashboard' : requestedSection;
  const navigateAdmin = (path: string) => {
    if (settingsDirty && !window.confirm('You have unsaved settings. Leave this page and discard them?')) return;
    setSettingsDirty(false);
    onNavigate(path);
  };
  const updateAdminProfile = (profile: AdminSecurityData['profile']) => {
    if (user) onUserUpdate({ ...user, ...profile });
  };
  useEffect(() => {
    if (section !== 'settings') setSettingsDirty(false);
    setPage(1);
  }, [section]);
  const endpoints: Record<string, { url: string; key: string; title: string; paginated?: boolean }> = {
    bookings: { url: '/api/admin/bookings', key: 'bookings', title: 'Booking requests', paginated: true },
    passengers: { url: '/api/admin/passengers', key: 'passengers', title: 'Passengers', paginated: true },
    seats: { url: '/api/admin/seats', key: 'seats', title: 'Seat allocation' },
    reports: { url: '/api/admin/reports', key: 'reports', title: 'Reports' },
    'activity-logs': { url: '/api/admin/activity-logs', key: 'logs', title: 'Activity log', paginated: true },
    payments: { url: '/api/admin/payments', key: 'payments', title: 'Manual payment records', paginated: true },
  };
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setRecords([]);
    setStats(null);
    setPageInfo(null);
    if (section === 'dashboard') {
      setLoading(true);
      api<unknown>('/api/admin/dashboard', { signal: controller.signal }).then((result) => {
        if (!isRecord(result) || !isRecord(result.dashboard)) {
          throw new Error('Dashboard returned an invalid response. Please reload and try again.');
        }
        setStats(result.dashboard);
      }).catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Unable to load the dashboard.');
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
      return () => controller.abort();
    }
    const config = endpoints[section];
    if (!config) {
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);
    const params = new URLSearchParams({ page: String(page), pageSize: '50' });
    if (section === 'passengers' && query.trim()) params.set('q', query.trim());
    const url = config.paginated ? `${config.url}?${params.toString()}` : config.url;
    api<unknown>(url, { signal: controller.signal }).then((result) => {
      const parsed = parseAdminListResponse(result, config.key, config.title, Boolean(config.paginated));
      setRecords(parsed.records);
      setPageInfo(parsed.pageInfo);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : `Unable to load ${config.title.toLowerCase()}.`);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [route.path, section, page, query]);
  const updateBooking = async (id: string, status: 'CONFIRMED' | 'REJECTED' | 'CANCELLED' | 'REFUND_PENDING' | 'REFUNDED') => {
    setPendingId(id); setError('');
    try {
      await api(`/api/admin/bookings/${encodeURIComponent(id)}/status`, { method: 'PUT', body: JSON.stringify({ status }) });
      setRecords((items) => items.map((item) => String(item.id) === id ? { ...item, status } : item));
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The booking status could not be updated.'); }
    finally { setPendingId(''); }
  };
  const updatePayment = async (reference: string, status: PaymentStatus) => {
    setPendingId(reference); setError('');
    try {
      const result = await api<{ payment: Record<string, unknown> }>(`/api/admin/payments/${encodeURIComponent(reference)}/status`, {
        method: 'PUT',
        body: JSON.stringify({ status })
      });
      if (!isRecord(result) || !isRecord(result.payment) || !isPaymentStatus(result.payment.status) ||
        !Array.isArray(result.payment.allowedTransitions) ||
        result.payment.allowedTransitions.some((nextStatus) => !isPaymentStatus(nextStatus))) {
        throw new Error('The payment service returned an invalid response. Please reload and try again.');
      }
      setRecords((items) => items.map((item) => String(item.bookingReference) === reference
        ? { ...item, ...result.payment }
        : item));
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Payment status could not be updated.'); }
    finally { setPendingId(''); }
  };
  const updateSeat = async (number: number, enabled: boolean) => {
    const id = String(number);
    setPendingId(id); setError('');
    try {
      const result = await api<{ seat: Record<string, unknown> }>(`/api/admin/seats/${number}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled })
      });
      setRecords((items) => items.map((item) => Number(item.number) === number ? { ...item, ...result.seat } : item));
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Seat availability could not be updated.'); }
    finally { setPendingId(''); }
  };
  const config = endpoints[section];
  const fieldMap: Record<string, string[]> = {
    bookings: ['reference', 'customerName', 'seats', 'status', 'createdAt'],
    passengers: ['name', 'email', 'phone', 'seatNumber', 'bookingStatus', 'bookingReference'],
    seats: ['number', 'status', 'enabled', 'bookingReference'],
    payments: ['bookingReference', 'status', 'verifiedAt'],
    'activity-logs': ['actor', 'action', 'recordType', 'recordId', 'createdAt'],
    reports: ['name', 'description'],
  };
  const displayFields = config ? fieldMap[section] || Object.keys(records[0] || {}).slice(0, 5) : [];
  const downloadCsv = async () => {
    const scope = section === 'reports' ? 'summary' : 'passengers';
    const params = new URLSearchParams({ format: 'csv', scope });
    if (scope === 'passengers' && query.trim()) params.set('q', query.trim());
    try {
      const response = await fetch(apiUrl(`/api/admin/reports/export?${params.toString()}`), { credentials: 'include' });
      if (!response.ok) throw new Error('Report export is unavailable.');
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = scope === 'summary' ? 'mk-journeys-reports.csv' : 'mk-journeys-passengers.csv';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Report export failed.'); }
  };
  return <main className="subpage-shell"><div className="content-wrap admin-wrap"><div className="admin-page-heading"><div><div className="section-kicker">PRIVATE WORKSPACE</div><h1>{section === 'settings' ? 'Settings' : section === 'scan' ? 'Scan Passenger Ticket' : section === 'dashboard' ? 'Admin dashboard' : config?.title || 'Admin tools'}</h1><p className="profile-lead">{section === 'settings' ? 'Manage your website configuration and business operations.' : section === 'scan' ? 'Verify passenger tickets against current booking and payment records.' : section === 'dashboard' ? 'Booking activity and seat allocation overview.' : 'Manage MK JOURNEYS booking operations.'}</p></div><div className="admin-profile-actions"><span className="admin-profile-label"><UserRound size={15} />{user?.name || 'Admin'}</span><button type="button" className={`admin-settings-shortcut ${section === 'settings' ? 'active' : ''}`} onClick={() => navigateAdmin('/admin/settings')} aria-label="Settings" title="Settings"><Settings size={17} /></button><button type="button" className="admin-logout-button" onClick={() => { if (!settingsDirty || window.confirm('You have unsaved settings. Leave this page and discard them?')) void onLogout(); }} aria-label="Log out of admin" title="Logout"><LogOut size={17} /></button></div></div>{error ? <div className="inline-error" role="alert">{error}</div> : null}
    <nav className="admin-nav" aria-label="Administrator sections">{[['dashboard','Dashboard'],['bookings','Bookings'],['passengers','Passengers'],['scan','Tickets'],['seats','Seats'],['payments','Payments'],['reports','Reports'],['activity-logs','Activity']].map(([path,label]) => <button className={section === path ? 'active' : ''} key={path} onClick={() => navigateAdmin(`/admin/${path}`)}>{label}</button>)}</nav>
    {section === 'scan' ? <React.Suspense fallback={<div className="admin-empty">Opening ticket scanner…</div>}><AdminTicketScanner /></React.Suspense> : section === 'dashboard' ? loading ? <div className="admin-empty" role="status">Loading dashboard…</div> : <div className="admin-stat-grid">{[['Booking requests','totalBookings'],['Pending review','pendingBookings'],['Confirmed','confirmedBookings'],['Cancelled','cancelledBookings'],['Seats booked','allocatedSeats'],['Available seats','availableSeats'],['Temporarily locked','lockedSeats'],['Disabled seats','unavailableSeats']].map(([label,key]) => <div className="admin-stat" key={key}><span>{label}</span><strong>{stats ? String(stats[key] ?? '—') : '—'}</strong></div>)}</div> : section === 'settings' ? <AdminSettingsPage onDirtyChange={setSettingsDirty} onProfileUpdated={updateAdminProfile} /> :
      <section className="admin-data-card"><div className="admin-data-heading"><div><div className="section-kicker">MANAGEMENT</div><h2>{config?.title || 'Admin tools'}</h2></div>{['reports','passengers'].includes(section) && <button className="outline-button" onClick={downloadCsv}>{section === 'reports' ? 'Export reports CSV' : 'Export passenger CSV'}</button>}</div>
        {section === 'passengers' && <label className="admin-search">Search passengers<input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Search name, email or phone" /></label>}
        {loading ? <div className="admin-empty" role="status">Loading {config?.title.toLowerCase() || 'dashboard'}…</div> : records.length && section !== 'settings' ? <div className="admin-table-scroll"><table className="admin-table"><thead><tr>{displayFields.map((field) => <th key={field}>{field.replace(/[A-Z]/g, (letter) => ` ${letter}`).replace(/^./, (letter) => letter.toUpperCase())}</th>)}{['bookings','payments','seats'].includes(section) && <th>Actions</th>}</tr></thead><tbody>{records.map((record, index) => {
          const recordId = String(record.id || record.reference || index);
          const paymentReference = String(record.bookingReference);
          return <tr key={recordId}>
            {displayFields.map((field) => <td key={field}>{Array.isArray(record[field]) ? (record[field] as unknown[]).join(', ') : String(record[field] ?? '—')}</td>)}
            {section === 'bookings' && <td className="admin-actions">{['PENDING','UNDER_REVIEW'].includes(String(record.status)) && <><button disabled={pendingId === recordId} onClick={() => updateBooking(recordId, 'CONFIRMED')}>Approve</button><button disabled={pendingId === recordId} onClick={() => updateBooking(recordId, 'REJECTED')}>Reject</button></>}{record.status === 'CANCELLATION_REQUESTED' && <><button disabled={pendingId === recordId} onClick={() => updateBooking(recordId, 'CONFIRMED')}>Restore booking</button><button disabled={pendingId === recordId} onClick={() => updateBooking(recordId, 'CANCELLED')}>Cancel booking</button></>}{record.status === 'CANCELLED' && <button disabled={pendingId === recordId} onClick={() => updateBooking(recordId, 'REFUND_PENDING')}>Start refund</button>}{record.status === 'REFUND_PENDING' && <button disabled={pendingId === recordId} onClick={() => updateBooking(recordId, 'REFUNDED')}>Mark refunded</button>}{typeof record.whatsAppUrl === 'string' && <a href={record.whatsAppUrl} target="_blank" rel="noreferrer">Open WhatsApp</a>}</td>}
            {section === 'payments' && <td className="admin-actions">{Array.isArray(record.allowedTransitions) && record.allowedTransitions.filter(isPaymentStatus).map((nextStatus) => <button key={nextStatus} disabled={pendingId === paymentReference} onClick={() => updatePayment(paymentReference, nextStatus)}>{paymentActionLabels[nextStatus]}</button>)}</td>}
            {section === 'seats' && <td className="admin-actions">{record.status === 'AVAILABLE' && <button disabled={pendingId === String(record.number)} onClick={() => updateSeat(Number(record.number), false)}>Disable seat</button>}{record.status === 'UNAVAILABLE' && <button disabled={pendingId === String(record.number)} onClick={() => updateSeat(Number(record.number), true)}>Enable seat</button>}</td>}
          </tr>;
        })}</tbody></table></div> : !error && <div className="admin-empty">No records to display.</div>}
        {pageInfo && (pageInfo.total > pageInfo.pageSize || pageInfo.page > 1) && <nav className="admin-pagination" aria-label="Table pages">
          <button type="button" className="outline-button" disabled={pageInfo.page <= 1 || loading} onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous</button>
          <span>Page {pageInfo.page} of {Math.max(1, Math.ceil(pageInfo.total / pageInfo.pageSize))} · {pageInfo.total} records</span>
          <button type="button" className="outline-button" disabled={pageInfo.page * pageInfo.pageSize >= pageInfo.total || loading} onClick={() => setPage((current) => current + 1)}>Next</button>
        </nav>}
      </section>}
    <div className="admin-callout"><LockKeyhole size={18} /><div><strong>Administrator access is protected.</strong><p>All management data and status changes are verified by the server. Passenger identity numbers are not displayed.</p></div><button className="outline-button" onClick={() => onNavigate('/admin/login')}>Admin sign in</button></div>
  </div></main>;
}

type AdminSettings = {
  companyName: string;
  websiteName: string;
  contactEmail: string;
  contactPhone: string;
  whatsappPhone: string;
  logoDataUrl: string;
  maintenanceMode: boolean;
  bookingsEnabled: boolean;
  announcementMessage: string;
  maxPassengersPerBooking: number;
  seatLockMinutes: number;
  allowCancellationRequests: boolean;
  cancellationPolicy: string;
  ticketFooter: string;
};

type AdminSecurityData = {
  profile: { id: string; name: string; email: string; phone: string };
  sessions: Array<{ id: string; createdAt: string; expiresAt: string; current: boolean }>;
  loginHistory: Array<{ createdAt: string }>;
  capabilities: {
    sessionTimeoutHours: number;
    twoFactorAuthentication: boolean;
    failedLoginHistory: boolean;
  };
};

type SettingsCategory = 'general' | 'booking' | 'payment' | 'ticket' | 'security';

function AdminSettingsPage({ onDirtyChange, onProfileUpdated }: {
  onDirtyChange: (dirty: boolean) => void;
  onProfileUpdated: (profile: AdminSecurityData['profile']) => void;
}) {
  const [settings, setSettings] = useState<AdminSettings | null>(null);
  const [savedSettings, setSavedSettings] = useState<AdminSettings | null>(null);
  const [category, setCategory] = useState<SettingsCategory>('general');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [security, setSecurity] = useState<AdminSecurityData | null>(null);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [securityError, setSecurityError] = useState('');
  const [securityMessage, setSecurityMessage] = useState('');
  const [profileName, setProfileName] = useState('');
  const [profilePhone, setProfilePhone] = useState('');
  const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const dirty = Boolean(settings && savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings));

  useEffect(() => {
    let active = true;
    api<{ settings: AdminSettings }>('/api/admin/settings')
      .then((result) => {
        if (!active) return;
        setSettings(result.settings);
        setSavedSettings(result.settings);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Settings could not be loaded.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  useEffect(() => {
    if (!dirty) return;
    const warnBeforeLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeLeave);
    return () => window.removeEventListener('beforeunload', warnBeforeLeave);
  }, [dirty]);

  useEffect(() => {
    if (category !== 'security') return;
    let active = true;
    setSecurityLoading(true);
    setSecurityError('');
    api<AdminSecurityData>('/api/admin/security')
      .then((result) => {
        if (!active) return;
        setSecurity(result);
        setProfileName(result.profile.name);
        setProfilePhone(result.profile.phone);
      })
      .catch((reason: unknown) => {
        if (active) setSecurityError(reason instanceof Error ? reason.message : 'Security information could not be loaded.');
      })
      .finally(() => { if (active) setSecurityLoading(false); });
    return () => { active = false; };
  }, [category]);

  const updateSetting = <K extends keyof AdminSettings>(key: K, value: AdminSettings[K]) => {
    setSettings((current) => current ? { ...current, [key]: value } : current);
    setMessage('');
    setError('');
  };

  const saveSettings = async () => {
    if (!settings) return;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const result = await api<{ settings: AdminSettings }>('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify(settings)
      });
      setSettings(result.settings);
      setSavedSettings(result.settings);
      setMessage('Settings saved successfully.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Settings could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  const resetSettings = () => {
    if (!savedSettings) return;
    if (dirty && !window.confirm('Reset unsaved changes and restore the last saved settings?')) return;
    setSettings(savedSettings);
    setError('');
    setMessage('Unsaved changes were discarded.');
  };

  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSecurityError('');
    setSecurityMessage('');
    try {
      const result = await api<{ profile: AdminSecurityData['profile'] }>('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({ name: profileName, phone: profilePhone })
      });
      setSecurity((current) => current ? { ...current, profile: result.profile } : current);
      onProfileUpdated(result.profile);
      setSecurityMessage('Administrator profile updated.');
    } catch (reason) {
      setSecurityError(reason instanceof Error ? reason.message : 'Profile could not be updated.');
    }
  };

  const changePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSecurityError('');
    setSecurityMessage('');
    try {
      await api('/api/admin/security/password', {
        method: 'POST',
        body: JSON.stringify(passwordForm)
      });
      setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
      setSecurity((current) => current ? {
        ...current,
        sessions: current.sessions.filter((session) => session.current)
      } : current);
      setSecurityMessage('Password updated. Other active sessions have been signed out.');
    } catch (reason) {
      setSecurityError(reason instanceof Error ? reason.message : 'Password could not be changed.');
    }
  };

  const revokeSession = async (sessionId: string) => {
    if (!window.confirm('Revoke this session? The device will need to sign in again.')) return;
    setSecurityError('');
    setSecurityMessage('');
    try {
      await api(`/api/admin/security/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      setSecurity((current) => current ? {
        ...current,
        sessions: current.sessions.filter((session) => session.id !== sessionId)
      } : current);
      setSecurityMessage('Session revoked.');
    } catch (reason) {
      setSecurityError(reason instanceof Error ? reason.message : 'Session could not be revoked.');
    }
  };

  const categories: Array<{ id: SettingsCategory; label: string; icon: React.ReactNode; description: string }> = [
    { id: 'general', label: 'General / Business Settings', icon: <Building2 size={16} />, description: 'Company information and website controls.' },
    { id: 'booking', label: 'Booking Settings', icon: <CalendarDays size={16} />, description: 'Booking limits and cancellation requests.' },
    { id: 'payment', label: 'Payment Settings', icon: <CreditCard size={16} />, description: 'Manual payment workflow and verification.' },
    { id: 'ticket', label: 'Ticket Settings', icon: <Ticket size={16} />, description: 'Ticket footer, customer support and verification status.' },
    { id: 'security', label: 'Security Settings', icon: <ShieldCheck size={16} />, description: 'Admin profile, sessions and account security.' }
  ];

  if (loading) return <div className="admin-settings-loading" role="status">Loading saved settings…</div>;
  if (!settings || !savedSettings) return <div className="inline-error" role="alert">{error || 'Settings are unavailable.'}</div>;

  return <section className="admin-settings">
    <div className="admin-settings-tabs" role="tablist" aria-label="Settings categories">
      {categories.map((item) => <button
        type="button"
        role="tab"
        aria-selected={category === item.id}
        className={category === item.id ? 'active' : ''}
        key={item.id}
        onClick={() => setCategory(item.id)}
      >{item.icon}<span>{item.label}</span></button>)}
    </div>
    <div className="admin-settings-content">
      <div className="admin-settings-main">
        <div className="admin-settings-section-heading">
          <div><div className="section-kicker">SETTINGS CATEGORY</div><h2>{categories.find((item) => item.id === category)?.label}</h2><p>{categories.find((item) => item.id === category)?.description}</p></div>
          <div className={`settings-save-state ${dirty ? 'is-dirty' : ''}`} role="status"><span />{dirty ? 'Unsaved changes' : 'All changes saved'}</div>
        </div>
        {error && <div className="inline-error" role="alert">{error}</div>}
        {message && <div className="settings-feedback is-success" role="status">{message}</div>}

        {category === 'general' && <div className="settings-form-grid">
          <section className="settings-card">
            <div className="settings-card-heading settings-company-heading"><div><h3>Company information</h3><p>Branding used by the website and generated tickets.</p></div><div className="settings-logo-preview">{settings.logoDataUrl ? <img src={settings.logoDataUrl} alt={`${settings.companyName} logo preview`} /> : <span className="settings-logo-fallback">MK<span>.</span></span>}<strong>{settings.companyName}</strong></div></div>
            <div className="settings-field-grid">
              <label>Company name<input value={settings.companyName} maxLength={100} onChange={(event) => updateSetting('companyName', event.target.value)} /></label>
              <label>Website name<input value={settings.websiteName} maxLength={100} onChange={(event) => updateSetting('websiteName', event.target.value)} /></label>
            </div>
          </section>
          <section className="settings-card">
            <div className="settings-card-heading"><div><h3>Contact details</h3><p>Customer-facing contact information.</p></div></div>
            <div className="settings-field-grid">
              <label>Contact email<input type="email" value={settings.contactEmail} maxLength={254} onChange={(event) => updateSetting('contactEmail', event.target.value)} /></label>
              <label>Contact phone<input type="tel" value={settings.contactPhone} maxLength={20} onChange={(event) => updateSetting('contactPhone', event.target.value)} /></label>
              <label className="settings-field-span">WhatsApp Business number<input type="tel" value={settings.whatsappPhone} maxLength={20} onChange={(event) => updateSetting('whatsappPhone', event.target.value)} /></label>
            </div>
          </section>
          <section className="settings-card">
            <div className="settings-card-heading"><div><h3>Website settings</h3><p>Booking availability is enforced by the API.</p></div></div>
            <label className="settings-toggle"><span><strong>Maintenance mode</strong><small>Temporarily stop new booking requests.</small></span><input type="checkbox" checked={settings.maintenanceMode} onChange={(event) => updateSetting('maintenanceMode', event.target.checked)} /><i /></label>
            <label className="settings-toggle"><span><strong>Enable new bookings</strong><small>Allow customers to select seats and submit requests.</small></span><input type="checkbox" checked={settings.bookingsEnabled} onChange={(event) => updateSetting('bookingsEnabled', event.target.checked)} /><i /></label>
            <label className="settings-message-field">Announcement message<textarea value={settings.announcementMessage} maxLength={200} rows={3} onChange={(event) => updateSetting('announcementMessage', event.target.value)} /><small>{settings.announcementMessage.length} / 200 characters</small></label>
          </section>
        </div>}

        {category === 'booking' && <div className="settings-form-grid">
          <section className="settings-card">
            <div className="settings-card-heading"><div><h3>Booking limits</h3><p>These limits are validated by the booking API.</p></div></div>
            <div className="settings-field-grid">
              <label>Maximum passengers per booking<input type="number" min={1} max={21} value={settings.maxPassengersPerBooking} onChange={(event) => updateSetting('maxPassengersPerBooking', Number(event.target.value))} /><small>Between 1 and 21 seats.</small></label>
              <label>Temporary seat-lock duration (minutes)<input type="number" min={1} max={30} value={settings.seatLockMinutes} onChange={(event) => updateSetting('seatLockMinutes', Number(event.target.value))} /><small>Existing locks expire at their original deadline.</small></label>
            </div>
          </section>
          <section className="settings-card">
            <div className="settings-card-heading"><div><h3>Booking approvals</h3><p>Manual review is part of the current payment and ticket workflow.</p></div></div>
            <div className="settings-readonly-row"><span><strong>Admin approval required</strong><small>Booking requests remain pending until an administrator reviews them.</small></span><span className="settings-status-pill">Required</span></div>
            <div className="settings-readonly-row"><span><strong>New customer bookings</strong><small>Manage booking availability under General / Business Settings.</small></span><span className={`settings-status-pill ${settings.bookingsEnabled ? 'is-positive' : 'is-muted'}`}>{settings.bookingsEnabled ? 'Enabled' : 'Disabled'}</span></div>
          </section>
          <section className="settings-card">
            <div className="settings-card-heading"><div><h3>Cancellation requests</h3><p>Customers can request cancellation for eligible bookings.</p></div></div>
            <label className="settings-toggle"><span><strong>Allow cancellation requests</strong><small>When disabled, the API rejects customer cancellation requests.</small></span><input type="checkbox" checked={settings.allowCancellationRequests} onChange={(event) => updateSetting('allowCancellationRequests', event.target.checked)} /><i /></label>
            <label className="settings-message-field">Cancellation policy<textarea value={settings.cancellationPolicy} maxLength={500} rows={3} onChange={(event) => updateSetting('cancellationPolicy', event.target.value)} /><small>{settings.cancellationPolicy.length} / 500 characters</small></label>
          </section>
          <section className="settings-card settings-info-card"><Check size={18} /><p>Passenger uniqueness, seat-lock ownership, capacity checks and duplicate-booking protection remain enforced by the existing server workflow.</p></section>
        </div>}

        {category === 'payment' && <div className="settings-form-grid">
          <section className="settings-card settings-workflow-card"><div className="settings-workflow-icon"><CreditCard size={20} /></div><div><div className="section-kicker">ACTIVE WORKFLOW</div><h3>Manual payment verification</h3><p>MK JOURNEYS uses manual payment reporting and administrator verification. Payments are never automatically marked as verified.</p></div><span className="settings-status-pill">Enabled</span></section>
          <section className="settings-card"><div className="settings-card-heading"><div><h3>Payment status controls</h3><p>Only authenticated administrator actions can change payment status.</p></div></div><div className="settings-status-list">{['Instructions sent', 'Payment reported', 'Verified by administrator', 'Refund pending', 'Refunded'].map((status) => <div key={status}><Check size={15} /><span>{status}</span></div>)}</div></section>
          <section className="settings-card settings-info-card"><LockKeyhole size={18} /><p>Payment methods, reminders and customer instructions are handled outside the current website payment interface. No online payment gateway or automatic verification controls are available.</p></section>
        </div>}

        {category === 'ticket' && <div className="settings-form-grid">
          <section className="settings-card">
            <div className="settings-card-heading"><div><h3>Ticket footer</h3><p>Shown on generated ticket previews and PDFs.</p></div></div>
            <label className="settings-message-field">Footer message<textarea value={settings.ticketFooter} maxLength={180} rows={3} onChange={(event) => updateSetting('ticketFooter', event.target.value)} /><small>{settings.ticketFooter.length} / 180 characters</small></label>
          </section>
          <section className="settings-card"><div className="settings-card-heading"><div><h3>Ticket access</h3><p>These service rules remain enforced by the ticket API.</p></div></div><div className="settings-status-list"><div><LockKeyhole size={15} /><span>QR verification</span><small>Always enabled</small></div><div><LockKeyhole size={15} /><span>Ticket PDF download</span><small>Payment verified</small></div></div><div className="settings-readonly-row"><span><strong>Customer support contact</strong><small>{[settings.contactPhone, settings.contactEmail].filter(Boolean).join(' · ') || 'Not set'}</small></span></div></section>
        </div>}

        {category === 'security' && <div className="settings-form-grid">
          {securityLoading && <div className="admin-settings-loading">Loading administrator security…</div>}
          {securityError && <div className="inline-error" role="alert">{securityError}</div>}
          {securityMessage && <div className="settings-feedback is-success" role="status">{securityMessage}</div>}
          {security && <>
            <section className="settings-card">
              <div className="settings-card-heading"><div><h3>Administrator profile</h3><p>Update the signed-in administrator’s name and contact phone.</p></div></div>
              <form className="settings-field-grid" onSubmit={saveProfile}>
                <label>Name<input value={profileName} maxLength={100} onChange={(event) => setProfileName(event.target.value)} /></label>
                <label>Email<input value={security.profile.email} disabled /></label>
                <label>Phone<input type="tel" value={profilePhone} maxLength={20} onChange={(event) => setProfilePhone(event.target.value)} /></label>
                <button className="button settings-inline-submit" type="submit">Save profile <Check size={15} /></button>
              </form>
            </section>
            <section className="settings-card">
              <div className="settings-card-heading"><div><h3>Change password</h3><p>Use at least 12 characters. Other active sessions will be revoked.</p></div></div>
              <form className="settings-field-grid" onSubmit={changePassword}>
                <label className="settings-field-span">Current password<input type="password" autoComplete="current-password" value={passwordForm.currentPassword} onChange={(event) => setPasswordForm({ ...passwordForm, currentPassword: event.target.value })} required /></label>
                <label>New password<input type="password" autoComplete="new-password" minLength={12} value={passwordForm.newPassword} onChange={(event) => setPasswordForm({ ...passwordForm, newPassword: event.target.value })} required /></label>
                <label>Confirm new password<input type="password" autoComplete="new-password" minLength={12} value={passwordForm.confirmPassword} onChange={(event) => setPasswordForm({ ...passwordForm, confirmPassword: event.target.value })} required /></label>
                <button className="button settings-inline-submit" type="submit">Update password <Check size={15} /></button>
              </form>
            </section>
            <section className="settings-card">
              <div className="settings-card-heading"><div><h3>Active sessions</h3><p>Only session identifiers and timestamps are shown; tokens are never exposed.</p></div><span className="settings-status-pill">{security.sessions.length} active</span></div>
              {security.sessions.length ? <div className="settings-session-list">{security.sessions.map((session) => <div className="settings-session-row" key={session.id}><div><strong>{session.current ? 'This device' : 'Signed-in device'}</strong><small>Started {new Date(session.createdAt).toLocaleString()} · Expires {new Date(session.expiresAt).toLocaleString()}</small></div>{session.current ? <span className="settings-status-pill is-positive">Current</span> : <button type="button" className="settings-text-button" onClick={() => revokeSession(session.id)}>Revoke</button>}</div>)}</div> : <p className="admin-helper">No active sessions were found.</p>}
            </section>
            <section className="settings-card">
              <div className="settings-card-heading"><div><h3>Recent successful logins</h3><p>Derived from the existing admin activity log.</p></div></div>
              {security.loginHistory.length ? <div className="settings-session-list">{security.loginHistory.map((login, index) => <div className="settings-session-row" key={`${login.createdAt}-${index}`}><strong>Administrator login</strong><small>{new Date(login.createdAt).toLocaleString()}</small></div>)}</div> : <p className="admin-helper">No successful admin login events are recorded yet.</p>}
              <div className="settings-readonly-row"><span><strong>Session timeout</strong><small>Configured by the server environment.</small></span><span className="settings-status-pill">{security.capabilities.sessionTimeoutHours} hours</span></div>
            </section>
            <section className="settings-card settings-info-card"><ShieldCheck size={18} /><p>{security.capabilities.twoFactorAuthentication ? 'Two-factor authentication is enabled.' : 'Two-factor authentication is unavailable and has not been simulated.'} {security.capabilities.failedLoginHistory ? 'Failed-login history is available.' : 'Per-admin failed-login history is not currently recorded.'}</p></section>
          </>}
        </div>}

        {['general', 'booking', 'ticket'].includes(category) && <div className="settings-actions"><span>{dirty ? 'Unsaved changes' : 'Saved settings are up to date.'}</span><button type="button" className="outline-button" disabled={!dirty || saving} onClick={resetSettings}>Reset changes</button><button type="button" className="button" disabled={!dirty || saving} onClick={saveSettings}>{saving ? 'Saving…' : 'Save changes'} <Check size={16} /></button></div>}
      </div>
    </div>
  </section>;
}

export const App: React.FC = () => {
  const [route, setRoute] = useState<RouteState>(routeNow);
  const [user, setUser] = useState<Customer | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const navigate = useCallback((path: string) => {
    const [pathname, search = ''] = path.split('?');
    if (pathname === '/#experience') {
      window.history.pushState({}, '', '/#experience');
      setRoute({ path: '/', search: '' });
      window.setTimeout(() => document.getElementById('experience')?.scrollIntoView({ behavior: 'smooth' }), 20);
      return;
    }
    window.history.pushState({}, '', path);
    setRoute({ path: pathname, search: search ? `?${search}` : '' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);
  const logout = useCallback(async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      setUser(null);
      navigate('/');
    } catch (reason) {
      setNotice({ kind: 'error', text: reason instanceof Error ? reason.message : 'Log out failed. Please try again.' });
    }
  }, [navigate]);
  useEffect(() => {
    const handlePop = () => setRoute(routeNow());
    window.addEventListener('popstate', handlePop);
    api<{ user: Customer }>('/api/auth/me')
      .then((result) => setUser(result.user))
      .catch((reason: unknown) => {
        setUser(null);
        setAuthError(reason instanceof ApiError && reason.status === 401
          ? ''
          : reason instanceof Error ? reason.message : 'Your account could not be verified. Please try again.');
      })
      .finally(() => setAuthReady(true));
    return () => window.removeEventListener('popstate', handlePop);
  }, []);
  useEffect(() => {
    if (user && authError) setAuthError('');
  }, [authError, user]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    const isProtectedAdminRoute = route.path.startsWith('/admin') && route.path !== '/admin' && route.path !== '/admin/login';
    if (authReady && isProtectedAdminRoute && user?.role !== 'ADMIN') {
      navigate(`/admin/login?next=${encodeURIComponent(route.path)}`);
    }
  }, [authReady, navigate, route.path, user]);

  const path = route.path;
  const isAuth = path === '/login' || path === '/register' || path === '/forgot-password' || path === '/reset-password' || path === '/admin/login' || path === '/admin';
  return <>
    <IntroLoader applicationReady={authReady} />
    <div className="app-root">
      {notice && <div className={`site-notice notice-${notice.kind}`} role="status">{notice.text}<button onClick={() => setNotice(null)} aria-label="Dismiss"><X size={16} /></button></div>}
      {!isAuth && <AppHeader user={user} routeKey={`${route.path}${route.search}`} onNavigate={navigate} />}
      {path === '/' && <HomePage onNavigate={navigate} />}
      {path === '/seats' && <SeatSelectionPage user={user} onNavigate={navigate} onNotice={setNotice} />}
      {(path === '/login' || path === '/register' || path === '/forgot-password' || path === '/reset-password') && <AuthPage onNavigate={navigate} onLogin={setUser} onNotice={setNotice} />}
      {path === '/admin' && <AuthPage admin onNavigate={navigate} onLogin={setUser} onNotice={setNotice} />}
      {path === '/passenger-details' && <PassengerDetailsPage user={user} onNavigate={navigate} onNotice={setNotice} />}
      {(path === '/booking' || path.startsWith('/booking/')) && <BookingPage route={route} onNavigate={navigate} />}
      {path.startsWith('/tickets/verify/') && <TicketVerificationPage token={path.slice('/tickets/verify/'.length)} />}
      {path === '/verify-email' && <VerifyEmailPage onNavigate={navigate} onNotice={setNotice} />}
      {path === '/privacy' && <PolicyPage privacy onNavigate={navigate} />}
      {path === '/terms' && <PolicyPage privacy={false} onNavigate={navigate} />}
      {path === '/profile' && <ProfilePage user={user} authReady={authReady} authError={authError} onNavigate={navigate} onUserUpdate={setUser} onLogout={logout} />}
      {path.startsWith('/admin') && path !== '/admin/login' && path !== '/admin' && authReady && user?.role === 'ADMIN' && <AdminPage route={route} onNavigate={navigate} user={user} onLogout={logout} onUserUpdate={setUser} />}
      {path === '/admin/login' && <AuthPage admin onNavigate={navigate} onLogin={setUser} onNotice={setNotice} />}
      {path !== '/seats' && path !== '/passenger-details' && path !== '/login' && path !== '/register' && path !== '/forgot-password' && path !== '/reset-password' && path !== '/verify-email' && path !== '/admin/login' && path !== '/admin' && path !== '/' && path !== '/privacy' && path !== '/terms' && !path.startsWith('/booking') && !path.startsWith('/tickets/verify/') && path !== '/profile' && !path.startsWith('/admin') && <AccessPrompt onNavigate={navigate} />}
    </div>
  </>;
};

export default App;

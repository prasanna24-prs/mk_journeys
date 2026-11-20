import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { BrowserQRCodeReader, IScannerControls } from '@zxing/browser';
import { Camera, CameraOff, Check, CircleAlert, RotateCcw, ScanLine, Search, ShieldCheck } from 'lucide-react';
import { apiUrl } from '../services/api';

type ScanStatus =
  | 'VALID'
  | 'PAYMENT_PENDING'
  | 'BOOKING_PENDING'
  | 'CANCELLED'
  | 'REVOKED'
  | 'INVALID_QR_CODE'
  | 'EXPIRED_TOKEN';

type ScanResult = {
  result: ScanStatus;
  scanTimestamp: string;
  previousScan: { result: string; scannedAt: string; administrator: string } | null;
  booking: null | {
    reference: string;
    ticketId: string | null;
    bookingStatus: string;
    bookingDate: string;
    passengers: Array<{
      fullName: string;
      email: string;
      phone: string;
      address: string;
      emergencyContactName: string;
      emergencyContactNumber: string;
      seatNumber: number;
    }>;
    payment: { status: string; verifiedAt: string | null };
    ticket: { issuedAt: string; revokedAt: string | null; valid: boolean } | null;
  };
};

const statusLabels: Record<ScanStatus, string> = {
  VALID: 'VALID — confirmed booking and verified payment',
  PAYMENT_PENDING: 'PAYMENT PENDING',
  BOOKING_PENDING: 'BOOKING PENDING',
  CANCELLED: 'CANCELLED',
  REVOKED: 'REVOKED',
  INVALID_QR_CODE: 'INVALID QR CODE',
  EXPIRED_TOKEN: 'EXPIRED TOKEN'
};

function lookupValue(rawValue: string): { token: string } | { reference: string } {
  const value = rawValue.trim();
  if (/^MK-[A-Z0-9]{6,20}$/i.test(value)) return { reference: value.toUpperCase() };
  try {
    const url = new URL(value);
    const match = url.pathname.match(/\/tickets\/verify\/([^/]+)\/?$/);
    if (match) return { token: decodeURIComponent(match[1]) };
  } catch {
    // Opaque tokens are expected to be plain text rather than URLs.
  }
  return { token: value };
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(date);
}

async function submitTicketVerification(value: string): Promise<ScanResult> {
  const response = await fetch(apiUrl('/api/admin/tickets/verify'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(lookupValue(value))
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(typeof payload.message === 'string' ? payload.message : 'Ticket verification could not be completed.');
  }
  return payload as ScanResult;
}

export function AdminTicketScanner() {
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [lookupError, setLookupError] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupText, setLookupText] = useState('');
  const [result, setResult] = useState<ScanResult | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const mountedRef = useRef(false);
  const scanningRef = useRef(false);
  const detectionHandledRef = useRef(false);

  const stopScanner = useCallback(() => {
    scanningRef.current = false;
    controlsRef.current?.stop();
    controlsRef.current = null;
    const stream = videoRef.current?.srcObject;
    if (stream instanceof MediaStream) {
      stream.getTracks().forEach((track) => track.stop());
      if (videoRef.current) videoRef.current.srcObject = null;
    }
    if (mountedRef.current) setCameraActive(false);
  }, []);

  const verify = useCallback(async (value: string) => {
    setLookupError('');
    setResult(null);
    setLookupLoading(true);
    try {
      const response = await submitTicketVerification(value);
      if (mountedRef.current) setResult(response);
    } catch (reason) {
      if (mountedRef.current) {
        setLookupError(reason instanceof Error ? reason.message : 'Ticket verification could not be completed.');
      }
    } finally {
      if (mountedRef.current) setLookupLoading(false);
    }
  }, []);

  const startScanner = useCallback(async () => {
    if (scanningRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Camera access is not available in this browser. Use manual lookup instead.');
      return;
    }
    if (!videoRef.current) return;

    setCameraError('');
    setLookupError('');
    setResult(null);
    detectionHandledRef.current = false;
    scanningRef.current = true;
    setCameraActive(true);
    try {
      const reader = new BrowserQRCodeReader();
      const controls = await reader.decodeFromConstraints(
        { audio: false, video: { facingMode: { ideal: 'environment' } } },
        videoRef.current,
        (decoded) => {
          if (!decoded || detectionHandledRef.current || !scanningRef.current) return;
          detectionHandledRef.current = true;
          const value = decoded.getText();
          stopScanner();
          void verify(value);
        }
      );
      controlsRef.current = controls;
      if (!mountedRef.current || !scanningRef.current) controls.stop();
    } catch (reason) {
      scanningRef.current = false;
      if (!mountedRef.current) return;
      setCameraActive(false);
      setCameraError(reason instanceof Error && (reason.name === 'NotAllowedError' || reason.name === 'PermissionDeniedError')
        ? 'Camera permission was denied. Allow camera access in your browser settings, or use manual lookup.'
        : 'No usable camera was found. Connect a camera or use manual lookup.');
    }
  }, [stopScanner, verify]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanningRef.current = false;
      controlsRef.current?.stop();
      controlsRef.current = null;
      const stream = videoRef.current?.srcObject;
      if (stream instanceof MediaStream) stream.getTracks().forEach((track) => track.stop());
    };
  }, []);

  const submitManualLookup = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!lookupText.trim() || lookupLoading) return;
    stopScanner();
    detectionHandledRef.current = true;
    void verify(lookupText);
  };

  const scanNextPassenger = () => {
    setResult(null);
    setLookupText('');
    setLookupError('');
    void startScanner();
  };

  const booking = result?.booking;

  return (
    <section className="ticket-scanner">
      <div className="ticket-scanner-intro">
        <div className="ticket-scanner-icon"><ScanLine size={22} /></div>
        <div>
          <div className="section-kicker">PASSENGER CHECK-IN</div>
          <p>Scan the QR code on a generated MK JOURNEYS ticket. Passenger and payment records are checked against the live database.</p>
        </div>
      </div>

      <div className="ticket-scanner-grid">
        <section className="ticket-camera-card" aria-label="QR camera scanner">
          <div className="ticket-camera-frame">
            <video ref={videoRef} className={cameraActive ? 'is-active' : ''} muted playsInline aria-label="Live QR scanner camera preview" />
            {!cameraActive && <div className="ticket-camera-placeholder">
              {cameraError ? <CameraOff size={29} /> : <Camera size={29} />}
              <span>{cameraError ? 'Camera unavailable' : 'Camera preview is off'}</span>
              <small>Camera images and video are not recorded or stored.</small>
            </div>}
            {cameraActive && <span className="ticket-camera-live"><i /> LIVE SCANNER</span>}
          </div>
          <div className="ticket-camera-actions">
            <button type="button" className="button" onClick={() => void startScanner()} disabled={cameraActive || lookupLoading}>
              <Camera size={16} /> Start Scanner
            </button>
            <button type="button" className="outline-button" onClick={stopScanner} disabled={!cameraActive}>
              <CameraOff size={16} /> Stop Scanner
            </button>
          </div>
          {cameraError && <p className="ticket-scanner-error" role="alert">{cameraError}</p>}
          <div className="ticket-scan-instructions">
            <strong><ShieldCheck size={16} /> Scanning instructions</strong>
            <ol>
              <li>Allow camera permission when your browser asks.</li>
              <li>Hold the ticket QR code inside the camera frame.</li>
              <li>Wait for the result, then choose “Scan next passenger”.</li>
            </ol>
          </div>
        </section>

        <section className="ticket-manual-card">
          <div className="section-kicker">MANUAL LOOKUP</div>
          <h2>Enter booking reference or ticket token</h2>
          <p>Use this option if the camera is unavailable. You can enter a booking reference or paste the QR verification URL/token.</p>
          <form onSubmit={submitManualLookup}>
            <label htmlFor="ticket-manual-lookup">Booking reference or ticket token</label>
            <input
              id="ticket-manual-lookup"
              value={lookupText}
              onChange={(event) => setLookupText(event.target.value)}
              placeholder="MK-XXXXXXXXXXXX or paste ticket token"
              autoComplete="off"
              maxLength={200}
            />
            <button type="submit" className="outline-button" disabled={!lookupText.trim() || lookupLoading}>
              <Search size={16} /> {lookupLoading ? 'Checking…' : 'Verify ticket'}
            </button>
          </form>
          {lookupError && <p className="ticket-scanner-error" role="alert">{lookupError}</p>}
          {result && <div className={`ticket-result ticket-result-${result.result.toLowerCase()}`} aria-live="polite">
            <div className="ticket-result-heading">
              {result.result === 'VALID' ? <Check size={20} /> : <CircleAlert size={20} />}
              <h2>{statusLabels[result.result]}</h2>
            </div>
            {booking ? <>
              <section className="ticket-result-section">
                <h3>Passenger information</h3>
                {booking.passengers.map((passenger) => <article className="ticket-passenger" key={`${passenger.seatNumber}-${passenger.fullName}`}>
                  <div className="ticket-passenger-name"><strong>{passenger.fullName}</strong><span>Seat {passenger.seatNumber}</span></div>
                  <dl>
                    <div><dt>Email</dt><dd>{passenger.email}</dd></div>
                    <div><dt>Primary phone</dt><dd>{passenger.phone}</dd></div>
                    <div><dt>Address</dt><dd>{passenger.address}</dd></div>
                    <div><dt>Emergency contact</dt><dd>{passenger.emergencyContactName} · {passenger.emergencyContactNumber}</dd></div>
                  </dl>
                </article>)}
              </section>
              <section className="ticket-result-section">
                <h3>Booking information</h3>
                <dl>
                  <div><dt>Booking reference</dt><dd>{booking.reference}</dd></div>
                  <div><dt>Ticket ID</dt><dd>{booking.ticketId || 'Not issued'}</dd></div>
                  <div><dt>Seat number(s)</dt><dd>{booking.passengers.map((passenger) => passenger.seatNumber).join(', ') || '—'}</dd></div>
                  <div><dt>Booking date</dt><dd>{formatDate(booking.bookingDate)}</dd></div>
                  <div><dt>Booking status</dt><dd>{booking.bookingStatus.replaceAll('_', ' ')}</dd></div>
                </dl>
              </section>
              <section className="ticket-result-section">
                <h3>Payment information</h3>
                <dl>
                  <div><dt>Payment status</dt><dd>{booking.payment.status.replaceAll('_', ' ')}</dd></div>
                  <div><dt>Verification date</dt><dd>{formatDate(booking.payment.verifiedAt)}</dd></div>
                </dl>
              </section>
              <section className="ticket-result-section">
                <h3>Ticket information</h3>
                <dl>
                  <div><dt>Ticket validity</dt><dd>{booking.ticket?.valid ? 'Valid' : 'Not valid'}</dd></div>
                  <div><dt>Issue date</dt><dd>{formatDate(booking.ticket?.issuedAt)}</dd></div>
                  <div><dt>Revocation status</dt><dd>{booking.ticket?.revokedAt ? `Revoked ${formatDate(booking.ticket.revokedAt)}` : 'Not revoked'}</dd></div>
                </dl>
              </section>
            </> : <p className="ticket-result-empty">No matching ticket or booking was found. Check the QR code or reference and try again.</p>}
            <div className="ticket-scan-metadata">
              <span>Scanned {formatDate(result.scanTimestamp)}</span>
              {result.previousScan && <span>Previous scan: {result.previousScan.result.replaceAll('_', ' ')} · {formatDate(result.previousScan.scannedAt)} by {result.previousScan.administrator}</span>}
            </div>
            <button type="button" className="button ticket-next-scan" onClick={scanNextPassenger}>
              <RotateCcw size={16} /> Scan next passenger
            </button>
          </div>}
        </section>
      </div>
    </section>
  );
}

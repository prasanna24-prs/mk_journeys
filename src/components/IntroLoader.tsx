import { useEffect, useRef, useState } from 'react';
import './IntroLoader.css';

const INTRO_SESSION_KEY = 'mkJourneysIntroPlayed';
const INTRO_VIDEO_PATH = '/videos/mk-journeys-intro.mp4';

type IntroLoaderProps = {
  applicationReady: boolean;
};

export function IntroLoader({ applicationReady }: IntroLoaderProps) {
  const [shouldPlay] = useState(() => {
    try {
      if (sessionStorage.getItem(INTRO_SESSION_KEY) === 'true') return false;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
      return true;
    } catch {
      return true;
    }
  });
  const [visible, setVisible] = useState(shouldPlay);
  const [fading, setFading] = useState(false);
  const [completed, setCompleted] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const completedRef = useRef(false);
  const fallbackRef = useRef(false);
  const safetyTimerRef = useRef<number | null>(null);
  const fadeTimerRef = useRef<number | null>(null);

  const dismissAfterFade = () => {
    if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current);
    setFading(true);
    fadeTimerRef.current = window.setTimeout(() => {
      setVisible(false);
    }, 350);
  };

  const revealForFallback = () => {
    if (fallbackRef.current) return;
    fallbackRef.current = true;
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
    dismissAfterFade();
  };

  useEffect(() => {
    if (!shouldPlay || !visible) return;

    const root = document.getElementById('root');
    const appRoot = root?.querySelector('.app-root');
    const previousOverflow = document.body.style.overflow;
    appRoot?.setAttribute('inert', '');
    appRoot?.setAttribute('aria-busy', 'true');
    document.body.style.overflow = 'hidden';

    return () => {
      appRoot?.removeAttribute('inert');
      appRoot?.removeAttribute('aria-busy');
      document.body.style.overflow = previousOverflow;
    };
  }, [shouldPlay, visible]);

  useEffect(() => {
    if (!shouldPlay || completedRef.current || fallbackRef.current) return;

    if (videoRef.current) {
      const playPromise = videoRef.current.play();
      if (playPromise !== undefined) {
        void playPromise.catch(revealForFallback);
      }
    }

    safetyTimerRef.current = window.setTimeout(revealForFallback, 10000);

    return () => {
      if (safetyTimerRef.current !== null) {
        window.clearTimeout(safetyTimerRef.current);
        safetyTimerRef.current = null;
      }
    };
  }, [shouldPlay]);

  useEffect(() => {
    if (completed && applicationReady && visible && !fading) {
      dismissAfterFade();
    }
  }, [applicationReady, completed, fading, visible]);

  useEffect(() => () => {
    if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current);
  }, []);

  if (!visible) return null;

  const handleEnded = () => {
    if (fallbackRef.current || completedRef.current) return;
    completedRef.current = true;
    setCompleted(true);
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
    try {
      sessionStorage.setItem(INTRO_SESSION_KEY, 'true');
    } catch {
      // Session storage can be unavailable; the fallback remains in-place for this mount.
    }
  };

  return (
    <div
      className={`intro-loader${fading ? ' is-fading' : ''}`}
      role="status"
      aria-label="MK Journeys introduction"
    >
      <video
        ref={videoRef}
        className="intro-loader__video"
        src={INTRO_VIDEO_PATH}
        autoPlay
        muted
        playsInline
        preload="auto"
        onEnded={handleEnded}
        onError={revealForFallback}
        onCanPlay={() => {
          if (fallbackRef.current || completedRef.current) return;
          const playPromise = videoRef.current?.play();
          if (playPromise !== undefined) {
            void playPromise.catch(revealForFallback);
          }
        }}
        aria-label="MK Journeys introduction video"
      />
    </div>
  );
}

/**
 * MK JOURNEYS — Shared Animation Configuration
 * Central config for all GSAP-based animations
 */

/** Check if user prefers reduced motion */
export function prefersReducedMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Standard easing curves */
export const EASE = {
  standard: 'power2.out',
  enter: 'power3.out',
  cinematic: 'expo.out',
  bounce: 'back.out(1.4)',
};

/** Standard durations in seconds */
export const DUR = {
  fast: 0.22,
  standard: 0.4,
  enter: 0.55,
  cinematic: 0.7,
};

/** Fade-up reveal config (from props) */
export const fadeUpFrom = (delay = 0) => ({
  opacity: 0,
  y: 28,
  duration: DUR.enter,
  ease: EASE.enter,
  delay,
  clearProps: 'transform,opacity',
});

/** Fade-in reveal config */
export const fadeInFrom = (delay = 0) => ({
  opacity: 0,
  duration: DUR.standard,
  ease: EASE.standard,
  delay,
  clearProps: 'opacity',
});

/** Stagger config for child elements */
export const staggerConfig = (staggerAmount = 0.08, delay = 0) => ({
  opacity: 0,
  y: 22,
  duration: DUR.enter,
  ease: EASE.enter,
  stagger: staggerAmount,
  delay,
  clearProps: 'transform,opacity',
});

/** ScrollTrigger defaults */
export const scrollTriggerDefaults = {
  start: 'top 88%',
  toggleActions: 'play none none none',
};

/**
 * Shared singleton IntersectionObserver for high-performance scroll reveals.
 * Dispatches reveal events off the main scroll thread without layout thrashing.
 */
let sharedObserver = null;
const observerCallbacks = new Map();

export function observeScrollReveal(element, onReveal) {
  if (typeof window === 'undefined' || !('IntersectionObserver' in window)) {
    onReveal();
    return () => {};
  }

  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (entry.isIntersecting) {
            const cb = observerCallbacks.get(entry.target);
            if (cb) {
              cb(entry);
              observerCallbacks.delete(entry.target);
              sharedObserver.unobserve(entry.target);
            }
          }
        }
      },
      {
        root: null,
        rootMargin: '0px 0px -40px 0px',
        threshold: 0,
      }
    );
  }

  observerCallbacks.set(element, onReveal);
  sharedObserver.observe(element);

  return () => {
    observerCallbacks.delete(element);
    sharedObserver.unobserve(element);
  };
}

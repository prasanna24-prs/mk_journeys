import { useEffect, useRef } from 'react';
import { observeScrollReveal, prefersReducedMotion } from '../utils/animations';

/**
 * useScrollReveal — High-performance fade-up scroll reveal using a shared IntersectionObserver.
 * Replaces continuous scroll-event polling with GPU-friendly CSS transitions.
 *
 * @param {object} [options]
 * @param {number} [options.delay=0]       - Animation delay in seconds
 * @param {number} [options.duration=0.55] - Animation duration in seconds
 * @param {number} [options.y=24]          - Starting Y offset in px
 * @param {string} [options.ease]          - CSS transition easing
 * @returns {React.RefObject}
 */
export function useScrollReveal({
  delay = 0,
  duration = 0.55,
  y = 24,
  ease = 'cubic-bezier(0.2, 0.72, 0.24, 1)',
} = {}) {
  const ref = useRef(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    if (prefersReducedMotion()) {
      el.classList.add('is-revealed');
      return;
    }

    // Configure CSS variables on the element
    el.style.setProperty('--reveal-duration', `${duration}s`);
    el.style.setProperty('--reveal-delay', `${delay}s`);
    el.style.setProperty('--reveal-y', `${y}px`);
    el.style.setProperty('--reveal-ease', ease);
    el.classList.add('scroll-reveal');

    return observeScrollReveal(el, () => {
      el.classList.add('is-revealed');
    });
  }, [delay, duration, ease, y]);

  return ref;
}

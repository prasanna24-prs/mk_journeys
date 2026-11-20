import { useEffect, useRef } from 'react';
import { prefersReducedMotion, scrollTriggerDefaults } from '../utils/animations';

/**
 * useScrollReveal — Fade-up scroll reveal for a single element.
 *
 * @param {object} options
 * @param {number} [options.delay=0]       - Animation delay in seconds
 * @param {number} [options.duration=0.55] - Animation duration in seconds
 * @param {number} [options.y=28]          - Starting Y offset in px
 * @param {string} [options.ease='power3.out']
 * @param {string} [options.start='top 88%']
 * @returns {React.RefObject}
 */
export function useScrollReveal({
  delay = 0,
  duration = 0.55,
  y = 28,
  ease = 'power3.out',
  start = scrollTriggerDefaults.start,
} = {}) {
  const ref = useRef(null);

  useEffect(() => {
    if (prefersReducedMotion()) return;

    let gsap, ScrollTrigger, ctx, st;

    async function init() {
      try {
        const gsapModule = await import('gsap');
        const stModule = await import('gsap/ScrollTrigger');
        gsap = gsapModule.gsap;
        ScrollTrigger = stModule.ScrollTrigger;
        gsap.registerPlugin(ScrollTrigger);

        if (!ref.current) return;

        ctx = gsap.context(() => {
          gsap.from(ref.current, {
            opacity: 0,
            y,
            duration,
            ease,
            delay,
            clearProps: 'transform,opacity',
            scrollTrigger: {
              trigger: ref.current,
              start,
              toggleActions: scrollTriggerDefaults.toggleActions,
            },
          });
        });
      } catch {
        // Animation failure is non-fatal — content remains visible
      }
    }

    init();

    return () => {
      ctx?.revert();
    };
  }, [delay, duration, ease, start, y]);

  return ref;
}

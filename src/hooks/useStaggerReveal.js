import { useEffect, useRef } from 'react';
import { prefersReducedMotion } from '../utils/animations';

/**
 * useStaggerReveal — Staggered scroll reveal for a grid of child elements.
 *
 * @param {string} [selector='.stagger-item']  - Child selector inside containerRef
 * @param {object} [options]
 * @param {number} [options.stagger=0.08]      - Delay between each child
 * @param {number} [options.duration=0.55]
 * @param {number} [options.y=22]
 * @param {string} [options.ease='power3.out']
 * @param {string} [options.start='top 88%']
 * @returns {React.RefObject}
 */
export function useStaggerReveal(selector = '.stagger-item', {
  stagger = 0.08,
  duration = 0.55,
  y = 22,
  ease = 'power3.out',
  start = 'top 88%',
} = {}) {
  const containerRef = useRef(null);

  useEffect(() => {
    if (prefersReducedMotion()) return;

    let ctx;

    async function init() {
      try {
        const gsapModule = await import('gsap');
        const stModule = await import('gsap/ScrollTrigger');
        const gsap = gsapModule.gsap;
        const ScrollTrigger = stModule.ScrollTrigger;
        gsap.registerPlugin(ScrollTrigger);

        if (!containerRef.current) return;

        const items = containerRef.current.querySelectorAll(selector);
        if (!items.length) return;

        ctx = gsap.context(() => {
          gsap.from(items, {
            opacity: 0,
            y,
            duration,
            ease,
            stagger,
            clearProps: 'transform,opacity',
            scrollTrigger: {
              trigger: containerRef.current,
              start,
              toggleActions: 'play none none none',
            },
          });
        });
      } catch {
        // Animation failure is non-fatal
      }
    }

    init();

    return () => {
      ctx?.revert();
    };
  }, [selector, stagger, duration, y, ease, start]);

  return containerRef;
}

import { useEffect, useRef } from 'react';
import { prefersReducedMotion } from '../utils/animations';

/**
 * Shared singleton IntersectionObserver for all staggered grid reveals.
 */
let sharedStaggerObserver = null;
const staggerCallbacks = new Map();

function getSharedStaggerObserver() {
  if (typeof window === 'undefined' || !('IntersectionObserver' in window)) {
    return null;
  }
  if (!sharedStaggerObserver) {
    sharedStaggerObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (entry.isIntersecting) {
            const target = entry.target;
            const cb = staggerCallbacks.get(target);
            if (cb) {
              cb(entry);
              staggerCallbacks.delete(target);
              sharedStaggerObserver.unobserve(target);
            }
          }
        }
      },
      {
        root: null,
        rootMargin: '0px 0px -10% 0px',
        threshold: 0.05,
      }
    );
  }
  return sharedStaggerObserver;
}

/**
 * useStaggerReveal — High-performance staggered scroll reveal for grid children.
 * Employs CSS transition-delay variables with a shared IntersectionObserver.
 *
 * @param {string} [selector='.stagger-item']  - Child selector inside containerRef
 * @param {object} [options]
 * @param {number} [options.stagger=0.08]      - Delay between each child in seconds
 * @param {number} [options.duration=0.55]     - Animation duration in seconds
 * @param {number} [options.y=22]              - Starting Y offset in px
 * @param {string} [options.ease]              - CSS transition easing
 * @returns {React.RefObject}
 */
export function useStaggerReveal(
  selector = '.stagger-item',
  {
    stagger = 0.08,
    duration = 0.55,
    y = 22,
    ease = 'cubic-bezier(0.2, 0.72, 0.24, 1)',
  } = {}
) {
  const containerRef = useRef(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const items = container.querySelectorAll(selector);
    if (!items.length) return;

    if (prefersReducedMotion()) {
      container.classList.add('is-revealed');
      items.forEach((item) => item.classList.add('is-revealed'));
      return;
    }

    container.classList.add('stagger-container');
    items.forEach((item, index) => {
      item.classList.add('stagger-item');
      item.style.setProperty('--stagger-duration', `${duration}s`);
      item.style.setProperty('--stagger-delay', `${index * stagger}s`);
      item.style.setProperty('--stagger-y', `${y}px`);
      item.style.setProperty('--stagger-ease', ease);
    });

    const observer = getSharedStaggerObserver();
    if (!observer) {
      container.classList.add('is-revealed');
      items.forEach((item) => item.classList.add('is-revealed'));
      return;
    }

    staggerCallbacks.set(container, () => {
      container.classList.add('is-revealed');
      items.forEach((item) => item.classList.add('is-revealed'));
    });

    observer.observe(container);

    return () => {
      staggerCallbacks.delete(container);
      observer.unobserve(container);
    };
  }, [selector, stagger, duration, y, ease]);

  return containerRef;
}

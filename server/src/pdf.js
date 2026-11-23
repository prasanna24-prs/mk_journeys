import puppeteer from 'puppeteer';
import puppeteerCore from 'puppeteer-core';

export const OFFICIAL_CHROMIUM_PACK_URL =
  'https://github.com/Sparticuz/chromium/releases/download/v153.0.0/chromium-v153.0.0-pack.x64.tar';

let cachedChromium = null;

/**
 * Lazily loads @sparticuz/chromium-min using dynamic import.
 * This prevents ERR_REQUIRE_ESM during cold start of Netlify CommonJS functions.
 *
 * @returns {Promise<any>}
 */
export async function getChromium() {
  if (!cachedChromium) {
    const mod = await import('@sparticuz/chromium-min');
    cachedChromium = mod.default || mod;
  }
  return cachedChromium;
}

/**
 * Resets the cached Chromium module instance (for test isolation).
 */
export function resetChromiumCacheForTesting() {
  cachedChromium = null;
}

/**
 * Determines whether the current execution runtime is a serverless environment (Netlify / AWS Lambda).
 *
 * @returns {boolean}
 */
export function isServerlessEnvironment() {
  if (process.env.PDF_RUNTIME === 'local') return false;
  if (process.env.PDF_RUNTIME === 'serverless') return true;
  if (process.env.NETLIFY === 'true') return true;
  if (Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME)) return true;
  if (Boolean(process.env.LAMBDA_TASK_ROOT)) return true;
  return false;
}

/**
 * Resolves and validates the Chromium archive pack URL for serverless environments.
 *
 * @returns {string}
 */
export function getChromiumPackUrl() {
  const configured = process.env.CHROMIUM_PACK_URL;
  if (!configured) {
    return OFFICIAL_CHROMIUM_PACK_URL;
  }
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'https:') {
      throw new Error('Chromium pack URL must use HTTPS.');
    }
    return parsed.href;
  } catch (error) {
    throw new Error(`Invalid CHROMIUM_PACK_URL: ${error instanceof Error ? error.message : 'Invalid URL'}`);
  }
}

/**
 * Launches a browser instance appropriate for the current runtime environment.
 * - Local / Vitest: Uses standard Puppeteer.
 * - Netlify / Lambda: Uses puppeteer-core + @sparticuz/chromium-min.
 *
 * @param {object} [options]
 * @param {boolean} [options.forceServerless]
 * @param {string} [options.packUrl]
 * @param {object} [options.launchOptions]
 * @param {Function} [options.customLauncher]
 * @returns {Promise<import('puppeteer').Browser | import('puppeteer-core').Browser>}
 */
export async function launchPdfBrowser(options = {}) {
  if (typeof options.customLauncher === 'function') {
    return options.customLauncher(options);
  }

  const useServerless = options.forceServerless ?? isServerlessEnvironment();

  if (useServerless) {
    const chromium = await getChromium();
    // Disable WebGL / software graphics pipeline to minimize memory usage for PDF rendering
    chromium.setGraphicsMode = false;
    const packUrl = options.packUrl || getChromiumPackUrl();
    const executablePath = await chromium.executablePath(packUrl);

    return puppeteerCore.launch({
      args: chromium.args,
      defaultViewport: chromium.defaultViewport || null,
      executablePath,
      headless: chromium.headless ?? 'shell',
      ...(options.launchOptions || {})
    });
  }

  return puppeteer.launch({
    headless: true,
    ...(options.launchOptions || {})
  });
}

/**
 * Renders HTML into a high-fidelity PDF buffer with guaranteed browser lifecycle cleanup.
 *
 * @param {string} html
 * @param {object} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function generateTicketPdf(html, options = {}) {
  const browser = await launchPdfBrowser(options);
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    await page.waitForFunction(
      () => Array.from(document.images).every((image) => image.complete && image.naturalWidth > 0),
      { timeout: 10_000 }
    );
    await page.emulateMediaType('print');
    const pdf = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      margin: {
        top: 0,
        right: 0,
        bottom: 0,
        left: 0
      }
    });
    return pdf;
  } finally {
    await browser.close().catch(() => {});
  }
}

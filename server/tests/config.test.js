import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';

const productionEnvironment = {
  NODE_ENV: 'production',
  PORT: '3000',
  WEB_ORIGIN: 'https://journeys.example',
  PUBLIC_APP_URL: 'https://journeys.example',
  SESSION_SECURE: 'true',
  PASSENGER_RESERVATION_SECRET: 'test-secret-with-more-than-32-characters-for-testing-only'
};

describe('production configuration', () => {
  it('accepts HTTPS origin and secure cookie configuration', () => {
    const config = parseConfig(productionEnvironment);
    expect(config.webOrigins).toEqual(['https://journeys.example']);
    expect(config.secureCookies).toBe(true);
    expect(config.cookieSameSite).toBe('lax');
  });

  it('operates completely without DATABASE_URL in production', () => {
    const config = parseConfig(productionEnvironment);
    expect(config.port).toBe(3000);
    expect(config.nodeEnv).toBe('production');
  });

  it('requires HTTPS origins and secure production cookies', () => {
    expect(() => parseConfig({ ...productionEnvironment, WEB_ORIGIN: 'http://journeys.example' })).toThrow(/HTTPS/);
    expect(() => parseConfig({ ...productionEnvironment, SESSION_SECURE: 'false' })).toThrow(/SESSION_SECURE/);
    expect(parseConfig({ ...productionEnvironment, SESSION_SAME_SITE: 'none' }).cookieSameSite).toBe('none');
  });

  it('uses a validated IANA timezone for ticket timestamps', () => {
    expect(parseConfig(productionEnvironment).timeZone).toBe('Asia/Kolkata');
    expect(parseConfig({ ...productionEnvironment, APP_TIME_ZONE: 'America/New_York' }).timeZone).toBe('America/New_York');
    expect(() => parseConfig({ ...productionEnvironment, APP_TIME_ZONE: 'Not/A_Timezone' })).toThrow(/APP_TIME_ZONE/);
  });

  it('rejects incomplete SMTP and WhatsApp configuration', () => {
    expect(() => parseConfig({ ...productionEnvironment, SMTP_HOST: 'smtp.example' })).toThrow(/SMTP_HOST and MAIL_FROM/);
    expect(() => parseConfig({
      ...productionEnvironment,
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'placeholder'
    })).toThrow(/WhatsApp Cloud API/);
  });

  it('requires complete credentials before enabling WhatsApp delivery', () => {
    const config = parseConfig({
      ...productionEnvironment,
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'placeholder',
      WHATSAPP_PHONE_NUMBER_ID: '123456',
      WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'verification-token-placeholder-more-than-32-characters',
      WHATSAPP_APP_SECRET: 'secret-placeholder',
      WHATSAPP_TEMPLATE_NAME: 'mk_booking_update',
      WHATSAPP_ADMIN_TO: '15551234567'
    });
    expect(config.whatsappEnabled).toBe(true);
    expect(config.whatsappAdminTo).toBe('15551234567');
  });

  it('validates PASSENGER_RESERVATION_SECRET configuration', () => {
    expect(() => parseConfig({ ...productionEnvironment, PASSENGER_RESERVATION_SECRET: '' })).toThrow(
      /PASSENGER_RESERVATION_SECRET must be configured/
    );
    expect(() => parseConfig({ ...productionEnvironment, PASSENGER_RESERVATION_SECRET: 'short-secret' })).toThrow(
      /at least 32 characters/
    );
    const valid = parseConfig({
      ...productionEnvironment,
      PASSENGER_RESERVATION_SECRET: 'valid-secret-with-more-than-32-characters-long'
    });
    expect(valid.passengerReservationSecret).toBe('valid-secret-with-more-than-32-characters-long');
  });

  it('configures default and custom ADMIN_EMAIL', () => {
    const defaultConfig = parseConfig(productionEnvironment);
    expect(defaultConfig.adminEmail).toBe('mkjourneysofficial@gmail.com');

    const customConfig = parseConfig({
      ...productionEnvironment,
      ADMIN_EMAIL: 'custom-admin@example.test'
    });
    expect(customConfig.adminEmail).toBe('custom-admin@example.test');
  });
});

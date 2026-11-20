import 'dotenv/config';

type Environment = NodeJS.ProcessEnv;

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

function invalidConfiguration(message: string): never {
  throw new ConfigurationError(message);
}

function readBoolean(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  invalidConfiguration(`${name} must be either true or false.`);
}

function parseOrigin(value: string, name: string, requireHttps: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalidConfiguration(`${name} must contain valid URL origins.`);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    (requireHttps && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    invalidConfiguration(`${name} must contain only ${requireHttps ? 'HTTPS ' : ''}origins without paths or credentials.`);
  }
  return url.origin;
}

export function parseConfig(env: Environment = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';
  const webOriginValues = (env.WEB_ORIGIN || (isProduction ? '' : 'http://localhost:5173'))
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const webOrigins = webOriginValues.map((value) => parseOrigin(value, 'WEB_ORIGIN', isProduction));
  const publicAppUrl = (env.PUBLIC_APP_URL || webOrigins[0] || '').trim();
  const timeZone = env.APP_TIME_ZONE?.trim() || 'Asia/Kolkata';
  const sessionTtlHours = Number(env.SESSION_TTL_HOURS || 168);
  const port = Number(env.PORT || 3000);
  const smtpHost = env.SMTP_HOST?.trim() || '';
  const smtpPort = Number(env.SMTP_PORT || 587);
  const smtpUser = env.SMTP_USER?.trim() || '';
  const smtpPassword = env.SMTP_PASSWORD || '';
  const mailFrom = env.MAIL_FROM?.trim() || '';
  const smtpSecure = readBoolean(env.SMTP_SECURE, 'SMTP_SECURE', false);
  const whatsappEnabled = readBoolean(env.WHATSAPP_ENABLED, 'WHATSAPP_ENABLED', false);
  const whatsappAccessToken = env.WHATSAPP_ACCESS_TOKEN || '';
  const whatsappPhoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim() || '';
  const whatsappVerifyToken = env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';
  const whatsappAppSecret = env.WHATSAPP_APP_SECRET || '';
  const whatsappTemplateName = env.WHATSAPP_TEMPLATE_NAME?.trim() || '';
  const whatsappTemplateLanguage = env.WHATSAPP_TEMPLATE_LANGUAGE?.trim() || 'en';
  const whatsappAdminToInput = env.WHATSAPP_ADMIN_TO?.trim() || '';
  const whatsappAdminTo = whatsappAdminToInput.replace(/\D/g, '');
  const whatsappApiVersion = env.WHATSAPP_API_VERSION?.trim() || 'v27.0';
  const aadhaarEncryptionKey = env.AADHAAR_ENCRYPTION_KEY || '';
  const cookieName = env.SESSION_COOKIE_NAME || 'mk_session';

  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    invalidConfiguration('NODE_ENV must be development, test, or production.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    invalidConfiguration('PORT must be a valid TCP port.');
  }
  if (!Number.isInteger(sessionTtlHours) || sessionTtlHours < 1 || sessionTtlHours > 720) {
    invalidConfiguration('SESSION_TTL_HOURS must be between 1 and 720.');
  }
  if (isProduction && webOrigins.length === 0) {
    invalidConfiguration('WEB_ORIGIN must be set to the HTTPS frontend origin in production.');
  }
  if (publicAppUrl) parseOrigin(publicAppUrl, 'PUBLIC_APP_URL', isProduction);
  if (isProduction && !publicAppUrl) {
    invalidConfiguration('PUBLIC_APP_URL must be set to the HTTPS frontend origin in production.');
  }
  try {
    new Intl.DateTimeFormat('en-IN', { timeZone }).format(new Date());
  } catch {
    invalidConfiguration('APP_TIME_ZONE must be a valid IANA timezone.');
  }

  const databaseUrl = env.DATABASE_URL || '';
  if (isProduction) {
    if (!databaseUrl) invalidConfiguration('DATABASE_URL must be configured in production.');
    let parsedDatabaseUrl: URL;
    try {
      parsedDatabaseUrl = new URL(databaseUrl);
    } catch {
      invalidConfiguration('DATABASE_URL must be a valid PostgreSQL connection URL.');
    }
    if (!['postgres:', 'postgresql:'].includes(parsedDatabaseUrl.protocol)) {
      invalidConfiguration('DATABASE_URL must use PostgreSQL in production.');
    }
    if (parsedDatabaseUrl.pathname.toLowerCase().includes('test')) {
      invalidConfiguration('Production DATABASE_URL must not point to a test database.');
    }
    if (!['require', 'verify-ca', 'verify-full'].includes(parsedDatabaseUrl.searchParams.get('sslmode') || '')) {
      invalidConfiguration('Production DATABASE_URL must require TLS with sslmode=require or stronger.');
    }
  }

  const sessionSecure = readBoolean(env.SESSION_SECURE, 'SESSION_SECURE', isProduction);
  if (isProduction && !sessionSecure) {
    invalidConfiguration('SESSION_SECURE must be true in production.');
  }
  const cookieSameSite = (env.SESSION_SAME_SITE || 'lax').toLowerCase();
  if (!['lax', 'strict', 'none'].includes(cookieSameSite)) {
    invalidConfiguration('SESSION_SAME_SITE must be lax, strict, or none.');
  }
  if (cookieSameSite === 'none' && !sessionSecure) {
    invalidConfiguration('SESSION_SECURE must be true when SESSION_SAME_SITE is none.');
  }
  const cookieDomain = env.COOKIE_DOMAIN?.trim() || '';
  const cookieDomainPattern = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
  if (cookieDomain && !cookieDomainPattern.test(cookieDomain)) {
    invalidConfiguration('COOKIE_DOMAIN must be a hostname without a scheme, port, path, or leading dot.');
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(cookieName)) {
    invalidConfiguration('SESSION_COOKIE_NAME contains unsupported characters.');
  }

  const smtpIsConfigured = Boolean(smtpHost || smtpUser || smtpPassword || mailFrom);
  if (smtpIsConfigured && (!smtpHost || !mailFrom)) {
    invalidConfiguration('SMTP_HOST and MAIL_FROM must both be configured to enable email delivery.');
  }
  if (Boolean(smtpUser) !== Boolean(smtpPassword)) {
    invalidConfiguration('SMTP_USER and SMTP_PASSWORD must either both be configured or both be empty.');
  }
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    invalidConfiguration('SMTP_PORT must be a valid TCP port.');
  }

  const initialAdminEmail = env.INITIAL_ADMIN_EMAIL?.trim() || '';
  const initialAdminPassword = env.INITIAL_ADMIN_PASSWORD || '';
  if (Boolean(initialAdminEmail) !== Boolean(initialAdminPassword)) {
    invalidConfiguration('INITIAL_ADMIN_EMAIL and INITIAL_ADMIN_PASSWORD must either both be configured or both be empty.');
  }
  if (initialAdminPassword && initialAdminPassword.length < 12) {
    invalidConfiguration('INITIAL_ADMIN_PASSWORD must contain at least 12 characters.');
  }

  if (whatsappEnabled && (
    !whatsappAccessToken ||
    !whatsappPhoneNumberId ||
    !whatsappVerifyToken ||
    !whatsappAppSecret ||
    !whatsappTemplateName ||
    !whatsappAdminTo
  )) {
    invalidConfiguration('WHATSAPP_ENABLED requires all WhatsApp Cloud API and template settings.');
  }
  if (whatsappEnabled && !/^\d{1,32}$/.test(whatsappPhoneNumberId)) {
    invalidConfiguration('WHATSAPP_PHONE_NUMBER_ID must contain only digits.');
  }
  if (whatsappEnabled && (whatsappVerifyToken.length < 32 || !/^\+?[1-9]\d{6,14}$/.test(whatsappAdminToInput))) {
    invalidConfiguration('WHATSAPP_WEBHOOK_VERIFY_TOKEN must contain at least 32 characters and WHATSAPP_ADMIN_TO must be an international phone number.');
  }
  if (whatsappEnabled && (!/^[a-z0-9_]{1,256}$/.test(whatsappTemplateName) || !/^[a-z]{2}(?:_[A-Z]{2})?$/.test(whatsappTemplateLanguage))) {
    invalidConfiguration('WhatsApp template name or language code is invalid.');
  }
  if (!/^v\d+\.\d+$/.test(whatsappApiVersion)) {
    invalidConfiguration('WHATSAPP_API_VERSION must use the format vNN.N.');
  }

  if (aadhaarEncryptionKey) {
    const keyBytes = Buffer.from(aadhaarEncryptionKey, 'base64');
    if (keyBytes.length !== 32 || keyBytes.toString('base64') !== aadhaarEncryptionKey) {
      invalidConfiguration('AADHAAR_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    }
  }

  return {
    nodeEnv,
    port,
    databaseUrl,
    webOrigins,
    publicAppUrl,
    timeZone,
    cookieName,
    sessionTtlHours,
    secureCookies: sessionSecure,
    cookieSameSite: cookieSameSite as 'lax' | 'strict' | 'none',
    cookieDomain,
    adminPhone: env.ADMIN_PHONE || '',
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUser,
    smtpPassword,
    mailFrom,
    whatsappEnabled,
    whatsappAccessToken,
    whatsappPhoneNumberId,
    whatsappVerifyToken,
    whatsappAppSecret,
    whatsappTemplateName,
    whatsappTemplateLanguage,
    whatsappAdminTo,
    whatsappApiVersion,
    aadhaarEncryptionKey
  };
}

export const config = parseConfig();
export const hasMailConfiguration = Boolean(config.smtpHost && config.mailFrom);
export const hasWhatsAppConfiguration = Boolean(
  config.whatsappEnabled &&
  config.whatsappAccessToken &&
  config.whatsappPhoneNumberId &&
  config.whatsappVerifyToken &&
  config.whatsappAppSecret &&
  config.whatsappTemplateName &&
  config.whatsappAdminTo
);

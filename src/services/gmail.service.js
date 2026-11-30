const { google } = require('googleapis');
const { resolveGoogleServiceAccountCredentials } = require('../config/googleCredentials');

/**
 * Servicio de envío de correos vía Gmail API (HTTPS / puerto 443).
 * No usa puertos SMTP (465/587), por lo que funciona en Render, Railway, VPS y redes restringidas.
 *
 * Modos soportados:
 *  1. OAuth2 (cualquier cuenta @gmail.com o Google Workspace):
 *     - GMAIL_CLIENT_ID / GOOGLE_CLIENT_ID
 *     - GMAIL_CLIENT_SECRET / GOOGLE_CLIENT_SECRET
 *     - GMAIL_REFRESH_TOKEN / GOOGLE_REFRESH_TOKEN
 *     - GMAIL_SENDER_EMAIL (opcional; si se omite usa 'me' / EMAIL_FROM)
 *
 *  2. Service Account con Domain-Wide Delegation (Google Workspace):
 *     - GOOGLE_CREDENTIALS_BASE64 (la misma cuenta de servicio de Google Drive)
 *     - GMAIL_IMPERSONATE_USER (ej. soporte@tudominio.com)
 */

const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

function encodeMimeHeader(text) {
  const str = String(text || '');
  // Si solo contiene ASCII imprimible, no necesita codificación RFC 2047
  if (/^[\x20-\x7E]*$/.test(str)) return str;
  return `=?UTF-8?B?${Buffer.from(str, 'utf8').toString('base64')}?=`;
}

function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Construye un mensaje MIME RFC 2822 (con soporte para HTML UTF-8 y adjuntos opcionales).
 */
function buildRawMimeMessage({ from, to, subject, html, attachments = [] }) {
  const toHeader = Array.isArray(to) ? to.join(', ') : String(to || '');
  const safeSubject = encodeMimeHeader(subject);
  const headers = [
    from ? `From: ${from}` : null,
    `To: ${toHeader}`,
    `Subject: ${safeSubject}`,
    'MIME-Version: 1.0'
  ].filter(Boolean);

  const validAttachments = Array.isArray(attachments)
    ? attachments.filter((att) => att && att.filename && att.content)
    : [];

  if (validAttachments.length === 0) {
    headers.push('Content-Type: text/html; charset="UTF-8"');
    headers.push('Content-Transfer-Encoding: base64');
    const htmlBase64 = Buffer.from(String(html || ''), 'utf8').toString('base64');
    return `${headers.join('\r\n')}\r\n\r\n${htmlBase64}`;
  }

  const boundary = `ibro_boundary_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const parts = [];
  // Parte HTML
  parts.push(
    `--${boundary}\r\n` +
    `Content-Type: text/html; charset="UTF-8"\r\n` +
    `Content-Transfer-Encoding: base64\r\n\r\n` +
    Buffer.from(String(html || ''), 'utf8').toString('base64')
  );

  // Adjuntos
  for (const att of validAttachments) {
    const contentType = att.contentType || 'application/octet-stream';
    const contentBuf = Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(String(att.content), 'utf8');
    const safeFilename = String(att.filename).replace(/["\r\n]/g, '_');

    parts.push(
      `--${boundary}\r\n` +
      `Content-Type: ${contentType}; name="${safeFilename}"\r\n` +
      `Content-Disposition: attachment; filename="${safeFilename}"\r\n` +
      `Content-Transfer-Encoding: base64\r\n\r\n` +
      contentBuf.toString('base64')
    );
  }

  parts.push(`--${boundary}--`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
}

function getGmailAuthConfig() {
  // 1. OAuth2 (funciona con cualquier cuenta @gmail.com o Workspace)
  const clientId = process.env.GMAIL_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = process.env.GMAIL_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || '';
  const refreshToken = process.env.GMAIL_REFRESH_TOKEN || process.env.GOOGLE_REFRESH_TOKEN || '';

  if (clientId && clientSecret && refreshToken) {
    return {
      mode: 'OAUTH2',
      clientId,
      clientSecret,
      refreshToken,
      senderEmail: process.env.GMAIL_SENDER_EMAIL || process.env.EMAIL_FROM || ''
    };
  }

  // 2. Service Account + Domain-Wide Delegation (Google Workspace)
  const impersonateUser = process.env.GMAIL_IMPERSONATE_USER || '';
  const hasServiceAccount = Boolean(
    (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && (process.env.GOOGLE_PRIVATE_KEY || process.env.GOOGLE_PRIVATE_KEY_1)) ||
    process.env.GOOGLE_CREDENTIALS_JSON ||
    process.env.GOOGLE_CREDENTIALS_BASE64
  );

  if (hasServiceAccount && impersonateUser) {
    return {
      mode: 'SERVICE_ACCOUNT_DWD',
      impersonateUser,
      senderEmail: process.env.GMAIL_SENDER_EMAIL || impersonateUser
    };
  }

  return null;
}

function isGmailConfigured() {
  return Boolean(getGmailAuthConfig());
}

function createGmailClient() {
  const cfg = getGmailAuthConfig();
  if (!cfg) return null;

  if (cfg.mode === 'OAUTH2') {
    const oauth2Client = new google.auth.OAuth2(
      cfg.clientId,
      cfg.clientSecret,
      'https://developers.google.com/oauthplayground'
    );
    oauth2Client.setCredentials({ refresh_token: cfg.refreshToken });
    return {
      gmail: google.gmail({ version: 'v1', auth: oauth2Client }),
      mode: cfg.mode,
      senderEmail: cfg.senderEmail
    };
  }

  // SERVICE_ACCOUNT_DWD
  const credentials = resolveGoogleServiceAccountCredentials();
  if (!credentials) {
    throw new Error('Credenciales de Service Account inválidas o incompletas.');
  }
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: [GMAIL_SEND_SCOPE],
    subject: cfg.impersonateUser
  });

  return {
    gmail: google.gmail({ version: 'v1', auth }),
    mode: cfg.mode,
    senderEmail: cfg.senderEmail
  };
}

/**
 * Envía un correo usando Gmail API sobre HTTPS.
 * @param {object} params
 * @param {string|string[]} params.to - Destinatario(s)
 * @param {string} params.subject - Asunto
 * @param {string} params.html - Cuerpo HTML
 * @param {string} [params.fromName] - Nombre visible del remitente
 * @param {Array<{filename: string, content: Buffer|string, contentType?: string}>} [params.attachments]
 */
async function sendGmailApiEmail({ to, subject, html, fromName = 'Soporte C-ERP', attachments = [] }) {
  const client = createGmailClient();
  if (!client) {
    throw new Error('Gmail API no está configurada (falta OAuth2 o GMAIL_IMPERSONATE_USER).');
  }

  const fromHeader = client.senderEmail
    ? (client.senderEmail.includes('<') ? client.senderEmail : `"${fromName}" <${client.senderEmail}>`)
    : '';

  const mimeMessage = buildRawMimeMessage({
    from: fromHeader,
    to,
    subject,
    html,
    attachments
  });

  const raw = toBase64Url(mimeMessage);
  const response = await client.gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw }
  });

  return {
    sent: true,
    provider: `GMAIL_API_${client.mode}`,
    messageId: response?.data?.id || null
  };
}

module.exports = {
  isGmailConfigured,
  getGmailAuthConfig,
  buildRawMimeMessage,
  toBase64Url,
  encodeMimeHeader,
  sendGmailApiEmail
};

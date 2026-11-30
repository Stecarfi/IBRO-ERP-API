const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildRawMimeMessage,
  encodeMimeHeader,
  toBase64Url,
  getGmailAuthConfig,
  isGmailConfigured
} = require('../src/services/gmail.service');

test('encodeMimeHeader encodes non-ASCII subjects with RFC 2047 UTF-8 Base64', () => {
  assert.equal(encodeMimeHeader('Hello World'), 'Hello World');
  const encoded = encodeMimeHeader('Restablecer Contraseña - IBRO');
  assert.ok(encoded.startsWith('=?UTF-8?B?'));
  assert.ok(encoded.endsWith('?='));
});

test('buildRawMimeMessage builds valid HTML MIME message without attachments', () => {
  const mime = buildRawMimeMessage({
    from: '"Soporte" <soporte@ibrosas.com>',
    to: 'user@example.com',
    subject: 'Recuperación de clave',
    html: '<p>Hola mundo</p>'
  });
  assert.ok(mime.includes('From: "Soporte" <soporte@ibrosas.com>'));
  assert.ok(mime.includes('To: user@example.com'));
  assert.ok(mime.includes('Content-Type: text/html; charset="UTF-8"'));
  const raw = toBase64Url(mime);
  assert.ok(!raw.includes('+') && !raw.includes('/') && !raw.includes('='));
});

test('buildRawMimeMessage builds multipart/mixed MIME message with CSV attachment', () => {
  const mime = buildRawMimeMessage({
    from: '"Talento Humano" <th@ibrosas.com>',
    to: ['a@example.com', 'b@example.com'],
    subject: 'Solicitudes',
    html: '<p>Adjunto CSV</p>',
    attachments: [
      {
        filename: 'reporte.csv',
        content: Buffer.from('col1,col2\n1,2', 'utf8'),
        contentType: 'text/csv; charset=utf-8'
      }
    ]
  });
  assert.ok(mime.includes('Content-Type: multipart/mixed;'));
  assert.ok(mime.includes('Content-Disposition: attachment; filename="reporte.csv"'));
});

test('getGmailAuthConfig detects OAuth2 and Service Account DWD modes correctly', () => {
  const keys = [
    'GMAIL_CLIENT_ID', 'GOOGLE_CLIENT_ID',
    'GMAIL_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET',
    'GMAIL_REFRESH_TOKEN', 'GOOGLE_REFRESH_TOKEN',
    'GMAIL_SENDER_EMAIL', 'GOOGLE_CREDENTIALS_BASE64', 'GMAIL_IMPERSONATE_USER'
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  keys.forEach((k) => delete process.env[k]);

  try {
    assert.equal(isGmailConfigured(), false);
    assert.equal(getGmailAuthConfig(), null);

    // Service Account + Domain-Wide Delegation
    process.env.GOOGLE_CREDENTIALS_BASE64 = Buffer.from('{}').toString('base64');
    process.env.GMAIL_IMPERSONATE_USER = 'web@ibrosas.com';
    assert.equal(isGmailConfigured(), true);
    assert.equal(getGmailAuthConfig().mode, 'SERVICE_ACCOUNT_DWD');

    // OAuth2 takes priority when set
    process.env.GOOGLE_CLIENT_ID = 'cid';
    process.env.GOOGLE_CLIENT_SECRET = 'csec';
    process.env.GOOGLE_REFRESH_TOKEN = 'rtok';
    assert.equal(getGmailAuthConfig().mode, 'OAUTH2');
  } finally {
    keys.forEach((k) => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });
  }
});

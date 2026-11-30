/**
 * Resuelve las credenciales de la Service Account de Google desde variables de entorno,
 * soportando formatos sin Base64 (más cortos y compatibles con Back4App/Vercel/etc.):
 *
 *  1. GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY (recomendado sin Base64)
 *  2. GOOGLE_CREDENTIALS_JSON (JSON plano sin Base64)
 *  3. GOOGLE_CREDENTIALS_BASE64 (Base64 o JSON plano si empieza por '{')
 *
 * @returns {{ client_email: string, private_key: string } | null}
 */
function normalizePrivateKey(rawKey) {
  if (!rawKey) return '';
  let key = String(rawKey).trim();
  // Quitar comillas envolventes si se pegaron desde .env o JSON
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1);
  }
  return key.replace(/\\n/g, '\n');
}

function parseJsonOrBase64(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const jsonText = trimmed.startsWith('{')
    ? trimmed
    : Buffer.from(trimmed, 'base64').toString('utf-8');
  const parsed = JSON.parse(jsonText);
  if (!parsed || !parsed.client_email || !parsed.private_key) return null;
  return {
    client_email: String(parsed.client_email).trim(),
    private_key: normalizePrivateKey(parsed.private_key)
  };
}

function getSplitPrivateKey() {
  const parts = [];
  for (let i = 1; i <= 12; i++) {
    const val = process.env[`GOOGLE_PRIVATE_KEY_${i}`];
    if (val) parts.push(String(val));
  }
  return parts.length > 0 ? normalizePrivateKey(parts.join('')) : '';
}

function resolveGoogleServiceAccountCredentials() {
  // 1. Campos separados sin Base64 (incluyendo GOOGLE_PRIVATE_KEY_1..12 para límites de caracteres)
  const email = String(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  const privateKey = normalizePrivateKey(process.env.GOOGLE_PRIVATE_KEY || '') || getSplitPrivateKey();
  if (email && privateKey) {
    return { client_email: email, private_key: privateKey };
  }

  // 2. JSON plano sin Base64
  if (process.env.GOOGLE_CREDENTIALS_JSON) {
    return parseJsonOrBase64(process.env.GOOGLE_CREDENTIALS_JSON);
  }

  // 3. Base64 clásico (también tolera JSON plano)
  if (process.env.GOOGLE_CREDENTIALS_BASE64) {
    return parseJsonOrBase64(process.env.GOOGLE_CREDENTIALS_BASE64);
  }

  return null;
}

module.exports = {
  resolveGoogleServiceAccountCredentials,
  normalizePrivateKey
};

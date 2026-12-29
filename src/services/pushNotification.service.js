const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const prisma = require('../prisma');

// Configuración VAPID para IBRO ERP.
// Seguridad: las claves se leen EXCLUSIVAMENTE de variables de entorno (las anteriores
// quedaron expuestas en Git y deben considerarse comprometidas). Si faltan, el envío
// de notificaciones push se deshabilita con una advertencia en lugar de tumbar el servidor.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_EMAIL = process.env.VAPID_EMAIL || 'mailto:soporte@ibrosas.com';

let pushEnabled = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    pushEnabled = true;
  } catch (err) {
    console.warn('[PushService] Claves VAPID inválidas; notificaciones push deshabilitadas:', err.message);
  }
} else {
  console.warn('[PushService] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY no definidas: notificaciones push deshabilitadas.');
}

// Fallback local temporal si la tabla PushSubscription aún no ha sido migrada en PostgreSQL
const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const SUBS_FILE = path.join(DATA_DIR, 'push_subscriptions.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
  }
}

function loadSubscriptionsFile() {
  try {
    if (!fs.existsSync(SUBS_FILE)) return [];
    const content = fs.readFileSync(SUBS_FILE, 'utf8');
    return JSON.parse(content || '[]');
  } catch (err) {
    console.error('[PushService] Error leyendo suscripciones locales:', err.message);
    return [];
  }
}

function saveSubscriptionsFile(subs) {
  try {
    ensureDataDir();
    fs.writeFileSync(SUBS_FILE, JSON.stringify(subs, null, 2), 'utf8');
  } catch (err) {
    console.error('[PushService] Error guardando suscripciones locales:', err.message);
  }
}

const isDbModelReady = () => Boolean(prisma && prisma.pushSubscription);

async function loadSubscriptions() {
  if (isDbModelReady()) {
    try {
      const rows = await prisma.pushSubscription.findMany();
      return rows.map((r) => ({
        id: r.id,
        userId: r.userId,
        username: r.username,
        subscription: r.subscription,
        userAgent: r.userAgent,
        updatedAt: r.updatedAt
      }));
    } catch (err) {
      if (err?.code !== 'P2021') {
        console.warn('[PushService] Fallback a archivo local al leer suscripciones:', err?.message);
      }
    }
  }
  return loadSubscriptionsFile();
}

class PushNotificationService {
  getPublicKey() {
    return VAPID_PUBLIC_KEY;
  }

  async saveSubscription(userId, username, subscription, userAgent = '') {
    if (!subscription || !subscription.endpoint) return false;
    if (!subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
      console.warn('[PushService] Suscripción ignorada: faltan keys p256dh o auth');
      return false;
    }

    // Validar longitud de la clave pública p256dh (debe ser exactamente 65 bytes)
    try {
      const p256Buf = Buffer.from(subscription.keys.p256dh, 'base64');
      if (p256Buf.length !== 65) {
        console.warn(`[PushService] Suscripción descartada: p256dh inválido (${p256Buf.length} bytes, se requieren 65 bytes)`);
        return false;
      }
    } catch {
      return false;
    }

    const uName = (username || '').trim().toLowerCase();
    const uId = userId ? String(userId).trim() : '';
    const ua = userAgent || 'mobile-browser';

    if (isDbModelReady()) {
      try {
        await prisma.pushSubscription.upsert({
          where: { endpoint: subscription.endpoint },
          update: {
            userId: uId,
            username: uName,
            subscription,
            userAgent: ua
          },
          create: {
            userId: uId,
            username: uName,
            endpoint: subscription.endpoint,
            subscription,
            userAgent: ua
          }
        });
        console.log(`[PushService] Suscripción persistida en PostgreSQL para: ${uName || uId}`);
        return true;
      } catch (err) {
        if (err?.code !== 'P2021') {
          console.warn('[PushService] Fallback a archivo local al guardar suscripción:', err?.message);
        }
      }
    }

    const subs = loadSubscriptionsFile();
    const existingIndex = subs.findIndex(s => s.subscription?.endpoint === subscription.endpoint);
    const subRecord = {
      id: existingIndex >= 0 ? subs[existingIndex].id : 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      userId: uId,
      username: uName,
      subscription,
      userAgent: ua,
      updatedAt: new Date().toISOString()
    };

    if (existingIndex >= 0) {
      subs[existingIndex] = subRecord;
    } else {
      subs.push(subRecord);
    }

    saveSubscriptionsFile(subs);
    console.log(`[PushService] Suscripción registrada (fallback local) para usuario: ${uName || uId}`);
    return true;
  }

  async removeSubscription(endpoint) {
    if (!endpoint) return;
    if (isDbModelReady()) {
      try {
        await prisma.pushSubscription.deleteMany({ where: { endpoint } });
        console.log(`[PushService] Suscripción removida de PostgreSQL: ${endpoint.substring(0, 30)}...`);
        return;
      } catch (err) {
        if (err?.code !== 'P2021') {
          console.warn('[PushService] Fallback local al eliminar suscripción:', err?.message);
        }
      }
    }

    const subs = loadSubscriptionsFile();
    const filtered = subs.filter(s => s.subscription && s.subscription.endpoint !== endpoint);
    if (filtered.length !== subs.length) {
      saveSubscriptionsFile(filtered);
      console.log(`[PushService] Suscripción removida: ${endpoint.substring(0, 30)}...`);
    }
  }

  async sendToSubscription(subRecord, payload) {
    if (!pushEnabled) return false;
    try {
      if (!subRecord?.subscription?.endpoint || !subRecord?.subscription?.keys?.p256dh) {
        if (subRecord?.subscription?.endpoint) await this.removeSubscription(subRecord.subscription.endpoint);
        return false;
      }
      const stringifiedPayload = typeof payload === 'string' ? payload : JSON.stringify(payload);
      await webpush.sendNotification(subRecord.subscription, stringifiedPayload);
      return true;
    } catch (err) {
      // Si la suscripción expiró, es inválida o tiene claves malformadas, removerla inmediatamente
      const isExpired = err.statusCode === 410 || err.statusCode === 404;
      const isMalformed = err.message?.includes('p256dh') || err.message?.includes('bytes long') || err.message?.includes('keys');
      if (isExpired || isMalformed) {
        console.warn(`[PushService] Suscripción removida por caducidad/error (${err.statusCode || err.message})`);
        await this.removeSubscription(subRecord.subscription?.endpoint);
      } else {
        console.error('[PushService] Error enviando push:', err.message);
      }
      return false;
    }
  }

  async sendNotificationToUser(targetUsernameOrId, payload) {
    if (!targetUsernameOrId) return 0;
    const target = String(targetUsernameOrId).trim().toLowerCase();
    const subs = await loadSubscriptions();
    const userSubs = subs.filter(s =>
      (s.username && s.username.toLowerCase() === target) ||
      (s.userId && String(s.userId).toLowerCase() === target)
    );

    if (userSubs.length === 0) return 0;

    let sentCount = 0;
    await Promise.all(userSubs.map(async (s) => {
      const ok = await this.sendToSubscription(s, payload);
      if (ok) sentCount++;
    }));

    return sentCount;
  }

  async sendNotificationToGroup(members, payload, excludeUsername = '') {
    if (!Array.isArray(members) || members.length === 0) return 0;
    const subs = await loadSubscriptions();
    const exclude = String(excludeUsername || '').trim().toLowerCase();

    const targets = new Set(
      members.map(m => {
        const u = typeof m === 'string' ? m : (m.user || m.username || m.id || '');
        return String(u).trim().toLowerCase();
      }).filter(u => u && u !== exclude)
    );

    const groupSubs = subs.filter(s =>
      (s.username && targets.has(s.username.toLowerCase())) ||
      (s.userId && targets.has(String(s.userId).toLowerCase()))
    );

    let sentCount = 0;
    await Promise.all(groupSubs.map(async (s) => {
      const ok = await this.sendToSubscription(s, payload);
      if (ok) sentCount++;
    }));

    return sentCount;
  }

  async sendNotificationToAll(payload, excludeUsername = '') {
    const subs = await loadSubscriptions();
    const exclude = String(excludeUsername || '').trim().toLowerCase();
    const targets = subs.filter(s => !exclude || s.username.toLowerCase() !== exclude);

    let sentCount = 0;
    await Promise.all(targets.map(async (s) => {
      const ok = await this.sendToSubscription(s, payload);
      if (ok) sentCount++;
    }));

    return sentCount;
  }
}

module.exports = new PushNotificationService();

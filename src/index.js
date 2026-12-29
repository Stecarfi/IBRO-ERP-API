require('dotenv').config();

process.on('unhandledRejection', (reason, promise) => {
  console.warn('[Process] Unhandled Promise Rejection (handled gracefully):', reason?.message || reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception (fatal):', err?.stack || err?.message || err);
  if (require.main === module && process.env.NODE_ENV === 'production') {
    // Evitar que Node continúe en estado corrupto tras una excepción fatal; Render reinicia el contenedor automáticamente.
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 2000).unref();
  }
});

const prisma = require('./prisma');
const nodemailer = require('nodemailer');
const express = require('express');
const { initCronJobs } = require('./cron.service');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const { createOriginChecker } = require('./config/cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { z } = require('zod');
const { validateSyncPayload, sanitizeBackendForPrisma, safeDate, safeJson } = require('./validators');
const { askGemini, geminiLogs } = require('./geminiService');
const { sendRecoveryEmail, verifySmtpConnection, sendLockoutEmail, sendNewSolicitudAlertEmail } = require('./emailService');
const driveService = require('./services/drive.service');
const videoStreamService = require('./services/video-stream.service');
const pushNotificationService = require('./services/pushNotification.service');
const auditoriaService = require('./services/auditoria.service');
const { JWT_SECRET } = require('./config/jwtSecret');
const { isAdminUser, requireAdmin, requireModuleAccess, getAccessContext } = require('./middlewares/rbac.middleware');
const {
  sanitizeUser,
  sanitizeOtherUser,
  canWriteCollection,
  roleHasAction,
  roleHasModule,
  PROTECTED_USER_FIELDS,
  BUDGET_USER_FIELDS,
  INFORMES_CALENDAR_FIELDS,
  pick
} = require('./security/permissions');
const { parseDbWindowQuery, buildTransactionalWhere } = require('./utils/dbQueryWindow');
const { nextClienteExternoCodigo, ensureUniqueCotizacionExternaCodigo } = require('./utils/campoCodeGenerator');

// Fase 0 (seguridad): campos que jamás deben viajar en broadcasts de Socket.io
const sanitizeDiffForBroadcast = (diff) => {
  if (!diff || typeof diff !== 'object') return null;
  const out = {};
  for (const key of Object.keys(diff)) {
    if (key === 'pendingResets') continue;
    if (key === 'users' && diff.users && typeof diff.users === 'object') {
      out.users = {
        ...diff.users,
        upserted: (diff.users.upserted || []).map((u) => sanitizeUser(u))
      };
      continue;
    }
    out[key] = diff[key];
  }
  return out;
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const path = require('path');
const app = express();
let io; // Instancia global de Socket.io
app.set('trust proxy', 1); // Solución para error de express-rate-limit en Render (X-Forwarded-For)

// 🔒 CORS centralizado al inicio absoluto del pipeline HTTP (antes de cookies, helmet, rate-limit y body-parser)
// Garantiza que preflights OPTIONS y respuestas de error (401/403/413/429/500) siempre incluyan Access-Control-Allow-Origin.
const corsOriginChecker = createOriginChecker();
const DEFAULT_CORS_HEADERS = 'Content-Type, Authorization, Accept, Origin, X-Requested-With, x-user-id, x-user, x-client-role, x-module, x-modulo, x-refresh-token, x-role, Range, Cache-Control, Pragma, Expires';

app.use((req, res, next) => {
  const requestOrigin = req.headers.origin;
  if (requestOrigin && corsOriginChecker.isAllowed(requestOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.vary('Origin');
  }
  if (req.method === 'OPTIONS') {
    if (requestOrigin && corsOriginChecker.isAllowed(requestOrigin)) {
      const requestedHeaders = req.headers['access-control-request-headers'];
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
      res.setHeader('Access-Control-Allow-Headers', requestedHeaders || DEFAULT_CORS_HEADERS);
      res.setHeader('Access-Control-Max-Age', '86400');
      return res.status(204).end();
    }
    return res.status(204).end();
  }
  next();
});

app.use(cors({
  origin: corsOriginChecker.origin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: DEFAULT_CORS_HEADERS.split(',').map((h) => h.trim()),
  exposedHeaders: ['X-Total-Count', 'X-Page', 'X-Limit', 'X-Total-Pages', 'Retry-After'],
  maxAge: 86400
}));

app.use(cookieParser());
const rateLimit = require('express-rate-limit');
const { setupCronJobs } = require('./cron/backup');

// Iniciar tareas en segundo plano (desactivadas en entorno de pruebas)
if (process.env.NODE_ENV !== 'test') {
  setupCronJobs();
  initCronJobs();
}

// Middleware de Autenticación Ultra-Resiliente (Bearer > Cookies > Fallback BD)
const authenticateToken = async (req, res, next) => {
  // Precedencia estricta: 1) Authorization Bearer header, 2) Cookie token
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
  const cookieToken = req.cookies?.token || null;

  const candidateTokens = [bearerToken, cookieToken].filter(Boolean);
  let authenticatedUser = null;

  for (const token of candidateTokens) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { clockTolerance: 60 });
      if (decoded && decoded.id) {
        authenticatedUser = decoded;
        break; // Éxito con este token
      }
    } catch (err) {
      // Continuar al siguiente token candidato si este expiró o es inválido
    }
  }

  if (authenticatedUser) {
    req.user = authenticatedUser;
    return next();
  }

  // Fase 0 (seguridad): se eliminó el fallback por cabeceras 'x-user-id' / 'x-user'.
  // Permitía autenticarse como cualquier usuario (incluido el administrador) sin token.

  console.error(`[AUTH ERROR] Unauthorized request to: ${req.originalUrl}. Auth header: ${authHeader ? 'PRESENT' : 'MISSING'}, Cookies: ${cookieToken ? 'PRESENT' : 'MISSING'}`);
  return res.status(401).json({ error: 'Acceso denegado. Sesión no autenticada o token expirado.', code: 'UNAUTHORIZED' });
};

const optionalAuthenticateToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
  const cookieToken = req.cookies?.token || null;
  const candidateTokens = [bearerToken, cookieToken].filter(Boolean);

  for (const token of candidateTokens) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { clockTolerance: 60 });
      if (decoded) {
        req.user = decoded;
        break;
      }
    } catch {}
  }
  next();
};

// 🪖 Cabeceras de seguridad HTTP (helmet).
// - CSP deshabilitada: la API también sirve la PWA/estáticos y una CSP estricta los rompería.
// - CORP 'cross-origin': el frontend (otro dominio) debe poder cargar imágenes/streams de la API.
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }
}));

// 🛡️ Rate Limiting Global (Anti-DDoS) - Excluye preflights OPTIONS y video streaming
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: parseInt(process.env.API_RATE_LIMIT_MAX, 10) || 4000, // límite amplio para múltiples equipos tras una misma IP corporativa
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    const requestOrigin = req.headers?.origin;
    if (requestOrigin && corsOriginChecker.isAllowed(requestOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.vary('Origin');
    }
    res.status(429).json({ error: 'Demasiadas peticiones detectadas (Anti-DDoS). Intente más tarde.' });
  },
  skip: (req) => req.method === 'OPTIONS' || req.path.startsWith('/drive-stream/') || req.path.startsWith('/media/') || req.path === '/health'
});
app.use('/api/', apiLimiter);

// 🛡️ Rate Limiting Estricto para Login (Anti-Fuerza Bruta)
const loginLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutos
  max: 10, // máximo 10 intentos
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos de inicio de sesión. Espere 5 minutos.' }
});

// 🛡️ Rate Limiting Estricto para recuperación / restablecimiento de contraseña (anti enumeración y fuerza bruta del código)
const recoverLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes de recuperación. Intente de nuevo en 15 minutos.' }
});
const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos de restablecimiento. Intente de nuevo en 15 minutos.' }
});
// Incrementar límite de tamaño para soportar imágenes en Base64 en solicitudes/PQRS
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Configuración de almacenamiento de avatares (Subida de fotos)
const fs = require('fs');
const multer = require('multer');
const crypto = require('crypto');
const uploadsDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.memoryStorage(); // Cambiado a memory storage para subir a Google Drive
const upload = multer({ 
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB máximo
    fileFilter: function (req, file, cb) {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Formato no válido. Solo se permiten archivos de imagen (fotos).'));
        }
    }
});

app.post('/api/upload-avatar', authenticateToken, upload.single('avatar'), async (req, res) => {
    try {
        const username = req.body.username || req.user?.user;
        if (!username) return res.status(400).json({ error: 'Username required' });
        if (!req.file) return res.status(400).json({ error: 'No avatar file provided' });

        const isAdmin = await isAdminUser(req.user);
        if (username.toLowerCase() !== req.user?.user?.toLowerCase() && !isAdmin) {
            return res.status(403).json({ error: 'No autorizado para modificar el avatar de otro usuario.' });
        }
        
        if (!driveService.isAvailable()) {
            return res.status(503).json({ error: 'El servicio de Google Drive no está disponible para almacenar avatares.' });
        }

        // 1. Eliminar foto anterior si era de Drive
        const user = await prisma.user.findFirst({ where: { user: { equals: username, mode: 'insensitive' } } });
        if (user && user.foto && user.foto.includes('drive.google.com')) {
            try {
                await driveService.deleteByUrl(user.foto);
            } catch (driveDelErr) {
                console.error('[UPLOAD-AVATAR] Error al eliminar avatar anterior de Drive:', driveDelErr.message);
            }
        }
        
        // 2. Subir nuevo avatar directamente a Drive en Usuarios/user_{id}
        const userFolder = `user_${user?.id || username}`;
        const newUrl = await driveService.uploadFile(
            req.file.buffer, 
            req.file.originalname, 
            req.file.mimetype,
            ['Usuarios', userFolder]
        );
        
        // 3. Guardar URL en la base de datos
        await prisma.user.updateMany({
            where: { user: { equals: username, mode: 'insensitive' } },
            data: { foto: newUrl }
        });
        
        broadcastUpdate('DB_UPDATE');
        res.json({ url: newUrl });
    } catch (error) {
        console.error('[UPLOAD-AVATAR] Error:', error);
        res.status(500).json({ error: error.message || 'Error uploading avatar to Google Drive' });
    }
});

const uploadEvidence = multer({ 
    storage: storage,
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB máximo
    fileFilter: function (req, file, cb) {
        if (file.mimetype.startsWith('image/') || 
            file.mimetype === 'application/pdf' ||
            file.mimetype.includes('document')) {
            cb(null, true);
        } else {
            cb(new Error('Formato no válido. Solo imágenes y documentos PDF/Word.'));
        }
    }
});

app.post('/api/upload-evidence', authenticateToken, uploadEvidence.array('evidencias', 10), async (req, res) => {
    try {
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'No files uploaded' });
        }

        if (!driveService.isAvailable()) {
            return res.status(503).json({ error: 'El servicio de Google Drive no está disponible para almacenar evidencias.' });
        }

        const rawModule = req.body.modulo || req.body.module || 'Servicios';
        const moduleFolder = rawModule.charAt(0).toUpperCase() + rawModule.slice(1).toLowerCase();
        const caseId = req.body.serviceId || req.body.servicioId || req.body.pqrsId || req.body.id || 'general';
        const folderSegments = [moduleFolder, `caso_${caseId}`];

        const urls = [];
        for (const file of req.files) {
            const driveUrl = await driveService.uploadFile(
                file.buffer, 
                file.originalname, 
                file.mimetype,
                folderSegments
            );
            urls.push(driveUrl);
        }

        res.json({ urls });
    } catch (error) {
        console.error('[UPLOAD-EVIDENCE] Error:', error);
        res.status(500).json({ error: error.message || 'Error uploading evidence to Google Drive' });
    }
});

app.delete('/api/remove-avatar', authenticateToken, async (req, res) => {
    try {
        const username = req.body.username || req.user?.user;
        if (!username) return res.status(400).json({ error: 'Username required' });

        const isAdmin = await isAdminUser(req.user);
        if (username.toLowerCase() !== req.user?.user?.toLowerCase() && !isAdmin) {
            return res.status(403).json({ error: 'No autorizado para eliminar el avatar de otro usuario.' });
        }
        
        const user = await prisma.user.findFirst({ where: { user: { equals: username, mode: 'insensitive' } } });
        if (user && user.foto) {
            if (user.foto.includes('drive.google.com')) {
                try {
                    await driveService.deleteByUrl(user.foto);
                } catch (driveDelErr) {
                    console.error('[REMOVE-AVATAR] Error al eliminar avatar de Drive:', driveDelErr.message);
                }
            } else {
                try {
                    const oldFileName = path.basename(user.foto);
                    const oldFilePath = path.join(uploadsDir, oldFileName);
                    if (fs.existsSync(oldFilePath)) {
                        fs.unlinkSync(oldFilePath);
                    }
                } catch (e) {
                    console.error('[REMOVE-AVATAR] Error al eliminar avatar local:', e.message);
                }
            }
        }
        
        await prisma.user.updateMany({
            where: { user: { equals: username, mode: 'insensitive' } },
            data: { foto: null }
        });
        broadcastUpdate('DB_UPDATE');
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Error removing avatar' });
    }
});

// Endpoint dedicado para firma digital del asesor
app.post('/api/upload-signature', authenticateToken, async (req, res) => {
    try {
        const { username, signature } = req.body;
        const targetUser = username || req.user?.user;
        if (!targetUser) return res.status(400).json({ error: 'Username required' });
        if (!signature || typeof signature !== 'string') {
            return res.status(400).json({ error: 'Signature data is required' });
        }

        const isAdmin = await isAdminUser(req.user);
        if (targetUser.toLowerCase() !== req.user?.user?.toLowerCase() && !isAdmin) {
            return res.status(403).json({ error: 'No autorizado para modificar la firma de otro usuario.' });
        }

        await prisma.user.updateMany({
            where: { user: { equals: targetUser, mode: 'insensitive' } },
            data: { firma: signature }
        });

        broadcastUpdate('DB_UPDATE');
        res.json({ success: true, firma: signature });
    } catch (error) {
        console.error('Error uploading signature:', error);
        res.status(500).json({ error: 'Error uploading signature' });
    }
});

app.delete('/api/remove-signature', authenticateToken, async (req, res) => {
    try {
        const { username } = req.body;
        const targetUser = username || req.user?.user;
        if (!targetUser) return res.status(400).json({ error: 'Username required' });

        const isAdmin = await isAdminUser(req.user);
        if (targetUser.toLowerCase() !== req.user?.user?.toLowerCase() && !isAdmin) {
            return res.status(403).json({ error: 'No autorizado para eliminar la firma de otro usuario.' });
        }

        await prisma.user.updateMany({
            where: { user: { equals: targetUser, mode: 'insensitive' } },
            data: { firma: '' }
        });

        broadcastUpdate('DB_UPDATE');
        res.json({ success: true });
    } catch (error) {
        console.error('Error removing signature:', error);
        res.status(500).json({ error: 'Error removing signature' });
    }
});

// Endpoint genérico de subida de archivos (Evidencias de PQRS, Solicitudes, etc.)
app.post('/api/upload', authenticateToken, upload.array('files', 5), async (req, res) => {
    try {
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'No files uploaded' });
        }

        if (!driveService.isAvailable()) {
            return res.status(503).json({ error: 'El servicio de Google Drive no está disponible.' });
        }

        const targetFolder = req.body.folder || 'General';
        const folderSegments = [targetFolder];

        const uploadedFiles = [];
        for (const file of req.files) {
            const driveUrl = await driveService.uploadFile(file.buffer, file.originalname, file.mimetype, folderSegments);
            uploadedFiles.push({
                name: file.originalname,
                type: file.mimetype,
                size: file.size,
                url: driveUrl
            });
        }
        res.json({ success: true, files: uploadedFiles });
    } catch (error) {
        console.error('Error uploading generic files:', error);
        res.status(500).json({ error: error.message || 'Error uploading files to Google Drive' });
    }
});

const uploadCourseMaterial = multer({
    storage: storage,
    limits: { fileSize: 150 * 1024 * 1024 }, // 150MB máximo
    fileFilter: function (req, file, cb) {
        if (file.mimetype.includes('pdf') ||
            file.mimetype.includes('powerpoint') ||
            file.mimetype.includes('presentation') ||
            file.mimetype.includes('document') ||
            file.mimetype.includes('msword') ||
            file.mimetype.includes('application/vnd') ||
            file.mimetype.includes('application/pdf') ||
            file.mimetype.startsWith('image/') ||
            file.mimetype.startsWith('video/') ||
            /\.(pdf|ppt|pptx|pps|ppsx|doc|docx|xls|xlsx|png|jpe?g|webp|gif|svg|mp4|mov|webm|mkv|avi|m4v)$/i.test(file.originalname || '')) {
            cb(null, true);
        } else {
            cb(new Error('Tipo de archivo no permitido. Se permiten documentos (PDF, Office), imágenes y videos (MP4, WebM, MOV).')); 
        }
    }
});

app.post('/api/upload-course-material', authenticateToken, uploadCourseMaterial.array('materiales', 10), async (req, res) => {
    try {
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'No files uploaded' });
        }

        if (!driveService.isAvailable()) {
            return res.status(503).json({ error: 'El servicio de Google Drive no está disponible para materiales de capacitación.' });
        }

        const courseId = req.body.courseId || req.body.cursoId || 'general';
        const folderSegments = ['Capacitaciones', `curso_${courseId}`];

        const uploadedMaterials = [];
        for (const file of req.files) {
            const fileUrl = await driveService.uploadDocument(file.buffer, file.originalname, file.mimetype, folderSegments);

            uploadedMaterials.push({
                nombre: file.originalname,
                url: fileUrl,
                tamano: file.size,
                mimetype: file.mimetype
            });
        }

        res.json({ 
            success: true, 
            materials: uploadedMaterials, 
            urls: uploadedMaterials.map(m => m.url) 
        });
    } catch (error) {
        console.error('[UPLOAD-COURSE] Error:', error);
        res.status(500).json({ error: error.message || 'Error uploading course material to Google Drive' });
    }
});

const os = require('os');
const videoDiskStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, os.tmpdir());
    },
    filename: function (req, file, cb) {
        const safe = (file.originalname || 'video.mp4').replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, `ibro_vid_${Date.now()}_${safe}`);
    }
});

const uploadCourseVideo = multer({
    storage: videoDiskStorage,
    limits: { fileSize: 500 * 1024 * 1024 }, // 500MB en disco sin saturar RAM
    fileFilter: function (req, file, cb) {
        if (file.mimetype.startsWith('video/') || file.originalname.match(/\.(mp4|mov|webm|mkv|avi|m4v)$/i)) {
            cb(null, true);
        } else {
            cb(new Error('Tipo de archivo no permitido. Solo se permiten videos (MP4, WebM, MOV, etc.).'));
        }
    }
});

app.post('/api/upload-course-video', authenticateToken, (req, res, next) => {
    req.setTimeout(10 * 60 * 1000);
    res.setTimeout(10 * 60 * 1000);
    uploadCourseVideo.single('video')(req, res, (err) => {
        if (err) {
            console.error('[UPLOAD-COURSE-VIDEO] Error de multer:', err.message);
            return res.status(400).json({ error: err.message || 'Error al recibir el archivo de video.' });
        }
        next();
    });
}, async (req, res) => {
    const tempFilePath = req.file?.path;
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No se envió ningún archivo de video.' });
        }

        if (!driveService.isAvailable()) {
            return res.status(503).json({ error: 'El servicio de Google Drive no está disponible para almacenar videos.' });
        }

        const courseId = req.body.courseId || req.body.cursoId || 'general';
        const folderSegments = ['Capacitaciones', `curso_${courseId}`, 'Videos'];

        const fileResult = await driveService.uploadVideoFile(
            tempFilePath || req.file.buffer,
            req.file.originalname,
            req.file.mimetype || 'video/mp4',
            folderSegments
        );

        // Mover desde disco temporal a caché local de video (0 RAM) para streaming progresivo HTTP 206
        if (tempFilePath) {
            videoStreamService.saveFileToCache(fileResult.fileId, tempFilePath, {
                name: req.file.originalname,
                mimeType: req.file.mimetype || 'video/mp4',
                size: req.file.size
            });
        } else if (req.file.buffer) {
            videoStreamService.saveToCache(fileResult.fileId, req.file.buffer, {
                name: req.file.originalname,
                mimeType: req.file.mimetype || 'video/mp4',
                size: req.file.size
            });
        }

        res.json({
            success: true,
            fileId: fileResult.fileId,
            fileName: req.file.originalname,
            url: `/api/drive-stream/${fileResult.fileId}`,
            driveUrl: fileResult.webViewLink || `https://drive.google.com/file/d/${fileResult.fileId}/view`,
            size: req.file.size,
            mimetype: req.file.mimetype || 'video/mp4'
        });
    } catch (error) {
        console.error('[UPLOAD-COURSE-VIDEO] Error:', error);
        res.status(500).json({ error: error.message || 'Error al subir el video a Google Drive' });
    } finally {
        // Garantizar limpieza del archivo temporal si no fue movido a caché
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath); } catch {}
        }
    }
});

// Endpoint proxy/streaming de alto rendimiento para transmitir archivos de Google Drive (con soporte HTTP 206 Range, Smart Video Cache y control de fugas de sockets)
const handleDriveStream = (req, res) => videoStreamService.handleStream(req, res);

app.get('/api/drive-stream/:fileId', handleDriveStream);
app.head('/api/drive-stream/:fileId', handleDriveStream);

// Endpoint para validar disponibilidad y permisos de archivo en Google Drive (Requisito 4)
app.get('/api/drive-file-status/:fileId', optionalAuthenticateToken, async (req, res) => {
    try {
        const { fileId } = req.params;
        const status = await driveService.checkFileAvailability(fileId);
        return res.json(status);
    } catch (err) {
        return res.status(500).json({ available: false, status: 'ERROR', error: err.message });
    }
});

// Endpoint para reconocimiento y validación automática de duración de videos de YouTube
app.get('/api/youtube-duration', async (req, res) => {
    try {
        const rawUrl = req.query.url || req.query.videoId || '';
        if (!rawUrl || typeof rawUrl !== 'string') {
            return res.status(400).json({ error: 'url o videoId es requerido' });
        }

        let videoId = rawUrl.trim();
        const m = videoId.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/))([\w-]{11})/);
        if (m) videoId = m[1];

        if (!videoId || videoId.length !== 11) {
            return res.status(400).json({ error: 'ID o URL de video de YouTube inválido' });
        }

        const https = require('https');
        const fetchPromise = new Promise((resolve) => {
            const ytReq = https.get('https://www.youtube.com/watch?v=' + videoId, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
                }
            }, (ytRes) => {
                let data = '';
                ytRes.on('data', chunk => data += chunk);
                ytRes.on('end', () => {
                    let totalSecs = 0;
                    const m1 = data.match(/"approxDurationMs":"(\d+)"/);
                    if (m1) {
                        totalSecs = Math.round(parseInt(m1[1], 10) / 1000);
                    } else {
                        const m2 = data.match(/"lengthSeconds":"(\d+)"/);
                        if (m2) {
                            totalSecs = parseInt(m2[1], 10);
                        } else {
                            const m3 = data.match(/itemprop="duration" content="PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?"/);
                            if (m3) {
                                const h = parseInt(m3[1] || '0', 10);
                                const min = parseInt(m3[2] || '0', 10);
                                const s = parseInt(m3[3] || '0', 10);
                                totalSecs = h * 3600 + min * 60 + s;
                            }
                        }
                    }

                    if (totalSecs > 0) {
                        const mins = Math.floor(totalSecs / 60);
                        const secs = totalSecs % 60;
                        const formatted = mins > 0 ? `${mins} min ${secs} s` : `${secs} s`;
                        return resolve({
                            success: true,
                            videoId,
                            seconds: totalSecs,
                            minutes: Math.ceil(totalSecs / 60),
                            formatted
                        });
                    }

                    resolve({ success: false, error: 'No se pudo detectar la duración del video de YouTube' });
                });
            });

            ytReq.on('error', (err) => resolve({ success: false, error: err.message }));
            ytReq.setTimeout(6000, () => {
                ytReq.destroy();
                resolve({ success: false, error: 'Tiempo de espera agotado al consultar YouTube' });
            });
        });

        const result = await fetchPromise;
        if (!result.success) {
            return res.status(422).json(result);
        }
        res.json(result);
    } catch (err) {
        console.error('[YOUTUBE-DURATION] Error:', err);
        res.status(500).json({ error: 'Error interno al consultar duración de YouTube' });
    }
});

// Endpoint administrativo para reiniciar capacitación a un usuario (Requisito 6 y 7)
app.post('/api/capacitaciones/:id/reset-user', authenticateToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { userId, razon } = req.body;

        if (!userId) {
            return res.status(400).json({ error: 'userId es requerido para reiniciar el curso' });
        }

        const callerUser = req.user;
        const callerDb = await prisma.user.findFirst({
            where: { user: callerUser.user },
            include: { role: true }
        });

        const isAdmin = String(callerDb?.roleId) === '1' || roleHasModule(callerDb?.role, 'admin') || /admin|gerent|director/i.test(String(callerDb?.role?.name || callerDb?.cargo || ''));
        if (!isAdmin) {
            return res.status(403).json({ error: 'No tienes permisos de administrador para reiniciar capacitaciones' });
        }

        const cap = await prisma.capacitacion.findUnique({ where: { id } });
        if (!cap) {
            return res.status(404).json({ error: 'Capacitación no encontrada' });
        }

        const asistentes = Array.isArray(cap.asistentes) ? [...cap.asistentes] : [];
        const idx = asistentes.findIndex(a => a.userId === userId || String(a.userId).toLowerCase() === String(userId).toLowerCase());

        let isNewAssignment = false;
        let prevCiclo = 1;

        if (idx === -1) {
            // Usuario no estaba asignado: registrar nueva asignación oficial
            isNewAssignment = true;
            const targetUser = await prisma.user.findFirst({
                where: {
                    OR: [
                        { id: userId },
                        { user: userId }
                    ]
                }
            });

            const newAsistente = {
                userId: targetUser ? targetUser.user : userId,
                nombre: targetUser ? `${targetUser.nombre || ''} ${targetUser.apellido || ''}`.trim() || targetUser.user : userId,
                cargo: targetUser?.cargo || 'Colaborador',
                estado: 'En progreso',
                asistenciaConfirmada: true,
                lecturaCompletada: false,
                videoCompletado: false,
                evaluacionPresentada: false,
                score: null,
                correctCount: null,
                totalCount: null,
                ciclo: 1,
                fechaInicio: new Date().toISOString(),
                fechaAsignacion: new Date().toISOString(),
                asignadoPor: callerUser.user,
                razon: razon || 'Asignación formal de capacitación por administración'
            };
            asistentes.push(newAsistente);
        } else {
            // Usuario ya registrado: archivar intento en historial e iniciar nuevo ciclo formativo
            const prevData = asistentes[idx];
            prevCiclo = prevData.ciclo || 1;
            const prevHistory = Array.isArray(prevData.historialCiclos) ? [...prevData.historialCiclos] : [];

            prevHistory.push({
                ciclo: prevCiclo,
                estadoFinal: prevData.estado || 'Reprobado',
                score: prevData.score ?? null,
                correctCount: prevData.correctCount ?? null,
                totalCount: prevData.totalCount ?? null,
                fechaEvaluacion: prevData.fechaEvaluacion || null,
                fechaReinicio: new Date().toISOString(),
                reiniciadoPor: callerUser.user,
                razon: razon || 'Reinicio autorizado por administración para nueva oportunidad formativa'
            });

            asistentes[idx] = {
                ...prevData,
                estado: 'En progreso',
                asistenciaConfirmada: true,
                lecturaCompletada: false,
                videoCompletado: false,
                bloqueadoPorReprobacion: false,
                evaluacionPresentada: false,
                score: null,
                correctCount: null,
                totalCount: null,
                fechaEvaluacion: null,
                ciclo: prevCiclo + 1,
                fechaReinicio: new Date().toISOString(),
                reiniciadoPor: callerUser.user,
                historialCiclos: prevHistory
            };
        }

        const updatedCap = await prisma.capacitacion.update({
            where: { id },
            data: { asistentes }
        });

        // Registrar en Auditoría formal
        try {
            await prisma.auditoria.create({
                data: {
                    userId: callerDb.id,
                    fecha: new Date(),
                    action: isNewAssignment ? 'ASIGNACION_CAPACITACION' : 'REINICIO_CAPACITACION',
                    modulo: 'capacitaciones',
                    recordDetails: isNewAssignment
                        ? `Asignación de curso "${cap.tema}" para el colaborador ${userId}. Motivo: ${razon || 'Asignación administrativa'}`
                        : `Reinicio de curso "${cap.tema}" para el colaborador ${userId} (Ciclo ${prevCiclo + 1}). Motivo: ${razon || 'Solicitud de nueva oportunidad'}`,
                    shadowingData: {
                        capacitacionId: id,
                        tema: cap.tema,
                        targetUserId: userId,
                        nuevoCiclo: isNewAssignment ? 1 : prevCiclo + 1,
                        adminUser: callerUser.user,
                        isNewAssignment
                    }
                }
            });
        } catch (auditErr) {
            console.warn('[AUDIT ERROR] No se pudo guardar auditoría de capacitación:', auditErr.message);
        }

        // Notificación en tiempo real para el colaborador convocado (Requisito 5)
        try {
            const targetDbUser = await prisma.user.findFirst({
                where: { OR: [{ id: userId }, { user: { equals: userId, mode: 'insensitive' } }] }
            });
            if (targetDbUser) {
                const notifId = `notif_cap_${id}_${targetDbUser.id}`;
                await prisma.notificacion.upsert({
                    where: { id: notifId },
                    update: {
                        titulo: isNewAssignment ? `Capacitación Asignada: ${cap.tema}` : `Capacitación Reiniciada: ${cap.tema}`,
                        mensaje: isNewAssignment
                            ? `Se te ha asignado la capacitación "${cap.tema}". Ingresa para certificar tus conocimientos.`
                            : `Se te ha habilitado un nuevo ciclo para la capacitación "${cap.tema}". Ya puedes realizar nuevamente tu evaluación.`,
                        de: callerUser.user || 'Administrador',
                        tipo: 'capacitacion',
                        targetModule: 'capacitaciones',
                        fecha: new Date(),
                        leida: false
                    },
                    create: {
                        id: notifId,
                        paraId: targetDbUser.id,
                        titulo: isNewAssignment ? `Capacitación Asignada: ${cap.tema}` : `Capacitación Reiniciada: ${cap.tema}`,
                        mensaje: isNewAssignment
                            ? `Se te ha asignado la capacitación "${cap.tema}". Ingresa para certificar tus conocimientos.`
                            : `Se te ha habilitado un nuevo ciclo para la capacitación "${cap.tema}". Ya puedes realizar nuevamente tu evaluación.`,
                        de: callerUser.user || 'Administrador',
                        tipo: 'capacitacion',
                        targetModule: 'capacitaciones',
                        fecha: new Date(),
                        leida: false
                    }
                });
                if (io) {
                    io.emit('DB_UPDATE', { module: 'notificaciones' });
                }
            }
        } catch (notifErr) {
            console.warn('[NOTIF ERROR] No se pudo crear notificación de capacitación:', notifErr.message);
        }

        // Notificar en tiempo real por Socket.io si está disponible
        if (io) {
            io.emit('DB_UPDATE', { module: 'capacitaciones' });
            io.emit('DB_UPDATE', { module: 'notificaciones' });
        }

        return res.json({
            success: true,
            isNewAssignment,
            message: isNewAssignment
                ? `Curso "${cap.tema}" asignado exitosamente a ${userId}.`
                : `Curso reiniciado exitosamente para ${userId}. El colaborador ha avanzado al Ciclo ${prevCiclo + 1}.`,
            capacitacion: updatedCap
        });
    } catch (error) {
        console.error('[RESET/ASSIGN-CAPACITACION] Error:', error);
        return res.status(500).json({ error: 'Error al procesar asignación/reinicio de curso: ' + error.message });
    }
});

// Alias para asignación directa de cursos a colaboradores
app.post('/api/capacitaciones/:id/assign-user', authenticateToken, async (req, res) => {
    // Redirige al handler unificado de asignación / reinicio
    return app._router.handle({ ...req, url: `/api/capacitaciones/${req.params.id}/reset-user` }, res);
});

// Endpoint directo para eliminar capacitaciones por ID (Requisito 1)
app.delete('/api/capacitaciones/:id', authenticateToken, async (req, res) => {
    try {
        const { id } = req.params;
        const callerUser = req.user;
        const callerDb = await prisma.user.findFirst({
            where: { user: callerUser.user },
            include: { role: true }
        });

        const isAdmin = String(callerDb?.roleId) === '1' || roleHasModule(callerDb?.role, 'admin') || /admin|gerent|director/i.test(String(callerDb?.role?.name || callerDb?.cargo || ''));
        if (!isAdmin) {
            return res.status(403).json({ error: 'No tienes permisos de administrador para eliminar capacitaciones' });
        }

        const cap = await prisma.capacitacion.findUnique({ where: { id } });
        if (!cap) {
            return res.status(404).json({ error: 'Capacitación no encontrada' });
        }

        await prisma.capacitacion.delete({ where: { id } });

        try {
            await prisma.notificacion.deleteMany({
                where: {
                    targetModule: 'capacitaciones',
                    OR: [
                        { id: { startsWith: `notif_cap_${id}` } },
                        { id: { contains: id } }
                    ]
                }
            });
        } catch (_) {}

        try {
            await prisma.auditoria.create({
                data: {
                    userId: callerDb.id,
                    fecha: new Date(),
                    action: 'ELIMINAR_CAPACITACION',
                    modulo: 'capacitaciones',
                    recordDetails: `Eliminación de la capacitación "${cap.tema}" (ID: ${id})`,
                    shadowingData: { capacitacionId: id, tema: cap.tema, adminUser: callerUser.user }
                }
            });
        } catch (auditErr) {
            console.warn('[AUDIT ERROR] No se pudo guardar auditoría:', auditErr.message);
        }

        if (io) {
            io.emit('DB_UPDATE', { module: 'capacitaciones' });
            io.emit('DB_UPDATE', { module: 'notificaciones' });
        }

        return res.json({ success: true, message: 'Capacitación eliminada exitosamente' });
    } catch (err) {
        console.error('[CAPACITACIONES-DELETE] Error:', err);
        return res.status(500).json({ error: 'Error al eliminar la capacitación: ' + err.message });
    }
});

// Endpoint para registrar eventos de avance y auditoría de capacitaciones (Requisito 8)
app.post('/api/capacitaciones/:id/log-event', authenticateToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { eventType, details } = req.body;
        const user = req.user;

        const userDb = await prisma.user.findFirst({ where: { user: user.user } });
        if (!userDb) return res.status(404).json({ error: 'Usuario no encontrado' });

        await prisma.auditoria.create({
            data: {
                userId: userDb.id,
                fecha: new Date(),
                action: eventType || 'EVENTO_CAPACITACION',
                modulo: 'capacitaciones',
                recordDetails: details || `Evento en capacitación ID ${id}`,
                shadowingData: { capacitacionId: id, user: user.user, details }
            }
        });

        res.json({ success: true });
    } catch (e) {
        console.error('[LOG-CAPACITACION-EVENT] Error:', e.message);
        res.status(500).json({ error: e.message });
    }
});

// Exponer archivos estáticos de la carpeta de uploads
app.use('/uploads', express.static(uploadsDir));
// Mantener la ruta de avatares temporalmente para compatibilidad
app.use('/avatars', express.static(path.join(__dirname, 'public/avatars')));

// Servir archivos estáticos del frontend desde la carpeta de distribución de Vite
app.use(express.static(path.join(__dirname, '../../IBRIO-ERP-APP/dist')));

// 📱 Servir Aplicativo Móvil PWA e Instalador para Celulares
const mobileDir = path.join(__dirname, 'public/mobile');
app.use('/mobile', express.static(mobileDir));
app.use('/app', express.static(mobileDir));

// Rutas directas para descargar / instalar el aplicativo móvil
app.get(['/descargar', '/instalar', '/download'], (req, res) => {
  const downloadPath = path.join(mobileDir, 'descargar.html');
  if (fs.existsSync(downloadPath)) {
    return res.sendFile(downloadPath);
  }
  return res.redirect('/mobile');
});

// Descarga directa de APK si está disponible
app.get(['/api/download/apk', '/descargar/apk'], (req, res) => {
  const apkPath = path.join(__dirname, 'public/apk/ibro-erp.apk');
  if (fs.existsSync(apkPath)) {
    return res.download(apkPath, 'G-IBRO-ERP.apk');
  }
  return res.redirect('/descargar');
});

// Enrutamiento PWA Móvil
app.get(['/app', '/app/*splat', '/mobile', '/mobile/*splat'], (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
  const mobileIndex = path.join(mobileDir, 'index.html');
  if (fs.existsSync(mobileIndex)) {
    return res.sendFile(mobileIndex);
  }
  next();
});

// Servir manifest e iconos en la raíz para compatibilidad PWA global
app.get('/manifest.json', (req, res, next) => {
  const manifestPath = path.join(mobileDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    res.setHeader('Content-Type', 'application/manifest+json');
    return res.sendFile(manifestPath);
  }
  next();
});

app.get(['/Rombo_Nuevo.png', '/favicon.svg'], (req, res, next) => {
  const iconPath = path.join(mobileDir, req.path.replace('/', ''));
  if (fs.existsSync(iconPath)) {
    return res.sendFile(iconPath);
  }
  next();
});

// Fallback para rutas que no correspondan a la API
app.get('*any', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
    return next();
  }
  const indexPath = path.join(__dirname, '../../IBRIO-ERP-APP/dist/index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }

  // Si se ingresa desde un celular o dispositivo móvil, redirigir directamente a IBRO ERP PWA
  const userAgent = (req.headers['user-agent'] || '').toLowerCase();
  const isMobile = /android|iphone|ipad|ipod|blackberry|iemobile|opera mini|mobile/i.test(userAgent);
  if (isMobile) {
    return res.redirect('https://g-ibro.onrender.com');
  }

  // Para usuarios de escritorio en Render, servir portal de instalación/descarga y acceso Web
  const downloadPath = path.join(mobileDir, 'descargar.html');
  if (fs.existsSync(downloadPath)) {
    return res.sendFile(downloadPath);
  }

  res.send('G-IBRO API is running.');
});

// Endpoint de prueba de estado
app.get('/api/status', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// ==========================================
// RUTAS DE NOTIFICACIONES PUSH (WEB PUSH API)
// ==========================================
app.get('/api/push/public-key', (req, res) => {
  res.json({ publicKey: pushNotificationService.getPublicKey() });
});

app.post('/api/push/subscribe', authenticateToken, async (req, res) => {
  const { subscription, userAgent } = req.body;
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'Suscripción inválida o incompleta' });
  }
  // La suscripción se vincula SIEMPRE al usuario autenticado (no al que diga el body)
  const ok = await pushNotificationService.saveSubscription(req.user.id, req.user.user, subscription, userAgent);
  res.json({ success: ok, message: 'Suscripción push registrada correctamente' });
});

app.post('/api/push/unsubscribe', authenticateToken, async (req, res) => {
  const { endpoint } = req.body;
  await pushNotificationService.removeSubscription(endpoint);
  res.json({ success: true, message: 'Suscripción push eliminada' });
});

app.post('/api/push/test', authenticateToken, async (req, res) => {
  const { username, title, body } = req.body;
  const payload = {
    title: title || 'G-IBRO ERP - Notificación Push',
    body: body || 'Prueba de mensajería en segundo plano activa.',
    icon: '/icons/icon-192.png',
    badge: '/favicon.svg',
    vibrate: [150, 75, 150, 75, 250],
    tag: `test-push-${Date.now()}`,
    data: { url: '/?mod=chat' }
  };
  let count = 0;
  if (username) {
    count = await pushNotificationService.sendNotificationToUser(username, payload);
  }
  if (count === 0) {
    return res.status(404).json({
      success: false,
      deliveredTo: 0,
      message: `No hay ningún dispositivo móvil ni navegador registrado para '${username || 'el usuario'}'. Debes acceder desde tu teléfono móvil (mediante HTTPS o localhost) y presionar 'Activar en mi Celular' primero.`
    });
  }
  res.json({ 
    success: true, 
    deliveredTo: count,
    message: `Notificación push enviada exitosamente a ${count} dispositivo(s) activo(s).`
  });
});

app.post('/api/push/send-notification', authenticateToken, async (req, res) => {
  try {
    const { target, userIds, title, body, url, tag } = req.body;
    const payload = {
      title: title || 'IBRO S.A.S.',
      body: body || 'Nueva notificación del sistema',
      icon: '/LOGO_IBRO_TRANSPARENTE.png',
      badge: '/favicon.svg',
      vibrate: [250, 100, 250, 100, 250],
      tag: tag || ('push_' + Date.now()),
      renotify: true,
      data: { url: url || '/?mod=capacitaciones' }
    };

    let deliveredTo = 0;
    if (target === 'all' || target === 'todos') {
      const isAdmin = await isAdminUser(req.user);
      if (!isAdmin) {
        return res.status(403).json({ error: 'Solo administradores pueden enviar notificaciones push a todos los usuarios.' });
      }
      deliveredTo = await pushNotificationService.sendNotificationToAll(payload);
    } else if (Array.isArray(userIds) && userIds.length > 0) {
      for (const u of userIds) {
        deliveredTo += await pushNotificationService.sendNotificationToUser(u, payload);
      }
    }
    res.json({ success: true, deliveredTo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint para Periodic Background Sync: consultar novedades en segundo plano
app.get('/api/push/unread-summary', optionalAuthenticateToken, async (req, res) => {
  try {
    // Solo se consulta el resumen del usuario autenticado (antes: cualquier ?username=)
    const username = String(req.user?.user || '').trim().toLowerCase();
    let unreadCount = 0;
    let latestMessage = null;

    if (username) {
      const dbUser = await prisma.user.findFirst({
        where: { user: { equals: username, mode: 'insensitive' } }
      });

      if (dbUser) {
        const notifCount = await prisma.notificacion.count({
          where: {
            paraId: dbUser.id,
            leida: false
          }
        });

        const unreadChats = await prisma.chat.count({
          where: {
            OR: [
              { receiverId: dbUser.id, readAt: null },
              { receiverId: null, senderTabId: null, readAt: null }
            ],
            senderId: { not: dbUser.id }
          }
        });

        unreadCount = notifCount + unreadChats;

        latestMessage = await prisma.chat.findFirst({
          where: {
            OR: [
              { receiverId: dbUser.id },
              { receiverId: null, senderTabId: null }
            ],
            senderId: { not: dbUser.id }
          },
          orderBy: { timestamp: 'desc' },
          select: { text: true, nombre: true }
        });
      }
    }

    res.json({
      success: true,
      unreadCount,
      latest: latestMessage ? `${latestMessage.nombre}: ${latestMessage.text}` : null
    });
  } catch (err) {
    res.json({ success: true, unreadCount: 0 });
  }
});

// Marcar mensaje como leído desde la notificación push (sin abrir la PWA)
app.post('/api/push/mark-read', authenticateToken, async (req, res) => {
  try {
    const { messageId } = req.body;
    if (messageId) {
      await prisma.chat.updateMany({
        where: { id: messageId },
        data: { readAt: new Date() }
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emergency-unlock/:user - Desbloqueo de cuenta (Fase 0: SOLO administradores autenticados, método POST para evitar mutaciones por GET)
app.post('/api/emergency-unlock/:user', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { user } = req.params;
    const result = await prisma.user.updateMany({
      where: { user: { equals: user, mode: 'insensitive' } },
      data: { isLocked: false, failedLoginAttempts: 0 }
    });
    res.json({
      success: true,
      updated: result.count,
      message: `Cuenta de ${escapeHtml(user)} desbloqueada con éxito.`
    });
  } catch (error) {
    res.status(500).json({ error: 'Error al desbloquear la cuenta.' });
  }
});

// POST /api/login: Autenticación de usuario con bcrypt
app.post('/api/login', loginLimiter, async (req, res) => {
  // Validación Paranoica con Zod
  const loginSchema = z.object({
    user: z.string().min(1, 'El usuario no puede estar vacío').max(100, 'Usuario muy largo'),
    pass: z.string().min(1, 'La contraseña no puede estar vacía').max(200, 'Contraseña muy larga')
  });

  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    console.log(`[LOGIN FAILED] Validación Zod fallida:`, parsed.error.issues);
    return res.status(400).json({ error: 'Formato de credenciales inválido (Protección de Inyección)' });
  }

  const { user, pass } = parsed.data;
  console.log(`[LOGIN ATTEMPT] User: "${user}"`);

  try {
    let dbUser = await prisma.user.findFirst({
      where: { user: { equals: user, mode: 'insensitive' } }
    });

    if (!dbUser) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    }

    if (dbUser.isLocked) {
      console.warn(`[ALERTA] Intento de acceso a cuenta bloqueada: ${dbUser.user}`);
      return res.status(403).json({ error: 'Cuenta bloqueada por seguridad. Revisa tu correo electrónico para desbloquearla.' });
    }

    // Verificar contraseña (soporte legacy y bcrypt)
    let matches = false;
    const isBcrypt = dbUser.pass.startsWith('$2a$') || dbUser.pass.startsWith('$2b$') || dbUser.pass.startsWith('$2y$');
      if (isBcrypt) {
        matches = bcrypt.compareSync(pass, dbUser.pass);
      } else {
        matches = (pass === dbUser.pass);
        // Auto-actualizar a bcrypt
        if (matches) {
          await prisma.user.update({
            where: { id: dbUser.id },
            data: { pass: bcrypt.hashSync(pass, 10) }
          });
        }
      }

    if (matches) {
      // Reiniciar intentos fallidos
      if (dbUser.failedLoginAttempts > 0) {
        await prisma.user.update({
          where: { id: dbUser.id },
          data: { failedLoginAttempts: 0 }
        });
      }

      const token = jwt.sign(
        { 
          id: dbUser.id, 
          user: dbUser.user, 
          roleId: dbUser.roleId,
          cargo: dbUser.cargo || '',
          esComercialCampo: Boolean(dbUser.esComercialCampo),
          esDelegadoGerencia: Boolean(dbUser.esDelegadoGerencia)
        },
        JWT_SECRET,
        { expiresIn: '8h' } // 8 horas para accessToken (Jornada laboral completa)
      );

      const refreshToken = jwt.sign(
        { id: dbUser.id, user: dbUser.user },
        JWT_SECRET,
        { expiresIn: '30d' } // 30 días para refreshToken
      );

      // Gestión de múltiples sesiones concurrentes (soporta Web + Móvil sin colisión)
      let activeTokens = [];
      try {
        if (dbUser.refreshToken) {
          activeTokens = JSON.parse(dbUser.refreshToken);
          if (!Array.isArray(activeTokens)) activeTokens = [dbUser.refreshToken];
        }
      } catch (e) {
        activeTokens = dbUser.refreshToken ? [dbUser.refreshToken] : [];
      }
      activeTokens = activeTokens.filter(t => {
        try {
          jwt.verify(t, JWT_SECRET);
          return true;
        } catch {
          return false;
        }
      });
      activeTokens.unshift(refreshToken);
      activeTokens = activeTokens.slice(0, 10); // Mantener hasta 10 dispositivos/sesiones activas

      const nowIso = new Date().toISOString();
      await prisma.user.update({
        where: { id: dbUser.id },
        data: { 
          refreshToken: JSON.stringify(activeTokens),
          lastLogin: nowIso,
          isOnline: true
        }
      });

      // Registrar auditoría oficial e iniciar sesión de presencia verificada
      await auditoriaService.registrarEvento(req, {
        userId: dbUser.id,
        action: 'LOGIN',
        modulo: 'Autenticación',
        recordDetails: 'Inicio de sesión exitoso'
      }).catch(err => console.error('[LOGIN Audit Error]', err.message));

      // Update clients
      broadcastUpdate('DB_UPDATE');

      const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
      res.cookie('token', token, {
        httpOnly: true,
        secure: isHttps,
        sameSite: isHttps ? 'none' : 'lax',
        maxAge: 8 * 60 * 60 * 1000 // 8 horas
      });

      res.cookie('refreshToken', refreshToken, {
        httpOnly: true,
        secure: isHttps,
        sameSite: isHttps ? 'none' : 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000 // 30 días
      });

      // Asegurar que el usuario devuelto incluya el lastLogin en UTC universal
      dbUser.lastLogin = nowIso;
      dbUser.isOnline = true;

      return res.json({ success: true, user: sanitizeUser(dbUser), token, refreshToken });
    } else {
      // Incrementar intentos fallidos
      const newAttempts = (dbUser.failedLoginAttempts || 0) + 1;
      const isNowLocked = newAttempts >= 3;

      // 1) El bloqueo se aplica SIEMPRE primero (aunque falle el token o el correo)
      await prisma.user.update({
        where: { id: dbUser.id },
        data: { 
          failedLoginAttempts: newAttempts,
          isLocked: isNowLocked
        }
      });

      if (isNowLocked) {
        // 2) Generar enlace de desbloqueo/restablecimiento y notificar por correo (best-effort)
        try {
          const unlockToken = crypto.randomBytes(32).toString('hex');
          await createPendingReset(dbUser.id, unlockToken);
          const resetLink = buildResetLink(null, dbUser.user, unlockToken);
          if (dbUser.correo) {
            await sendLockoutEmail(dbUser.correo, `${dbUser.nombre} ${dbUser.apellido || ''}`.trim(), resetLink);
          }
        } catch (lockErr) {
          console.error('[LOGIN] Cuenta bloqueada, pero falló la generación/envío del enlace de desbloqueo:', lockErr.message);
        }

        console.warn(`[ALERTA] Usuario bloqueado por intentos fallidos: ${dbUser.user}. Un administrador puede desbloquearlo en /api/emergency-unlock/:user`);
        return res.status(403).json({ error: 'Cuenta bloqueada por demasiados intentos fallidos. Revisa tu correo.' });
      }

      return res.status(401).json({ error: `Contraseña incorrecta. Intento ${newAttempts} de 3.` });
    }
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Error interno en el servidor de autenticación' });
  }
});

// ALL /api/logout: Cerrar sesión segura (GET y POST para compatibilidad universal móvil y web)
app.all('/api/logout', async (req, res) => {
  const refreshToken = req.body?.refreshToken || req.headers['x-refresh-token'] || req.cookies?.refreshToken;
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
  const tokenCandidate = bearerToken || req.cookies?.token;

  let targetUserId = null;

  if (refreshToken) {
    try {
      const decoded = jwt.verify(refreshToken, JWT_SECRET, { clockTolerance: 60 });
      targetUserId = decoded.id;
    } catch (e) {}
  }

  if (!targetUserId && tokenCandidate) {
    try {
      const decoded = jwt.verify(tokenCandidate, JWT_SECRET, { clockTolerance: 60 });
      targetUserId = decoded.id;
    } catch (e) {}
  }

  if (targetUserId) {
    try {
      const dbUser = await prisma.user.findUnique({ where: { id: targetUserId } });
      if (dbUser) {
        let activeTokens = [];
        try {
          activeTokens = JSON.parse(dbUser.refreshToken || '[]');
          if (!Array.isArray(activeTokens)) activeTokens = [dbUser.refreshToken];
        } catch {
          activeTokens = dbUser.refreshToken ? [dbUser.refreshToken] : [];
        }
        activeTokens = activeTokens.filter(t => t !== refreshToken);

        await prisma.user.update({
          where: { id: targetUserId },
          data: { 
            refreshToken: activeTokens.length > 0 ? JSON.stringify(activeTokens) : null,
            isOnline: activeTokens.length > 0
          }
        });

        // Si ya no quedan sesiones activas para este usuario, desconectar sockets residuales de inmediato
        if (activeTokens.length === 0 && io?.sockets?.sockets) {
          for (const [, s] of io.sockets.sockets) {
            if (String(s.data?.authUser?.id || '') === String(targetUserId)) {
              onlineUsers.delete(s.id);
              s.disconnect(true);
            }
          }
          if (typeof broadcastOnlineUsers === 'function') {
            broadcastOnlineUsers();
          }
        }

        // Registrar auditoría oficial y marcar sesión como DESCONECTADA
        await auditoriaService.registrarEvento(req, {
          userId: targetUserId,
          action: 'LOGOUT',
          modulo: 'Autenticación',
          recordDetails: 'Cierre de sesión exitoso'
        }).catch(err => console.error('[LOGOUT Audit Error]', err.message));
      }
    } catch (e) {
      console.log('Error invalidating session on logout:', e.message);
    }
  }

  const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
  const cookieOpts = { httpOnly: true, secure: isHttps, sameSite: isHttps ? 'none' : 'lax', path: '/' };
  res.clearCookie('token', cookieOpts);
  res.clearCookie('refreshToken', cookieOpts);
  res.clearCookie('token', { path: '/' });
  res.clearCookie('refreshToken', { path: '/' });
  res.json({ success: true, message: 'Sesión cerrada exitosamente' });
});

// POST /api/refresh: Rotación de sesión silenciosa y multi-dispositivo
app.post('/api/refresh', async (req, res) => {
  // Precedencia: 1) Body, 2) Header, 3) Cookie
  const refreshToken = req.body?.refreshToken || req.headers['x-refresh-token'] || req.cookies?.refreshToken;
  if (!refreshToken) return res.status(401).json({ error: 'No refresh token provided' });

  try {
    const decoded = jwt.verify(refreshToken, JWT_SECRET, { clockTolerance: 60 });
    
    // Verificar si el usuario sigue existiendo y no está bloqueado
    const dbUser = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!dbUser || dbUser.isLocked) {
      return res.status(403).json({ error: 'Usuario no encontrado o bloqueado' });
    }

    // Verificar si el token sigue activo en la lista de sesiones
    let activeTokens = [];
    let isValidSession = false;
    try {
      if (dbUser.refreshToken) {
        activeTokens = JSON.parse(dbUser.refreshToken);
        if (Array.isArray(activeTokens)) {
          isValidSession = activeTokens.includes(refreshToken);
        } else {
          isValidSession = (dbUser.refreshToken === refreshToken);
          activeTokens = [dbUser.refreshToken];
        }
      }
    } catch {
      isValidSession = (dbUser.refreshToken === refreshToken);
      activeTokens = dbUser.refreshToken ? [dbUser.refreshToken] : [];
    }

    // Si el usuario no ha cerrado sesión explícitamente (refreshToken !== null), permitimos refrescar
    if (!isValidSession && dbUser.refreshToken === null) {
      return res.status(403).json({ error: 'Sesión cerrada previamente en el servidor' });
    }

    // Emitir nuevo access token con datos frescos de roles (8h)
    const token = jwt.sign(
      { 
        id: dbUser.id, 
        user: dbUser.user, 
        roleId: dbUser.roleId,
        cargo: dbUser.cargo || '',
        esComercialCampo: Boolean(dbUser.esComercialCampo),
        esDelegadoGerencia: Boolean(dbUser.esDelegadoGerencia)
      },
      JWT_SECRET,
      { expiresIn: '8h' }
    );

    // Renovar también el refresh token (30d) para rotación segura
    const newRefreshToken = jwt.sign(
      { id: dbUser.id, user: dbUser.user },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    // Reemplazar en la lista de sesiones activas
    activeTokens = activeTokens.filter(t => t !== refreshToken && t !== newRefreshToken);
    activeTokens.unshift(newRefreshToken);
    activeTokens = activeTokens.slice(0, 10);

    await prisma.user.update({
      where: { id: dbUser.id },
      data: {
        refreshToken: JSON.stringify(activeTokens),
        isOnline: true
      }
    });

    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
    res.cookie('token', token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      maxAge: 8 * 60 * 60 * 1000
    });

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000
    });

    res.json({ success: true, token, refreshToken: newRefreshToken });
  } catch (error) {
    console.error('Refresh token error:', error?.message);
    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
    const cookieOpts = { httpOnly: true, secure: isHttps, sameSite: isHttps ? 'none' : 'lax' };
    res.clearCookie('token', cookieOpts);
    res.clearCookie('refreshToken', cookieOpts);
    res.status(403).json({ error: 'Refresh token expirado o inválido' });
  }
});

// GET /api/gemini/test-key: Diagnosticar la clave de API activa
app.get('/api/gemini/test-key', authenticateToken, (req, res) => {
  const key = process.env.GEMINI_API_KEY || '';
  if (!key) {
    return res.json({ hasKey: false, message: 'No hay ninguna clave configurada en process.env.GEMINI_API_KEY' });
  }
  return res.json({
    hasKey: true,
    length: key.length,
    prefix: key.substring(0, 6) + '...',
    suffix: '...' + key.substring(key.length - 4),
    message: 'Compara este prefijo y sufijo con tu clave copiada de Google AI Studio para verificar si Render ya aplicó los cambios.'
  });
});

// GET /api/gemini/logs: Obtener la bitácora de ejecución de consultas de Gemini
app.get('/api/gemini/logs', authenticateToken, (req, res) => {
  return res.json({
    logs: geminiLogs || []
  });
});

// GET /api/gemini/list-models: Listar modelos disponibles con la API Key actual
app.get('/api/gemini/list-models', authenticateToken, async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY || '';
  if (!apiKey) {
    return res.json({ success: false, error: 'No hay API Key configurada' });
  }
  const { GoogleGenerativeAI } = require('@google/generative-ai');
  try {
    const genAI = new GoogleGenerativeAI(apiKey);
    const result = await genAI.listModels();
    return res.json({
      success: true,
      models: result.models || result
    });
  } catch (error) {
    return res.json({
      success: false,
      error: error.message
    });
  }
});

// POST /api/gemini/chat: Comunicar con el Asistente Gemini
app.post('/api/gemini/chat', authenticateToken, async (req, res) => {
  const { prompt, history, model } = req.body;
  if (!prompt) {
    return res.status(400).json({ error: 'Falta el parámetro "prompt"' });
  }

  try {
    const aiResponse = await askGemini(prompt, history || [], model || null);
    res.json({ response: aiResponse });
  } catch (error) {
    console.error('Gemini chat error:', error.message);
    res.status(500).json({ error: error.message || 'Error interno al procesar con Gemini' });
  }
});

// ==========================================
// 🔑 RECUPERACIÓN DE CONTRASEÑA
// ==========================================
// - Códigos generados con crypto.randomInt (CSPRNG) y guardados como hash SHA-256.
// - Caducan (RESET_CODE_TTL_MS) y son de un solo uso (se borran al usarse).
// - Máximo RESET_MAX_ATTEMPTS intentos fallidos por usuario; al superarlo se invalidan todos
//   sus códigos y debe solicitar uno nuevo. Además hay rate limit por IP en ambos endpoints.
// - La respuesta NUNCA incluye el enlace ni el código (ni siquiera en mockMode).
const RESET_CODE_TTL_MS = 60 * 60 * 1000; // 1 hora (coincide con el texto del correo)
const RESET_MAX_ATTEMPTS = 5;
const RESET_MAX_ACTIVE_CODES = 3;
const resetFailedAttempts = new Map(); // userId -> { count, firstAt }

const hashResetToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

async function createPendingReset(userId, plainToken) {
  // Limpieza: códigos vencidos y exceso de códigos activos por usuario
  await prisma.pendingReset.deleteMany({ where: { userId, expire: { lt: new Date() } } });
  const active = await prisma.pendingReset.findMany({ where: { userId }, orderBy: { expire: 'desc' }, select: { id: true } });
  const surplus = active.slice(RESET_MAX_ACTIVE_CODES - 1).map(r => r.id);
  if (surplus.length > 0) await prisma.pendingReset.deleteMany({ where: { id: { in: surplus } } });

  await prisma.pendingReset.create({
    data: {
      userId,
      token: hashResetToken(plainToken),
      expire: new Date(Date.now() + RESET_CODE_TTL_MS)
    }
  });
  resetFailedAttempts.delete(String(userId));
}

// El enlace solo puede apuntar a un frontend de la lista blanca (evita phishing con un `origin` arbitrario)
function buildResetLink(requestedOrigin, username, plainToken) {
  let appOrigin = process.env.FRONTEND_URL || 'https://g-ibro.onrender.com';
  if (typeof requestedOrigin === 'string' && /^https?:\/\//.test(requestedOrigin)) {
    const cleanOrigin = requestedOrigin.split('?')[0].replace(/\/+$/, '');
    const isLocal = /localhost|127\.0\.0\.1/.test(cleanOrigin);
    if (corsOriginChecker.allowed.has(cleanOrigin.toLowerCase()) && (!isLocal || process.env.NODE_ENV !== 'production')) {
      appOrigin = cleanOrigin;
    }
  }
  return `${appOrigin.replace(/\/+$/, '')}?resetUser=${encodeURIComponent(username)}&resetToken=${encodeURIComponent(plainToken)}`;
}

const GENERIC_RECOVERY_MESSAGE = 'Si el usuario existe y tiene un correo registrado, recibirá un enlace para restablecer la contraseña. (Verifique también la bandeja de Spam)';

// POST /api/auth/recover: Iniciar flujo de recuperación de contraseña enviando correo
app.post('/api/auth/recover', recoverLimiter, async (req, res) => {
  const { user, origin } = req.body || {};
  if (!user || typeof user !== 'string' || user.length > 100) {
    return res.status(400).json({ error: 'Usuario requerido' });
  }

  try {
    const dbUser = await prisma.user.findFirst({
      where: { user: { equals: user.trim(), mode: 'insensitive' } }
    });

    // Respuesta genérica: no revela si el usuario existe o tiene correo (anti-enumeración)
    if (!dbUser || !dbUser.correo) {
      console.warn(`[RECOVER] Solicitud para usuario inexistente o sin correo: "${user}"`);
      return res.json({ success: true, message: GENERIC_RECOVERY_MESSAGE });
    }

    const verificationCode = crypto.randomInt(100000, 1000000).toString();
    await createPendingReset(dbUser.id, verificationCode);
    const resetLink = buildResetLink(origin, dbUser.user, verificationCode);

    let mailRes;
    try {
      mailRes = await sendRecoveryEmail(dbUser.correo, `${dbUser.nombre} ${dbUser.apellido || ''}`.trim(), resetLink);
    } catch (mailError) {
      console.error('[SMTP ERROR] Failed to send recovery email:', mailError?.message || mailError);
      return res.status(500).json({ error: 'No se pudo despachar el correo debido a un error del servicio de mensajería. Por favor intenta más tarde.' });
    }

    if (mailRes && mailRes.mockMode) {
      // El enlace solo se imprime en los logs del servidor fuera de producción (ver emailService)
      console.warn('[RECOVER] Servicio de correo en modo prueba: no se envió el correo de recuperación.');
    }

    return res.json({ success: true, message: GENERIC_RECOVERY_MESSAGE });
  } catch (error) {
    console.error('Recovery request error:', error);
    return res.status(500).json({ error: 'Error al procesar la recuperación de contraseña.' });
  }
});

// PUT /api/admin/users/:id/password: Cambio directo y atómico de contraseña por un Administrador
app.put('/api/admin/users/:id/password', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const targetId = String(req.params.id || '').trim();
    const rawPass = req.body?.newPassword ?? req.body?.pass ?? '';
    const cleanPass = String(rawPass).trim();

    if (!targetId) {
      return res.status(400).json({ error: 'ID de usuario inválido.' });
    }
    if (!cleanPass || cleanPass.length < 4 || cleanPass.length > 200) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 4 y 200 caracteres.' });
    }

    let targetUser = await prisma.user.findUnique({ where: { id: targetId } });
    if (!targetUser && req.body?.user) {
      targetUser = await prisma.user.findFirst({
        where: { user: { equals: String(req.body.user).trim(), mode: 'insensitive' } }
      });
    }
    if (!targetUser) {
      return res.status(404).json({ error: 'Usuario no encontrado en la base de datos.' });
    }

    const hashedPassword = bcrypt.hashSync(cleanPass, 10);
    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        pass: hashedPassword,
        isLocked: false,
        failedLoginAttempts: 0,
        refreshToken: null
      }
    });

    return res.json({ success: true, message: 'Contraseña actualizada correctamente.' });
  } catch (err) {
    console.error('[PUT /api/admin/users/:id/password] Error:', err);
    return res.status(500).json({ error: 'Error interno al actualizar la contraseña del usuario.' });
  }
});

// POST /api/auth/reset-password: Validar código y cambiar contraseña
app.post('/api/auth/reset-password', resetPasswordLimiter, async (req, res) => {
  const { user, token, newPassword } = req.body || {};
  if (!user || !token || !newPassword || typeof user !== 'string' || typeof token !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'Todos los campos son requeridos' });
  }
  if (newPassword.length < 8 || newPassword.length > 200) {
    return res.status(400).json({ error: 'La nueva contraseña debe tener entre 8 y 200 caracteres.' });
  }

  const INVALID_MSG = 'El código de seguridad o usuario es incorrecto.';

  try {
    const dbUser = await prisma.user.findFirst({
      where: { user: { equals: user.trim(), mode: 'insensitive' } }
    });
    if (!dbUser) {
      return res.status(400).json({ error: INVALID_MSG });
    }

    const key = String(dbUser.id);
    const attempts = resetFailedAttempts.get(key);
    if (attempts && Date.now() - attempts.firstAt > RESET_CODE_TTL_MS) {
      resetFailedAttempts.delete(key);
    } else if (attempts && attempts.count >= RESET_MAX_ATTEMPTS) {
      await prisma.pendingReset.deleteMany({ where: { userId: dbUser.id } });
      resetFailedAttempts.delete(key);
      return res.status(429).json({ error: 'Demasiados intentos con códigos incorrectos. Solicite un nuevo código de recuperación.' });
    }

    const pending = await prisma.pendingReset.findFirst({
      where: { userId: dbUser.id, token: hashResetToken(token.trim()) }
    });

    if (!pending) {
      const current = resetFailedAttempts.get(key) || { count: 0, firstAt: Date.now() };
      current.count += 1;
      resetFailedAttempts.set(key, current);
      if (current.count >= RESET_MAX_ATTEMPTS) {
        await prisma.pendingReset.deleteMany({ where: { userId: dbUser.id } });
        resetFailedAttempts.delete(key);
        return res.status(429).json({ error: 'Demasiados intentos con códigos incorrectos. Solicite un nuevo código de recuperación.' });
      }
      return res.status(400).json({ error: INVALID_MSG });
    }

    if (new Date(pending.expire) < new Date()) {
      await prisma.pendingReset.delete({ where: { id: pending.id } }).catch(() => {});
      return res.status(400).json({ error: 'El código de seguridad ha expirado.' });
    }

    // Actualizar contraseña, desbloquear la cuenta e invalidar sesiones previas
    const hashedPassword = bcrypt.hashSync(newPassword, 10);
    await prisma.user.update({
      where: { id: dbUser.id },
      data: {
        pass: hashedPassword,
        isLocked: false,
        failedLoginAttempts: 0,
        refreshToken: null
      }
    });

    // Un solo uso: se eliminan todos los códigos pendientes del usuario
    await prisma.pendingReset.deleteMany({ where: { userId: dbUser.id } });
    resetFailedAttempts.delete(key);

    // Registrar en auditoría
    await prisma.auditoria.create({
      data: {
        id: Date.now().toString() + crypto.randomInt(1000, 10000).toString(),
        userId: dbUser.id,
        fecha: new Date(),
        action: 'Modificar',
        modulo: 'Usuario',
        recordDetails: `Cambio de contraseña para usuario [${dbUser.user}] mediante enlace de correo`
      }
    }).catch(err => console.error('[RESET] Error registrando auditoría:', err.message));

    res.json({ success: true, message: 'Contraseña restablecida con éxito.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Error al restablecer la contraseña.' });
  }
});

// POST /api/db/informes-config
app.post('/api/db/informes-config', authenticateToken, async (req, res) => {
  try {
    const rawData = req.body;
    const cleanData = sanitizeBackendForPrisma('informesConfig', rawData);
    delete cleanData.id;

    const existing = await prisma.informesConfig.findUnique({ where: { id: 1 } });
    if (existing) {
      await prisma.informesConfig.update({ where: { id: 1 }, data: cleanData });
    } else {
      await prisma.informesConfig.create({ data: { id: 1, ...cleanData } });
    }
    res.json({ success: true, timestamp: Date.now() });
  } catch (error) {
    console.error('Error saving informes config:', error);
    res.status(500).json({ error: 'Server error', details: error.message });
  }
});

// Single-flight para GET /api/db (sin retener buffers grandes en caché entre peticiones para minimizar uso de RAM en 512 MB)
const _dbInFlightByKey = new Map();

const invalidateDbResponseCache = () => {
  // No-op: single-flight libera el buffer inmediatamente tras responder
};

// GET /api/db: Carga el JSON global para el frontend mapeando relaciones
app.get('/api/db', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    const windowCfg = parseDbWindowQuery(req.query);
    const cacheKey = `${windowCfg.all ? 'all' : windowCfg.months}:${windowCfg.limit}:${windowCfg.cutoffIso || ''}`;

    if (_dbInFlightByKey.has(cacheKey)) {
      const sharedBuf = await _dbInFlightByKey.get(cacheKey);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(sharedBuf);
    }

    const buildPromise = (async () => {
    const USER_REL_SELECT = {
      id: true,
      user: true,
      nombre: true,
      apellido: true,
      cargo: true,
      correo: true,
      telefono: true,
      codigoAsesor: true
    };
    const CLIENTE_REL_SELECT = {
      id: true,
      doc: true,
      nom: true,
      direccion: true,
      ciudad: true,
      departamento: true,
      tel: true,
      celularContacto: true,
      correo: true,
      correoFacturacion: true,
      contactoComercial: true
    };
    const PRODUCTO_REL_SELECT = {
      id: true,
      cod: true,
      ref: true
    };
    const CLIENTE_EXTERNO_REL_SELECT = {
      id: true,
      nombre: true,
      nitDoc: true,
      direccion: true,
      ciudad: true,
      telefono: true,
      correo: true,
      contacto: true
    };

    // Lote 1 (4 consultas): Catálogos maestros principales
    const [users, roles, clientesRaw, inventarioRaw] = await Promise.all([
      prisma.user.findMany({
        where: {
          id: { not: '1' },
          user: { notIn: ['admin', 'ADMIN'] }
        },
        select: {
          id: true, nombre: true, apellido: true, cedula: true, tipoDoc: true,
          correo: true, cargo: true, telefono: true, observaciones: true,
          user: true, roleId: true, meta_u: true, ejec_u: true, meta_p: true,
          ejec_p: true, soundsEnabled: true, cumpleanos: true,
          habeasDataAccepted: true, failedLoginAttempts: true, isLocked: true,
          lastLogin: true, isOnline: true, foto: true, firma: true, lat: true, lng: true,
          lastLocationUpdate: true, codigoAsesor: true,
          esComercialCampo: true, esDelegadoGerencia: true
        },
        orderBy: { id: 'asc' }
      }),
      prisma.role.findMany({ orderBy: { id: 'asc' } }),
      prisma.cliente.findMany({ orderBy: { id: 'asc' } }),
      prisma.inventario.findMany({ orderBy: { id: 'asc' } })
    ]);

    const userFirmaById = new Map(users.map(u => [u.id, u.firma || '']));
    const userByUsername = new Map();
    const userByFullName = new Map();
    for (const u of users) {
      if (u.user) userByUsername.set(u.user.toLowerCase(), u);
      const full = `${u.nombre || ''} ${u.apellido || ''}`.trim().toLowerCase();
      if (full && !userByFullName.has(full)) userByFullName.set(full, u);
    }

    // Lote 2 (4 consultas): Transaccionales comerciales y postventa
    const [ventasDesc, cotizacionesDesc, pqrsDesc, serviciosDesc] = await Promise.all([
      prisma.venta.findMany({
        where: buildTransactionalWhere(windowCfg, { dateField: 'fecha' }),
        include: { cliente: { select: CLIENTE_REL_SELECT }, items: { include: { producto: { select: PRODUCTO_REL_SELECT } } }, vendedor: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      }),
      prisma.cotizacion.findMany({
        where: buildTransactionalWhere(windowCfg, { dateField: 'fecha' }),
        include: { cliente: { select: CLIENTE_REL_SELECT }, items: { include: { producto: { select: PRODUCTO_REL_SELECT } } }, vendedor: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      }),
      prisma.pQR.findMany({
        where: buildTransactionalWhere(windowCfg, {
          dateField: 'fecha',
          closedStates: ['Cerrado', 'Cerrada', 'Resuelto', 'Resuelta', 'Finalizado']
        }),
        include: { cliente: { select: CLIENTE_REL_SELECT }, usuarioAsignado: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      }),
      prisma.servicio.findMany({
        where: buildTransactionalWhere(windowCfg, {
          dateField: 'fechaProg',
          closedStates: ['Finalizado', 'Cerrado', 'Cancelado', 'Entregado']
        }),
        include: { cliente: { select: CLIENTE_REL_SELECT }, tecnico: { select: USER_REL_SELECT } },
        orderBy: { fechaProg: 'desc' },
        take: windowCfg.limit
      })
    ]);

    // Lote 3 (4 consultas): Transaccionales de gestión humana y cuentas de cobro
    const [solicitudesDesc, procesosDisciplinariosDesc, evaluacionesDesc, cuentasCobroDesc] = await Promise.all([
      prisma.solicitud.findMany({
        where: buildTransactionalWhere(windowCfg, {
          dateField: 'fecha',
          closedStates: ['Aprobado', 'Aprobada', 'Rechazado', 'Rechazada']
        }),
        include: { asesor: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      }),
      prisma.procesoDisciplinario.findMany({
        where: buildTransactionalWhere(windowCfg, {
          dateField: 'fecha',
          stateField: 'etapa',
          closedStates: [4]
        }),
        include: { asesor: { select: USER_REL_SELECT }, jefe: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      }),
      prisma.evaluacion.findMany({
        where: buildTransactionalWhere(windowCfg, { dateField: 'fecha' }),
        include: { evaluador: { select: USER_REL_SELECT }, evaluado: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      }),
      prisma.cuentasCobro.findMany({
        where: buildTransactionalWhere(windowCfg, {
          dateField: 'fecha',
          closedStates: ['Pagada', 'Pagado', 'Rechazada', 'Anulada'], nullableState: true
        }),
        orderBy: { fecha: 'desc' },
        take: windowCfg.limit
      })
    ]);

    // Lote 4 (5 consultas): Comunicaciones, auditoría y notificaciones
    const [anunciosRaw, chatGroupsRaw, chatDesc, auditoriaDesc, notificacionesDesc] = await Promise.all([
      prisma.anuncio.findMany({ orderBy: { id: 'asc' } }),
      prisma.chatGroup.findMany({ include: { createdBy: { select: USER_REL_SELECT } }, orderBy: { fecha: 'asc' } }),
      prisma.chat.findMany({ include: { sender: { select: USER_REL_SELECT }, receiver: { select: USER_REL_SELECT } }, orderBy: { timestamp: 'desc' }, take: 200 }),
      prisma.auditoria.findMany({ include: { user: { select: USER_REL_SELECT } }, orderBy: { id: 'desc' }, take: 200 }),
      prisma.notificacion.findMany({ include: { para: { select: USER_REL_SELECT } }, orderBy: { id: 'desc' }, take: 100 })
    ]);

    // Lote 5 (4 consultas): Comisionistas, configuraciones y capacitaciones
    const [comisionistasRaw, config, informesConfig, capacitacionesRaw] = await Promise.all([
      prisma.comisionista.findMany({ include: { owner: { select: USER_REL_SELECT } }, orderBy: { id: 'asc' } }),
      prisma.whatsappConfig.findFirst(),
      prisma.informesConfig.findUnique({ where: { id: 1 } }),
      prisma.capacitacion.findMany({ include: { creador: { select: USER_REL_SELECT } }, orderBy: { fecha: 'desc' }, take: 100 })
    ]);

    // Lote 6 (3 consultas): Ventas externas de campo
    const [cotizacionesExternasRaw, ventasExternasRaw, clientes_externos] = await Promise.all([
      prisma.cotizacionExternaCampo.findMany({
        include: { clienteExterno: { select: CLIENTE_EXTERNO_REL_SELECT }, comercial: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: 200
      }),
      prisma.ventaExternaCampo.findMany({
        include: { clienteExterno: { select: CLIENTE_EXTERNO_REL_SELECT }, comercial: { select: USER_REL_SELECT } },
        orderBy: { fecha: 'desc' },
        take: 200
      }),
      prisma.clienteExternoCampo.findMany({
        include: { comercial: { select: { id: true, nombre: true, apellido: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200
      })
    ]);

    const clientes = clientesRaw.map(c => {
      let dVal = '', mVal = '', aVal = '';
      if (c.fechaVinculacion) {
        if (typeof c.fechaVinculacion === 'string' && c.fechaVinculacion.includes('/')) {
          const pts = c.fechaVinculacion.split('/');
          dVal = pts[0]; mVal = pts[1]; aVal = pts[2];
        } else {
          const isoDate = c.fechaVinculacion instanceof Date 
            ? c.fechaVinculacion.toISOString().split('T')[0] 
            : String(c.fechaVinculacion).split('T')[0];
          if (isoDate.includes('-')) {
            const parts = isoDate.split('-');
            aVal = parts[0];
            mVal = parts[1];
            dVal = parts[2];
          }
        }
      }

      // Resolver asesor de forma automática (búsqueda O(1) en Maps)
      const advisorUser =
        (c.asesorNombre ? userByFullName.get(c.asesorNombre.trim().toLowerCase()) : null) ||
        (c.owner ? userByUsername.get(c.owner.toLowerCase()) : null) ||
        null;
      const asesorCedula = c.asesorCedula || advisorUser?.cedula || advisorUser?.id || '';
      const asesorCodigo = c.asesorCodigo || advisorUser?.codigoAsesor || '';
      const asesorNombre = c.asesorNombre || (advisorUser ? `${advisorUser.nombre || ''} ${advisorUser.apellido || ''}`.trim() : '');
      const asesorCargo = c.asesorCargo || advisorUser?.cargo || advisorUser?.rol || 'Administrador Master';
      const asesorEmail = c.asesorEmail || advisorUser?.correo || advisorUser?.email || '';

      return {
        ...c,
        dia: dVal,
        mes: mVal,
        anio: aVal,
        fechaVinculacion: dVal && mVal && aVal ? `${dVal}/${mVal}/${aVal}` : (c.fechaVinculacion || ''),
        asesorCedula,
        asesorCodigo,
        asesorNombre,
        asesorCargo,
        asesorEmail
      };
    });
    const inventario = inventarioRaw.map(inv => {
      const ext = (inv.datosExt && typeof inv.datosExt === 'object') ? inv.datosExt : {};
      const nonNullPhysical = Object.fromEntries(
        Object.entries(inv).filter(([, val]) => val !== null && val !== undefined)
      );
      return {
        ...inv,
        ...ext,
        ...nonNullPhysical
      };
    });
    
    // Mapear Ventas (incluyendo Cliente y Producto)
    const ventasRaw = [...ventasDesc].reverse();
    const ventas = ventasRaw.map(v => {
      const meta = (v.equipos && typeof v.equipos === 'object' && !Array.isArray(v.equipos) && v.equipos._meta) ? v.equipos._meta : {};
      const equiposList = (v.equipos && typeof v.equipos === 'object' && !Array.isArray(v.equipos) && Array.isArray(v.equipos.items)) ? v.equipos.items : (Array.isArray(v.equipos) ? v.equipos : []);

      return {
        id: v.id,
        fecha: v.fecha,
        fechaIso: v.fechaIso,
        venceGarantiaIso: v.venceGarantiaIso,
        mesesGarantia: v.mesesGarantia,
        vendedor: v.vendedor?.user || v.vendedorNombre || '',
        vendedorNombre: v.vendedorNombre || (v.vendedor ? `${v.vendedor.nombre} ${v.vendedor.apellido || ''}`.trim() : ''),
        vendedorId: v.vendedorId,
        clienteId: v.clienteId,
        docCli: v.cliente?.doc || v.clienteNit || meta.clienteNit || '',
        cliente: v.cliente?.nom || v.clienteNombre || meta.clienteNombre || '',
        clienteNombre: v.clienteNombre || meta.clienteNombre || v.cliente?.nom || '',
        clienteNit: v.clienteNit || meta.clienteNit || v.cliente?.doc || '',
        clienteDireccion: v.clienteDireccion || meta.clienteDireccion || v.cliente?.direccion || '',
        clienteCiudadDpto: v.clienteCiudadDpto || meta.clienteCiudadDpto || v.cliente?.ciudad || '',
        clientePais: v.clientePais || meta.clientePais || 'Colombia',
        clienteTelefono: v.clienteTelefono || meta.clienteTelefono || v.cliente?.tel || '',
        clienteMovil: v.clienteMovil || meta.clienteMovil || v.cliente?.celularContacto || v.cliente?.tel || '',
        clienteEmail: v.clienteEmail || meta.clienteEmail || v.cliente?.correo || '',
        items: v.items.map(i => ({
          productoId: i.productoId,
          producto: i.producto?.ref || '',
          cant: i.cant,
          desc: i.desc,
          precioUnitario: i.precioUnitario,
          serialEquipo: i.serialEquipo
        })),
        // Legacy flat fields for retro-compatibility (first item)
        idProd: v.items[0]?.productoId || null,
        producto: v.items[0]?.producto?.ref || null,
        cant: v.items.reduce((acc, i) => acc + i.cant, 0),
        desc: v.desc !== null && v.desc !== undefined ? v.desc : (meta.desc !== undefined ? meta.desc : v.items.reduce((acc, i) => acc + i.desc, 0)),
        precioUnitario: v.items[0]?.precioUnitario || null,
        serialEquipo: v.items[0]?.serialEquipo || null,
        
        metodoPago: v.metodoPago,
        total: v.total,
        comisionistaId: v.comisionistaId,
        comisionistaNombre: v.comisionistaNombre,
        comisionistaPct: v.comisionistaPct,
        comisionistaValor: v.comisionistaValor,
        estadoComision: v.estadoComision,
        fechaComision: v.fechaComision,
        tipo_precio: v.tipo_precio || v.priceTier || meta.priceTier || 'precio_publico',
        priceTier: v.priceTier || meta.priceTier || v.tipo_precio || 'precio_publico',
        lockedBy: v.lockedBy,
        lockedAt: v.lockedAt || meta.lockedAt || null,
        vendedorCargo: v.vendedorCargo || v.vendedor?.cargo || '',
        vendedorEmail: v.vendedorEmail || v.vendedor?.correo || '',
        vendedorMovil: v.vendedorMovil || v.vendedor?.telefono || '',
        vendedorCodigoAsesor: v.vendedorCodigoAsesor || v.vendedor?.codigoAsesor || '',
        firmaAsesor: v.firmaAsesor || meta.firmaAsesor || userFirmaById.get(v.vendedorId) || '',
        equipos: equiposList,
        materiales: v.materiales || [],
        numPedido: v.numPedido || meta.numPedido || (v.id.startsWith('PED-') ? v.id : 'PED-' + v.id.slice(-4)),
        numCotizacion: v.numCotizacion || meta.numCotizacion || '',
        cotizacionId: v.cotizacionId || meta.cotizacionId || null,
        contacto: v.contacto || meta.contacto || '',
        condiciones: v.condiciones || meta.condiciones || v.metodoPago || '',
        detallePagoMixto: v.detallePagoMixto || meta.detallePagoMixto || '',
        tiempoEntrega: v.tiempoEntrega || meta.tiempoEntrega || '',
        direccionEntrega: v.direccionEntrega || meta.direccionEntrega || '',
        fechaEntrega: v.fechaEntrega || meta.fechaEntrega || '',
        horaEntrega: v.horaEntrega || meta.horaEntrega || '',
        franjaHoraria: v.franjaHoraria || meta.franjaHoraria || '',
        diasEntrega: v.diasEntrega || meta.diasEntrega || '',
        cuentas: v.cuentas || meta.cuentas || '',
        cuentasBancarias: v.cuentasBancarias || meta.cuentasBancarias || v.cuentas || '[]',
        firmanteNombre: v.firmanteNombre || meta.firmanteNombre || '',
        firmanteCargo: v.firmanteCargo || meta.firmanteCargo || '',
        firmanteCorreo: v.firmanteCorreo || meta.firmanteCorreo || '',
        firmanteMovil: v.firmanteMovil || meta.firmanteMovil || '',
        garantia: v.garantia || meta.garantia || '',
        tipoGarantia: v.tipoGarantia || meta.tipoGarantia || '',
        tiempoGarantia: v.tiempoGarantia || meta.tiempoGarantia || '',
        tiempoGarantiaDefecto: v.tiempoGarantiaDefecto || meta.tiempoGarantiaDefecto || '',
        observacion: v.observacion || meta.observacion || '',
        vigencia: v.vigencia ?? meta.vigencia ?? 10,
        ivaTipo: v.ivaTipo || meta.ivaTipo || 'exento',
        customIva: v.customIva ?? meta.customIva ?? null,
        iva: v.iva ?? meta.iva ?? null,
        ivaValor: v.ivaValor ?? meta.ivaValor ?? null,
        estadoAprobacion: v.estadoAprobacion || meta.estadoAprobacion || 'Aprobado',
        estadoFacturacion: v.estadoFacturacion || meta.estadoFacturacion || 'Pendiente',
        facturado: v.facturado ?? meta.facturado ?? false,
        ...meta
      };
    });

    // Mapear PQRS
    const pqrsRaw = [...pqrsDesc].reverse();
    const pqrs = pqrsRaw.map(p => ({
      id: p.id,
      clienteId: p.clienteId,
      fecha: p.fecha,
      limiteIso: p.limiteIso,
      docCli: p.cliente?.doc || '',
      cliente: p.cliente?.nom || '',
      tipo: p.tipo,
      detalle: p.detalle,
      evidencia: p.evidencia,
      fileUrl: p.fileUrl,
      estado: p.estado,
      satisfecho: p.satisfecho,
      lockedBy: p.lockedBy,
      radicado: p.radicado,
      hechos: p.hechos,
      solicitudes: p.solicitudes,
      evidencias: typeof p.evidencias === 'string' ? p.evidencias : JSON.stringify(p.evidencias || []),
      aplicaGarantia: p.aplicaGarantia,
      tratamientoGarantia: p.tratamientoGarantia,
      terminoLegal: p.terminoLegal,
      fechaCierre: p.fechaCierre,
      inventarioId: p.inventarioId,
      ventaId: p.ventaId,
      cotizacionId: p.cotizacionId,
      trazabilidad: typeof p.trazabilidad === 'string' ? p.trazabilidad : JSON.stringify(p.trazabilidad || []),
      usuarioAsignadoId: p.usuarioAsignadoId || null,
      usuarioAsignado: p.usuarioAsignado?.user || '',
      usuarioAsignadoNombre: p.usuarioAsignado ? `${p.usuarioAsignado.nombre} ${p.usuarioAsignado.apellido || ''}`.trim() : ''
    }));

    // Mapear Servicios Técnicos
    const serviciosRaw = [...serviciosDesc].reverse();
    const servicios = serviciosRaw.map(s => ({
      id: s.id,
      clienteId: s.clienteId,
      docCli: s.cliente?.doc || '',
      cliente: s.cliente?.nom || '',
      fechaProg: s.fechaProg,
      tipo: s.tipo,
      obs: s.obs,
      estado: s.estado,
      obsAdmin: s.obsAdmin,
      lockedBy: s.lockedBy,
      tecnicoId: s.tecnicoId || null,
      tecnico: s.tecnico?.user || '',
      tecnicoNombre: s.tecnico ? `${s.tecnico.nombre} ${s.tecnico.apellido || ''}`.trim() : '',
      equipoDetalle: s.equipoDetalle || '',
      obsRecepcion: s.obsRecepcion || '',
      obsDiagnostico: s.obsDiagnostico || '',
      obsCotizacion: s.obsCotizacion || '',
      obsEjecucion: s.obsEjecucion || '',
      obsCalidad: s.obsCalidad || '',
      fechaCreacion: s.fechaCreacion || '',
      fechaIso: s.fechaIso || '',
      radicado: s.radicado,
      inventarioId: s.inventarioId,
      ventaId: s.ventaId,
      cotizacionId: s.cotizacionId,
      etapaActual: s.etapaActual,
      evidencias: typeof s.evidencias === 'string' ? s.evidencias : JSON.stringify(s.evidencias || []),
      trazabilidad: typeof s.trazabilidad === 'string' ? s.trazabilidad : JSON.stringify(s.trazabilidad || []),
      aplicaGarantia: s.aplicaGarantia,
      costoServicio: s.costoServicio
    }));

    const solicitudesRaw = [...solicitudesDesc].reverse();
    const solicitudes = solicitudesRaw.map(s => ({
      id: s.id,
      fecha: s.fecha ? s.fecha.toISOString() : '',
      asesorId: s.asesorId,
      asesor: s.asesor?.user || '',
      nombreAsesor: s.nombreAsesor || (s.asesor ? `${s.asesor.nombre} ${s.asesor.apellido || ''}`.trim() : ''),
      tipo: s.tipo,
      detalle: s.detalle || '',
      evidencia: s.evidencia || null,
      fileUrl: s.fileUrl || null,
      estado: s.estado,
      lockedBy: s.lockedBy || null,
      comentario: s.comentario || '',
      fechaRadicado: s.fechaRadicado ? s.fechaRadicado.toISOString() : '',
      diasIncapacidad: s.diasIncapacidad ?? null
    }));

    const procesosDisciplinariosRaw = [...procesosDisciplinariosDesc].reverse();
    const procesosDisciplinarios = procesosDisciplinariosRaw.map(p => ({
      id: p.id,
      fecha: p.fecha ? p.fecha.toISOString() : '',
      asesorId: p.asesorId,
      asesor: p.asesor?.user || '',
      asesorNombre: p.asesor ? `${p.asesor.nombre} ${p.asesor.apellido || ''}`.trim() : '',
      jefeId: p.jefeId || null,
      jefe: p.jefe?.user || (p.jefeId ? '' : 'Admin'),
      jefeNombre: p.jefe ? `${p.jefe.nombre} ${p.jefe.apellido || ''}`.trim() : '',
      falta: p.falta || 'Falta',
      obs: p.obs || '',
      etapa: p.etapa || 1,
      descargo: p.descargo || '',
      sancion: p.sancion || '',
      diasSuspension: p.diasSuspension || 0,
      renunciaTerminos: p.renunciaTerminos || false,
      timestampEtapa: p.timestampEtapa ? p.timestampEtapa.toISOString() : (p.fecha ? p.fecha.toISOString() : ''),
      lockedBy: p.lockedBy || null,
      evidencias: p.evidencias || []
    }));

    const evaluacionesRaw = [...evaluacionesDesc].reverse();
    const evaluaciones = evaluacionesRaw.map(ev => ({
      id: ev.id,
      fecha: ev.fecha ? ev.fecha.toISOString() : '',
      evaluadorId: ev.evaluadorId,
      evaluador: ev.evaluador?.user || '',
      evaluadorNombre: ev.evaluador ? `${ev.evaluador.nombre} ${ev.evaluador.apellido || ''}`.trim() : '',
      evaluadoId: ev.evaluadoId,
      evaluado: ev.evaluado?.user || ev.empleado || '',
      evaluadoNombre: ev.evaluadoNombre || (ev.evaluado ? `${ev.evaluado.nombre} ${ev.evaluado.apellido || ''}`.trim() : (ev.empleado || '')),
      empleado: ev.empleado || ev.evaluado?.user || '',
      tipo: ev.tipo || 'Evaluación',
      obs: ev.obs || '',
      lockedBy: ev.lockedBy || null,
      metajobs: ev.metajobs || 5,
      asistencia: ev.asistencia || 5,
      objetivos: ev.objetivos || 5,
      promedio: ev.promedio || 5.0,
      scores: ev.scores || null
    }));

    const anuncios = anunciosRaw.map(a => ({
      id: a.id,
      fecha: a.fecha ? a.fecha.toISOString() : '',
      titulo: a.titulo,
      mensaje: a.mensaje || a.contenido || '',
      lockedBy: a.lockedBy || null,
      contenido: a.contenido || a.mensaje || '',
      expiresAt: a.expiresAt ? a.expiresAt.toISOString() : '',
      expired: a.expired || false
    }));

    // Mapear Cotizaciones
    const cotizacionesRaw = [...cotizacionesDesc].reverse();
    const cotizaciones = cotizacionesRaw.map(c => {
      const meta = (c.equipos && typeof c.equipos === 'object' && !Array.isArray(c.equipos) && c.equipos._meta) ? c.equipos._meta : {};
      const equiposList = (c.equipos && typeof c.equipos === 'object' && !Array.isArray(c.equipos) && Array.isArray(c.equipos.items)) ? c.equipos.items : (Array.isArray(c.equipos) ? c.equipos : []);

      return {
        id: c.id,
        numCotizacion: c.numCotizacion || meta.numCotizacion || '',
        fecha: c.fecha,
        fechaIso: c.fechaIso || c.fecha,
        vendedor: c.vendedor?.user || c.vendedorNombre || '',
        vendedorNombre: c.vendedorNombre || (c.vendedor ? `${c.vendedor.nombre} ${c.vendedor.apellido || ''}`.trim() : ''),
        vendedorId: c.vendedorId,
        clienteId: meta.clienteSinRegistro ? null : c.clienteId,
        clienteSinRegistro: Boolean(meta.clienteSinRegistro),
        docCli: c.clienteNit || meta.clienteNit || (meta.clienteSinRegistro ? '' : (c.cliente?.doc || '')),
        cliente: c.clienteNombre || meta.clienteNombre || c.cliente?.nom || '',
        clienteNombre: c.clienteNombre || meta.clienteNombre || c.cliente?.nom || '',
        clienteDireccion: c.clienteDireccion || meta.clienteDireccion || (meta.clienteSinRegistro ? '' : (c.cliente?.direccion || '')),
        clienteCiudadDpto: c.clienteCiudadDpto || meta.clienteCiudadDpto || (meta.clienteSinRegistro ? '' : (c.cliente?.ciudad ? (c.cliente.ciudad + (c.cliente.departamento ? ' / ' + c.cliente.departamento : '')) : '')),
        clientePais: c.clientePais || meta.clientePais || 'Colombia',
        clienteTelefono: c.clienteTelefono || meta.clienteTelefono || c.cliente?.tel || '',
        clienteMovil: c.clienteMovil || meta.clienteMovil || c.cliente?.celularContacto || c.cliente?.tel || '',
        clienteEmail: c.clienteEmail || meta.clienteEmail || c.cliente?.correo || c.cliente?.correoFacturacion || '',
        clienteNit: c.clienteNit || meta.clienteNit || c.cliente?.doc || '',
        contacto: c.contacto || meta.contacto || c.cliente?.contactoComercial || '',
        
        items: c.items.map(i => ({
          productoId: i.productoId,
          producto: i.producto?.ref || i.producto?.cod || '',
          cant: i.cant,
          desc: i.desc,
          precioUnitario: i.precioUnitario
        })),
        // Legacy flat fields for retro-compatibility (first item)
        idProd: c.items[0]?.productoId || null,
        producto: c.items[0]?.producto?.ref || null,
        cant: c.items.reduce((acc, i) => acc + i.cant, 0),
        desc: c.desc !== null && c.desc !== undefined ? c.desc : (meta.desc !== undefined ? meta.desc : c.items.reduce((acc, i) => acc + i.desc, 0)),
        precioUnitario: c.items[0]?.precioUnitario || null,
        
        total: c.total,
        comisionistaId: c.comisionistaId,
        comisionistaNombre: c.comisionistaNombre,
        comisionistaPct: c.comisionistaPct,
        comisionistaValor: c.comisionistaValor,
        lockedBy: c.lockedBy,
        lockedAt: c.lockedAt || meta.lockedAt || null,
        condiciones: c.condiciones || meta.condiciones || '',
        tiempoEntrega: c.tiempoEntrega || meta.tiempoEntrega || '',
        direccionEntrega: c.direccionEntrega || meta.direccionEntrega || '',
        fechaEntrega: c.fechaEntrega || meta.fechaEntrega || '',
        horaEntrega: c.horaEntrega || meta.horaEntrega || '',
        franjaHoraria: c.franjaHoraria || meta.franjaHoraria || '',
        diasEntrega: c.diasEntrega || meta.diasEntrega || '',
        detallePagoMixto: c.detallePagoMixto || meta.detallePagoMixto || '',
        cuentas: c.cuentas,
        cuentasBancarias: c.cuentasBancarias || meta.cuentasBancarias || c.cuentas || '[]',
        firmanteNombre: c.firmanteNombre,
        firmanteCargo: c.firmanteCargo,
        firmanteCorreo: c.firmanteCorreo,
        firmanteMovil: c.firmanteMovil,
        garantia: c.garantia || meta.garantia || '',
        tipoGarantia: c.tipoGarantia || meta.tipoGarantia || '',
        tiempoGarantia: c.tiempoGarantia || meta.tiempoGarantia || '',
        tiempoGarantiaDefecto: c.tiempoGarantiaDefecto || meta.tiempoGarantiaDefecto || '',
        observacion: c.observacion || meta.observacion || '',
        vendedorCargo: c.vendedorCargo || c.vendedor?.cargo || 'Asesor',
        vendedorEmail: c.vendedorEmail || c.vendedor?.correo || '',
        vendedorMovil: c.vendedorMovil || c.vendedor?.telefono || '',
        vendedorCodigoAsesor: c.vendedorCodigoAsesor || c.vendedor?.codigoAsesor || '',
        firmaAsesor: c.firmaAsesor || meta.firmaAsesor || userFirmaById.get(c.vendedorId) || '',
        vigencia: c.vigencia,
        ivaTipo: c.ivaTipo || meta.ivaTipo || 'sin_iva',
        customIva: c.customIva ?? meta.customIva ?? null,
        iva: c.iva ?? meta.iva ?? null,
        ivaValor: c.ivaValor ?? meta.ivaValor ?? null,
        equipos: equiposList,
        materiales: c.materiales || [],
        tipo_precio: c.tipo_precio || c.priceTier || meta.priceTier || 'precio_publico',
        priceTier: c.priceTier || meta.priceTier || c.tipo_precio || 'precio_publico',
        estadoAprobacion: c.estadoAprobacion || meta.estadoAprobacion || 'Aprobado',
        fechaSeguimiento: c.fechaSeguimiento,
        estadoSeguimiento: c.estadoSeguimiento,
        motivoSeguimiento: c.motivoSeguimiento,
        motivoNoCompra: c.motivoNoCompra,
        noCompraronDetalle: c.noCompraronDetalle || '',
        seguimiento: {
          estado: c.estadoSeguimiento || 'pendiente',
          compraParcialDetalles: c.motivoSeguimiento || '',
          noCompraronMotivo: c.motivoNoCompra || '',
          noCompraronDetalle: c.noCompraronDetalle || '',
          fechaSeguimiento: c.fechaSeguimiento ? new Date(c.fechaSeguimiento).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric' }) : null,
          vendedor: c.vendedor?.user || ''
        },
        ...meta
      };
    });

    const chatGroups = chatGroupsRaw.map(g => ({
      id: g.id,
      nombre: g.nombre,
      descripcion: g.descripcion || '',
      createdById: g.createdById,
      createdBy: g.createdBy?.user || g.createdById,
      creadorNombre: g.createdBy ? `${g.createdBy.nombre} ${g.createdBy.apellido || ''}`.trim() : '',
      fecha: g.fecha ? g.fecha.toISOString() : new Date().toISOString(),
      integrantes: typeof g.integrantes === 'string' ? JSON.parse(g.integrantes) : (g.integrantes || [])
    }));

    const chat = [...chatDesc].reverse().map(c => ({
      id: c.id,
      timestamp: c.timestamp ? new Date(c.timestamp).getTime() : Date.now(),
      fecha: c.fecha ? c.fecha.toISOString() : new Date().toISOString(),
      senderId: c.senderId,
      user: c.sender?.user || c.senderId,
      nombre: c.nombre || (c.sender ? `${c.sender.nombre} ${c.sender.apellido || ''}`.trim() : 'Usuario'),
      receiverId: c.receiverId,
      to: c.senderTabId ? c.senderTabId : (c.receiver?.user || c.receiverId || 'Todos'),
      text: c.text || '',
      senderTabId: c.senderTabId || null,
      isNudge: !!c.isNudge,
      isSticker: !!c.isSticker,
      stickerId: c.stickerId || null,
      stickerUrl: c.stickerUrl || null,
      isAudio: !!c.isAudio,
      audioUrl: c.audioUrl || null,
      isFile: !!c.isFile,
      fileUrl: c.fileUrl || null,
      fileName: c.fileName || null,
      fileType: c.fileType || null,
      isMeeting: !!c.isMeeting,
      meetingId: c.meetingId || null,
      readAt: c.readAt ? new Date(c.readAt).getTime() : null,
      isDeleted: !!c.isDeleted,
      isEdited: !!c.isEdited,
      reactions: c.reactions || {},
      replyTo: c.replyTo || null,
      replyToObj: c.replyToObj || null,
      hiddenBy: c.hiddenBy || [],
      fileSize: c.fileSize || null
    }));
    const auditoria = [...auditoriaDesc].reverse().map(a => ({
      id: a.id,
      userId: a.userId,
      user: a.user?.user || a.user?.nombre || a.userId,
      fecha: a.fecha ? a.fecha.toISOString() : new Date().toISOString(),
      action: a.action,
      modulo: a.modulo,
      recordDetails: a.recordDetails || '',
      shadowingData: a.shadowingData || null,
      hash: a.hash || null
    }));

    const notificaciones = [...notificacionesDesc].reverse().map(n => ({
      id: n.id,
      paraId: n.paraId,
      para: n.para?.user || n.paraId,
      titulo: n.titulo || null,
      mensaje: n.mensaje,
      de: n.de || null,
      tipo: n.tipo || null,
      fecha: n.fecha ? n.fecha.toISOString() : new Date().toISOString(),
      leida: !!n.leida,
      targetModule: n.targetModule || null
    }));
    const cuentasCobroRaw = [...cuentasCobroDesc].reverse();
    const cuentasCobro = cuentasCobroRaw.map(c => ({
      id: c.id,
      ciudad: c.ciudad || '',
      fecha: c.fecha ? c.fecha.toISOString() : '',
      cuenta: c.cuenta || '',
      num: c.cuenta || '',
      nombre: c.nombre || '',
      comisionista: c.nombre || '',
      cedula: c.cedula || '',
      correo: c.correo || '',
      concepto: c.concepto || '',
      items: typeof c.items === 'string' ? JSON.parse(c.items) : (c.items || []),
      nequi: c.nequi || '',
      titular: c.titular || '',
      estado: c.estado || '',
      total: c.total || 0,
      tecnicos: typeof c.tecnicos === 'string' ? JSON.parse(c.tecnicos) : (c.tecnicos || []),
      fechaRadicacion: c.fechaRadicacion ? c.fechaRadicacion.toISOString() : null,
      fechaAprobacion: c.fechaAprobacion ? c.fechaAprobacion.toISOString() : null,
      fechaPago: c.fechaPago ? c.fechaPago.toISOString() : null,
      aprobadoPor: c.aprobadoPor || '',
      notasSeguimiento: c.notasSeguimiento || ''
    }));

    const comisionistas = comisionistasRaw.map(c => ({
      id: c.id,
      tipo: c.tipo || 'Técnico Participante',
      nombre: c.nombre,
      cedula: c.cedula || c.doc || '',
      doc: c.doc || c.cedula || '',
      telefono: c.telefono || c.tel || '',
      tel: c.tel || c.telefono || '',
      correo: c.correo || '',
      direccion: c.direccion || '',
      cliente_remite: c.cliente_remite || '',
      valor_venta: c.valor_venta || 0,
      pct_comision: c.pct_comision || c.porcentaje || 10,
      porcentaje: c.porcentaje || c.pct_comision || 10,
      fecha: c.fecha || '',
      ownerId: c.ownerId || null,
      owner: c.owner?.user || '',
      ownerNombre: c.owner ? `${c.owner.nombre} ${c.owner.apellido || ''}`.trim() : '',
      lockedBy: c.lockedBy || null,
      estado: c.estado || 'Activo',
      banco: c.banco || '',
      tipoCuenta: c.tipoCuenta || '',
      numeroCuenta: c.numeroCuenta || ''
    }));

    // WhatsApp Config (Línea oficial eliminada)
    let parsedTemplates = null;
    if (config && config.templates) {
      try {
        parsedTemplates = typeof config.templates === 'string' ? JSON.parse(config.templates) : config.templates;
      } catch (e) { parsedTemplates = null; }
    }
    const whatsappConfig = config && config.phone ? { phone: config.phone, status: config.status, templates: parsedTemplates } : null;
    
    // Configuración general combinada
    const appConfig = {
      whatsapp: whatsappConfig,
      informes: informesConfig || { 
        margenOperativo: 72, 
        ingresoProyectos: 85, 
        gastosInstalacion: 35, 
        anticipos: 12450000, 
        gastosCajaChica: 2180000,
        diasHabilesMes: 25,
        mesPresupuesto: "ACTUAL",
        fechaCorte: "HOY",
        diasTranscurridos: 0
      },
      nit: '806.008.716-5',
      direccion: 'DG 21 # 52 A - 23, BOSQUE, CARTAGENA',
      email: 'dircomercial@ibrosas.com',
      telefono: '',
      nombreEmpresa: 'IBRO'
    };

    const capacitaciones = capacitacionesRaw.map(c => ({
      id: c.id,
      tipo: c.tipo || 'Capacitación',
      tema: c.tema,
      descripcion: c.descripcion || '',
      fecha: c.fecha ? c.fecha.toISOString() : '',
      hora: c.hora || '08:00 AM',
      obligatoria: c.obligatoria,
      creadorId: c.creadorId,
      creador: c.creador?.user || '',
      creadorNombre: c.creador ? `${c.creador.nombre} ${c.creador.apellido || ''}`.trim() : '',
      videoLink: c.videoLink || '',
      videoFile: c.videoFile || null,
      videoFileName: c.videoFileName || '',
      plataforma: c.plataforma || null,
      enlaceReunion: c.enlaceReunion || null,
      tutorFirma: c.tutorFirma || null,
      tutor: c.tutor || null,
      creadoEn: c.creadoEn ? c.creadoEn.toISOString() : (c.fecha ? c.fecha.toISOString() : ''),
      duracionMinutos: c.duracionMinutos ?? null,
      duracionSegundos: c.duracionSegundos ?? null,
      musicaFondo: c.musicaFondo || null,
      velocidadVoz: c.velocidadVoz ?? 1.0,
      narracionActiva: !!c.narracionActiva,
      tipoVoz: c.tipoVoz || null,
      materiales: c.materiales || [],
      asistentes: c.asistentes || [],
      evaluacion: c.evaluacion || null,
      estado: c.estado || 'Programada',
      lockedBy: c.lockedBy || null
    }));

    // Fase 0 (seguridad): los tokens de restablecimiento de contraseña NUNCA se exponen al cliente.

    // Cotizaciones Externas (Ventas Externas de Campo)
    const cotizaciones_externas = cotizacionesExternasRaw.map(c => {
      const extMeta = (c.items && typeof c.items === 'object' && !Array.isArray(c.items) && c.items._meta) ? c.items._meta : {};
      const itemsList = Array.isArray(c.items) ? c.items : (Array.isArray(c.items?.items) ? c.items.items : []);
      const equiposList = (c.items && typeof c.items === 'object' && !Array.isArray(c.items) && Array.isArray(c.items.equipos))
        ? c.items.equipos
        : itemsList;
      const materialesList = (c.items && typeof c.items === 'object' && !Array.isArray(c.items) && Array.isArray(c.items.materiales))
        ? c.items.materiales
        : [];

      return {
        id: c.id,
        numCotizacion: c.codigo || '',
        codigo: c.codigo || '',
        fecha: c.fecha ? c.fecha.toISOString().split('T')[0] : '',
        fechaIso: c.fecha ? c.fecha.toISOString() : '',
        vendedor: c.comercial?.user || '',
        vendedorId: c.comercialId,
        vendedorNombre: `${c.comercial?.nombre || ''} ${c.comercial?.apellido || ''}`.trim(),
        clienteId: extMeta.clienteSinRegistro ? null : c.clienteExternoId,
        clienteExternoId: extMeta.clienteSinRegistro ? null : c.clienteExternoId,
        clienteSinRegistro: Boolean(extMeta.clienteSinRegistro),
        docCli: extMeta.clienteNit || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.nitDoc || '')),
        cliente: extMeta.clienteNombre || c.clienteExterno?.nombre || '',
        clienteNombre: extMeta.clienteNombre || c.clienteExterno?.nombre || '',
        clienteNit: extMeta.clienteNit || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.nitDoc || '')),
        clienteDireccion: extMeta.clienteDireccion || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.direccion || '')),
        clienteCiudadDpto: extMeta.clienteCiudadDpto || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.ciudad || '')),
        clientePais: extMeta.clientePais || 'Colombia',
        clienteTelefono: extMeta.clienteTelefono || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.telefono || '')),
        clienteMovil: extMeta.clienteMovil || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.telefono || '')),
        clienteEmail: extMeta.clienteEmail || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.correo || '')),
        contacto: extMeta.contacto || (extMeta.clienteSinRegistro ? '' : (c.clienteExterno?.contacto || '')),
        vendedorCargo: c.comercial?.cargo || extMeta.vendedorCargo || '',
        vendedorEmail: c.comercial?.correo || extMeta.vendedorEmail || '',
        vendedorMovil: c.comercial?.telefono || extMeta.vendedorMovil || '',
        vendedorCodigoAsesor: c.comercial?.codigoAsesor || extMeta.vendedorCodigoAsesor || '',
        firmaAsesor: userFirmaById.get(c.comercialId) || extMeta.firmaAsesor || '',
        comercial: c.comercial ? {
          id: c.comercial.id,
          user: c.comercial.user,
          nombre: `${c.comercial.nombre || ''} ${c.comercial.apellido || ''}`.trim(),
          cargo: c.comercial.cargo,
          email: c.comercial.correo,
          telefono: c.comercial.telefono,
          codigoAsesor: c.comercial.codigoAsesor,
          firma: userFirmaById.get(c.comercial.id) || ''
        } : null,
        total: c.total,
        estado: c.estado,
        estadoAprobacion: c.estado === 'Aprobada' ? 'aprobado' : (c.estado === 'Rechazada' ? 'rechazado' : 'pendiente_aprobacion'),
        observacion: c.observaciones || '',
        esVentasExternas: true,
        origen: 'Ventas Externas',
        items: itemsList,
        equipos: equiposList,
        materiales: materialesList,
        ...extMeta
      };
    });

    // Pedidos Externos (Ventas Externas de Campo)
    const pedidos_externos = ventasExternasRaw.map(v => {
      const extMeta = (v.items && typeof v.items === 'object' && !Array.isArray(v.items) && v.items._meta) ? v.items._meta : {};
      const itemsList = Array.isArray(v.items) ? v.items : (Array.isArray(v.items?.items) ? v.items.items : []);
      const equiposList = (v.items && typeof v.items === 'object' && !Array.isArray(v.items) && Array.isArray(v.items.equipos))
        ? v.items.equipos
        : itemsList;
      const materialesList = (v.items && typeof v.items === 'object' && !Array.isArray(v.items) && Array.isArray(v.items.materiales))
        ? v.items.materiales
        : [];

      return {
        id: v.id,
        numPedido: v.codigo || '',
        codigo: v.codigo || '',
        numeroFactura: v.codigo || '',
        fecha: v.fecha ? v.fecha.toISOString().split('T')[0] : '',
        fechaIso: v.fecha ? v.fecha.toISOString() : '',
        vendedor: v.comercial?.user || '',
        vendedorId: v.comercialId,
        vendedorNombre: `${v.comercial?.nombre || ''} ${v.comercial?.apellido || ''}`.trim(),
        clienteId: v.clienteExternoId,
        clienteExternoId: v.clienteExternoId,
        docCli: v.clienteExterno?.nitDoc || '',
        cliente: v.clienteExterno?.nombre || '',
        clienteNombre: v.clienteExterno?.nombre || '',
        clienteDireccion: v.clienteExterno?.direccion || '',
        clienteCiudadDpto: v.clienteExterno?.ciudad || '',
        clienteTelefono: v.clienteExterno?.telefono || '',
        clienteEmail: v.clienteExterno?.correo || '',
        contacto: v.clienteExterno?.contacto || '',
        vendedorCargo: v.comercial?.cargo || extMeta.vendedorCargo || '',
        vendedorEmail: v.comercial?.correo || extMeta.vendedorEmail || '',
        vendedorMovil: v.comercial?.telefono || extMeta.vendedorMovil || '',
        vendedorCodigoAsesor: v.comercial?.codigoAsesor || extMeta.vendedorCodigoAsesor || '',
        firmaAsesor: userFirmaById.get(v.comercialId) || extMeta.firmaAsesor || '',
        comercial: v.comercial ? {
          id: v.comercial.id,
          user: v.comercial.user,
          nombre: `${v.comercial.nombre || ''} ${v.comercial.apellido || ''}`.trim(),
          cargo: v.comercial.cargo,
          email: v.comercial.correo,
          telefono: v.comercial.telefono,
          codigoAsesor: v.comercial.codigoAsesor,
          firma: userFirmaById.get(v.comercial.id) || ''
        } : null,
        total: v.valorVendido,
        valorVendido: v.valorVendido,
        metodoPago: v.metodoPago || 'Contado',
        estado: v.estado,
        cotizacionId: v.cotizacionId,
        observaciones: v.observaciones || '',
        esVentasExternas: true,
        origen: 'Ventas Externas',
        items: itemsList,
        equipos: equiposList,
        materiales: materialesList,
        ...extMeta
      };
    });

    const payloadBuf = Buffer.from(JSON.stringify({
      users,
      roles,
      clientes,
      inventario,
      ventas,
      pqrs,
      servicios,
      solicitudes,
      procesosDisciplinarios,
      evaluaciones,
      anuncios,
      cotizaciones,
      chatGroups,
      chat,
      auditoria,
      notificaciones,
      comisionistas,
      cuentasCobro,
      capacitaciones,
      config: appConfig,
      informesConfig: appConfig.informes,
      whatsappConfig,
      cotizaciones_externas,
      pedidos_externos,
      clientes_externos,
      _windowMeta: {
        all: windowCfg.all,
        months: windowCfg.months,
        cutoffIso: windowCfg.cutoffIso,
        limit: windowCfg.limit
      }
    }), 'utf8');

    return payloadBuf;
    })();

    _dbInFlightByKey.set(cacheKey, buildPromise);
    try {
      const jsonBuf = await buildPromise;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(jsonBuf);
    } finally {
      _dbInFlightByKey.delete(cacheKey);
    }
  } catch (error) {
    console.error('Error fetching database:', error);
    res.status(500).json({ error: 'Error al cargar la base de datos', details: error.message });
  }
});

// POST /api/location/update: Reportar ubicación en tiempo real
app.post('/api/location/update', authenticateToken, async (req, res) => {
  // Usar siempre la identidad autenticada del JWT para evitar que una caché local sobreescriba la ubicación de otro usuario
  const targetUser = req.user?.user || req.body.user;
  const targetId = req.user?.id || req.body.id;
  const { lat, lng, precision } = req.body;
  if ((!targetUser && !targetId) || lat === undefined || lng === undefined) {
    return res.status(400).json({ error: 'Faltan datos de ubicación' });
  }

  // Ignorar usuario técnico de pruebas 'admin' (id: '1')
  if (String(targetId) === '1' || String(targetUser || '').trim().toLowerCase() === 'admin') {
    return res.json({ success: true, ignored: true });
  }

  const parsedLat = parseFloat(lat);
  const parsedLng = parseFloat(lng);
  const parsedPrecision = precision !== undefined && precision !== null && precision !== '' ? parseFloat(precision) : null;
  if (isNaN(parsedLat) || isNaN(parsedLng) || parsedLat < -90 || parsedLat > 90 || parsedLng < -180 || parsedLng > 180 || (parsedLat === 0 && parsedLng === 0)) {
    return res.status(400).json({ error: 'Coordenadas numéricas inválidas o fuera de rango geográfico' });
  }
  if (parsedPrecision !== null && Number.isFinite(parsedPrecision) && parsedPrecision > 10000) {
    return res.json({ success: true, ignored: true, reason: 'low_accuracy_ip_location' });
  }

  try {
    const whereConditions = [];
    if (targetId) whereConditions.push({ id: String(targetId) });
    if (targetUser) whereConditions.push({ user: { equals: String(targetUser), mode: 'insensitive' } });

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const fechaHoyCol = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
    const startOfDayCol = new Date(`${fechaHoyCol}T05:00:00.000Z`);

    const bateriaNum = req.body.bateria !== undefined && req.body.bateria !== null ? parseInt(req.body.bateria) : null;
    const velocidadNum = req.body.velocidad !== undefined && req.body.velocidad !== null ? parseFloat(req.body.velocidad) : 0;

    const existingUser = await prisma.user.findFirst({
      where: { OR: whereConditions },
      select: { id: true, user: true, lastLogin: true }
    });

    const shouldSyncTodayLogin = !existingUser?.lastLogin || new Date(existingUser.lastLogin) < startOfDayCol;

    await prisma.user.updateMany({
      where: { OR: whereConditions },
      data: {
        isOnline: true,
        lat: parsedLat,
        lng: parsedLng,
        lastLocationUpdate: now,
        ...(shouldSyncTodayLogin ? { lastLogin: nowIso } : {})
      }
    });

    // Si el colaborador tiene una jornada laboral abierta hoy, guardar también el punto en rastreoUbicacion
    // para que el recorrido en vivo y el historial reflejen el desplazamiento real incluso desde AppContext
    const resolvedUserId = existingUser?.id || (targetId ? String(targetId) : null);
    if (resolvedUserId) {
      try {
        const jActiva = await prisma.jornadaLaboral.findFirst({
          where: {
            usuarioId: resolvedUserId,
            horaInicio: { gte: startOfDayCol },
            horaFin: null,
            estado: { in: ['Iniciada', 'En Pausa', 'En Ruta', 'Activa'] }
          },
          orderBy: { horaInicio: 'desc' }
        });
        if (jActiva) {
          const ultimoPunto = await prisma.rastreoUbicacion.findFirst({
            where: { usuarioId: resolvedUserId, jornadaId: jActiva.id },
            orderBy: { timestamp: 'desc' }
          });
          const elapsedMs = ultimoPunto?.timestamp ? (now - new Date(ultimoPunto.timestamp).getTime()) : Infinity;
          const movedDeg = ultimoPunto
            ? Math.max(Math.abs(parsedLat - Number(ultimoPunto.lat)), Math.abs(parsedLng - Number(ultimoPunto.lng)))
            : Infinity;
          if (elapsedMs >= 20000 || movedDeg >= 0.00015) {
            await prisma.rastreoUbicacion.create({
              data: {
                usuarioId: resolvedUserId,
                jornadaId: jActiva.id,
                lat: parsedLat,
                lng: parsedLng,
                precision: parsedPrecision,
                velocidad: Number.isFinite(velocidadNum) ? velocidadNum : 0,
                bateria: Number.isFinite(bateriaNum) ? bateriaNum : null,
                esSimulado: false,
                enMovimiento: (Number.isFinite(velocidadNum) ? velocidadNum : 0) > 6,
                redTipo: 'Online',
                timestamp: new Date(now),
                sincronizadoEn: new Date(now)
              }
            }).catch(() => {});
          }
        }
      } catch (_) {}
    }

    if (io) {
      io.emit('LOCATION_UPDATE', {
        user: existingUser?.user || targetUser,
        id: resolvedUserId || targetId,
        usuarioId: resolvedUserId || targetId,
        lat: parsedLat,
        lng: parsedLng,
        lastLocationUpdate: now,
        timestamp: nowIso,
        ubicacionHoy: true,
        gpsReciente: true,
        enLinea: true,
        isOnline: true,
        bateria: bateriaNum,
        velocidad: velocidadNum
      });
      io.emit('CAMPO_TELEMETRIA_UPDATE', {
        usuarioId: resolvedUserId || targetId,
        id: resolvedUserId || targetId,
        user: existingUser?.user || targetUser,
        lat: parsedLat,
        lng: parsedLng,
        lastLocationUpdate: now,
        timestamp: nowIso,
        bateria: bateriaNum,
        velocidad: velocidadNum,
        enVivo: true
      });
    }

    res.json({ success: true, lat: parsedLat, lng: parsedLng, lastLocationUpdate: now });
  } catch (error) {
    console.error('Error actualizando ubicación:', error);
    res.status(500).json({ error: 'Error del servidor', details: error.message });
  }
});

// GET /api/location/users: Obtener ubicación real e inicio de sesión real de colaboradores (excluyendo 'admin' de prueba)
app.get('/api/location/users', authenticateToken, async (req, res) => {
  try {
    const ahora = new Date();
    const fechaHoyCol = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ahora);
    const startOfDay = new Date(`${fechaHoyCol}T05:00:00.000Z`);
    const endOfDay = new Date(startOfDay.getTime() + 24 * 3600 * 1000 - 1);

    let dataPresencia = null;
    try {
      dataPresencia = await auditoriaService.obtenerSesionesActivas(ahora);
    } catch (ePres) {
      console.warn('[/api/location/users] Error consultando auditoriaService:', ePres?.message);
    }
    const presenciaMap = new Map();
    (dataPresencia?.usuarios || []).forEach(p => {
      presenciaMap.set(String(p.id), p);
    });

    const users = await prisma.user.findMany({
      where: {
        isLocked: false,
        id: { not: '1' },
        user: { notIn: ['admin', 'ADMIN'] }
      },
      select: {
        id: true,
        nombre: true,
        apellido: true,
        user: true,
        roleId: true,
        cargo: true,
        foto: true,
        telefono: true,
        correo: true,
        isOnline: true,
        lastLogin: true,
        lat: true,
        lng: true,
        lastLocationUpdate: true,
        esComercialCampo: true,
        esDelegadoGerencia: true,
        jornadas: {
          where: {
            horaInicio: { gte: startOfDay, lte: endOfDay }
          },
          orderBy: { horaInicio: 'desc' },
          take: 1
        },
        visitas: {
          where: {
            checkInHora: { gte: startOfDay, lte: endOfDay },
            NOT: { codigo: { startsWith: ' MOV-PAUSA-' } }
          },
          include: {
            cliente: { select: { nom: true } },
            prospecto: { select: { nombreComercial: true } }
          },
          orderBy: { checkInHora: 'desc' },
          take: 1
        }
      },
      orderBy: { nombre: 'asc' }
    });

    const formatHoraCol = (d) => {
      if (!d) return null;
      try {
        return new Date(d).toLocaleTimeString('es-CO', {
          timeZone: 'America/Bogota',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true
        });
      } catch {
        return null;
      }
    };

    const mappedUsers = users.map(u => {
      const pres = presenciaMap.get(String(u.id)) || null;
      const locTs = u.lastLocationUpdate ? Number(u.lastLocationUpdate) : null;
      const hasValidCoords = u.lat !== null && u.lng !== null && Number.isFinite(Number(u.lat)) && Number.isFinite(Number(u.lng)) && (Number(u.lat) !== 0 || Number(u.lng) !== 0);
      const ubicacionHoy = Boolean(hasValidCoords && locTs && locTs >= startOfDay.getTime() && locTs <= endOfDay.getTime());
      const gpsReciente = Boolean(hasValidCoords && locTs && (ahora.getTime() - locTs) <= 15 * 60 * 1000);

      const jornadaHoy = (u.jornadas || [])[0] || null;
      const enTurnoActivo = Boolean(jornadaHoy && !jornadaHoy.horaFin && jornadaHoy.estado !== 'Finalizada');
      const ultimaVisitaHoy = (u.visitas || [])[0] || null;
      const enVisitaActiva = Boolean(enTurnoActivo && ultimaVisitaHoy && !ultimaVisitaHoy.checkOutHora && ultimaVisitaHoy.estado === 'En Curso');

      const loginDateFromUser = u.lastLogin ? new Date(u.lastLogin) : null;
      const loginTodayFromUser = loginDateFromUser && !isNaN(loginDateFromUser.getTime()) && loginDateFromUser >= startOfDay ? loginDateFromUser.toISOString() : null;

      const inicioSesionHoy = pres?.primerIngreso
        ? new Date(pres.primerIngreso).toISOString()
        : (loginTodayFromUser || (jornadaHoy?.horaInicio ? new Date(jornadaHoy.horaInicio).toISOString() : (ubicacionHoy ? new Date(locTs).toISOString() : null)));

      const ultimoInicioSesion = inicioSesionHoy
        || (pres?.ultimoAccesoHistorico ? new Date(pres.ultimoAccesoHistorico).toISOString() : null)
        || (loginDateFromUser && !isNaN(loginDateFromUser.getTime()) ? loginDateFromUser.toISOString() : null);

      const ultimaActividad = pres?.ultimoAccesoHoy
        ? new Date(pres.ultimoAccesoHoy).toISOString()
        : (ubicacionHoy ? new Date(locTs).toISOString() : ultimoInicioSesion);

      const enLinea = Boolean(
        pres?.isOnline ||
        enTurnoActivo ||
        (gpsReciente && pres?.estadoPresencia !== 'DESCONECTADO')
      );

      const estadoPresencia = enLinea
        ? 'EN_LINEA'
        : (inicioSesionHoy ? (pres?.estadoPresencia === 'INACTIVO' ? 'INACTIVO' : 'ACTIVO_HOY') : 'DESCONECTADO');

      const estadoOperativo = enVisitaActiva
        ? 'Visitando Cliente'
        : enTurnoActivo
          ? (jornadaHoy.estado === 'En pausa' ? 'En Pausa' : 'En Ruta')
          : enLinea
            ? 'En Línea'
            : inicioSesionHoy
              ? 'Activo Hoy'
              : 'Fuera de Turno';

      const lugarVisita = ultimaVisitaHoy
        ? (ultimaVisitaHoy.cliente?.nom || ultimaVisitaHoy.prospecto?.nombreComercial || (ultimaVisitaHoy.notas || '').split('\n')[0] || 'Punto en campo')
        : null;

      return {
        id: u.id,
        user: u.user,
        username: u.user,
        nombre: (u.nombre || '').trim(),
        apellido: (u.apellido || '').trim(),
        nombreCompleto: `${(u.nombre || '').trim()} ${(u.apellido || '').trim()}`.trim(),
        roleId: u.roleId,
        cargo: (u.cargo || '').trim() || 'Colaborador',
        foto: u.foto,
        telefono: u.telefono,
        correo: u.correo,
        esComercialCampo: Boolean(u.esComercialCampo),
        esDelegadoGerencia: Boolean(u.esDelegadoGerencia),
        isOnline: enLinea,
        enLinea,
        estadoPresencia,
        estadoOperativo,
        enTurnoActivo,
        horaInicioHoy: formatHoraCol(jornadaHoy?.horaInicio || inicioSesionHoy),
        inicioSesionHoy,
        ultimoInicioSesion,
        ultimaActividad,
        lat: hasValidCoords ? Number(u.lat) : null,
        lng: hasValidCoords ? Number(u.lng) : null,
        lastLocationUpdate: hasValidCoords ? locTs : null,
        ubicacionHoy,
        gpsReciente,
        clienteActual: enVisitaActiva ? lugarVisita : null,
        ultimoPuntoHoy: lugarVisita,
        dispositivo: pres?.evidencia?.dispositivo && pres.evidencia.dispositivo !== 'N/A' ? pres.evidencia.dispositivo : null,
        navegador: pres?.evidencia?.navegador && pres.evidencia.navegador !== 'N/A' ? pres.evidencia.navegador : null,
        so: pres?.evidencia?.so && pres.evidencia.so !== 'N/A' ? pres.evidencia.so : null,
        moduloActual: pres?.evidencia?.ultimoEventoModulo && pres.evidencia.ultimoEventoModulo !== 'General' ? pres.evidencia.ultimoEventoModulo : null
      };
    });

    res.json(mappedUsers);
  } catch (error) {
    console.error('Error obteniendo ubicaciones:', error);
    res.status(500).json({ error: 'Error del servidor' });
  }
});

// GET /api/paginated/:model
app.get('/api/paginated/:model', authenticateToken, async (req, res) => {
  const model = req.params.model;
  const take = parseInt(req.query.take) || 50;
  const skip = parseInt(req.query.skip) || 0;

  try {
    let result = [];
    if (model === 'ventas') {
      const raw = await prisma.venta.findMany({
        skip, take,
        include: { cliente: true, items: { include: { producto: true } }, vendedor: true },
        orderBy: { id: 'desc' }
      });
      raw.reverse();
      result = raw.map(v => {
        const meta = (v.equipos && typeof v.equipos === 'object' && !Array.isArray(v.equipos) && v.equipos._meta) ? v.equipos._meta : {};
        const equiposList = (v.equipos && typeof v.equipos === 'object' && !Array.isArray(v.equipos) && Array.isArray(v.equipos.items)) ? v.equipos.items : (Array.isArray(v.equipos) ? v.equipos : []);

        return {
          id: v.id,
          fecha: v.fecha,
          fechaIso: v.fechaIso,
          venceGarantiaIso: v.venceGarantiaIso,
          mesesGarantia: v.mesesGarantia,
          vendedor: v.vendedor?.user || '',
          vendedorId: v.vendedorId,
          clienteId: v.clienteId,
          docCli: v.cliente?.doc || meta.clienteNit || '',
          cliente: v.cliente?.nom || meta.clienteNombre || '',
          clienteNombre: meta.clienteNombre || v.cliente?.nom || '',
          clienteNit: meta.clienteNit || v.cliente?.doc || '',
          clienteDireccion: meta.clienteDireccion || v.cliente?.direccion || '',
          clienteTelefono: meta.clienteTelefono || v.cliente?.tel || '',
          clienteEmail: meta.clienteEmail || v.cliente?.correo || '',
          items: v.items.map(i => ({
            productoId: i.productoId,
            producto: i.producto?.ref || '',
            cant: i.cant,
            desc: i.desc,
            precioUnitario: i.precioUnitario,
            serialEquipo: i.serialEquipo
          })),
          idProd: v.items[0]?.productoId || null,
          producto: v.items[0]?.producto?.ref || null,
          cant: v.items.reduce((acc, i) => acc + i.cant, 0),
          desc: v.items.reduce((acc, i) => acc + i.desc, 0),
          precioUnitario: v.items[0]?.precioUnitario || null,
          serialEquipo: v.items[0]?.serialEquipo || null,
          metodoPago: v.metodoPago,
          total: v.total,
          comisionistaId: v.comisionistaId,
          comisionistaNombre: v.comisionistaNombre,
          comisionistaPct: v.comisionistaPct,
          comisionistaValor: v.comisionistaValor,
          facturado: v.facturado,
          observacion: v.observacion,
          estadoAprobacion: v.estadoAprobacion,
          estadoFacturacion: v.estadoFacturacion,
          lockedBy: v.lockedBy,
          lockedAt: v.lockedAt,
          numPedido: meta.numPedido || (v.id.startsWith('PED-') ? v.id : 'PED-' + v.id.slice(-4)),
          vendedorNombre: v.vendedorNombre || v.vendedor?.nombre || '',
          vendedorCargo: v.vendedorCargo || v.vendedor?.cargo || '',
          vendedorEmail: v.vendedorEmail || v.vendedor?.correo || '',
          vendedorMovil: v.vendedorMovil || v.vendedor?.telefono || '',
          vendedorCodigoAsesor: v.vendedorCodigoAsesor || v.vendedor?.codigoAsesor || '',
          equipos: equiposList,
          materiales: v.materiales || [],
          cuentasBancarias: v.cuentasBancarias,
          ...meta
        };
      });
    } else if (model === 'cotizaciones') {
      const raw = await prisma.cotizacion.findMany({
        skip, take,
        include: { cliente: true, items: { include: { producto: true } }, vendedor: true },
        orderBy: { id: 'desc' }
      });
      raw.reverse();
      result = raw.map(c => {
        const meta = (c.equipos && typeof c.equipos === 'object' && !Array.isArray(c.equipos) && c.equipos._meta) ? c.equipos._meta : {};
        const equiposList = (c.equipos && typeof c.equipos === 'object' && !Array.isArray(c.equipos) && Array.isArray(c.equipos.items)) ? c.equipos.items : (Array.isArray(c.equipos) ? c.equipos : []);

        return {
          id: c.id,
          fecha: c.fecha,
          fechaIso: c.fecha,
          vendedor: c.vendedor?.user || '',
          vendedorId: c.vendedorId,
          clienteId: c.clienteId,
          docCli: c.cliente?.doc || meta.clienteNit || '',
          cliente: c.cliente?.nom || meta.clienteNombre || '',
          clienteNombre: meta.clienteNombre || c.cliente?.nom || '',
          clienteDireccion: meta.clienteDireccion || c.cliente?.direccion || '',
          clienteCiudadDpto: meta.clienteCiudadDpto || (c.cliente?.ciudad ? (c.cliente.ciudad + (c.cliente.departamento ? ' / ' + c.cliente.departamento : '')) : ''),
          clientePais: meta.clientePais || 'Colombia',
          clienteTelefono: meta.clienteTelefono || c.cliente?.tel || '',
          clienteMovil: meta.clienteMovil || c.cliente?.celularContacto || c.cliente?.tel || '',
          clienteEmail: meta.clienteEmail || c.cliente?.correo || c.cliente?.correoFacturacion || '',
          clienteNit: meta.clienteNit || c.cliente?.doc || '',
          contacto: c.contacto || meta.contacto || c.cliente?.contactoComercial || '',
          items: c.items.map(i => ({
            productoId: i.productoId,
            producto: i.producto?.ref || i.producto?.cod || '',
            cant: i.cant,
            desc: i.desc,
            precioUnitario: i.precioUnitario
          })),
          idProd: c.items[0]?.productoId || null,
          producto: c.items[0]?.producto?.ref || null,
          cant: c.items.reduce((acc, i) => acc + i.cant, 0),
          desc: meta.desc !== undefined ? meta.desc : c.items.reduce((acc, i) => acc + i.desc, 0),
          precioUnitario: c.items[0]?.precioUnitario || null,
          total: c.total,
          observacion: c.observacion || meta.observacion || '',
          estado: c.estadoSeguimiento || 'aprobado',
          lockedBy: c.lockedBy,
          numCotizacion: c.numCotizacion || meta.numCotizacion || '',
          condiciones: c.condiciones || meta.condiciones || '',
          tiempoEntrega: c.tiempoEntrega || meta.tiempoEntrega || '',
          direccionEntrega: c.direccionEntrega || meta.direccionEntrega || '',
          detallePagoMixto: c.detallePagoMixto || meta.detallePagoMixto || '',
          vigencia: c.vigencia,
          garantia: c.garantia || meta.garantia || '',
          ivaTipo: c.ivaTipo || meta.ivaTipo || 'sin_iva',
          priceTier: meta.priceTier || c.tipo_precio || 'precio_publico',
          vendedorNombre: c.vendedorNombre || `${c.vendedor?.nombre || ''} ${c.vendedor?.apellido || ''}`.trim(),
          vendedorCargo: c.vendedorCargo || c.vendedor?.cargo || 'Asesor',
          vendedorEmail: c.vendedorEmail || c.vendedor?.correo || '',
          vendedorMovil: c.vendedorMovil || c.vendedor?.telefono || '',
          vendedorCodigoAsesor: c.vendedorCodigoAsesor || c.vendedor?.codigoAsesor || '',
          equipos: equiposList,
          materiales: c.materiales || [],
          cuentasBancarias: c.cuentas || '[]',
          seguimiento: {
            estado: c.estadoSeguimiento || 'pendiente',
            compraParcialDetalles: c.motivoSeguimiento || '',
            noCompraronMotivo: c.motivoNoCompra || '',
            noCompraronDetalle: '',
            fechaSeguimiento: c.fechaSeguimiento ? new Date(c.fechaSeguimiento).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric' }) : null,
            vendedor: c.vendedor?.user || ''
          },
          ...meta
        };
      });
    } else if (model === 'chat') {
      const chatRows = await prisma.chat.findMany({
        skip,
        take,
        include: { sender: true, receiver: true },
        orderBy: { timestamp: 'desc' }
      });
      result = chatRows.reverse().map(c => ({
        id: c.id,
        timestamp: c.timestamp ? new Date(c.timestamp).getTime() : Date.now(),
        fecha: c.fecha ? c.fecha.toISOString() : new Date().toISOString(),
        senderId: c.senderId,
        user: c.sender?.user || c.senderId,
        nombre: c.nombre || (c.sender ? `${c.sender.nombre} ${c.sender.apellido || ''}`.trim() : 'Usuario'),
        receiverId: c.receiverId,
        to: c.senderTabId ? c.senderTabId : (c.receiver?.user || c.receiverId || 'Todos'),
        text: c.text || '',
        senderTabId: c.senderTabId || null,
        isNudge: !!c.isNudge,
        isSticker: !!c.isSticker,
        stickerId: c.stickerId || null,
        stickerUrl: c.stickerUrl || null,
        isAudio: !!c.isAudio,
        audioUrl: c.audioUrl || null,
        isFile: !!c.isFile,
        fileUrl: c.fileUrl || null,
        fileName: c.fileName || null,
        fileType: c.fileType || null,
        isMeeting: !!c.isMeeting,
        meetingId: c.meetingId || null,
        readAt: c.readAt ? new Date(c.readAt).getTime() : null,
        isDeleted: !!c.isDeleted,
        isEdited: !!c.isEdited,
        reactions: c.reactions || {},
        replyTo: c.replyTo || null,
        replyToObj: c.replyToObj || null,
        hiddenBy: c.hiddenBy || [],
        fileSize: c.fileSize || null
      }));
    } else if (model === 'pqrs') {
      const pqrRows = await prisma.pQR.findMany({
        skip,
        take,
        include: { cliente: true, usuarioAsignado: true },
        orderBy: { id: 'desc' }
      });
      result = pqrRows.reverse().map(p => ({
        id: p.id,
        clienteId: p.clienteId,
        fecha: p.fecha,
        limiteIso: p.limiteIso,
        docCli: p.cliente?.doc || '',
        cliente: p.cliente?.nom || '',
        tipo: p.tipo,
        detalle: p.detalle,
        evidencia: p.evidencia,
        fileUrl: p.fileUrl,
        estado: p.estado,
        satisfecho: p.satisfecho,
        lockedBy: p.lockedBy,
        radicado: p.radicado,
        hechos: p.hechos,
        solicitudes: p.solicitudes,
        evidencias: typeof p.evidencias === 'string' ? p.evidencias : JSON.stringify(p.evidencias || []),
        aplicaGarantia: p.aplicaGarantia,
        tratamientoGarantia: p.tratamientoGarantia,
        terminoLegal: p.terminoLegal,
        fechaCierre: p.fechaCierre,
        inventarioId: p.inventarioId,
        ventaId: p.ventaId,
        cotizacionId: p.cotizacionId,
        trazabilidad: typeof p.trazabilidad === 'string' ? p.trazabilidad : JSON.stringify(p.trazabilidad || []),
        usuarioAsignadoId: p.usuarioAsignadoId || null,
        usuarioAsignado: p.usuarioAsignado?.user || '',
        usuarioAsignadoNombre: p.usuarioAsignado ? `${p.usuarioAsignado.nombre} ${p.usuarioAsignado.apellido || ''}`.trim() : ''
      }));
    } else if (model === 'facturas' || model === 'cuentasCobro') {
      const ccRows = await prisma.cuentasCobro.findMany({ skip, take, orderBy: { fecha: 'desc' } });
      result = ccRows.reverse().map(c => ({
        id: c.id,
        ciudad: c.ciudad || '',
        fecha: c.fecha ? c.fecha.toISOString() : '',
        cuenta: c.cuenta || '',
        num: c.cuenta || '',
        nombre: c.nombre || '',
        comisionista: c.nombre || '',
        cedula: c.cedula || '',
        correo: c.correo || '',
        concepto: c.concepto || '',
        items: typeof c.items === 'string' ? JSON.parse(c.items) : (c.items || []),
        nequi: c.nequi || '',
        titular: c.titular || '',
        estado: c.estado || '',
        total: c.total || 0,
        tecnicos: typeof c.tecnicos === 'string' ? JSON.parse(c.tecnicos) : (c.tecnicos || []),
        fechaRadicacion: c.fechaRadicacion ? c.fechaRadicacion.toISOString() : null,
        fechaAprobacion: c.fechaAprobacion ? c.fechaAprobacion.toISOString() : null,
        fechaPago: c.fechaPago ? c.fechaPago.toISOString() : null,
        aprobadoPor: c.aprobadoPor || '',
        notasSeguimiento: c.notasSeguimiento || ''
      }));
    } else if (model === 'servicios') {
      const servRows = await prisma.servicio.findMany({
        skip, take,
        include: { cliente: true, tecnico: true },
        orderBy: { id: 'desc' }
      });
      result = servRows.reverse().map(s => ({
        id: s.id,
        clienteId: s.clienteId,
        docCli: s.cliente?.doc || '',
        cliente: s.cliente?.nom || '',
        fechaProg: s.fechaProg,
        tipo: s.tipo,
        obs: s.obs,
        estado: s.estado,
        obsAdmin: s.obsAdmin,
        lockedBy: s.lockedBy,
        tecnicoId: s.tecnicoId || null,
        tecnico: s.tecnico?.user || '',
        tecnicoNombre: s.tecnico ? `${s.tecnico.nombre} ${s.tecnico.apellido || ''}`.trim() : '',
        equipoDetalle: s.equipoDetalle || '',
        obsRecepcion: s.obsRecepcion || '',
        obsDiagnostico: s.obsDiagnostico || '',
        obsCotizacion: s.obsCotizacion || '',
        obsEjecucion: s.obsEjecucion || '',
        obsCalidad: s.obsCalidad || '',
        fechaCreacion: s.fechaCreacion || '',
        fechaIso: s.fechaIso || '',
        radicado: s.radicado,
        inventarioId: s.inventarioId,
        ventaId: s.ventaId,
        cotizacionId: s.cotizacionId,
        etapaActual: s.etapaActual,
        evidencias: typeof s.evidencias === 'string' ? s.evidencias : JSON.stringify(s.evidencias || []),
        trazabilidad: typeof s.trazabilidad === 'string' ? s.trazabilidad : JSON.stringify(s.trazabilidad || []),
        aplicaGarantia: s.aplicaGarantia,
        costoServicio: s.costoServicio
      }));
    } else if (model === 'clientes') {
      const cliRows = await prisma.cliente.findMany({ skip, take, orderBy: { id: 'desc' } });
      const usersCache = await prisma.user.findMany();
      result = cliRows.reverse().map(c => {
        let dVal = '', mVal = '', aVal = '';
        if (c.fechaVinculacion) {
          const isoDate = c.fechaVinculacion instanceof Date ? c.fechaVinculacion.toISOString().split('T')[0] : String(c.fechaVinculacion).split('T')[0];
          if (isoDate.includes('-')) {
            const parts = isoDate.split('-');
            aVal = parts[0]; mVal = parts[1]; dVal = parts[2];
          }
        }
        const advisorUser = usersCache.find(u => 
          (c.asesorNombre && `${u.nombre || ''} ${u.apellido || ''}`.trim().toLowerCase() === c.asesorNombre.trim().toLowerCase()) ||
          (c.owner && u.user?.toLowerCase() === c.owner.toLowerCase())
        );
        return {
          ...c,
          dia: dVal,
          mes: mVal,
          anio: aVal,
          fechaVinculacion: dVal && mVal && aVal ? `${dVal}/${mVal}/${aVal}` : (c.fechaVinculacion || ''),
          asesorCedula: c.asesorCedula || advisorUser?.cedula || advisorUser?.id || '',
          asesorCodigo: c.asesorCodigo || advisorUser?.codigoAsesor || '',
          asesorNombre: c.asesorNombre || (advisorUser ? `${advisorUser.nombre || ''} ${advisorUser.apellido || ''}`.trim() : ''),
          asesorCargo: c.asesorCargo || advisorUser?.cargo || advisorUser?.rol || 'Administrador Master',
          asesorEmail: c.asesorEmail || advisorUser?.correo || advisorUser?.email || ''
        };
      });
    } else if (model === 'inventario') {
      const invRows = await prisma.inventario.findMany({ skip, take, orderBy: { id: 'desc' } });
      result = invRows.reverse().map(inv => ({
        ...inv,
        ...(inv.datosExt && typeof inv.datosExt === 'object' ? inv.datosExt : {})
      }));
    } else if (model === 'solicitudes') {
      const solRows = await prisma.solicitud.findMany({
        skip, take,
        include: { asesor: true },
        orderBy: { id: 'desc' }
      });
      result = solRows.reverse().map(s => ({
        id: s.id,
        fecha: s.fecha ? s.fecha.toISOString() : '',
        asesorId: s.asesorId,
        asesor: s.asesor?.user || '',
        nombreAsesor: s.nombreAsesor || (s.asesor ? `${s.asesor.nombre} ${s.asesor.apellido || ''}`.trim() : ''),
        tipo: s.tipo,
        detalle: s.detalle || '',
        evidencia: s.evidencia || null,
        fileUrl: s.fileUrl || null,
        estado: s.estado,
        lockedBy: s.lockedBy || null,
        comentario: s.comentario || '',
        fechaRadicado: s.fechaRadicado ? s.fechaRadicado.toISOString() : '',
        diasIncapacidad: s.diasIncapacidad ?? null
      }));
    } else if (model === 'capacitaciones') {
      const capRows = await prisma.capacitacion.findMany({
        skip, take,
        include: { creador: true },
        orderBy: { fecha: 'desc' }
      });
      result = capRows.reverse().map(c => ({
        id: c.id,
        tipo: c.tipo || 'Capacitación',
        tema: c.tema,
        descripcion: c.descripcion || '',
        fecha: c.fecha ? c.fecha.toISOString() : '',
        hora: c.hora || '08:00 AM',
        obligatoria: c.obligatoria,
        creadorId: c.creadorId,
        creador: c.creador?.user || '',
        creadorNombre: c.creador ? `${c.creador.nombre} ${c.creador.apellido || ''}`.trim() : '',
        videoLink: c.videoLink || '',
        videoFile: c.videoFile || null,
        videoFileName: c.videoFileName || '',
        plataforma: c.plataforma || null,
        enlaceReunion: c.enlaceReunion || null,
        tutorFirma: c.tutorFirma || null,
        tutor: c.tutor || null,
        creadoEn: c.creadoEn ? c.creadoEn.toISOString() : (c.fecha ? c.fecha.toISOString() : ''),
        duracionMinutos: c.duracionMinutos ?? null,
        duracionSegundos: c.duracionSegundos ?? null,
        musicaFondo: c.musicaFondo || null,
        velocidadVoz: c.velocidadVoz ?? 1.0,
        narracionActiva: !!c.narracionActiva,
        tipoVoz: c.tipoVoz || null,
        materiales: c.materiales || [],
        asistentes: c.asistentes || [],
        evaluacion: c.evaluacion || null,
        estado: c.estado || 'Programada',
        lockedBy: c.lockedBy || null
      }));
    } else if (model === 'chatGroups') {
      const groupsRaw = await prisma.chatGroup.findMany({
        skip,
        take,
        include: { createdBy: true },
        orderBy: { fecha: 'desc' }
      });
      result = groupsRaw.reverse().map(g => ({
        id: g.id,
        nombre: g.nombre,
        descripcion: g.descripcion || '',
        createdById: g.createdById,
        createdBy: g.createdBy?.user || g.createdById,
        creadorNombre: g.createdBy ? `${g.createdBy.nombre} ${g.createdBy.apellido || ''}`.trim() : '',
        fecha: g.fecha ? g.fecha.toISOString() : new Date().toISOString(),
        integrantes: typeof g.integrantes === 'string' ? JSON.parse(g.integrantes) : (g.integrantes || [])
      }));
    } else {
      return res.status(400).json({ error: 'Model not supported for pagination' });
    }
    res.json({ [model]: result });
  } catch (err) {
    console.error('Error in /api/paginated:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ==========================================
// 📱 MÓDULO WHATSAPP COMERCIAL & OMNICANAL
// ==========================================

const DEFAULT_WHATSAPP_TEMPLATES = [
  {
    id: 'tpl-saludo',
    titulo: 'Saludo Inicial & Prospección',
    categoria: 'Comercial',
    badge: 'Ventas',
    icon: 'fa-hand',
    texto: 'Hola {{cliente}}, un gusto saludarte. Nos comunicamos de parte de nuestro equipo comercial para dar seguimiento a tu solicitud y brindarte la mejor asesoría técnica. ¿Tienes un momento para conversar?'
  },
  {
    id: 'tpl-cotizacion',
    titulo: 'Envío de Propuesta Comercial',
    categoria: 'Ventas',
    badge: 'Cotización',
    icon: 'fa-file-invoice-dollar',
    texto: 'Estimado(a) {{cliente}}, adjuntamos la propuesta comercial formal con las mejores condiciones y disponibilidad inmediata. Quedamos muy atentos a tus comentarios para proceder con la reserva.'
  },
  {
    id: 'tpl-garantia',
    titulo: 'Soporte Postventa & Garantía',
    categoria: 'Soporte',
    badge: 'Garantía',
    icon: 'fa-shield-halved',
    texto: 'Hola {{cliente}}, te informamos que tu solicitud de garantía y revisión técnica ha sido procesada exitosamente por nuestro departamento de calidad. Estamos atentos a tus indicaciones.'
  },
  {
    id: 'tpl-cobro',
    titulo: 'Recordatorio Amable de Cartera',
    categoria: 'Cartera',
    badge: 'Cobro',
    icon: 'fa-receipt',
    texto: 'Estimado(a) {{cliente}}, le recordamos cordialmente que su estado de cuenta presenta un saldo pendiente para conciliar. Agradecemos su confirmación de pago o soporte para actualizar su ficha en el sistema.'
  },
  {
    id: 'tpl-despacho',
    titulo: 'Confirmación de Despacho Logístico',
    categoria: 'Logística',
    badge: 'Entrega',
    icon: 'fa-truck-fast',
    texto: '¡Buenas noticias {{cliente}}! Tu pedido se encuentra programado para despacho. Si necesitas instrucciones especiales para la entrega, por favor respóndenos por este medio.'
  }
];

// GET /api/whatsapp/templates - Obtener plantillas
app.get('/api/whatsapp/templates', authenticateToken, async (req, res) => {
  try {
    const config = await prisma.whatsappConfig.findFirst();
    let templates = DEFAULT_WHATSAPP_TEMPLATES;
    if (config && config.templates) {
      try {
        const parsed = typeof config.templates === 'string' ? JSON.parse(config.templates) : config.templates;
        if (Array.isArray(parsed) && parsed.length > 0) {
          templates = parsed;
        }
      } catch (e) {}
    }
    res.json({ success: true, templates });
  } catch (err) {
    console.error('Error fetching WhatsApp templates:', err);
    res.status(500).json({ error: 'Error al consultar plantillas' });
  }
});

// POST /api/whatsapp/templates - Crear o actualizar plantilla
app.post('/api/whatsapp/templates', authenticateToken, async (req, res) => {
  try {
    const { template } = req.body;
    if (!template || !template.titulo || !template.texto) {
      return res.status(400).json({ error: 'Título y texto son obligatorios' });
    }

    const config = await prisma.whatsappConfig.findFirst();
    let currentTemplates = [...DEFAULT_WHATSAPP_TEMPLATES];
    if (config && config.templates) {
      try {
        const parsed = typeof config.templates === 'string' ? JSON.parse(config.templates) : config.templates;
        if (Array.isArray(parsed)) currentTemplates = parsed;
      } catch (e) {}
    }

    const tplId = template.id || `tpl-${Date.now()}`;
    const newTpl = {
      id: tplId,
      titulo: String(template.titulo).trim(),
      categoria: String(template.categoria || 'General').trim(),
      badge: String(template.badge || template.categoria || 'Plantilla').trim(),
      icon: String(template.icon || 'fa-message').trim(),
      texto: String(template.texto).trim(),
      creadoPor: req.user?.user || 'Sistema',
      actualizadoEn: new Date().toISOString()
    };

    const existingIdx = currentTemplates.findIndex(t => t.id === tplId);
    if (existingIdx >= 0) {
      currentTemplates[existingIdx] = newTpl;
    } else {
      currentTemplates.push(newTpl);
    }

    await prisma.whatsappConfig.upsert({
      where: { id: 1 },
      update: { templates: JSON.stringify(currentTemplates) },
      create: { id: 1, phone: '573000000000', status: 'Activo', templates: JSON.stringify(currentTemplates) }
    });

    res.json({ success: true, template: newTpl, templates: currentTemplates });
  } catch (err) {
    console.error('Error saving WhatsApp template:', err);
    res.status(500).json({ error: 'Error al guardar plantilla' });
  }
});

// DELETE /api/whatsapp/templates/:id - Eliminar plantilla
app.delete('/api/whatsapp/templates/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const config = await prisma.whatsappConfig.findFirst();
    let currentTemplates = [...DEFAULT_WHATSAPP_TEMPLATES];
    if (config && config.templates) {
      try {
        const parsed = typeof config.templates === 'string' ? JSON.parse(config.templates) : config.templates;
        if (Array.isArray(parsed)) currentTemplates = parsed;
      } catch (e) {}
    }

    currentTemplates = currentTemplates.filter(t => t.id !== id);

    await prisma.whatsappConfig.upsert({
      where: { id: 1 },
      update: { templates: JSON.stringify(currentTemplates) },
      create: { id: 1, phone: '573000000000', status: 'Activo', templates: JSON.stringify(currentTemplates) }
    });

    res.json({ success: true, templates: currentTemplates });
  } catch (err) {
    console.error('Error deleting WhatsApp template:', err);
    res.status(500).json({ error: 'Error al eliminar plantilla' });
  }
});

// POST /api/whatsapp/log - Registrar despacho de mensaje en bitácora
app.post('/api/whatsapp/log', authenticateToken, async (req, res) => {
  try {
    const { telefono, contactoNombre, tipoContacto, mensaje, plantillaUsada } = req.body;
    if (!telefono) {
      return res.status(400).json({ error: 'El teléfono es requerido' });
    }

    let validUserId = req.user?.id;
    if (!validUserId) {
      const firstUser = await prisma.user.findFirst({ select: { id: true } });
      validUserId = firstUser?.id;
    }

    const logEntry = {
      id: `aud_wp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      userId: validUserId,
      fecha: new Date(),
      action: 'WHATSAPP_ENVIADO',
      modulo: 'whatsapp_comercial',
      recordDetails: JSON.stringify({
        telefono: String(telefono).trim(),
        destinatario: contactoNombre || 'Contacto directo',
        tipoContacto: tipoContacto || 'Cliente',
        plantilla: plantillaUsada || 'Manual',
        mensaje: String(mensaje || '').trim(),
        estado: 'Despachado a WhatsApp Web'
      }),
      shadowingData: {
        telefono: String(telefono).trim(),
        destinatario: contactoNombre || 'Contacto directo',
        asesor: req.user?.user || 'Comercial',
        fechaEnvio: new Date().toISOString()
      },
      hash: Buffer.from(`${Date.now()}_WHATSAPP_${telefono}`).toString('base64')
    };

    const createdAudit = await prisma.auditoria.create({
      data: logEntry
    });

    res.json({ success: true, log: createdAudit });
  } catch (err) {
    console.error('Error logging WhatsApp message:', err);
    res.status(500).json({ error: 'Error al registrar bitácora de WhatsApp' });
  }
});

// GET /api/whatsapp/logs - Consultar historial de mensajes
app.get('/api/whatsapp/logs', authenticateToken, async (req, res) => {
  try {
    const logs = await prisma.auditoria.findMany({
      where: { modulo: 'whatsapp_comercial' },
      orderBy: { fecha: 'desc' },
      take: 50,
      include: { user: { select: { id: true, user: true, nombre: true, apellido: true } } }
    });
    res.json({ success: true, logs });
  } catch (err) {
    console.error('Error fetching WhatsApp logs:', err);
    res.status(500).json({ error: 'Error al consultar bitácora de WhatsApp' });
  }
});

// POST /api/db/sync: Procesa el diff incremental del cliente
app.post('/api/db/sync', authenticateToken, async (req, res) => {
  const { diff, user } = req.body;
  if (!diff) {
    return res.status(400).json({ error: 'No diff payload provided' });
  }

  try {
    // 🛡️ Zod Global: Validación Estricta
    validateSyncPayload(diff);
  } catch (validationError) {
    console.error('Zod Validation Blocked Request:', validationError.message);
    return res.status(400).json({ error: validationError.message });
  }

  // 🛡️ RBAC: Verificación estricta de privilegios para mutaciones críticas
  // Fase 0: el rol se valida en servidor con la misma regla del front (rol 1 o módulo 'admin').
  let accessCtx = null;
  let isMasterOrAdmin = false;
  try {
    accessCtx = await getAccessContext(req.user);
    isMasterOrAdmin = Boolean(accessCtx?.isAdmin);
  } catch (e) {
    isMasterOrAdmin = false;
  }

  // Fase 0: los tokens de restablecimiento jamás se aceptan desde el cliente
  if (diff.pendingResets) delete diff.pendingResets;

  if (!isMasterOrAdmin) {
    if (diff.roles && ((diff.roles.upserted && diff.roles.upserted.length > 0) || (diff.roles.deleted && diff.roles.deleted.length > 0))) {
      return res.status(403).json({ error: 'Acceso denegado: Se requieren permisos de Administrador para modificar roles del sistema.' });
    }
    if (diff.users && diff.users.deleted && diff.users.deleted.length > 0) {
      return res.status(403).json({ error: 'Acceso denegado: Se requieren permisos de Administrador para eliminar usuarios.' });
    }
    for (const [colKey, colPayload] of Object.entries(diff)) {
      if (!colPayload || colKey === 'users' || colKey === 'roles' || colKey === 'pendingResets') continue;
      if (colKey === 'config') {
        const cfgInner = colPayload.value || colPayload;
        if (cfgInner?.whatsapp) {
          const wpCheck = canWriteCollection(accessCtx, 'whatsappConfig', 'upsert');
          if (!wpCheck.allowed) {
            return res.status(403).json({ error: `Acceso denegado para modificar 'whatsappConfig': ${wpCheck.reason || 'sin permisos'}.` });
          }
        }
        if (cfgInner?.informes) {
          const infCheck = canWriteCollection(accessCtx, 'informesConfig', 'upsert');
          if (!infCheck.allowed) {
            return res.status(403).json({ error: `Acceso denegado para modificar 'informesConfig': ${infCheck.reason || 'sin permisos'}.` });
          }
        }
        continue;
      }

      const hasUpserts = Array.isArray(colPayload.upserted)
        ? colPayload.upserted.length > 0
        : (typeof colPayload === 'object' && Object.keys(colPayload).some(k => k !== 'upserted' && k !== 'deleted'));
      const hasDeletes = Array.isArray(colPayload.deleted) && colPayload.deleted.length > 0;

      if (hasUpserts) {
        const checkUpsert = canWriteCollection(accessCtx, colKey, 'upsert');
        if (!checkUpsert.allowed) {
          return res.status(403).json({ error: `Acceso denegado para modificar '${colKey}': ${checkUpsert.reason || 'sin permisos'}.` });
        }
      }
      if (hasDeletes) {
        const checkDelete = canWriteCollection(accessCtx, colKey, 'delete');
        if (!checkDelete.allowed) {
          return res.status(403).json({ error: `Acceso denegado para eliminar en '${colKey}': ${checkDelete.reason || 'sin permisos'}.` });
        }
      }
    }
    // Un usuario no administrador NO puede crear usuarios, cambiar roles, bloqueos, username,
    // banderas operativas ni la contraseña de otra persona (antes: escalada total de privilegios).
    if (diff.users && Array.isArray(diff.users.upserted) && diff.users.upserted.length > 0) {
      const PROTECTED_FIELDS = ['roleId', 'isLocked', 'failedLoginAttempts', 'user', 'esComercialCampo', 'esDelegadoGerencia'];
      const ids = diff.users.upserted.map(u => (u && u.id ? String(u.id) : null)).filter(Boolean);
      const existingUsers = ids.length > 0 ? await prisma.user.findMany({ where: { id: { in: ids } } }) : [];
      const byId = new Map(existingUsers.map(u => [String(u.id), u]));
      const safeUsers = [];
      for (const u of diff.users.upserted) {
        if (!u) continue;
        const current = byId.get(String(u.id));
        if (!current) {
          return res.status(403).json({ error: 'Acceso denegado: solo un Administrador puede crear usuarios.' });
        }
        const isSelf = String(current.id) === String(req.user?.id);
        const safe = { ...u };
        for (const f of PROTECTED_FIELDS) safe[f] = current[f];
        delete safe.refreshToken;
        if (!isSelf) delete safe.pass;
        safeUsers.push(safe);
      }
      diff.users.upserted = safeUsers;
    }
  }

  try {
    await prisma.$transaction(async (tx) => {
      // Caché local a la transacción para resolver usuarios y clientes sin peticiones duplicadas
      let cachedUsers = null;
      let cachedUsersById = null;
      const getUsersCache = async () => {
        if (!cachedUsers) {
          cachedUsers = await tx.user.findMany({ select: { id: true, user: true, nombre: true, apellido: true } });
          cachedUsersById = new Map(cachedUsers.map(u => [String(u.id), u]));
        }
        return cachedUsers;
      };
      const findUserByIdCached = async (id) => {
        if (!id) return null;
        await getUsersCache();
        return cachedUsersById.get(String(id)) || null;
      };

      // Resuelve un ID de usuario a partir de ID, username o nombre, con fallback seguro
      const resolveUser = async (userRef, allowFallback = true) => {
        const all = await getUsersCache();
        if (!userRef) {
          return allowFallback ? (req.user?.id || all[0]?.id || '1') : null;
        }
        const str = String(userRef).trim();
        // 1. Coincidencia directa por id
        const byId = all.find(u => String(u.id) === str);
        if (byId) return byId.id;
        // 2. Coincidencia por username (case-insensitive)
        const byUser = all.find(u => u.user && u.user.toLowerCase() === str.toLowerCase());
        if (byUser) return byUser.id;
        // 3. Coincidencia por nombre completo
        const byNom = all.find(u => (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === str.toLowerCase());
        if (byNom) return byNom.id;
        // 4. Fallback al usuario de sesión o primer usuario (solo si allowFallback es true)
        return allowFallback ? (req.user?.id || all[0]?.id || '1') : null;
      };

      // Resuelve un ID de cliente a partir de id, doc o nombre, sin generar registros basura
      const resolveClient = async (docCli, clienteId, fallbackName = 'Cliente') => {
        if (clienteId) {
          const byId = await tx.cliente.findUnique({ where: { id: String(clienteId) } });
          if (byId) return byId;
        }
        if (docCli && String(docCli).trim() && !String(docCli).startsWith('DOC-')) {
          const cleanDoc = String(docCli).trim();
          const byDoc = await tx.cliente.findUnique({ where: { doc: cleanDoc } });
          if (byDoc) return byDoc;
        }
        if (fallbackName && typeof fallbackName === 'string' && fallbackName.trim() && !fallbackName.startsWith('Cliente DOC-')) {
          const cleanName = fallbackName.trim();
          const byNom = await tx.cliente.findFirst({
            where: { nom: { equals: cleanName, mode: 'insensitive' } }
          });
          if (byNom) return byNom;
        }

        // Si se proporcionó un documento real válido y no existe, crearlo
        if (docCli && String(docCli).trim() && !String(docCli).startsWith('DOC-')) {
          const newDoc = String(docCli).trim();
          const newId = clienteId || (Date.now().toString() + '_' + Math.random().toString(36).substr(2, 6));
          try {
            const created = await tx.cliente.create({
              data: {
                id: newId,
                doc: newDoc,
                nom: fallbackName || `Cliente ${newDoc}`,
                doc_tipo: 'CC',
                tipo_cliente: 'DOM',
                tel: 'N/A',
                correo: 'sin-correo@ibrosas.com'
              }
            });
            return created;
          } catch (e) {
            const existing = await tx.cliente.findFirst({ where: { OR: [{ id: newId }, { doc: newDoc }] } });
            if (existing) return existing;
          }
        }

        // Fallback seguro: reutilizar cliente real existente para no romper FK ni generar basura
        const anyLegitClient = await tx.cliente.findFirst({
          where: { NOT: { doc: { startsWith: 'DOC-' } } },
          orderBy: { id: 'asc' }
        });
        if (anyLegitClient) return anyLegitClient;

        const anyClient = await tx.cliente.findFirst({ orderBy: { id: 'asc' } });
        return anyClient;
      };

      // Helper para buscar o crear un cliente externo para cotizaciones y pedidos de campo
      const findOrCreateClienteExterno = async (item, comercialId) => {
        let client = null;
        if (item.clienteExternoId) {
          client = await tx.clienteExternoCampo.findUnique({ where: { id: String(item.clienteExternoId) } });
        }
        if (!client && item.clienteId) {
          client = await tx.clienteExternoCampo.findUnique({ where: { id: String(item.clienteId) } });
        }
        if (!client && (item.docCli || item.clienteNit)) {
          const doc = String(item.docCli || item.clienteNit).trim();
          client = await tx.clienteExternoCampo.findFirst({ where: { nitDoc: doc } });
        }
        if (!client && (item.clienteNombre || item.cliente)) {
          const nom = String(item.clienteNombre || item.cliente).trim();
          client = await tx.clienteExternoCampo.findFirst({
            where: { nombre: { equals: nom, mode: 'insensitive' } }
          });
        }
        if (!client) {
          const codigo = await nextClienteExternoCodigo(tx);
          client = await tx.clienteExternoCampo.create({
            data: {
              codigo,
              nombre: item.clienteNombre || item.cliente || 'Cliente Externo Nuevo',
              nitDoc: item.docCli || item.clienteNit || null,
              contacto: item.contacto || null,
              telefono: item.clienteTelefono || item.clienteMovil || item.tel || '0',
              correo: item.clienteEmail || item.correo || null,
              direccion: item.clienteDireccion || item.direccion || null,
              ciudad: item.clienteCiudadDpto ? item.clienteCiudadDpto.split('/')[0].trim() : 'Barranquilla',
              comercialId: comercialId || req.user?.id || '1',
              etapaEmbudo: 'Cotizacion',
              tipoRegistro: 'Cliente Potencial'
            }
          });
        }
        return client;
      };

      // Resuelve un producto de inventario a partir de id, ref, cod o nombre
      const resolveProduct = async (idProd, refProd) => {
        if (idProd) {
          const byId = await tx.inventario.findUnique({ where: { id: String(idProd) } });
          if (byId) return byId;
        }
        if (refProd && String(refProd).trim()) {
          const searchStr = String(refProd).trim();
          const byRef = await tx.inventario.findFirst({
            where: {
              OR: [
                { ref: { equals: searchStr, mode: 'insensitive' } },
                { cod: { equals: searchStr, mode: 'insensitive' } },
                { nom: { equals: searchStr, mode: 'insensitive' } }
              ]
            }
          });
          if (byRef) return byRef;
        }
        const anyProd = await tx.inventario.findFirst({ orderBy: { id: 'asc' } });
        return anyProd;
      };

      // Helper para upserts en tablas directas aplicando sanitización estricta para Prisma
      const flatUpsert = async (table, items) => {
        for (const rawItem of items) {
          const cleaned = sanitizeBackendForPrisma(table, rawItem);
          if (!cleaned.id) {
            cleaned.id = Date.now().toString() + '_' + Math.random().toString(36).substr(2, 7);
          }

          // Optimistic Concurrency Control (OCC)
          if (cleaned.lockedBy && cleaned.lockedBy !== user) {
            try {
              const existingRecord = await tx[table].findUnique({ where: { id: cleaned.id } });
              if (existingRecord && existingRecord.lockedBy && existingRecord.lockedBy !== user) {
                console.warn(`[OCC BLOCK] Usuario '${user}' no pudo sobrescribir '${table}' ID '${cleaned.id}' bloqueado por '${existingRecord.lockedBy}'.`);
                continue;
              }
            } catch (e) {}
          }

          const { id: idToUpsert, ...updateData } = cleaned;
          await tx[table].upsert({
            where: { id: cleaned.id },
            update: updateData,
            create: { id: idToUpsert || cleaned.id, ...updateData },
          });
        }
      };

      // Helper para eliminaciones
      const flatDelete = async (table, ids) => {
        if (ids && ids.length > 0) {
          await tx[table].deleteMany({
            where: { id: { in: ids.map(id => id.toString()) } },
          });
        }
      };

      // --- FASE 1: Tablas Independientes ---

      // 1. Roles
      if (diff.roles) {
        await flatUpsert('role', diff.roles.upserted || []);
        await flatDelete('role', diff.roles.deleted || []);
      }

      // 2. Clientes
      if (diff.clientes) {
        if (diff.clientes.deleted && diff.clientes.deleted.length > 0) {
          const delIds = diff.clientes.deleted.map(id => id.toString());
          await tx.visitaCampo.updateMany({
            where: { clienteId: { in: delIds } },
            data: { clienteId: null }
          });
          await tx.seguimientoCampo.updateMany({
            where: { clienteId: { in: delIds } },
            data: { clienteId: null }
          });
        }
        await flatDelete('cliente', diff.clientes.deleted || []);
        for (const rawItem of diff.clientes.upserted || []) {
          const cleaned = sanitizeBackendForPrisma('cliente', rawItem);
          if (!cleaned.id) cleaned.id = Date.now().toString() + '_' + Math.random().toString(36).substr(2, 7);

          if (cleaned.doc) {
            const existing = await tx.cliente.findUnique({ where: { doc: cleaned.doc } });
            if (existing && existing.id !== cleaned.id) {
              const { id: _ignoredId, ...updateData } = cleaned;
              await tx.cliente.update({
                where: { id: existing.id },
                data: updateData
              });
              continue;
            }
          }

          const { id: idToUpsert, ...dataToUpsert } = cleaned;
          await tx.cliente.upsert({
            where: { id: idToUpsert },
            update: dataToUpsert,
            create: cleaned,
          });
        }
      }

      // 3. Inventario (Productos)
      if (diff.inventario) {
        if (diff.inventario.deleted && diff.inventario.deleted.length > 0) {
          const invIds = diff.inventario.deleted.map(id => id.toString());
          await tx.servicio.updateMany({
            where: { inventarioId: { in: invIds } },
            data: { inventarioId: null }
          });
          await tx.pQR.updateMany({
            where: { inventarioId: { in: invIds } },
            data: { inventarioId: null }
          });
          await flatDelete('inventario', invIds);
        }
        for (const rawItem of diff.inventario.upserted || []) {
          const cleaned = sanitizeBackendForPrisma('inventario', rawItem);
          if (!cleaned.id) cleaned.id = Date.now().toString() + '_' + Math.random().toString(36).substr(2, 7);

          if (cleaned.cod) {
            const existing = await tx.inventario.findUnique({ where: { cod: cleaned.cod } });
            if (existing && existing.id !== cleaned.id) {
              const { id: _ignoredId, ...updateData } = cleaned;
              await tx.inventario.update({
                where: { id: existing.id },
                data: updateData
              });
              continue;
            }
          }

          const { id: idToUpsert, ...dataToUpsert } = cleaned;
          await tx.inventario.upsert({
            where: { id: idToUpsert },
            update: dataToUpsert,
            create: cleaned,
          });
        }
      }

      // 4. Usuarios
      if (diff.users) {
        await flatDelete('user', diff.users.deleted || []);
        const isBcryptHash = (str) => /^\$2[ayb]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(str);
        
        for (const rawItem of diff.users.upserted || []) {
          const cleaned = sanitizeBackendForPrisma('user', rawItem);
          if (!cleaned.id) cleaned.id = Date.now().toString() + '_' + Math.random().toString(36).substr(2, 7);

          const hasPlainNewPass = Boolean(cleaned.pass && !isBcryptHash(cleaned.pass));
          if (hasPlainNewPass) {
            cleaned.pass = bcrypt.hashSync(cleaned.pass, 10);
          }

          const updateData = { ...cleaned };
          delete updateData.id;
          if (!updateData.pass) {
            delete updateData.pass;
          } else if (hasPlainNewPass) {
            updateData.isLocked = false;
            updateData.failedLoginAttempts = 0;
          }
          if (!updateData.firma) {
            delete updateData.firma;
          }

          if (cleaned.user) {
            const existing = await tx.user.findUnique({ where: { user: cleaned.user } });
            if (existing && existing.id !== cleaned.id) {
              await tx.user.update({
                where: { id: existing.id },
                data: updateData
              });
              continue;
            }
          }

          if (!cleaned.roleId) {
            const alreadyExists = await tx.user.findUnique({ where: { id: cleaned.id }, select: { id: true } });
            if (!alreadyExists) {
              throw new Error(`El usuario '${cleaned.user}' no tiene rol asignado (roleId es obligatorio).`);
            }
          }
          // Seguridad: sin contraseña por defecto conocida. Si el admin no define una, se usa
          // DEFAULT_USER_PASSWORD (si existe) o una aleatoria; el usuario usará "recuperar contraseña".
          const initialPass = process.env.DEFAULT_USER_PASSWORD || crypto.randomBytes(24).toString('base64url');
          const createData = cleaned.pass ? cleaned : { ...cleaned, pass: bcrypt.hashSync(initialPass, 10) };

          await tx.user.upsert({
            where: { id: cleaned.id },
            update: updateData,
            create: createData,
          });
          cachedUsers = null;
          cachedUsersById = null;
        }
      }

      // --- FASE 2: Tablas Relacionales (Ventas, Cotizaciones, PQRS, Servicios) ---

      // 5. Ventas / Facturación
      if (diff.ventas) {
        if (diff.ventas.deleted && diff.ventas.deleted.length > 0) {
          const ventaIds = diff.ventas.deleted.map(id => id.toString());
          await tx.pQR.updateMany({
            where: { ventaId: { in: ventaIds } },
            data: { ventaId: null }
          });
          await tx.servicio.updateMany({
            where: { ventaId: { in: ventaIds } },
            data: { ventaId: null }
          });
          await flatDelete('venta', ventaIds);
        }

        for (const item of diff.ventas.upserted || []) {
          const client = await resolveClient(item.docCli, item.clienteId, item.cliente || item.clienteNombre);
          const sellerId = await resolveUser(item.vendedorId || item.vendedor);

          const metaFields = {
            numPedido: item.numPedido,
            clienteNombre: item.clienteNombre || item.cliente || (client ? client.nom : undefined),
            clienteDireccion: item.clienteDireccion || (client ? client.direccion : undefined),
            clienteCiudadDpto: item.clienteCiudadDpto || (client ? client.ciudad : undefined),
            clientePais: item.clientePais,
            clienteTelefono: item.clienteTelefono || (client ? client.tel : undefined),
            clienteMovil: item.clienteMovil,
            clienteEmail: item.clienteEmail || (client ? client.correo : undefined),
            clienteNit: item.clienteNit || item.docCli || (client ? client.doc : undefined),
            contacto: item.contacto,
            condiciones: item.condiciones || item.metodoPago,
            metodoPago: item.metodoPago || item.condiciones,
            detallePagoMixto: item.detallePagoMixto,
            tiempoEntrega: item.tiempoEntrega,
            direccionEntrega: item.direccionEntrega,
            fechaEntrega: item.fechaEntrega,
            horaEntrega: item.horaEntrega,
            vigencia: item.vigencia,
            garantia: item.garantia,
            tipoGarantia: item.tipoGarantia,
            tiempoGarantia: item.tiempoGarantia,
            tiempoGarantiaDefecto: item.tiempoGarantiaDefecto,
            observacion: item.observacion,
            ivaTipo: item.ivaTipo,
            priceTier: item.priceTier,
            estadoAprobacion: item.estadoAprobacion,
            cuentasBancarias: item.cuentasBancarias
          };
          Object.keys(metaFields).forEach(k => metaFields[k] === undefined && delete metaFields[k]);
          
          let rawEquipos = [];
          if (Array.isArray(item.equipos)) {
            rawEquipos = item.equipos;
          } else if (item.equipos && typeof item.equipos === 'object' && Array.isArray(item.equipos.items)) {
            rawEquipos = item.equipos.items;
          }
          const finalEquipos = { items: rawEquipos, _meta: metaFields };

          const vData = sanitizeBackendForPrisma('venta', {
            ...item,
            numPedido: item.numPedido || (item.id && String(item.id).startsWith('PED-') ? item.id : undefined),
            clienteNombre: item.clienteNombre || item.cliente || (client ? client.nom : undefined),
            clienteDireccion: item.clienteDireccion || (client ? client.direccion : undefined),
            clienteCiudadDpto: item.clienteCiudadDpto || (client ? client.ciudad : undefined),
            clientePais: item.clientePais || 'Colombia',
            clienteTelefono: item.clienteTelefono || (client ? client.tel : undefined),
            clienteMovil: item.clienteMovil || (client ? client.celularContacto || client.tel : undefined),
            clienteEmail: item.clienteEmail || (client ? client.correo : undefined),
            clienteNit: item.clienteNit || item.docCli || (client ? client.doc : undefined),
            metodoPago: item.metodoPago || item.condiciones || 'Contado',
            condiciones: item.condiciones || item.metodoPago || 'Contado',
            clienteId: client.id,
            vendedorId: sellerId,
            equipos: finalEquipos
          });

          const { id: _ignoredId, ...updateData } = vData;

          await tx.venta.upsert({
            where: { id: item.id },
            update: updateData,
            create: { id: item.id, ...updateData },
          });

          // Sincronizar Items de Venta
          await tx.ventaItem.deleteMany({ where: { ventaId: item.id } });
          let itemsRaw = (item.items && item.items.length > 0) ? item.items : null;
          if (!itemsRaw && rawEquipos.length > 0) {
            itemsRaw = rawEquipos.map(eq => ({
              productoId: eq.idProd || eq.productoId,
              producto: eq.codigo || eq.producto || eq.ref || eq.nom,
              cant: parseInt(eq.cantidad || eq.cant) || 1,
              precioUnitario: parseFloat(eq.valorUnitario || eq.precioUnitario) || 0,
              desc: parseFloat(eq.descuento || eq.desc) || 0,
              serialEquipo: eq.serialEquipo || null
            }));
          }
          if (!itemsRaw || itemsRaw.length === 0) {
            itemsRaw = [{
              productoId: item.productoId || item.idProd,
              producto: item.producto,
              cant: parseInt(item.cant) || 1,
              precioUnitario: parseFloat(item.precioUnitario) || parseFloat(item.total) || 0,
              desc: parseFloat(item.desc) || 0,
              serialEquipo: item.serialEquipo || null
            }];
          }

          for (const i of itemsRaw) {
            const prod = await resolveProduct(i.productoId || i.idProd, i.producto);
            if (prod) {
              await tx.ventaItem.create({
                data: {
                  ventaId: item.id,
                  productoId: prod.id,
                  cant: parseInt(i.cant) || 1,
                  precioUnitario: parseFloat(i.precioUnitario) || 0,
                  desc: parseFloat(i.desc) || 0,
                  serialEquipo: i.serialEquipo || null
                }
              });
            }
          }
        }
      }

      // 6. Cotizaciones
      if (diff.cotizaciones) {
        if (diff.cotizaciones.deleted && diff.cotizaciones.deleted.length > 0) {
          const cotIds = diff.cotizaciones.deleted.map(id => id.toString());
          await tx.pQR.updateMany({
            where: { cotizacionId: { in: cotIds } },
            data: { cotizacionId: null }
          });
          await tx.servicio.updateMany({
            where: { cotizacionId: { in: cotIds } },
            data: { cotizacionId: null }
          });
          await flatDelete('cotizacion', cotIds);
        }

        for (const item of diff.cotizaciones.upserted || []) {
          const isUnregisteredClient = Boolean(item.clienteSinRegistro);
          const client = isUnregisteredClient
            ? await resolveClient(null, null, null)
            : await resolveClient(item.docCli, item.clienteId, item.cliente || item.clienteNombre);
          const sellerId = await resolveUser(item.vendedorId || item.vendedor);

          const metaFields = {
            numCotizacion: item.numCotizacion,
            clienteSinRegistro: isUnregisteredClient,
            clienteNombre: item.clienteNombre || item.cliente || (!isUnregisteredClient && client ? client.nom : undefined),
            clienteDireccion: item.clienteDireccion !== undefined ? item.clienteDireccion : (!isUnregisteredClient && client ? client.direccion : undefined),
            clienteCiudadDpto: item.clienteCiudadDpto !== undefined ? item.clienteCiudadDpto : (!isUnregisteredClient && client ? client.ciudad : undefined),
            clientePais: item.clientePais,
            clienteTelefono: item.clienteTelefono !== undefined ? item.clienteTelefono : (!isUnregisteredClient && client ? client.tel : undefined),
            clienteMovil: item.clienteMovil,
            clienteEmail: item.clienteEmail !== undefined ? item.clienteEmail : (!isUnregisteredClient && client ? client.correo : undefined),
            clienteNit: item.clienteNit !== undefined ? item.clienteNit : (item.docCli || (!isUnregisteredClient && client ? client.doc : undefined)),
            contacto: item.contacto,
            condiciones: item.condiciones,
            detallePagoMixto: item.detallePagoMixto,
            tiempoEntrega: item.tiempoEntrega,
            direccionEntrega: item.direccionEntrega,
            fechaEntrega: item.fechaEntrega,
            horaEntrega: item.horaEntrega,
            vigencia: item.vigencia,
            garantia: item.garantia,
            tipoGarantia: item.tipoGarantia,
            tiempoGarantia: item.tiempoGarantia,
            tiempoGarantiaDefecto: item.tiempoGarantiaDefecto,
            observacion: item.observacion,
            ivaTipo: item.ivaTipo,
            priceTier: item.priceTier,
            estadoAprobacion: item.estadoAprobacion,
            cuentasBancarias: item.cuentasBancarias,
            desc: item.desc !== undefined ? item.desc : undefined
          };
          Object.keys(metaFields).forEach(k => metaFields[k] === undefined && delete metaFields[k]);

          let rawEquipos = [];
          if (Array.isArray(item.equipos)) {
            rawEquipos = item.equipos;
          } else if (item.equipos && typeof item.equipos === 'object' && Array.isArray(item.equipos.items)) {
            rawEquipos = item.equipos.items;
          }
          const finalEquipos = { items: rawEquipos, _meta: metaFields };

          const cData = sanitizeBackendForPrisma('cotizacion', {
            ...item,
            clienteId: client.id,
            vendedorId: sellerId,
            clienteNombre: item.clienteNombre || item.cliente || (!isUnregisteredClient && client ? client.nom : undefined),
            clienteDireccion: item.clienteDireccion !== undefined ? item.clienteDireccion : (!isUnregisteredClient && client ? client.direccion : undefined),
            clienteCiudadDpto: item.clienteCiudadDpto !== undefined ? item.clienteCiudadDpto : (!isUnregisteredClient && client ? client.ciudad : undefined),
            clientePais: item.clientePais || 'Colombia',
            clienteTelefono: item.clienteTelefono !== undefined ? item.clienteTelefono : (!isUnregisteredClient && client ? client.tel : undefined),
            clienteMovil: item.clienteMovil !== undefined ? item.clienteMovil : (!isUnregisteredClient && client ? client.celularContacto || client.tel : undefined),
            clienteEmail: item.clienteEmail !== undefined ? item.clienteEmail : (!isUnregisteredClient && client ? client.correo : undefined),
            clienteNit: item.clienteNit !== undefined ? item.clienteNit : (item.docCli || (!isUnregisteredClient && client ? client.doc : undefined)),
            equipos: finalEquipos,
            cuentas: typeof item.cuentasBancarias === 'string' ? item.cuentasBancarias : (item.cuentasBancarias ? JSON.stringify(item.cuentasBancarias) : item.cuentas),
            estadoSeguimiento: item.seguimiento?.estado || item.estadoSeguimiento,
            motivoSeguimiento: item.seguimiento?.compraParcialDetalles || item.motivoSeguimiento,
            motivoNoCompra: item.seguimiento?.noCompraronMotivo ? (item.seguimiento.noCompraronMotivo + (item.seguimiento.noCompraronDetalle ? ': ' + item.seguimiento.noCompraronDetalle : '')) : item.motivoNoCompra,
            noCompraronDetalle: item.seguimiento?.noCompraronDetalle || item.noCompraronDetalle || null,
            fechaSeguimiento: item.seguimiento?.fechaSeguimiento ? safeDate(item.seguimiento.fechaSeguimiento) : (item.fechaSeguimiento ? safeDate(item.fechaSeguimiento) : null)
          });

          const { id: _ignoredId, ...updateData } = cData;
          await tx.cotizacion.upsert({
            where: { id: item.id },
            update: updateData,
            create: { id: item.id, ...updateData },
          });

          // Sincronizar Items de Cotización
          await tx.cotizacionItem.deleteMany({ where: { cotizacionId: item.id } });
          let itemsRaw = (item.items && item.items.length > 0) ? item.items : null;
          if (!itemsRaw && rawEquipos.length > 0) {
            itemsRaw = rawEquipos.map(eq => ({
              productoId: eq.idProd || eq.productoId,
              producto: eq.codigo || eq.producto || eq.ref || eq.nom,
              cant: parseInt(eq.cantidad || eq.cant) || 1,
              precioUnitario: parseFloat(eq.valorUnitario || eq.precioUnitario) || 0,
              desc: parseFloat(eq.descuento || eq.desc) || 0,
              serialEquipo: eq.serialEquipo || null
            }));
          }
          if (!itemsRaw || itemsRaw.length === 0) {
            itemsRaw = [{
              productoId: item.productoId || item.idProd,
              producto: item.producto,
              cant: parseInt(item.cant) || 1,
              precioUnitario: parseFloat(item.precioUnitario) || parseFloat(item.total) || 0,
              desc: parseFloat(item.desc) || 0,
              serialEquipo: item.serialEquipo || null
            }];
          }

          for (const i of itemsRaw) {
            if (i.equipoSinRegistro || (!i.productoId && !i.idProd)) {
              continue; // Equipo manual (sin registro en inventario): se conserva íntegro en Cotizacion.equipos
            }
            const prod = await resolveProduct(i.productoId || i.idProd, i.producto);
            if (prod) {
              await tx.cotizacionItem.create({
                data: {
                  cotizacionId: item.id,
                  productoId: prod.id,
                  cant: parseInt(i.cant) || 1,
                  precioUnitario: parseFloat(i.precioUnitario) || 0,
                  desc: parseFloat(i.desc) || 0
                }
              });
            }
          }
        }
      }

      // 7. PQRS
      if (diff.pqrs) {
        await flatDelete('pQR', diff.pqrs.deleted || []);

        for (const item of diff.pqrs.upserted || []) {
          const client = await resolveClient(item.docCli, item.clienteId, item.cliente);
          
          let asigId = null;
          if (item.usuarioAsignadoId) {
            const userById = await findUserByIdCached(item.usuarioAsignadoId);
            if (userById) asigId = userById.id;
          }
          if (!asigId && item.usuarioAsignado) {
            const users = await getUsersCache();
            const asigStr = String(item.usuarioAsignado).trim();
            const userMatch = users.find(u => 
              u.user?.toLowerCase() === asigStr.toLowerCase() || 
              u.id === asigStr || 
              (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === asigStr.toLowerCase()
            );
            if (userMatch) asigId = userMatch.id;
          }

          let invId = null;
          if (item.inventarioId) {
            const invExists = await tx.inventario.findUnique({ where: { id: String(item.inventarioId) } });
            if (invExists) invId = invExists.id;
          }

          let vtaId = null;
          if (item.ventaId) {
            const vtaExists = await tx.venta.findUnique({ where: { id: String(item.ventaId) } });
            if (vtaExists) vtaId = vtaExists.id;
          }

          let cotId = null;
          if (item.cotizacionId) {
            const cotExists = await tx.cotizacion.findUnique({ where: { id: String(item.cotizacionId) } });
            if (cotExists) cotId = cotExists.id;
          }

          const pData = sanitizeBackendForPrisma('pqr', {
            ...item,
            clienteId: client.id,
            usuarioAsignadoId: asigId,
            inventarioId: invId,
            ventaId: vtaId,
            cotizacionId: cotId
          });

          const { id: idToUpsert, ...updateData } = pData;
          await tx.pQR.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 8. Servicios Técnicos
      if (diff.servicios) {
        await flatDelete('servicio', diff.servicios.deleted || []);

        for (const item of diff.servicios.upserted || []) {
          const client = await resolveClient(item.docCli, item.clienteId, item.cliente);
          
          let techId = null;
          if (item.tecnicoId) {
            const userById = await tx.user.findUnique({ where: { id: String(item.tecnicoId) } });
            if (userById) techId = userById.id;
          }
          if (!techId && item.tecnico) {
            const firstTech = String(item.tecnico).split(',')[0].trim();
            const users = await getUsersCache();
            const userMatch = users.find(u => 
              u.user?.toLowerCase() === firstTech.toLowerCase() || 
              (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === firstTech.toLowerCase()
            );
            if (userMatch) techId = userMatch.id;
          }

          let invId = null;
          if (item.inventarioId) {
            const invExists = await tx.inventario.findUnique({ where: { id: String(item.inventarioId) } });
            if (invExists) invId = invExists.id;
          }

          let vtaId = null;
          if (item.ventaId) {
            const vtaExists = await tx.venta.findUnique({ where: { id: String(item.ventaId) } });
            if (vtaExists) vtaId = vtaExists.id;
          }

          let cotId = null;
          if (item.cotizacionId) {
            const cotExists = await tx.cotizacion.findUnique({ where: { id: String(item.cotizacionId) } });
            if (cotExists) cotId = cotExists.id;
          }

          const sData = sanitizeBackendForPrisma('servicio', {
            ...item,
            clienteId: client.id,
            tecnicoId: techId,
            inventarioId: invId,
            ventaId: vtaId,
            cotizacionId: cotId
          });

          const { id: idToUpsert, ...updateData } = sData;
          await tx.servicio.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // --- FASE 3: Otras Tablas y Recursos Humanos ---

      // 9. Solicitudes Laborales
      if (diff.solicitudes) {
        const canTramitarSolicitudes = Boolean(accessCtx?.isAdmin || accessCtx?.hasAction?.('solicitudes', 'tramitar'));
        const canDeleteSolicitudes = Boolean(
          accessCtx?.isAdmin ||
          accessCtx?.hasAction?.('solicitudes', 'delete') ||
          accessCtx?.hasAction?.('solicitudes', 'deleteAll')
        );
        if ((diff.solicitudes.deleted || []).length > 0 && canDeleteSolicitudes) {
          await flatDelete('solicitud', diff.solicitudes.deleted || []);
        }
        const newlyCreatedSolicitudes = [];
        for (const item of diff.solicitudes.upserted || []) {
          let asId = null;
          if (item.asesorId) {
            const userById = await findUserByIdCached(item.asesorId);
            if (userById) asId = userById.id;
          }
          if (!asId && item.asesor) {
            const users = await getUsersCache();
            const asStr = String(item.asesor).trim();
            const userMatch = users.find(u => 
              u.user?.toLowerCase() === asStr.toLowerCase() || 
              u.id === asStr || 
              (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === asStr.toLowerCase()
            );
            if (userMatch) asId = userMatch.id;
          }
          if (!asId && req.user?.id) {
            asId = req.user.id;
          }
          if (!asId) {
            const users = await getUsersCache();
            asId = users[0]?.id || '1';
          }

          const solData = sanitizeBackendForPrisma('solicitud', { ...item, asesorId: asId });
          const { id: idToUpsert, ...updateData } = solData;
          const targetId = idToUpsert || item.id;

          const existing = await tx.solicitud.findUnique({
            where: { id: targetId },
            select: { id: true, asesorId: true, estado: true, comentario: true }
          });

          if (!canTramitarSolicitudes) {
            if (existing) {
              if (String(existing.asesorId) !== String(accessCtx?.userId || '')) {
                continue; // Sin permiso 'tramitar', no puede modificar ni responder solicitudes de otros
              }
              updateData.estado = existing.estado;
              updateData.comentario = existing.comentario;
            } else {
              updateData.estado = 'Pendiente';
              updateData.comentario = '';
              if (accessCtx?.userId) updateData.asesorId = String(accessCtx.userId);
            }
          }

          await tx.solicitud.upsert({
            where: { id: targetId },
            update: updateData,
            create: { id: targetId, ...updateData },
          });

          if (!existing) {
            newlyCreatedSolicitudes.push({ id: targetId, ...updateData });
          }
        }

        // Notificar por correo del aplicativo a quienes tengan permiso 'tramitar' y al Master Admin
        if (newlyCreatedSolicitudes.length > 0) {
          setImmediate(async () => {
            try {
              const allUsers = await prisma.user.findMany({ include: { role: true } });
              const alertRecipients = Array.from(new Set(
                allUsers
                  .filter(u => (
                    String(u.roleId) === '1' ||
                    roleHasModule(u.role, 'admin') ||
                    roleHasAction(u.role, 'solicitudes', 'tramitar')
                  ))
                  .map(u => String(u.correo || '').trim().toLowerCase())
                  .filter(e => e && e.includes('@'))
              ));

              if (alertRecipients.length === 0) {
                console.warn('[SOLICITUDES EMAIL ALERT] No se encontraron correos de tramitadores ni Master Admin para notificar.');
                return;
              }

              for (const createdSol of newlyCreatedSolicitudes) {
                const asesorObj = allUsers.find(u => String(u.id) === String(createdSol.asesorId)) || null;
                const colaboradorName = createdSol.nombreAsesor || (asesorObj ? `${asesorObj.nombre || ''} ${asesorObj.apellido || ''}`.trim() : '') || 'Un colaborador';
                console.log(`[SOLICITUDES EMAIL ALERT] Notificando nueva solicitud (${createdSol.tipo}) de ${colaboradorName} a: ${alertRecipients.join(', ')}`);
                const mailResult = await sendNewSolicitudAlertEmail({
                  recipients: alertRecipients,
                  solicitud: {
                    ...createdSol,
                    asesor: asesorObj ? {
                      id: asesorObj.id,
                      user: asesorObj.user,
                      nombre: asesorObj.nombre,
                      apellido: asesorObj.apellido,
                      correo: asesorObj.correo,
                      cargo: asesorObj.cargo
                    } : null
                  },
                  colaboradorName
                });
                console.log(`[SOLICITUDES EMAIL ALERT] Resultado envío: sentCount=${mailResult?.sentCount || 0}/${mailResult?.totalRecipients || 0}`);
              }
            } catch (notifyErr) {
              console.error('[SOLICITUDES EMAIL ALERT] Error enviando notificación a tramitadores/master:', notifyErr.message);
            }
          });
        }
      }

      // 10. Procesos Disciplinarios
      if (diff.procesosDisciplinarios) {
        await flatDelete('procesoDisciplinario', diff.procesosDisciplinarios.deleted || []);
        for (const item of diff.procesosDisciplinarios.upserted || []) {
          // Resolución robusta de asesorId
          let asId = null;
          if (item.asesorId) {
            const u = await findUserByIdCached(item.asesorId);
            if (u) asId = u.id;
          }
          if (!asId && item.asesor) {
            const users = await getUsersCache();
            const asStr = String(item.asesor).trim();
            const u = users.find(x => 
              x.user?.toLowerCase() === asStr.toLowerCase() || 
              x.id === asStr ||
              (`${x.nombre} ${x.apellido || ''}`).trim().toLowerCase() === asStr.toLowerCase()
            );
            if (u) asId = u.id;
          }
          if (!asId) {
            asId = req.user?.id || (await getUsersCache())[0]?.id;
          }

          // Resolución de jefeId
          let jId = null;
          if (item.jefeId) {
            const uj = await findUserByIdCached(item.jefeId);
            if (uj) jId = uj.id;
          }
          if (!jId && item.jefe && item.jefe !== 'Admin') {
            const users = await getUsersCache();
            const jStr = String(item.jefe).trim();
            const uj = users.find(x => 
              x.user?.toLowerCase() === jStr.toLowerCase() || 
              x.id === jStr ||
              (`${x.nombre} ${x.apellido || ''}`).trim().toLowerCase() === jStr.toLowerCase()
            );
            if (uj) jId = uj.id;
          }

          const procData = sanitizeBackendForPrisma('procesoDisciplinario', { ...item, asesorId: asId, jefeId: jId });
          const { id: idToUpsert, ...updateData } = procData;

          await tx.procesoDisciplinario.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 11. Evaluaciones de Desempeño
      if (diff.evaluaciones) {
        await flatDelete('evaluacion', diff.evaluaciones.deleted || []);
        for (const item of diff.evaluaciones.upserted || []) {
          let evdrId = null;
          if (item.evaluadorId) {
            const u = await findUserByIdCached(item.evaluadorId);
            if (u) evdrId = u.id;
          }
          if (!evdrId && item.evaluador) {
            const users = await getUsersCache();
            const uStr = String(item.evaluador).trim();
            const uMatch = users.find(u => 
              u.user?.toLowerCase() === uStr.toLowerCase() || 
              u.id === uStr || 
              (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === uStr.toLowerCase()
            );
            if (uMatch) evdrId = uMatch.id;
          }
          if (!evdrId && req.user?.id) {
            evdrId = req.user.id;
          }

          let evdoId = null;
          let targetNombre = item.evaluadoNombre || null;
          if (item.evaluadoId) {
            const u = await findUserByIdCached(item.evaluadoId);
            if (u) {
              evdoId = u.id;
              if (!targetNombre) targetNombre = `${u.nombre} ${u.apellido || ''}`.trim();
            }
          }
          const targetStr = item.evaluado || item.empleado;
          if (!evdoId && targetStr) {
            const users = await getUsersCache();
            const tStr = String(targetStr).trim();
            const uMatch = users.find(u => 
              u.user?.toLowerCase() === tStr.toLowerCase() || 
              u.id === tStr || 
              (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === tStr.toLowerCase()
            );
            if (uMatch) {
              evdoId = uMatch.id;
              if (!targetNombre) targetNombre = `${uMatch.nombre} ${uMatch.apellido || ''}`.trim();
            }
          }

          const evData = sanitizeBackendForPrisma('evaluacion', { 
            ...item, 
            evaluadorId: evdrId, 
            evaluadoId: evdoId,
            evaluadoNombre: targetNombre
          });
          const { id: idToUpsert, ...updateData } = evData;
          await tx.evaluacion.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 12. Comunicados Oficiales (Anuncios)
      if (diff.anuncios || diff.comunicados) {
        const annDiff = diff.anuncios || diff.comunicados;
        await flatDelete('anuncio', annDiff.deleted || []);
        await flatUpsert('anuncio', annDiff.upserted || []);
      }

      // 13. Chat Interno
      if (diff.chat) {
        await flatDelete('chat', diff.chat.deleted || []);
        for (const item of diff.chat.upserted || []) {
          let sndId = await resolveUser(item.senderId || item.user || item.sender);
          if (!sndId) sndId = req.user?.id || (await getUsersCache())[0]?.id;

          const toStr = item.to ? String(item.to).trim() : '';
          const isTodos = !toStr || toStr.toLowerCase() === 'todos';
          let rcvId = null;
          let tabId = item.senderTabId || null;

          if (!isTodos) {
            rcvId = await resolveUser(toStr || item.receiverId, false);
            if (!rcvId) {
              // Si no es un usuario directo, es un grupo de chat
              tabId = toStr;
            }
          }

          const chData = sanitizeBackendForPrisma('chat', { ...item, senderId: sndId, receiverId: rcvId, senderTabId: tabId });
          const { id: idToUpsert, ...updateData } = chData;

          await tx.chat.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 13.5 Grupos de Chat
      if (diff.chatGroups) {
        await flatDelete('chatGroup', diff.chatGroups.deleted || []);
        for (const item of diff.chatGroups.upserted || []) {
          let crId = await resolveUser(item.createdById || item.createdBy);
          if (!crId) crId = req.user?.id || (await getUsersCache())[0]?.id;

          const cgData = sanitizeBackendForPrisma('chatGroup', { ...item, createdById: crId });
          const { id: idToUpsert, ...updateData } = cgData;

          await tx.chatGroup.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 14. Auditoría
      if (diff.auditoria) {
        await flatDelete('auditoria', diff.auditoria.deleted || []);
        for (const item of diff.auditoria.upserted || []) {
          let uId = await resolveUser(item.userId || item.user);
          if (!uId) uId = req.user?.id || (await getUsersCache())[0]?.id;

          const audData = sanitizeBackendForPrisma('auditoria', { ...item, userId: uId });
          const idToUpsert = item.id || Date.now().toString() + '_' + Math.random().toString(36).substr(2, 7);
          const { id: _ignoreId, ...updateData } = audData;
          await tx.auditoria.upsert({
            where: { id: idToUpsert },
            update: updateData,
            create: { id: idToUpsert, ...updateData },
          });
        }
      }

      // 15. Notificaciones
      if (diff.notificaciones) {
        await flatDelete('notificacion', diff.notificaciones.deleted || []);
        for (const item of diff.notificaciones.upserted || []) {
          let pId = await resolveUser(item.paraId || item.para);
          if (!pId) pId = req.user?.id || (await getUsersCache())[0]?.id;

          const notData = sanitizeBackendForPrisma('notificacion', { ...item, paraId: pId });
          const idToUpsert = item.id || Date.now().toString() + '_' + Math.random().toString(36).substr(2, 7);
          const { id: _ignoreId, ...updateData } = notData;
          await tx.notificacion.upsert({
            where: { id: idToUpsert },
            update: updateData,
            create: { id: idToUpsert, ...updateData },
          });
        }
      }

      // 16. Comisionistas
      if (diff.comisionistas) {
        if (diff.comisionistas.deleted && diff.comisionistas.deleted.length > 0) {
          const comIds = diff.comisionistas.deleted.map(id => id.toString());
          await tx.venta.updateMany({
            where: { comisionistaId: { in: comIds } },
            data: { comisionistaId: null }
          });
          await flatDelete('comisionista', comIds);
        }

        for (const item of diff.comisionistas.upserted || []) {
          let owId = null;
          if (item.ownerId) {
            const userById = await findUserByIdCached(item.ownerId);
            if (userById) owId = userById.id;
          }
          if (!owId && item.owner) {
            const users = await getUsersCache();
            const owStr = String(item.owner).trim();
            const userMatch = users.find(u => 
              u.user?.toLowerCase() === owStr.toLowerCase() || 
              u.id === owStr || 
              (`${u.nombre} ${u.apellido || ''}`).trim().toLowerCase() === owStr.toLowerCase()
            );
            if (userMatch) owId = userMatch.id;
          }

          const comData = sanitizeBackendForPrisma('comisionista', { ...item, ownerId: owId });
          const { id: idToUpsert, ...updateData } = comData;

          await tx.comisionista.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 17. Cuentas de Cobro
      if (diff.cuentasCobro) {
        await flatDelete('cuentasCobro', diff.cuentasCobro.deleted || []);
        await flatUpsert('cuentasCobro', diff.cuentasCobro.upserted || []);
      }

      // 18. Capacitaciones
      if (diff.capacitaciones) {
        await flatDelete('capacitacion', diff.capacitaciones.deleted || []);
        for (const item of diff.capacitaciones.upserted || []) {
          // Resolución robusta de creadorId
          let crId = null;
          if (item.creadorId) {
            const u = await findUserByIdCached(item.creadorId);
            if (u) crId = u.id;
          }
          if (!crId && item.creador) {
            const users = await getUsersCache();
            const crStr = String(item.creador).trim();
            const u = users.find(x => 
              x.user?.toLowerCase() === crStr.toLowerCase() || 
              x.id === crStr ||
              (`${x.nombre} ${x.apellido || ''}`).trim().toLowerCase() === crStr.toLowerCase()
            );
            if (u) crId = u.id;
          }
          if (!crId) {
            crId = req.user?.id || (await getUsersCache())[0]?.id;
          }

          const capData = sanitizeBackendForPrisma('capacitacion', { ...item, creadorId: crId });
          const { id: idToUpsert, ...updateData } = capData;

          await tx.capacitacion.upsert({
            where: { id: idToUpsert || item.id },
            update: updateData,
            create: { id: idToUpsert || item.id, ...updateData },
          });
        }
      }

      // 19. PendingResets: Fase 0 - ya no se aceptan desde el cliente (se descartan antes de la transacción).

      // 20. Configuración Global (WhatsApp e Informes)
      const configVal = (diff.config && diff.config.value) 
        ? diff.config.value 
        : (diff.config && (diff.config.whatsapp || diff.config.informes) 
            ? diff.config 
            : (Array.isArray(diff.config?.upserted) && diff.config.upserted.length > 0 ? diff.config.upserted[0] : null));

      const whatsappVal = configVal?.whatsapp 
        || (Array.isArray(diff.whatsappConfig?.upserted) && diff.whatsappConfig.upserted.length > 0 
            ? diff.whatsappConfig.upserted[0] 
            : (diff.whatsappConfig?.value || (diff.whatsappConfig?.phone ? diff.whatsappConfig : null)));

      const informesVal = configVal?.informes 
        || (Array.isArray(diff.informesConfig?.upserted) && diff.informesConfig.upserted.length > 0 
            ? diff.informesConfig.upserted[0] 
            : (diff.informesConfig?.value || (diff.informesConfig?.margenOperativo !== undefined || diff.informesConfig?.diasHabilesMes !== undefined ? diff.informesConfig : null)));

      if (whatsappVal) {
        const cleanWp = sanitizeBackendForPrisma('whatsappConfig', whatsappVal);
        const { id: _id, ...wpData } = cleanWp;
        await tx.whatsappConfig.upsert({
          where: { id: 1 },
          update: wpData,
          create: { id: 1, ...wpData },
        });
      }

      if (informesVal) {
        const cleanInf = sanitizeBackendForPrisma('informesConfig', informesVal);
        const { id: _id, ...infData } = cleanInf;
        await tx.informesConfig.upsert({
          where: { id: 1 },
          update: infData,
          create: { id: 1, ...infData },
        });
      }

      // 21. Cotizaciones Externas (Ventas Externas de Campo aisladas)
      if (diff.cotizaciones_externas) {
        await flatDelete('cotizacionExternaCampo', diff.cotizaciones_externas.deleted || []);

        for (const item of diff.cotizaciones_externas.upserted || []) {
          const comercialId = await resolveUser(item.vendedorId || item.vendedor, true);
          const isUnregisteredExtClient = Boolean(item.clienteSinRegistro);
          let client = null;
          if (isUnregisteredExtClient) {
            // Reutilizar un cliente externo existente para la FK sin contaminar el directorio de clientes
            client = await tx.clienteExternoCampo.findFirst({ orderBy: { id: 'asc' } });
          }
          if (!client) {
            client = await findOrCreateClienteExterno(item, comercialId);
          }
          const total = parseFloat(item.total) || 0;
          const existingCot = await tx.cotizacionExternaCampo.findUnique({
            where: { id: String(item.id) }
          });
          const rawCodigo = item.numCotizacion || item.codigo || `EXT-COT-${String(item.id).slice(-4)}`;
          const codigo = await ensureUniqueCotizacionExternaCodigo(tx, rawCodigo, existingCot ? existingCot.id : null);

          const structuredItems = {
            items: item.items || [],
            equipos: item.equipos || [],
            materiales: item.materiales || [],
            _meta: {
              clienteSinRegistro: isUnregisteredExtClient,
              condiciones: item.condiciones || '',
              tiempoEntrega: item.tiempoEntrega || '',
              direccionEntrega: item.direccionEntrega || '',
              fechaEntrega: item.fechaEntrega || '',
              horaEntrega: item.horaEntrega || '',
              vigencia: item.vigencia || 10,
              garantia: item.garantia || '',
              tipoGarantia: item.tipoGarantia || '',
              tiempoGarantia: item.tiempoGarantia || '',
              tiempoGarantiaDefecto: item.tiempoGarantiaDefecto || '',
              priceTier: item.priceTier || '',
              ivaTipo: item.ivaTipo || '',
              cuentasBancarias: item.cuentasBancarias || '',
              clienteNombre: item.clienteNombre || item.cliente || (!isUnregisteredExtClient ? client.nombre : ''),
              clienteNit: item.clienteNit !== undefined ? item.clienteNit : (item.docCli || (!isUnregisteredExtClient ? client.nitDoc : '')),
              clienteTelefono: item.clienteTelefono !== undefined ? item.clienteTelefono : (!isUnregisteredExtClient ? client.telefono : ''),
              clienteMovil: item.clienteMovil !== undefined ? item.clienteMovil : (!isUnregisteredExtClient ? client.telefono : ''),
              clienteEmail: item.clienteEmail !== undefined ? item.clienteEmail : (!isUnregisteredExtClient ? client.correo : ''),
              clienteDireccion: item.clienteDireccion !== undefined ? item.clienteDireccion : (!isUnregisteredExtClient ? client.direccion : ''),
              clienteCiudadDpto: item.clienteCiudadDpto !== undefined ? item.clienteCiudadDpto : (!isUnregisteredExtClient ? client.ciudad : ''),
              clientePais: item.clientePais || 'Colombia',
              contacto: item.contacto !== undefined ? item.contacto : (!isUnregisteredExtClient ? client.contacto : ''),
              detallePagoMixto: item.detallePagoMixto || '',
              vendedorNombre: item.vendedorNombre || '',
              vendedorCargo: item.vendedorCargo || '',
              vendedorEmail: item.vendedorEmail || '',
              vendedorMovil: item.vendedorMovil || '',
              vendedorCodigoAsesor: item.vendedorCodigoAsesor || '',
              firmaAsesor: item.firmaAsesor || '',
              desc: item.desc !== undefined ? item.desc : 0,
              ivaTipo: item.ivaTipo || 'exento',
              priceTier: item.priceTier || 'precio_publico',
              cuentasBancarias: item.cuentasBancarias || ''
            }
          };

          const estadoCot = item.estadoAprobacion === 'aprobado' 
            ? 'Aprobada' 
            : (item.estadoAprobacion === 'rechazado' ? 'Rechazada' : (item.estado || 'Enviada'));

          const data = {
            codigo,
            clienteExternoId: client.id,
            comercialId: comercialId,
            fecha: (item.fechaIso ? safeDate(item.fechaIso) : safeDate(item.fecha)) || new Date(),
            validezDias: parseInt(item.vigencia) || 15,
            estado: estadoCot,
            desc: item.desc !== undefined && item.desc !== null ? parseFloat(item.desc) || 0 : 0,
            total,
            items: structuredItems,
            equipos: item.equipos || [],
            materiales: item.materiales || [],
            contacto: item.contacto || client.contacto || null,
            condiciones: item.condiciones || null,
            tiempoEntrega: item.tiempoEntrega || null,
            direccionEntrega: item.direccionEntrega || null,
            fechaEntrega: item.fechaEntrega || null,
            horaEntrega: item.horaEntrega || null,
            garantia: item.garantia || null,
            tipoGarantia: item.tipoGarantia || null,
            tiempoGarantia: item.tiempoGarantia || null,
            tiempoGarantiaDefecto: item.tiempoGarantiaDefecto || null,
            ivaTipo: item.ivaTipo || 'exento',
            customIva: item.customIva !== undefined && item.customIva !== null && item.customIva !== '' ? parseFloat(item.customIva) || 0 : null,
            iva: item.iva !== undefined && item.iva !== null && item.iva !== '' ? parseFloat(item.iva) || 0 : null,
            ivaValor: item.ivaValor !== undefined && item.ivaValor !== null && item.ivaValor !== '' ? parseFloat(item.ivaValor) || 0 : null,
            priceTier: item.priceTier || 'precio_publico',
            cuentasBancarias: safeJson(item.cuentasBancarias, null),
            firmaAsesor: item.firmaAsesor || null,
            estadoAprobacion: item.estadoAprobacion || 'Aprobado',
            observaciones: item.observacion || item.observaciones || null,
            historial: [
              {
                fecha: new Date(),
                evento: 'Sincronización desde Módulo Comercial de Campo',
                estado: estadoCot,
                total
              }
            ]
          };

          if (existingCot) {
            await tx.cotizacionExternaCampo.update({
              where: { id: existingCot.id },
              data
            });
          } else {
            await tx.cotizacionExternaCampo.create({
              data: { id: String(item.id), ...data }
            });
          }
        }
      }

      // 22. Pedidos / Ventas Externas (Ventas de Campo aisladas)
      if (diff.pedidos_externos) {
        await flatDelete('ventaExternaCampo', diff.pedidos_externos.deleted || []);

        for (const item of diff.pedidos_externos.upserted || []) {
          const comercialId = await resolveUser(item.vendedorId || item.vendedor, true);
          const client = await findOrCreateClienteExterno(item, comercialId);
          const total = parseFloat(item.total !== undefined ? item.total : item.valorVendido) || 0;
          const codigo = item.numPedido || item.numeroFactura || item.codigo || `EXT-PED-${String(item.id).slice(-4)}`;

          const structuredItems = {
            items: item.items || [],
            equipos: item.equipos || [],
            materiales: item.materiales || [],
            _meta: {
              numPedido: codigo,
              condiciones: item.condiciones || item.metodoPago || '',
              tiempoEntrega: item.tiempoEntrega || '',
              direccionEntrega: item.direccionEntrega || '',
              fechaEntrega: item.fechaEntrega || '',
              horaEntrega: item.horaEntrega || '',
              garantia: item.garantia || '',
              tipoGarantia: item.tipoGarantia || '',
              mesesGarantia: item.mesesGarantia || 0,
              clienteNombre: item.clienteNombre || item.cliente || client.nombre,
              clienteNit: item.clienteNit || item.docCli || client.nitDoc,
              clienteTelefono: item.clienteTelefono || client.telefono,
              clienteMovil: item.clienteMovil || client.telefono,
              clienteEmail: item.clienteEmail || client.correo,
              clienteDireccion: item.clienteDireccion || client.direccion,
              clienteCiudadDpto: item.clienteCiudadDpto || client.ciudad,
              clientePais: item.clientePais || 'Colombia',
              contacto: item.contacto || client.contacto,
              detallePagoMixto: item.detallePagoMixto || '',
              vendedorNombre: item.vendedorNombre || '',
              vendedorCargo: item.vendedorCargo || '',
              vendedorEmail: item.vendedorEmail || '',
              vendedorMovil: item.vendedorMovil || '',
              vendedorCodigoAsesor: item.vendedorCodigoAsesor || '',
              firmaAsesor: item.firmaAsesor || '',
              desc: item.desc !== undefined ? item.desc : 0,
              ivaTipo: item.ivaTipo || 'exento',
              priceTier: item.priceTier || 'precio_publico',
              cuentasBancarias: item.cuentasBancarias || ''
            }
          };

          const data = {
            codigo,
            clienteExternoId: client.id,
            comercialId: comercialId,
            fecha: item.fechaIso ? safeDate(item.fechaIso) : safeDate(item.fecha),
            desc: item.desc !== undefined && item.desc !== null ? parseFloat(item.desc) || 0 : 0,
            valorVendido: total,
            metodoPago: item.metodoPago || item.condiciones || 'Contado',
            observaciones: item.observaciones || item.observacion || null,
            cotizacionId: item.cotizacionId || null,
            estado: item.estado || 'Cerrada',
            items: structuredItems,
            equipos: item.equipos || [],
            materiales: item.materiales || [],
            contacto: item.contacto || client.contacto || null,
            condiciones: item.condiciones || item.metodoPago || null,
            tiempoEntrega: item.tiempoEntrega || null,
            direccionEntrega: item.direccionEntrega || null,
            fechaEntrega: item.fechaEntrega || null,
            horaEntrega: item.horaEntrega || null,
            garantia: item.garantia || null,
            tipoGarantia: item.tipoGarantia || null,
            tiempoGarantia: item.tiempoGarantia || null,
            tiempoGarantiaDefecto: item.tiempoGarantiaDefecto || null,
            ivaTipo: item.ivaTipo || 'exento',
            customIva: item.customIva !== undefined && item.customIva !== null && item.customIva !== '' ? parseFloat(item.customIva) || 0 : null,
            iva: item.iva !== undefined && item.iva !== null && item.iva !== '' ? parseFloat(item.iva) || 0 : null,
            ivaValor: item.ivaValor !== undefined && item.ivaValor !== null && item.ivaValor !== '' ? parseFloat(item.ivaValor) || 0 : null,
            priceTier: item.priceTier || 'precio_publico',
            cuentasBancarias: safeJson(item.cuentasBancarias, null),
            firmaAsesor: item.firmaAsesor || null,
            estadoAprobacion: item.estadoAprobacion || 'Aprobado'
          };

          const existingVenta = await tx.ventaExternaCampo.findFirst({
            where: {
              OR: [
                { id: String(item.id) },
                { codigo: String(codigo) }
              ]
            }
          });

          if (existingVenta) {
            await tx.ventaExternaCampo.update({
              where: { id: existingVenta.id },
              data
            });
          } else {
            await tx.ventaExternaCampo.create({
              data: { id: item.id, ...data }
            });
          }

          await tx.clienteExternoCampo.update({
            where: { id: client.id },
            data: { etapaEmbudo: 'Venta', tipoRegistro: 'Cliente Activo', updatedAt: new Date() }
          });
        }
      }

      // 23. Clientes Externos de Campo
      if (diff.clientes_externos) {
        await flatDelete('clienteExternoCampo', diff.clientes_externos.deleted || []);

        for (const item of diff.clientes_externos.upserted || []) {
          const comercialId = await resolveUser(item.comercialId || item.vendedorId || item.vendedor, true);
          const codigo = item.codigo || await nextClienteExternoCodigo(tx);
          const cleanItem = sanitizeBackendForPrisma('clienteExternoCampo', item);
          const { id: idToUpsert, ...updateData } = cleanItem;

          const data = {
            ...updateData,
            codigo,
            comercialId
          };

          await tx.clienteExternoCampo.upsert({
            where: { id: idToUpsert || item.id },
            update: data,
            create: { id: idToUpsert || item.id, ...data }
          });
        }
      }

    // Fin de la transacción
    }, {
      maxWait: 15000, // Hasta 15s esperando conexión del pool
      timeout: 60000  // 60s timeout para sincronizaciones grandes en PostgreSQL
    });

    // Determinar si SOLO se actualizó el chat (para evitar bloqueos en el frontend)
    let updateType = 'DB_UPDATE';
    const allTables = Object.keys(diff || {});
    
    // Si la solicitud modificó/eliminó algo, y TODAS las tablas modificadas son 'chat'
    if (allTables.length > 0 && allTables.every(t => t === 'chat')) {
      updateType = 'CHAT_UPDATE';
    }

    broadcastUpdate(updateType, sanitizeDiffForBroadcast(diff));
    // 🛡️ Trazabilidad de Auditoría
    // NOTA: Se deshabilita el log genérico del backend porque el frontend 
    // ya genera logs específicos (logAudit) mucho más descriptivos.
    /*
    const actorUser = user || 'Sistema';
    for (const table of allTables) {
      if (diff[table]?.upserted && diff[table].upserted.length > 0) {
        await prisma.auditoria.create({
          data: {
            user: actorUser,
            fecha: new Date().toISOString(),
            action: 'UPDATE/INSERT',
            modulo: table,
            recordDetails: JSON.stringify(diff[table].upserted.map(i => i.id || i.doc || 'unknown'))
          }
        });
      }
      if (diff[table]?.deleted && diff[table].deleted.length > 0) {
        await prisma.auditoria.create({
          data: {
            user: actorUser,
            fecha: new Date().toISOString(),
            action: 'DELETE',
            modulo: table,
            recordDetails: JSON.stringify(diff[table].deleted)
          }
        });
      }
    }
    */

    res.json({ success: true, timestamp: Date.now() });
  } catch (error) {
    console.error("SYNC ERROR:", error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// ==========================================
// 📍 MÓDULO: OPERACIONES EN CAMPO
// ==========================================
const campoRoutes = require('./routes/campo.routes');
app.use('/api/operaciones-campo', campoRoutes);
app.use('/api/campo', campoRoutes);
app.use('/operaciones-campo', campoRoutes);
app.use('/campo', campoRoutes);

// ==========================================
// 🛡️ MÓDULO: AUDITORÍA DE SESIONES Y PRESENCIA (FUENTE OFICIAL: FRONTEND)
// ==========================================
const auditoriaRoutes = require('./routes/auditoria.routes');
app.use('/api/auditoria', auditoriaRoutes);
app.use('/auditoria', auditoriaRoutes);

// ==========================================
// 👥 MÓDULO: CLIENTES REST PUNTUAL (FASE 3 - SIN /api/db/sync MONOLÍTICO)
// ==========================================
const clientesRoutes = require('./routes/clientes.routes');
app.use('/api/clientes', clientesRoutes);
app.use('/clientes', clientesRoutes);

// ==========================================
// 📩 MÓDULO: SOLICITUDES LABORALES (ENVÍO POR CORREO ELECTRÓNICO)
// ==========================================
const solicitudesRoutes = require('./routes/solicitudes.routes');
app.use('/api/solicitudes', solicitudesRoutes);
app.use('/solicitudes', solicitudesRoutes);

const PORT = process.env.PORT || 3000;
const server = http.createServer(app);
// Render / Cloudflare mantienen sockets keep-alive hasta 60s; evitar ECONNRESET (502 sin cabeceras CORS)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
io = new Server(server, {
  cors: {
    origin: corsOriginChecker.origin,
    credentials: true,
    methods: ['GET', 'POST'],
    allowedHeaders: DEFAULT_CORS_HEADERS.split(',').map((h) => h.trim())
  },
  pingInterval: 25000,
  pingTimeout: 20000,
  transports: ['polling', 'websocket']
});
app.set('io', io);

// Fase 0 (seguridad): handshake de Socket.io autenticado con JWT.
// Antes cualquier cliente sin sesión podía conectarse, unirse a la sala de otro usuario y leer sus mensajes.
io.use((socket, next) => {
  try {
    const hs = socket.handshake || {};
    let token = (hs.auth && hs.auth.token) || null;
    const authHeader = hs.headers && hs.headers.authorization;
    if (!token && authHeader && authHeader.startsWith('Bearer ')) token = authHeader.split(' ')[1];
    if (!token && hs.headers && hs.headers.cookie) {
      const m = hs.headers.cookie.match(/(?:^|;\s*)token=([^;]+)/);
      if (m) token = decodeURIComponent(m[1]);
    }
    if (!token) return next(new Error('UNAUTHORIZED'));
    const decoded = jwt.verify(token, JWT_SECRET, { clockTolerance: 60 });
    if (!decoded || !decoded.id || !decoded.user) return next(new Error('UNAUTHORIZED'));
    socket.data.authUser = { id: String(decoded.id), user: String(decoded.user) };
    return next();
  } catch (e) {
    return next(new Error('UNAUTHORIZED'));
  }
});

const isGroupMember = (group, authUser) => {
  if (!group || !authUser) return false;
  const uLower = authUser.user.toLowerCase();
  if (group.createdById && String(group.createdById) === authUser.id) return true;
  const members = Array.isArray(group.integrantes) ? group.integrantes : [];
  return members.some((item) => {
    const ref = typeof item === 'string' ? item : (item && (item.user || item.username || item.id));
    if (!ref) return false;
    const r = String(ref).trim();
    return r.toLowerCase() === uLower || r === authUser.id;
  });
};

function broadcastUpdate(type = 'DB_UPDATE', diff = null) {
  invalidateDbResponseCache();
  if (io) io.emit('db_update', { type, diff, timestamp: Date.now() });
}

const onlineUsers = new Map(); // socket.id -> username

function parseSocketDevice(ua = '') {
  if (!ua) return 'Web';
  const isMobile = /mobile|android|iphone|ipod/i.test(ua);
  const isTablet = /ipad|tablet/i.test(ua);
  const tipo = isMobile ? 'Móvil' : (isTablet ? 'Tablet' : 'PC');
  let nav = 'Navegador';
  if (/edg\//i.test(ua)) nav = 'Edge';
  else if (/opr\/|opera/i.test(ua)) nav = 'Opera';
  else if (/chrome|crios/i.test(ua)) nav = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) nav = 'Firefox';
  else if (/safari/i.test(ua)) nav = 'Safari';
  return `${tipo} • ${nav}`;
}

// Obtiene únicamente sockets autenticados y con conexión TCP/WebSocket viva en este instante (0% datos simulados o fantasmas)
function getLiveAuthenticatedUsersMap() {
  const byUserLower = new Map();
  const activeSockets = io?.sockets?.sockets;
  if (!activeSockets) return byUserLower;

  // Limpiar cualquier socket desconectado residual del Map clásico
  for (const sid of Array.from(onlineUsers.keys())) {
    const sock = activeSockets.get(sid);
    if (!sock || !sock.connected || !sock.data?.authUser?.user) {
      onlineUsers.delete(sid);
    }
  }

  for (const [, sock] of activeSockets) {
    if (!sock || !sock.connected || !sock.data?.authUser?.user || !sock.data?.authUser?.id) continue;
    const uStr = String(sock.data.authUser.user).trim();
    const uKey = uStr.toLowerCase();
    onlineUsers.set(sock.id, uStr);

    const connIso = sock.data.connectedAt || new Date().toISOString();
    const lastSeen = sock.data.lastSeenAt || Date.now();
    const tabStatus = sock.data.tabStatus === 'SEGUNDO_PLANO' ? 'SEGUNDO_PLANO' : 'ACTIVA';
    const deviceLabel = parseSocketDevice(sock.data.userAgent || sock.handshake?.headers?.['user-agent'] || '');

    if (!byUserLower.has(uKey)) {
      byUserLower.set(uKey, {
        id: String(sock.data.authUser.id),
        user: uStr,
        connectedAt: connIso,
        lastSeenAt: new Date(lastSeen).toISOString(),
        tabStatus,
        activeConnections: 1,
        dispositivo: deviceLabel
      });
    } else {
      const prev = byUserLower.get(uKey);
      prev.activeConnections += 1;
      if (new Date(connIso) < new Date(prev.connectedAt)) {
        prev.connectedAt = connIso;
      }
      if (new Date(lastSeen) > new Date(prev.lastSeenAt)) {
        prev.lastSeenAt = new Date(lastSeen).toISOString();
      }
      if (tabStatus === 'ACTIVA') {
        prev.tabStatus = 'ACTIVA';
        prev.dispositivo = deviceLabel;
      }
    }
  }

  return byUserLower;
}

function getUniqueOnlineUsernames() {
  return Array.from(getLiveAuthenticatedUsersMap().values()).map((u) => u.user);
}

function broadcastOnlineUsers() {
  const uniqueUsers = getUniqueOnlineUsernames();
  io.emit('online_users', uniqueUsers);
}

// GET /api/online-users: Lista 100% real en tiempo real verificada contra sockets WebSocket autenticados activos
app.get('/api/online-users', authenticateToken, async (req, res) => {
  try {
    const liveMap = getLiveAuthenticatedUsersMap();
    const liveEntries = Array.from(liveMap.values());
    if (liveEntries.length === 0) {
      return res.json({
        success: true,
        timestamp: new Date().toISOString(),
        count: 0,
        users: []
      });
    }

    const userIds = Array.from(new Set(liveEntries.map((e) => e.id).filter(Boolean)));
    const dbUsers = await prisma.user.findMany({
      where: {
        id: { in: userIds },
        isLocked: false
      },
      select: {
        id: true,
        user: true,
        nombre: true,
        apellido: true,
        cargo: true,
        foto: true,
        role: { select: { id: true, name: true } }
      }
    });

    const dbById = new Map(dbUsers.map((u) => [String(u.id), u]));
    const dbByUserLower = new Map(dbUsers.map((u) => [String(u.user || '').toLowerCase(), u]));

    const verifiedUsers = liveEntries
      .map((entry) => {
        const dbU = dbById.get(entry.id) || dbByUserLower.get(entry.user.toLowerCase());
        if (!dbU) return null; // Si el usuario fue eliminado o bloqueado, jamás mostrarlo
        const fullName = `${dbU.nombre || ''} ${dbU.apellido || ''}`.trim() || dbU.user;
        return {
          id: dbU.id,
          user: dbU.user,
          nombre: fullName,
          cargo: dbU.cargo || dbU.role?.name || 'Colaborador',
          rol: dbU.role?.name || 'Usuario',
          foto: dbU.foto || null,
          connectedAt: entry.connectedAt,
          lastSeenAt: entry.lastSeenAt,
          tabStatus: entry.tabStatus,
          activeConnections: entry.activeConnections,
          dispositivo: entry.dispositivo
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

    return res.json({
      success: true,
      timestamp: new Date().toISOString(),
      count: verifiedUsers.length,
      users: verifiedUsers
    });
  } catch (err) {
    console.error('[/api/online-users Error]', err?.message || err);
    return res.status(500).json({ error: 'No se pudo consultar los usuarios conectados.' });
  }
});

io.on('connection', (socket) => {
  console.log(`[Socket.io] Client connected: ${socket.id}`);
  const authU = socket.data?.authUser;
  if (authU?.user) {
    const uStr = String(authU.user).trim();
    socket.data.connectedAt = new Date().toISOString();
    socket.data.lastSeenAt = Date.now();
    socket.data.tabStatus = 'ACTIVA';
    socket.data.userAgent = socket.handshake?.headers?.['user-agent'] || '';
    socket.join(uStr);
    socket.join(uStr.toLowerCase());
    onlineUsers.set(socket.id, uStr);
    broadcastOnlineUsers();
  } else {
    socket.emit('online_users', getUniqueOnlineUsernames());
  }

  socket.on('join_chat', async () => {
    // La sala personal es SIEMPRE la del usuario autenticado (se ignora el usuario enviado por el cliente)
    const uStr = socket.data.authUser.user.trim();
    socket.data.lastSeenAt = Date.now();
    socket.join(uStr);
    socket.join(uStr.toLowerCase());
    onlineUsers.set(socket.id, uStr);
    broadcastOnlineUsers();
    console.log(`User ${uStr} joined personal room`);
  });

  socket.on('presence_state', (payload) => {
    socket.data.lastSeenAt = Date.now();
    if (payload && typeof payload.tabStatus === 'string') {
      socket.data.tabStatus = payload.tabStatus === 'SEGUNDO_PLANO' ? 'SEGUNDO_PLANO' : 'ACTIVA';
      broadcastOnlineUsers();
    }
  });

  // Helper de request sintético para reutilizar auditoriaService con IP y User-Agent reales del socket
  const buildSocketReq = () => ({
    headers: socket.handshake?.headers || {},
    ip: socket.handshake?.address || '127.0.0.1',
    socket: { remoteAddress: socket.handshake?.address || '127.0.0.1' }
  });

  // 📡 Telemetría de presencia en tiempo real por WebSocket (elimina ráfagas HTTP POST /api/auditoria/heartbeat)
  socket.on('telemetry:heartbeat', async (payload = {}) => {
    const auth = socket.data?.authUser;
    if (!auth?.id) return;
    socket.data.lastSeenAt = Date.now();
    if (payload?.tabStatus) {
      socket.data.tabStatus = payload.tabStatus === 'MINIMIZADA' || payload.tabStatus === 'SEGUNDO_PLANO' ? 'SEGUNDO_PLANO' : 'ACTIVA';
    }
    try {
      const result = await auditoriaService.procesarHeartbeat(buildSocketReq(), {
        userId: auth.id,
        userLogin: auth.user,
        sessionId: payload.sessionId || null,
        tabStatus: payload.tabStatus || 'ACTIVA',
        elapsedActiveSeconds: payload.elapsedActiveSeconds || 0,
        elapsedIdleSeconds: payload.elapsedIdleSeconds || 0,
        currentModule: payload.currentModule || 'General'
      });
      io.emit('presencia_heartbeat', {
        userId: auth.id,
        userLogin: auth.user,
        estado: result.estado,
        tabStatus: payload.tabStatus || 'ACTIVA',
        fecha: result.fecha
      });
    } catch (e) {
      console.warn('[Socket telemetry:heartbeat]', e?.message || e);
    }
  });

  // 📡 Eventos auditables en tiempo real por WebSocket (elimina ráfagas HTTP POST /api/auditoria/evento)
  socket.on('telemetry:event', async (payload = {}) => {
    const auth = socket.data?.authUser;
    if (!auth?.id) return;
    socket.data.lastSeenAt = Date.now();
    try {
      const result = await auditoriaService.registrarEvento(buildSocketReq(), {
        userId: auth.id,
        userLogin: auth.user,
        action: payload.action || 'ACCION',
        modulo: payload.modulo || 'General',
        recordDetails: payload.recordDetails || '',
        metadata: payload.metadata || null,
        sessionId: payload.sessionId || null,
        tabStatus: payload.tabStatus || 'ACTIVA',
        elapsedActiveSeconds: payload.elapsedActiveSeconds || 0,
        elapsedIdleSeconds: payload.elapsedIdleSeconds || 0
      });
      io.emit('auditoria_live_event', {
        userId: auth.id,
        userLogin: auth.user,
        action: payload.action,
        modulo: payload.modulo,
        estado: result.estado,
        fecha: result.fecha
      });
    } catch (e) {
      console.warn('[Socket telemetry:event]', e?.message || e);
    }
  });

  // 📍 Ubicación GPS en tiempo real por WebSocket (elimina ráfagas HTTP POST /api/location/update)
  socket.on('location:update', async (payload = {}) => {
    const auth = socket.data?.authUser;
    if (!auth?.id) return;
    if (String(auth.id) === '1' || String(auth.user || '').trim().toLowerCase() === 'admin') return;
    const parsedLat = parseFloat(payload.lat);
    const parsedLng = parseFloat(payload.lng);
    const parsedPrecision = payload.precision !== undefined && payload.precision !== null && payload.precision !== '' ? parseFloat(payload.precision) : null;
    if (isNaN(parsedLat) || isNaN(parsedLng) || parsedLat < -90 || parsedLat > 90 || parsedLng < -180 || parsedLng > 180 || (parsedLat === 0 && parsedLng === 0)) return;
    if (parsedPrecision !== null && Number.isFinite(parsedPrecision) && parsedPrecision > 10000) return;

    try {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const fechaHoyCol = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
      const startOfDayCol = new Date(`${fechaHoyCol}T05:00:00.000Z`);
      const bateriaNum = payload.bateria !== undefined && payload.bateria !== null ? parseInt(payload.bateria, 10) : null;
      const velocidadNum = payload.velocidad !== undefined && payload.velocidad !== null ? parseFloat(payload.velocidad) : 0;

      const existingUser = await prisma.user.findUnique({
        where: { id: String(auth.id) },
        select: { id: true, user: true, lastLogin: true }
      });
      if (!existingUser) return;
      const shouldSyncTodayLogin = !existingUser.lastLogin || new Date(existingUser.lastLogin) < startOfDayCol;

      await prisma.user.update({
        where: { id: existingUser.id },
        data: {
          isOnline: true,
          lat: parsedLat,
          lng: parsedLng,
          lastLocationUpdate: now,
          ...(shouldSyncTodayLogin ? { lastLogin: nowIso } : {})
        }
      });

      try {
        const jActiva = await prisma.jornadaLaboral.findFirst({
          where: {
            usuarioId: existingUser.id,
            horaInicio: { gte: startOfDayCol },
            horaFin: null,
            estado: { in: ['Iniciada', 'En Pausa', 'En Ruta', 'Activa'] }
          },
          orderBy: { horaInicio: 'desc' }
        });
        if (jActiva) {
          const ultimoPunto = await prisma.rastreoUbicacion.findFirst({
            where: { usuarioId: existingUser.id, jornadaId: jActiva.id },
            orderBy: { timestamp: 'desc' }
          });
          const elapsedMs = ultimoPunto?.timestamp ? (now - new Date(ultimoPunto.timestamp).getTime()) : Infinity;
          const movedDeg = ultimoPunto
            ? Math.max(Math.abs(parsedLat - Number(ultimoPunto.lat)), Math.abs(parsedLng - Number(ultimoPunto.lng)))
            : Infinity;
          if (elapsedMs >= 20000 || movedDeg >= 0.00015) {
            await prisma.rastreoUbicacion.create({
              data: {
                usuarioId: existingUser.id,
                jornadaId: jActiva.id,
                lat: parsedLat,
                lng: parsedLng,
                precision: parsedPrecision,
                velocidad: Number.isFinite(velocidadNum) ? velocidadNum : 0,
                bateria: Number.isFinite(bateriaNum) ? bateriaNum : null,
                esSimulado: false,
                enMovimiento: (Number.isFinite(velocidadNum) ? velocidadNum : 0) > 6,
                redTipo: 'Online',
                timestamp: new Date(now),
                sincronizadoEn: new Date(now)
              }
            }).catch(() => {});
          }
        }
      } catch (_) {}

      const locPayload = {
        user: existingUser.user,
        id: existingUser.id,
        usuarioId: existingUser.id,
        lat: parsedLat,
        lng: parsedLng,
        precision: parsedPrecision,
        velocidad: Number.isFinite(velocidadNum) ? velocidadNum : 0,
        bateria: Number.isFinite(bateriaNum) ? bateriaNum : null,
        lastLocationUpdate: now,
        timestamp: nowIso,
        ubicacionHoy: true,
        gpsReciente: true,
        enLinea: true,
        isOnline: true
      };
      io.emit('LOCATION_UPDATE', locPayload);
      io.emit('CAMPO_TELEMETRIA_UPDATE', locPayload);
    } catch (e) {
      console.warn('[Socket location:update]', e?.message || e);
    }
  });

  // 🛰️ Tracking de campo durante jornada activa por WebSocket (elimina POST /api/campo/tracking/ping)
  socket.on('campo:tracking_ping', async (payload = {}) => {
    const auth = socket.data?.authUser;
    if (!auth?.id) return;
    try {
      const trackingService = require('./services/campo/tracking.service');
      await trackingService.registrarPing(auth.id, payload, io);
    } catch (e) {
      console.warn('[Socket campo:tracking_ping]', e?.message || e);
    }
  });

  socket.on('leave_chat', () => {
    onlineUsers.delete(socket.id);
    broadcastOnlineUsers();
    socket.disconnect(true);
  });

  socket.on('join_group', async (groupId) => {
    if (!groupId) return;
    const gStr = String(groupId).trim();
    try {
      const group = await prisma.chatGroup.findFirst({ where: { id: gStr } });
      // Si el grupo ya existe, solo sus integrantes pueden unirse a la sala
      if (group && !isGroupMember(group, socket.data.authUser)) {
        console.warn(`[Socket.io] join_group denegado: ${socket.data.authUser.user} no pertenece a ${gStr}`);
        return;
      }
    } catch (e) {
      return;
    }
    socket.join(gStr);
    socket.join(gStr.toLowerCase());
    console.log(`Socket joined group ${gStr}`);
  });

  socket.on('send_message', async (messageData) => {
    if (!messageData || !messageData.to) return;
    messageData.user = socket.data.authUser.user; // anti-suplantación del remitente
    const toTarget = String(messageData.to).trim();
    let group = null;

    if (toTarget.toLowerCase() === 'todos') {
      socket.broadcast.emit('receive_message', messageData);
    } else {
      const targetRooms = new Set();
      targetRooms.add(toTarget);
      targetRooms.add(toTarget.toLowerCase());

      try {
        group = await prisma.chatGroup.findFirst({
          where: { id: toTarget }
        });
        if (group && group.integrantes) {
          const members = Array.isArray(group.integrantes) ? group.integrantes : [];
          members.forEach(item => {
            const uName = typeof item === 'string' ? item : (item.user || item.username || item.id);
            if (uName && String(uName).toLowerCase() !== String(messageData.user || '').toLowerCase()) {
              targetRooms.add(String(uName).trim());
              targetRooms.add(String(uName).trim().toLowerCase());
            }
          });
        }
      } catch (e) {
        console.error('[send_message] Group routing error:', e.message);
      }

      if (messageData.user) {
        targetRooms.delete(String(messageData.user).trim());
        targetRooms.delete(String(messageData.user).trim().toLowerCase());
      }

      const uniqueRooms = Array.from(targetRooms).filter(Boolean);
      if (uniqueRooms.length > 0) {
        socket.to(uniqueRooms).emit('receive_message', messageData);
      }
    }

    // Disparar Notificación Push a teléfonos móviles en segundo plano (PWA / App Móvil)
    try {
      const remitente = messageData.user || messageData.remitente || 'Compañero';
      const textoMsg = (messageData.text || messageData.mensaje || messageData.msg || 'Nuevo mensaje recibido').substring(0, 140);
      const pushTitle = toTarget.toLowerCase() === 'todos' 
        ? `Mensaje general de ${remitente}`
        : (group?.nombre ? `${remitente} en ${group.nombre}` : `Mensaje de ${remitente}`);

      const pushPayload = {
        title: pushTitle,
        body: textoMsg,
        icon: '/LOGO_IBRO_TRANSPARENTE.png',
        badge: '/favicon.svg',
        vibrate: [200, 100, 200],
        tag: `chat-${toTarget}`,
        renotify: true,
        data: {
          url: `/?mod=chat&target=${encodeURIComponent(remitente)}`,
          type: 'chat',
          sender: remitente,
          to: toTarget,
          timestamp: Date.now()
        }
      };

      if (toTarget.toLowerCase() === 'todos') {
        pushNotificationService.sendNotificationToAll(pushPayload, remitente).catch(e => console.error('[send_message push all]', e.message));
      } else if (group && group.integrantes) {
        pushNotificationService.sendNotificationToGroup(group.integrantes, pushPayload, remitente).catch(e => console.error('[send_message push group]', e.message));
      } else {
        pushNotificationService.sendNotificationToUser(toTarget, pushPayload).catch(e => console.error('[send_message push user]', e.message));
      }
    } catch (pushErr) {
      console.error('[send_message] Error enviando push:', pushErr.message);
    }
  });

  socket.on('send_nudge', async (data) => {
    if (!data || !data.to) return;
    data.user = socket.data.authUser.user; // anti-suplantación del remitente
    const toTarget = String(data.to).trim();
    if (toTarget.toLowerCase() === 'todos') {
      socket.broadcast.emit('receive_nudge', data);
      return;
    }

    const targetRooms = new Set();
    targetRooms.add(toTarget);
    targetRooms.add(toTarget.toLowerCase());

    try {
      const group = await prisma.chatGroup.findFirst({
        where: { id: toTarget }
      });
      if (group && group.integrantes) {
        const members = Array.isArray(group.integrantes) ? group.integrantes : [];
        members.forEach(item => {
          const uName = typeof item === 'string' ? item : (item.user || item.username || item.id);
          if (uName && String(uName).toLowerCase() !== String(data.user || '').toLowerCase()) {
            targetRooms.add(String(uName).trim());
            targetRooms.add(String(uName).trim().toLowerCase());
          }
        });
      }
    } catch (e) {
      console.error('[send_nudge] Group routing error:', e.message);
    }

    if (data.user) {
      targetRooms.delete(String(data.user).trim());
      targetRooms.delete(String(data.user).trim().toLowerCase());
    }

    const uniqueRooms = Array.from(targetRooms).filter(Boolean);
    if (uniqueRooms.length > 0) {
      socket.to(uniqueRooms).emit('receive_nudge', data);
    }
  });

  socket.on('typing', (data) => {
     if (data && data.to) {
         data.user = socket.data.authUser.user;
         socket.to(data.to).emit('typing', data);
     }
  });

  socket.on('message_reaction', (data) => {
     if (!data) return;
     data.user = socket.data.authUser.user;
     if (data.to === 'Todos') {
         socket.broadcast.emit('message_reaction', data);
     } else if (data.to) {
         socket.to(data.to).emit('message_reaction', data);
     }
  });

  socket.on('disconnect', async () => {
    console.log(`[Socket.io] Client disconnected: ${socket.id}`);
    if (onlineUsers.has(socket.id)) {
        const username = onlineUsers.get(socket.id);
        onlineUsers.delete(socket.id);
        broadcastOnlineUsers();
        
        // Comprobar si el usuario tiene otras conexiones activas
        const isStillOnline = Array.from(onlineUsers.values()).some(u => u && u.toLowerCase() === username.toLowerCase());
        if (!isStillOnline) {
            try {
                // Si el usuario tiene una jornada laboral activa en campo, permanece operativo (no apagar isOnline)
                const activeJornada = await prisma.jornadaLaboral.findFirst({
                    where: {
                        usuario: { user: { equals: username, mode: 'insensitive' } },
                        estado: { in: ['Iniciada', 'En Pausa', 'En Ruta'] }
                    }
                });
                if (!activeJornada) {
                    const uObj = await prisma.user.findFirst({
                        where: { user: { equals: username, mode: 'insensitive' } },
                        select: { id: true }
                    });
                    await prisma.user.updateMany({
                        where: { user: { equals: username, mode: 'insensitive' } },
                        data: { isOnline: false }
                    });
                    if (uObj) {
                        await prisma.auditoriaSesion.updateMany({
                            where: {
                                userId: uObj.id,
                                estado: { in: ['EN_LINEA', 'INACTIVO'] }
                            },
                            data: {
                                estado: 'DESCONECTADO',
                                fechaFin: new Date(),
                                tabStatus: 'DESCONECTADO'
                            }
                        }).catch(() => {});
                    }
                    broadcastUpdate('DB_UPDATE');
                }
            } catch (err) {
                console.error("Error setting isOnline false:", err);
            }
        }
    }
  });
});

// Reconciliador periódico de presencia y sesiones reales (evita usuarios fantasmas "en línea")
async function reconcileOnlineStatus() {
  try {
    const activeSocketUsers = Array.from(new Set(Array.from(onlineUsers.values()).map(u => String(u || '').toLowerCase().trim()))).filter(Boolean);
    const staleUsers = await prisma.user.findMany({
      where: {
        isOnline: true,
        user: { notIn: activeSocketUsers }
      },
      select: { id: true, user: true }
    });

    for (const u of staleUsers) {
      const activeJornada = await prisma.jornadaLaboral.findFirst({
        where: {
          usuarioId: u.id,
          estado: { in: ['Iniciada', 'En Pausa', 'En Ruta'] }
        }
      });
      if (activeJornada) continue;

      await prisma.user.update({
        where: { id: u.id },
        data: { isOnline: false }
      });
      await prisma.auditoriaSesion.updateMany({
        where: {
          userId: u.id,
          estado: { in: ['EN_LINEA', 'INACTIVO'] }
        },
        data: {
          estado: 'DESCONECTADO',
          fechaFin: new Date(),
          tabStatus: 'DESCONECTADO'
        }
      }).catch(() => {});
    }
    if (staleUsers.length > 0) {
      broadcastUpdate('DB_UPDATE');
    }
  } catch (e) {
    console.warn('[RECONCILE] Error reconciliando presencia:', e?.message);
  }
}

// GET /api/health: Verificación de salud y estado de la base de datos
app.get('/api/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const mem = process.memoryUsage();
    res.json({
      status: 'ok',
      database: 'connected',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      memory: {
        rssMB: Math.round(mem.rss / 1024 / 1024),
        heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
        externalMB: Math.round(mem.external / 1024 / 1024),
        arrayBuffersMB: Math.round((mem.arrayBuffers || 0) / 1024 / 1024)
      }
    });
  } catch (err) {
    console.error('[HealthCheck] Fallo conexión a base de datos:', err.message);
    res.status(503).json({
      status: 'degraded',
      database: 'disconnected',
      error: 'Fallo al verificar conexión con la base de datos'
    });
  }
});

// Middleware global de errores HTTP: preserva siempre cabeceras CORS en errores 4xx/5xx
app.use((err, req, res, next) => {
  const requestOrigin = req.headers?.origin;
  if (!res.headersSent && requestOrigin && corsOriginChecker.isAllowed(requestOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.vary('Origin');
  }
  if (res.headersSent) {
    return next(err);
  }
  const statusCode = Number(err?.status || err?.statusCode) || 500;
  console.error('[Express Error Handler]', req.method, req.originalUrl, err?.message || err);
  return res.status(statusCode).json({
    error: err?.expose ? err.message : 'Error interno procesando la solicitud.',
    code: err?.code || 'INTERNAL_ERROR'
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    verifySmtpConnection();
    // Ejecutar limpieza inicial y programar cada 2 minutos
    reconcileOnlineStatus();
    setInterval(reconcileOnlineStatus, 120000);
  });

  // Apagado ordenado (Graceful Shutdown) para SIGTERM y SIGINT
  const gracefulShutdown = async (signal) => {
    console.log(`\n[Server] Recibida señal ${signal}. Cerrando servidor HTTP y conexiones...`);
    server.close(async () => {
      console.log('[Server] Servidor HTTP y Socket.io cerrados.');
      try {
        await prisma.$disconnect();
        console.log('[Server] Conexión de Prisma desconectada exitosamente.');
      } catch (e) {
        console.error('[Server] Error al desconectar Prisma:', e.message);
      }
      process.exit(0);
    });

    // Timeout de seguridad en caso de conexiones colgadas
    setTimeout(() => {
      console.error('[Server] Forzando cierre del proceso tras 10 segundos.');
      process.exit(1);
    }, 10000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = { app, server, prisma };

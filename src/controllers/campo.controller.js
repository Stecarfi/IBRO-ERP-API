const prisma = require('../prisma');
const { nextClienteExternoCodigo } = require('../utils/campoCodeGenerator');
const jornadaService = require('../services/campo/jornada.service');
const trackingService = require('../services/campo/tracking.service');
const visitasService = require('../services/campo/visitas.service');
const productividadService = require('../services/campo/productividad.service');
const actividadesService = require('../services/campo/actividades.service');
const evidenciasService = require('../services/campo/evidencias.service');
const reportesService = require('../services/campo/reportes.service');
const evaluacionesCampoService = require('../services/campo/evaluacionesCampo.service');
const operacionExternaService = require('../services/campo/operacionExterna.service');
const auditoriaService = require('../services/auditoria.service');
const {
  iniciarJornadaSchema,
  pausaJornadaSchema,
  reanudarJornadaSchema,
  finalizarJornadaSchema,
  pingUbicacionSchema,
  batchUbicacionesSchema,
  checkInVisitaSchema,
  checkOutVisitaSchema,
  prospectoCampoSchema,
  programarVisitaSchema,
  geocercaSchema,
  zonaComercialSchema
} = require('../validators/campo.validators');

// Helpers de zona horaria oficial Colombia (America/Bogota / UTC-5)
const parseColombiaDateTime = (fechaStr, horaStr) => {
  if (horaStr instanceof Date && !isNaN(horaStr.getTime())) {
    return horaStr;
  }
  if (typeof horaStr === 'string') {
    const s = horaStr.trim();
    if (s.endsWith('Z') || (s.includes('T') && (s.includes('+') || s.includes('-')))) {
      const d = new Date(s);
      if (!isNaN(d.getTime())) return d;
    }
  }

  let f = fechaStr;
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
  } else if (f instanceof Date) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(f);
  } else if (typeof f === 'string') {
    if (f.includes('T')) f = f.split('T')[0];
    f = f.trim();
  }

  let h = horaStr;
  if (!h || (typeof h !== 'string' && !(h instanceof Date))) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Bogota',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date());
    const hh = parts.find(p => p.type === 'hour')?.value || '12';
    const mm = parts.find(p => p.type === 'minute')?.value || '00';
    h = `${hh}:${mm}`;
  } else if (h instanceof Date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Bogota',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(h);
    const hh = parts.find(p => p.type === 'hour')?.value || '12';
    const mm = parts.find(p => p.type === 'minute')?.value || '00';
    h = `${hh}:${mm}`;
  } else if (typeof h === 'string') {
    h = h.trim();
    if (h.includes('T')) {
      h = h.split('T')[1].replace(/Z|[+-].*$/, '');
    }
  }

  let isPM = false;
  let isAM = false;
  if (typeof h === 'string') {
    if (/pm/i.test(h)) isPM = true;
    if (/am/i.test(h)) isAM = true;
    h = h.replace(/[^\d:]/g, '');
  }

  const [rawH, rawM, rawS] = String(h).split(':');
  let intH = parseInt(rawH, 10) || 0;
  const intM = parseInt(rawM, 10) || 0;
  const intS = parseInt(rawS, 10) || 0;

  if (isPM && intH < 12) intH += 12;
  if (isAM && intH === 12) intH = 0;

  const hPad = String(intH).padStart(2, '0');
  const mPad = String(intM).padStart(2, '0');
  const sPad = String(intS).padStart(2, '0');

  return new Date(`${f}T${hPad}:${mPad}:${sPad}-05:00`);
};

const getFechaColombia = (date = new Date()) => {
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
};

const getHoraColombia = (date = new Date()) => {
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Bogota',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(d);
  const h = parts.find(p => p.type === 'hour')?.value || '00';
  const m = parts.find(p => p.type === 'minute')?.value || '00';
  return `${h}:${m}`;
};

const formatHoraColombia = (dateVal) => {
  if (!dateVal) return '--:--';
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return '--:--';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(d);
};

const getColombiaDayBounds = (date = new Date()) => {
  const d = date instanceof Date ? date : new Date(date);
  const colombiaStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
  const startOfDay = new Date(`${colombiaStr}T00:00:00-05:00`);
  const endOfDay = new Date(`${colombiaStr}T23:59:59.999-05:00`);
  return { startOfDay, endOfDay, colombiaStr };
};

let _lastAutoCierreTs = 0;
const AUTO_CIERRE_THROTTLE_MS = 60000;
const _movimientosDiaInFlight = new Map();
const _movimientosDiaCache = new Map();
const MOVIMIENTOS_DIA_CACHE_TTL_MS = 2500;

const autoCerrarJornadasVencidas = async (prismaInstance) => {
  try {
    const nowMs = Date.now();
    if (process.env.NODE_ENV !== 'test' && (nowMs - _lastAutoCierreTs) < AUTO_CIERRE_THROTTLE_MS) {
      return;
    }
    _lastAutoCierreTs = nowMs;
    const ahora = new Date();
    const { startOfDay } = getColombiaDayBounds(ahora);

    // Cierre estricto e irrevocable de cualquier turno de días anteriores que haya quedado abierto
    await prismaInstance.jornadaLaboral.updateMany({
      where: {
        horaFin: null,
        horaInicio: { lt: startOfDay },
        estado: { in: ['Iniciada', 'En Pausa', 'En Ruta', 'Activa'] }
      },
      data: {
        estado: 'Cierre Automatico',
        horaFin: startOfDay,
        observaciones: 'Cierre automático por cambio de fecha calendario (Auditoría)'
      }
    });
  } catch (err) {
    console.warn('[autoCerrarJornadasVencidas] Advertencia en auto-cierre:', err?.message);
  }
};

class CampoController {
  // Helper de permisos del Delegado de Gerencia (centralizado en security/permissions.js, sin usuarios quemados)
  esDelegado(user) {
    const { isSupervisorOrDelegado } = require('../security/permissions');
    return isSupervisorOrDelegado(user, user?.role);
  }

  // Helper de permisos de Comercial en Campo (estrictamente por atributo del usuario)
  esComercial(user) {
    if (!user) return false;
    return user.esComercialCampo === true || user.esComercialCampo === 'true';
  }

  // Helper de auditoría inmutable
  async registrarAuditoria(userId, action, recordDetails, shadowingData = null, req = null) {
    _movimientosDiaCache.clear();
    try {
      const ip = req?.ip || req?.headers?.['x-forwarded-for'] || '127.0.0.1';
      await prisma.auditoria.create({
        data: {
          userId,
          fecha: new Date(),
          action,
          modulo: 'operaciones_campo',
          recordDetails: typeof recordDetails === 'object' ? JSON.stringify(recordDetails) : String(recordDetails),
          shadowingData: {
            ip,
            ...(typeof shadowingData === 'object' && shadowingData !== null ? shadowingData : { meta: shadowingData })
          },
          hash: Buffer.from(`${Date.now()}_${action}_${userId}`).toString('base64')
        }
      });
    } catch (e) {
      console.error('[Auditoria Error]', e.message);
    }
  }

  // Helper para devolver mensajes de error amigables sin volcar JSON técnico
  formatearError(err, mensajePorDefecto = 'Error al procesar la solicitud.') {
    const list = err?.issues || err?.errors;
    if (list && Array.isArray(list)) {
      const items = list.map(e => {
        const campo = e.path && e.path.length > 0 ? `El campo '${e.path.join('.')}'` : 'La solicitud';
        if (e.code === 'invalid_type' && e.received === 'undefined') {
          return `${campo} es requerido.`;
        }
        return e.message || 'Dato inválido.';
      });
      return items.join(' ');
    }
    if (typeof err?.message === 'string') {
      if (err.message.startsWith('[') && err.message.includes('invalid_type')) {
        return 'Los datos suministrados son incompletos o inválidos.';
      }
      return err.message;
    }
    return mensajePorDefecto;
  }

  // --- JORNADA ---
  async iniciarJornada(req, res) {
    try {
      const parsed = iniciarJornadaSchema.parse(req.body || {});
      const result = await jornadaService.iniciarJornada(req.user.id, parsed);
      if (!result.success) {
        return res.status(400).json(result);
      }

      const parsedLat = parsed.lat !== null && parsed.lat !== undefined ? parseFloat(parsed.lat) : NaN;
      const parsedLng = parsed.lng !== null && parsed.lng !== undefined ? parseFloat(parsed.lng) : NaN;
      const hasValidCoords = Number.isFinite(parsedLat) && Number.isFinite(parsedLng) && (parsedLat !== 0 || parsedLng !== 0);

      await prisma.user.update({
        where: { id: req.user.id },
        data: {
          isOnline: true,
          ...(hasValidCoords ? { lat: parsedLat, lng: parsedLng } : {}),
          lastLocationUpdate: Date.now()
        }
      });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_JORNADA_UPDATE', {
          accion: 'INICIO',
          usuarioId: req.user.id,
          usuarioNombre: `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user,
          jornada: result.jornada,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_JORNADA_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_JORNADA_INICIO', {
        jornadaId: result.jornada.id,
        lat: parsed.lat,
        lng: parsed.lng
      });

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err, 'No fue posible iniciar el turno laboral.') });
    }
  }

  async iniciarPausa(req, res) {
    try {
      const parsed = pausaJornadaSchema.parse(req.body || {});
      const result = await jornadaService.iniciarPausa(req.user.id, parsed);
      if (!result.success) return res.status(400).json(result);

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_JORNADA_UPDATE', {
          accion: 'PAUSA',
          usuarioId: req.user.id,
          tipo: parsed.tipo,
          timestamp: Date.now()
        });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_JORNADA_PAUSA', parsed);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err, 'No fue posible pausar la jornada.') });
    }
  }

  async reanudarPausa(req, res) {
    try {
      const parsed = reanudarJornadaSchema.parse(req.body || {});
      const result = await jornadaService.reanudarPausa(req.user.id, parsed);
      if (!result.success) return res.status(400).json(result);

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_JORNADA_UPDATE', {
          accion: 'REANUDAR',
          usuarioId: req.user.id,
          timestamp: Date.now()
        });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_JORNADA_REANUDAR', parsed);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err, 'No fue posible reanudar la jornada.') });
    }
  }

  async finalizarJornada(req, res) {
    try {
      const parsed = finalizarJornadaSchema.parse(req.body || {});
      const result = await jornadaService.finalizarJornada(req.user.id, parsed);
      if (!result.success) return res.status(400).json(result);

      await prisma.user.update({
        where: { id: req.user.id },
        data: {
          isOnline: false,
          lastLocationUpdate: Date.now()
        }
      });

      const io = req.app?.get ? req.app.get('io') : null;

      // Si al finalizar la jornada el asesor envía observación de su ruta del día y/o solicita cambiar su estado a Finalizada
      const rutaIdCierre = req.body?.rutaId || null;
      const obsRutaDia = (req.body?.observacionRuta || req.body?.observacionCierreRuta || '').trim();
      const finalizarRutaAlCerrarJornada = req.body?.finalizarRuta !== undefined ? Boolean(req.body.finalizarRuta) : true;
      let rutaActualizadaEnCierre = null;

      if (rutaIdCierre && (obsRutaDia || finalizarRutaAlCerrarJornada)) {
        try {
          if (finalizarRutaAlCerrarJornada) {
            const resRuta = await actividadesService.actualizarEstado(req.user.id, rutaIdCierre, {
              estado: 'Finalizada',
              accion: 'CIERRE_RUTA',
              observacionGeneral: obsRutaDia || parsed.observaciones || 'Jornada finalizada. Solicitud de cierre de ruta enviada para aprobación del Delegado.',
              comentario: obsRutaDia || parsed.observaciones || 'Jornada finalizada. Solicitud de cierre de ruta enviada para aprobación del Delegado.'
            });
            if (resRuta?.success) rutaActualizadaEnCierre = resRuta.actividad;
          } else if (obsRutaDia) {
            const resCom = await actividadesService.agregarComentario(req.user.id, rutaIdCierre, obsRutaDia, {
              esDelegado: false,
              solicitarCierre: false
            });
            if (resCom?.success) rutaActualizadaEnCierre = resCom.actividad;
          }

          if (io && rutaActualizadaEnCierre) {
            io.emit('CAMPO_RUTA_UPDATE', { accion: 'CIERRE_RUTA', ruta: rutaActualizadaEnCierre, observacionCierre: obsRutaDia });
            io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ESTADO', actividad: rutaActualizadaEnCierre, tarea: rutaActualizadaEnCierre });
          }
        } catch (errRutaCierre) {
          console.warn('[finalizarJornada] Error actualizando ruta al finalizar jornada:', errRutaCierre?.message);
        }
      }

      if (io) {
        io.emit('CAMPO_JORNADA_UPDATE', {
          accion: 'FIN',
          usuarioId: req.user.id,
          usuarioNombre: `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user,
          jornada: result.jornada,
          rutaActualizada: rutaActualizadaEnCierre,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_JORNADA_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_JORNADA_FIN', {
        jornadaId: parsed.jornadaId,
        tiempoTotalMin: result.jornada?.tiempoTotalMin,
        distanciaKm: result.jornada?.distanciaKm,
        rutaIdCierre,
        observacionRuta: obsRutaDia || undefined
      });

      res.json({ ...result, rutaActualizada: rutaActualizadaEnCierre });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err, 'No fue posible finalizar la jornada laboral.') });
    }
  }

  async getJornadaActiva(req, res) {
    try {
      const jornada = await jornadaService.getJornadaActiva(req.user.id);
      res.json({ jornada });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- TELEMETRÍA Y TRACKING ---
  async pingUbicacion(req, res) {
    try {
      const parsed = pingUbicacionSchema.parse(req.body);
      const io = req.app?.get('io');
      const breadcrumb = await trackingService.registrarPing(req.user.id, parsed, io);
      _movimientosDiaCache.clear();
      res.json({ success: true, breadcrumb });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async batchUbicaciones(req, res) {
    try {
      const parsed = batchUbicacionesSchema.parse(req.body);
      const io = req.app?.get('io');
      const result = await trackingService.registrarBatch(req.user.id, parsed.puntos, io);
      _movimientosDiaCache.clear();
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async getHistorialRecorrido(req, res) {
    try {
      const { usuarioId } = req.params;
      const { fecha } = req.query;
      const historial = await trackingService.getHistorialRecorrido(usuarioId || req.user.id, fecha);
      res.json(historial);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getUltimasUbicaciones(req, res) {
    try {
      const ubicaciones = await trackingService.getUltimasUbicacionesPersonal();
      res.json({ success: true, ubicaciones });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- VISITAS Y COMERCIAL ---
  async programarVisita(req, res) {
    try {
      const parsed = programarVisitaSchema.parse(req.body);
      const visita = await visitasService.programarVisita(req.user.id, parsed);

      await this.registrarAuditoria(req.user.id, 'CAMPO_VISITA_PROGRAMADA', {
        visitaId: visita.id,
        clienteId: parsed.clienteId,
        prospectoId: parsed.prospectoId
      });

      res.status(201).json({ success: true, visita });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async getAgenda(req, res) {
    try {
      const { fecha, usuarioId } = req.query;
      const esDel = this.esDelegado(req.user);
      const targetUserId = esDel ? (usuarioId && usuarioId !== 'TODOS' ? usuarioId : null) : req.user.id;
      const visitas = await visitasService.getAgendaUsuario(targetUserId, fecha, esDel);
      res.json(visitas);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async checkInVisita(req, res) {
    try {
      const parsed = checkInVisitaSchema.parse(req.body);
      const io = req.app?.get('io');
      const result = await visitasService.checkIn(req.user.id, parsed, io);
      if (!result.success) return res.status(400).json(result);

      await this.registrarAuditoria(req.user.id, 'CAMPO_VISITA_CHECKIN', {
        visitaId: parsed.visitaId,
        distanciaMetros: result.distanciaMetros,
        alertaDesviacion: result.alertaDesviacion
      });

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async checkOutVisita(req, res) {
    try {
      const parsed = checkOutVisitaSchema.parse(req.body);
      const io = req.app?.get ? req.app.get('io') : null;
      const evidencias = req.body.evidencias || req.body.fotosEvidencia || req.body.adjuntos || parsed.evidencias || [];
      const result = await visitasService.checkOut(req.user.id, {
        ...parsed,
        resultadoResumen: parsed.resultadoResumen || req.body.observaciones || req.body.resultadoVisita || 'Visita finalizada',
        resultadoVisita: parsed.resultadoVisita || req.body.resultadoVisita || 'Visita finalizada',
        observaciones: parsed.observaciones || req.body.observaciones || parsed.resultadoResumen || 'Visita finalizada',
        compromisos: parsed.compromisos || req.body.compromisos || '',
        evidencias: Array.isArray(evidencias) ? evidencias : (evidencias ? [evidencias] : [])
      }, io);
      if (!result.success) return res.status(400).json(result);

      await this.registrarAuditoria(req.user.id, 'CAMPO_VISITA_CHECKOUT', {
        visitaId: parsed.visitaId,
        duracionMin: result.visita ? result.visita.duracionMin : 0
      });

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async crearProspecto(req, res) {
    try {
      const parsed = prospectoCampoSchema.parse(req.body);
      const prospecto = await visitasService.crearProspecto(req.user.id, parsed);

      await this.registrarAuditoria(req.user.id, 'CAMPO_PROSPECTO_CREADO', {
        prospectoId: prospecto.id,
        nombre: prospecto.nombreComercial
      });

      res.json({ success: true, prospecto });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async getProspectos(req, res) {
    try {
      const prospectos = await prisma.prospectoCampo.findMany({
        where: req.user.roleId === '1' ? {} : { creadoPorId: req.user.id },
        orderBy: { fechaCreacion: 'desc' }
      });
      res.json(prospectos);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async convertirProspecto(req, res) {
    try {
      const { id } = req.params;
      const cliente = await visitasService.convertirACliente(id, req.user.id);

      await this.registrarAuditoria(req.user.id, 'CAMPO_PROSPECTO_CONVERTIDO', {
        prospectoId: id,
        clienteId: cliente.id
      });

      res.json({ success: true, cliente });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // --- PRODUCTIVIDAD ---
  async getDashboardProductividad(req, res) {
    try {
      const { periodo, usuarioId } = req.query;
      // Los asesores solo pueden ver sus propios indicadores; Gerencia/Dirección pueden ver global o filtrar
      const targetUser = (req.user.roleId === '1' || req.user.cargo?.toLowerCase().includes('gerenc') || req.user.cargo?.toLowerCase().includes('director'))
        ? usuarioId
        : req.user.id;

      const data = await productividadService.getDashboardProductividad(periodo, targetUser);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getRanking(req, res) {
    try {
      const { periodo } = req.query;
      const ranking = await productividadService.getRankingComercialCampo(periodo);
      res.json(ranking);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- GEOCERCAS Y ZONAS ---
  async getGeocercas(req, res) {
    try {
      const geocercas = await prisma.geocerca.findMany({
        where: { activo: true },
        include: { zona: true }
      });
      res.json(geocercas);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async crearGeocerca(req, res) {
    try {
      const parsed = geocercaSchema.parse(req.body);
      const geocerca = await prisma.geocerca.create({ data: parsed });
      res.json({ success: true, geocerca });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  async getZonas(req, res) {
    try {
      const zonas = await prisma.zonaComercial.findMany({
        where: { activo: true },
        include: { asignaciones: { include: { usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true, foto: true, roleId: true } } } } }
      });
      res.json(zonas);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async crearZona(req, res) {
    try {
      const parsed = zonaComercialSchema.parse(req.body);
      const zona = await prisma.zonaComercial.create({ data: parsed });
      res.json({ success: true, zona });
    } catch (err) {
      res.status(400).json({ error: this.formatearError(err) });
    }
  }

  // --- 3. ACTIVIDADES DEL DÍA ---
  async getActividades(req, res) {
    try {
      const result = await actividadesService.listarActividades(req.user.id, req.query, req.user.role, req.user);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async crearActividad(req, res) {
    try {
      const result = await actividadesService.crearActividad(req.user.id, req.body);
      if (!result.success) return res.status(400).json(result);

      await this.registrarAuditoria(req.user.id, 'CAMPO_ACTIVIDAD_CREAR', {
        actividadId: result.actividad.id,
        titulo: req.body.titulo
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'CREAR', actividad: result.actividad, tarea: result.actividad });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'CREAR', tarea: result.actividad, actividad: result.actividad });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarEstadoActividad(req, res) {
    try {
      const { id } = req.params;
      const result = await actividadesService.actualizarEstado(req.user.id, id, req.body);
      if (!result.success) return res.status(400).json(result);

      await this.registrarAuditoria(req.user.id, 'CAMPO_ACTIVIDAD_ESTADO', {
        actividadId: id,
        nuevoEstado: req.body.estado
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ESTADO', actividad: result.actividad, tarea: result.actividad });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'ESTADO', tarea: result.actividad, actividad: result.actividad });
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'ESTADO', ruta: result.actividad });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async agregarComentarioActividad(req, res) {
    try {
      const { id } = req.params;
      const textoComentario = (req.body?.texto || req.body?.comentario || req.body?.observacion || '').trim();
      const actPrev = await prisma.actividadCampo.findUnique({ where: { id }, select: { usuarioId: true } }).catch(() => null);
      const esComentarioDeDelegado = Boolean(
        req.body?.rol === 'delegado' ||
        (this.esDelegado(req.user) && actPrev && String(actPrev.usuarioId) !== String(req.user.id))
      );

      const result = await actividadesService.agregarComentario(req.user.id, id, textoComentario, {
        esDelegado: esComentarioDeDelegado,
        solicitarCierre: Boolean(req.body?.solicitarCierre),
        nuevoEstado: req.body?.nuevoEstado || req.body?.estado || null
      });
      if (!result.success) return res.status(400).json(result);

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'COMENTARIO', actividad: result.actividad, tarea: result.actividad });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'COMENTARIO', tarea: result.actividad, actividad: result.actividad });
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'COMENTARIO', ruta: result.actividad });
        io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
      }

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // --- 4. EVIDENCIAS MULTIMEDIA ---
  async getEvidencias(req, res) {
    try {
      const result = await evidenciasService.listarEvidencias(req.user.id, req.query, req.user.role, req.user);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async registrarEvidencia(req, res) {
    try {
      const result = await evidenciasService.registrarEvidencia(req.user.id, req.body);
      if (!result.success) return res.status(400).json(result);

      await this.registrarAuditoria(req.user.id, 'CAMPO_EVIDENCIA_CARGAR', {
        evidenciaId: result.evidencia.id,
        tipo: req.body.tipo,
        visitaId: req.body.visitaId
      });

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // --- 5. SEGUIMIENTO CONTINUO ---
  async getSeguimientos(req, res) {
    try {
      const result = await evidenciasService.listarSeguimientos(req.user.id, req.query, req.user.role, req.user);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- 8. REPORTES OPERATIVOS CONSOLIDADOS ---
  async getReportes(req, res) {
    try {
      const result = await reportesService.generarReporte(req.user.id, req.query, req.user.role, req.user);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- 9. DELEGADO DE GERENCIA Y EVALUACIÓN DE DESEMPEÑO COMERCIAL ---
  async getDashboardDelegado(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Acceso restringido: Función exclusiva para el Delegado de Gerencia.' });
      }
      const data = await evaluacionesCampoService.getTableroDelegado(req.query.periodo);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getIndicadoresComercial(req, res) {
    try {
      const requestedId = req.params.usuarioId || req.query.usuarioId;
      let targetUserId = req.user.id;

      if (this.esDelegado(req.user)) {
        targetUserId = requestedId || req.user.id;
      } else {
        // Los cargos comerciales de campo (67, 68, 69) únicamente pueden consultar sus propios indicadores
        if (requestedId && requestedId !== req.user.id) {
          return res.status(403).json({ error: 'Acceso denegado: Solo puede visualizar sus propios indicadores comerciales.' });
        }
        targetUserId = req.user.id;
      }

      const data = await evaluacionesCampoService.calcularIndicadoresComercial(targetUserId, req.query.periodo);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async guardarEvaluacion(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Operación denegada: Solo el Delegado de Gerencia tiene facultades para calificar y emitir evaluaciones.' });
      }

      const usuarioIdEvaluado = req.body.usuarioId || req.body.comercialId || req.body.evaluadoId;
      if (!usuarioIdEvaluado) {
        return res.status(400).json({ error: 'Debe especificar el usuario a evaluar (usuarioId, comercialId o evaluadoId).' });
      }

      const evaluacion = await evaluacionesCampoService.guardarEvaluacion(req.user.id, {
        ...req.body,
        usuarioId: usuarioIdEvaluado
      });

      await this.registrarAuditoria(req.user.id, 'CAMPO_EVALUACION_EMITIDA', {
        evaluacionId: evaluacion.id,
        usuarioEvaluadoId: usuarioIdEvaluado,
        periodo: evaluacion.periodo,
        calificacionGeneral: evaluacion.calificacionGeneral,
        estadoCumplimiento: evaluacion.estadoCumplimiento
      }, {
        evaluadorNombre: `${req.user.nombre} ${req.user.apellido}`,
        accion: 'Calificación y Aprobación de Indicadores'
      }, req);

      res.status(201).json({ success: true, evaluacion });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async getHistorialEvaluaciones(req, res) {
    try {
      let requestedId = req.params.usuarioId || req.query.usuarioId;
      if (requestedId === 'historial') requestedId = req.query.usuarioId || null;
      let targetUserId = null;

      if (this.esDelegado(req.user)) {
        targetUserId = requestedId || null;
      } else {
        targetUserId = req.user.id;
      }

      const evaluaciones = await evaluacionesCampoService.getHistorialEvaluaciones(targetUserId, req.query.periodo);
      res.json(evaluaciones);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- 10. NOVEDADES Y SEGUIMIENTO DEL DELEGADO DE GERENCIA ---
  async crearNovedadDelegado(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede registrar novedades de supervisión.' });
      }

      const usuarioId = req.body.usuarioId || req.body.comercialId;
      if (!usuarioId) {
        return res.status(400).json({ error: 'Debe especificar el asesor o colaborador comercial involucrado.' });
      }

      const adjuntos = req.body.adjuntos || req.body.evidencias || [];
      const novedad = await evaluacionesCampoService.crearNovedadDelegado(req.user.id, {
        ...req.body,
        usuarioId,
        gravedad: req.body.prioridad || req.body.gravedad || 'Normal',
        metadata: {
          ...(typeof req.body.metadata === 'object' && req.body.metadata !== null ? req.body.metadata : {}),
          adjuntos: Array.isArray(adjuntos) ? adjuntos : (adjuntos ? [adjuntos] : [])
        }
      });

      await this.registrarAuditoria(req.user.id, 'CAMPO_NOVEDAD_DELEGADO_CREADA', {
        novedadId: novedad.id,
        usuarioId,
        tipo: req.body.tipo,
        titulo: req.body.titulo
      }, {
        delegadoNombre: `${req.user.nombre} ${req.user.apellido}`
      }, req);

      // Generar notificación en la campana del asesor para que al hacer clic vaya directo a la acción
      try {
        const esPresupuesto = String(req.body?.metadata?.modulo || '').toUpperCase() === 'PRESUPUESTO';
        const delegadoNom = `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user || 'Control Gerencial';
        const nuevaNotif = await prisma.notificacion.create({
          data: {
            id: `NOTIF-NOV-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
            paraId: String(usuarioId),
            titulo: esPresupuesto
              ? `Seguimiento de Presupuesto: ${req.body.titulo || 'Observación Gerencial'}`
              : `Comunicado de Control Gerencial: ${req.body.titulo || 'Nueva Directriz'}`,
            mensaje: String(req.body.descripcion || '').trim(),
            de: delegadoNom,
            tipo: esPresupuesto ? 'novedad_presupuesto' : 'novedad_delegado',
            fecha: new Date(),
            leida: false,
            targetModule: 'comercial_campo'
          }
        });
        const ioNotif = req.app?.get ? req.app.get('io') : null;
        if (ioNotif) {
          ioNotif.emit('notificacion:nueva', nuevaNotif);
        }
      } catch (eNotif) {}

      if (this._bootstrapGerencialCache) this._bootstrapGerencialCache.clear();
      if (this._bootstrapComercialCache) this._bootstrapComercialCache.clear();

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_NOVEDAD_UPDATE', { accion: 'CREAR', novedad, usuarioId, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_NOVEDAD_UPDATE', timestamp: Date.now() });
      }

      res.status(201).json({ success: true, novedad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async getNovedadesComercial(req, res) {
    try {
      const targetUserId = req.params.usuarioId || req.query.usuarioId || null;

      if (!targetUserId) {
        // En ControlGerencial, se solicitan todas las novedades del equipo
        const novedades = await evaluacionesCampoService.getNovedadesComercial(null);
        return res.json({ success: true, novedades });
      }

      if (!this.esDelegado(req.user) && req.user.id !== targetUserId) {
        return res.status(403).json({ error: 'Acceso denegado.' });
      }

      const novedades = await evaluacionesCampoService.getNovedadesComercial(targetUserId);
      res.json({ success: true, novedades });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async actualizarEstadoNovedad(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Operación restringida al Delegado de Gerencia.' });
      }

      const { id } = req.params;
      const { estado, accionCorrectiva } = req.body;
      const actualizada = await evaluacionesCampoService.actualizarEstadoNovedad(id, estado, accionCorrectiva);

      if (this._bootstrapGerencialCache) this._bootstrapGerencialCache.clear();
      if (this._bootstrapComercialCache) this._bootstrapComercialCache.clear();

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_NOVEDAD_UPDATE', { accion: 'ESTADO', novedad: actualizada, usuarioId: actualizada?.usuarioId, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_NOVEDAD_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, novedad: actualizada });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarNovedad(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede modificar novedades.' });
      }
      const { id } = req.params;
      const { titulo, descripcion, tipo, gravedad, prioridad, fechaCompromiso, accionCorrectiva, estado } = req.body;

      const novedad = await prisma.novedadDelegadoCampo.update({
        where: { id },
        data: {
          ...(titulo ? { titulo } : {}),
          ...(descripcion ? { descripcion } : {}),
          ...(tipo ? { tipo } : {}),
          ...(gravedad || prioridad ? { gravedad: gravedad || prioridad } : {}),
          ...(fechaCompromiso !== undefined ? { fechaCompromiso: fechaCompromiso ? new Date(fechaCompromiso) : null } : {}),
          ...(accionCorrectiva !== undefined ? { accionCorrectiva } : {}),
          ...(estado ? { estado } : {})
        },
        include: {
          delegado: { select: { id: true, nombre: true, apellido: true } },
          usuario: { select: { id: true, nombre: true, apellido: true } }
        }
      });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_NOVEDAD_UPDATE', { accion: 'ACTUALIZAR', novedad, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_NOVEDAD_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, novedad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarNovedad(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar novedades.' });
      }
      const { id } = req.params;
      await prisma.novedadDelegadoCampo.delete({ where: { id } });

      this.registrarAuditoria(req.user.id, 'CAMPO_NOVEDAD_ELIMINADA', { novedadId: id }, null, req).catch(() => {});

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_NOVEDAD_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_NOVEDAD_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Novedad eliminada correctamente.' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarTodasNovedades(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar todas las novedades.' });
      }
      const { usuarioId } = req.query;
      const where = {};
      if (usuarioId && usuarioId !== 'TODOS') {
        where.usuarioId = usuarioId;
      }

      const result = await prisma.novedadDelegadoCampo.deleteMany({ where });

      await this.registrarAuditoria(req.user.id, 'CAMPO_TODAS_NOVEDADES_ELIMINADAS', {
        totalEliminadas: result.count,
        usuarioFiltro: usuarioId || 'TODOS'
      }, null, req);

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_NOVEDAD_UPDATE', { accion: 'ELIMINAR_TODAS', timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_NOVEDAD_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, count: result.count, message: `Se eliminaron ${result.count} novedades correctamente.` });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- 11. FICHA HISTÓRICA COMPLETA DEL COMERCIAL ---
  async getFichaHistorica(req, res) {
    try {
      const targetUserId = req.params.usuarioId || req.query.usuarioId || req.user.id;

      if (!this.esDelegado(req.user) && req.user.id !== targetUserId) {
        return res.status(403).json({ error: 'Acceso denegado: Solo puede consultar su propia ficha histórica.' });
      }

      const ficha = await evaluacionesCampoService.getFichaHistoricaComercial(targetUserId);
      res.json(ficha);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  getFiltroOperadoresCampo() {
    return {
      isLocked: false,
      esComercialCampo: true,
      esDelegadoGerencia: false,
      roleId: { not: '1' },
      user: { notIn: ['admin', 'ADMIN'] }
    };
  }

  async getComercialesEnCampo(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Acceso restringido al Delegado de Gerencia.' });
      }

      await autoCerrarJornadasVencidas(prisma);

      const ahora = new Date();
      const { startOfDay, endOfDay } = getColombiaDayBounds(ahora);

      // Consulta de presencia real conectada a la secuencia de inicio de sesión y telemetría
      let dataPresencia = null;
      try {
        dataPresencia = await auditoriaService.obtenerSesionesActivas(ahora);
      } catch (ePres) {
        console.warn('[getComercialesEnCampo] Error consultando auditoriaService:', ePres?.message);
      }
      const presenciaMap = new Map();
      (dataPresencia?.usuarios || []).forEach(p => {
        presenciaMap.set(String(p.id), p);
      });

      const comerciales = await prisma.user.findMany({
        where: this.getFiltroOperadoresCampo(),
        select: {
          id: true,
          nombre: true,
          apellido: true,
          user: true,
          cargo: true,
          roleId: true,
          codigoAsesor: true,
          foto: true,
          telefono: true,
          correo: true,
          meta_p: true,
          ejec_p: true,
          meta_u: true,
          ejec_u: true,
          esComercialCampo: true,
          esDelegadoGerencia: true,
          isOnline: true,
          lat: true,
          lng: true,
          lastLocationUpdate: true,
          role: { select: { id: true, name: true } },
          jornadas: {
            where: {
              horaFin: null,
              estado: { in: ['Iniciada', 'En Pausa', 'En Ruta', 'Activa'] },
              horaInicio: { gte: startOfDay, lte: endOfDay }
            },
            take: 1,
            orderBy: { horaInicio: 'desc' },
            select: { id: true, estado: true, horaInicio: true, bateriaInicio: true }
          }
        },
        orderBy: { nombre: 'asc' }
      });

      const comercialesIds = comerciales.map(c => c.id);
      const ultimosPings = comercialesIds.length > 0
        ? await prisma.rastreoUbicacion.findMany({
            where: {
              usuarioId: { in: comercialesIds },
              timestamp: { gte: startOfDay }
            },
            orderBy: { timestamp: 'desc' },
            take: 150
          })
        : [];
      const pingMap = new Map();
      ultimosPings.forEach(p => {
        const uId = String(p.usuarioId);
        if (!pingMap.has(uId)) pingMap.set(uId, p);
      });

      const mapped = comerciales.map(c => {
        const cKey = String(c.id);
        const pres = presenciaMap.get(cKey);
        const pingGps = pingMap.get(cKey);

        const tieneJornadaActivaHoy = Boolean(c.jornadas && c.jornadas.length > 0);
        const jActiva = tieneJornadaActivaHoy ? c.jornadas[0] : null;

        // Trazabilidad real de conexión desde la secuencia de login / auditoría o turno activo
        const isOnlineReal = Boolean(pres?.isOnline || (pres?.estadoPresencia === 'EN_LINEA') || tieneJornadaActivaHoy || c.isOnline);
        const primerIngreso = pres?.primerIngreso || (jActiva ? jActiva.horaInicio : null);
        const ultimoAccesoHoy = pres?.ultimoAccesoHoy || null;

        const updateTime = pingGps?.timestamp
          ? new Date(pingGps.timestamp).getTime()
          : (c.lastLocationUpdate ? Number(c.lastLocationUpdate) : null);
        const diffMs = updateTime ? (ahora.getTime() - updateTime) : Infinity;
        const pingReciente = diffMs < 15 * 60 * 1000;

        // Batería: SOLO valor real si fue reportado, NUNCA inventar 90 o 95
        const batPingNum = pingGps?.bateria != null ? Number(pingGps.bateria) : null;
        const bateriaReal = (tieneJornadaActivaHoy && pingReciente && batPingNum !== null && batPingNum > 0 && batPingNum < 100) ? batPingNum : null;

        // En Vivo: Requiere reporte reciente de GPS Y estar en jornada activa hoy Y estar en línea
        const enVivo = Boolean(tieneJornadaActivaHoy && pingReciente && isOnlineReal);

        return {
          ...c,
          isOnline: isOnlineReal,
          primerIngreso,
          ultimoAccesoHoy,
          estadoPresencia: pres?.estadoPresencia || (isOnlineReal ? 'EN_LINEA' : 'DESCONECTADO'),
          jornadaActivaId: jActiva ? jActiva.id : null,
          horaInicioJornada: jActiva ? jActiva.horaInicio : null,
          estadoJornada: jActiva ? jActiva.estado : 'Sin Turno',
          bateria: bateriaReal,
          velocidad: pingReciente && pingGps?.velocidad != null ? Math.round(Number(pingGps.velocidad)) : 0,
          lat: pingReciente && pingGps?.lat ? Number(pingGps.lat) : (c.lat ? Number(c.lat) : null),
          lng: pingReciente && pingGps?.lng ? Number(pingGps.lng) : (c.lng ? Number(c.lng) : null),
          lastLocationUpdate: updateTime ? new Date(updateTime).toISOString() : null,
          enVivo
        };
      });

      res.json(mapped);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getAuditoriaCampo(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Acceso restringido a la auditoría del módulo.' });
      }

      const logs = await prisma.auditoria.findMany({
        where: { modulo: 'operaciones_campo' },
        include: {
          user: {
            select: { id: true, nombre: true, apellido: true, cargo: true, user: true, roleId: true }
          }
        },
        orderBy: { fecha: 'desc' },
        take: 200
      });

      res.json(logs);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- SEGUIMIENTO COMERCIAL MANUAL ---
  async crearSeguimiento(req, res) {
    try {
      const {
        clienteId,
        clienteExternoId,
        prospectoId,
        visitaId,
        resultado,
        observaciones = '',
        compromisos = '',
        proximaActividad = null,
        fechaProgramada = null,
        tipo,
        descripcion,
        estado,
        esComercialExterno
      } = req.body;

      // Consolidar observaciones y resultado considerando los campos enviados desde la UI móvil y de campo
      const obsFinal = (observaciones || descripcion || compromisos || '').trim();
      const resFinal = (resultado || (tipo ? `${tipo}${estado ? ` (${estado})` : ''}` : '') || (estado ? `Estado: ${estado}` : 'Seguimiento registrado')).trim();

      if (!obsFinal && !compromisos && !resFinal) {
        return res.status(400).json({ error: 'Debe especificar al menos un resultado, observación o compromiso.' });
      }

      // Resolver si el identificador corresponde a un ClienteExternoCampo o a un Cliente interno del ERP
      let resolvedClienteId = null;
      let resolvedClienteExternoId = clienteExternoId || null;

      if (clienteId && !resolvedClienteExternoId) {
        const clienteExt = await prisma.clienteExternoCampo.findUnique({ where: { id: clienteId } });
        if (clienteExt) {
          resolvedClienteExternoId = clienteExt.id;
        } else {
          const clienteInt = await prisma.cliente.findUnique({ where: { id: clienteId } });
          if (clienteInt) {
            resolvedClienteId = clienteInt.id;
          } else {
            resolvedClienteExternoId = clienteId;
          }
        }
      }

      const nuevoSeguimiento = await prisma.seguimientoCampo.create({
        data: {
          usuarioId: req.user.id,
          clienteId: resolvedClienteId,
          clienteExternoId: resolvedClienteExternoId,
          prospectoId: prospectoId || null,
          visitaId: visitaId || null,
          tipoAccion: tipo || 'Seguimiento',
          resultado: resFinal,
          observaciones: obsFinal || 'Seguimiento comercial de campo',
          compromisos: compromisos || null,
          proximaActividad: proximaActividad || null,
          fechaProgramada: fechaProgramada ? new Date(fechaProgramada) : null,
          evidencias: Array.isArray(req.body.evidencias || req.body.adjuntos) ? (req.body.evidencias || req.body.adjuntos) : []
        },
        include: {
          cliente: true,
          clienteExterno: true,
          prospecto: true,
          usuario: { select: { id: true, nombre: true, apellido: true } }
        }
      });

      // Si se definió próxima fecha programada, crear la actividad de seguimiento
      if (fechaProgramada) {
        const count = await prisma.actividadCampo.count();
        let codigoAct = `ACT-${String(count + 1).padStart(5, '0')}`;
        const existsAct = await prisma.actividadCampo.findUnique({ where: { codigo: codigoAct } });
        if (existsAct) {
          codigoAct = `ACT-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 90 + 10)}`;
        }
        await prisma.actividadCampo.create({
          data: {
            codigo: codigoAct,
            usuarioId: req.user.id,
            asignadoPorId: req.user.id,
            titulo: `Seguimiento: ${proximaActividad || 'Contacto Comercial'}`,
            descripcion: compromisos || observaciones,
            prioridad: 'Normal',
            fechaProgramada: new Date(fechaProgramada),
            estado: 'Pendiente'
          }
        });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_SEGUIMIENTO_CREADO', {
        seguimientoId: nuevoSeguimiento.id,
        clienteId
      });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_SEGUIMIENTO_UPDATE', { accion: 'CREAR', seguimiento: nuevoSeguimiento, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_SEGUIMIENTO_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, seguimiento: nuevoSeguimiento });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarSeguimiento(req, res) {
    try {
      const { id } = req.params;
      const {
        resultado,
        observaciones,
        compromisos,
        proximaActividad,
        fechaProgramada,
        tipo,
        tipoAccion,
        estado
      } = req.body;

      if (String(id).startsWith('SEG-VIS-')) {
        const visitaId = String(id).replace('SEG-VIS-', '');
        const vis = await prisma.visitaCampo.findUnique({ where: { id: visitaId } });
        if (!vis) return res.status(404).json({ error: 'Registro de visita no encontrado.' });
        if (!this.esDelegado(req.user) && vis.usuarioId !== req.user.id) {
          return res.status(403).json({ error: 'No autorizado para modificar este seguimiento.' });
        }
        const visActualizada = await prisma.visitaCampo.update({
          where: { id: visitaId },
          data: {
            ...(observaciones !== undefined ? { actividadesRealizadas: String(observaciones).trim(), observaciones: String(observaciones).trim() } : {}),
            ...(compromisos !== undefined ? { compromisos: compromisos ? String(compromisos).trim() : null } : {}),
            ...(resultado !== undefined || estado !== undefined ? { resultadoVisita: resultado !== undefined ? String(resultado).trim() : String(estado).trim() } : {}),
            ...(tipo || tipoAccion ? { tipoVisita: tipo || tipoAccion } : {})
          }
        });
        return res.json({ success: true, seguimiento: visActualizada });
      }

      const seg = await prisma.seguimientoCampo.findUnique({ where: { id } });
      if (!seg) return res.status(404).json({ error: 'Seguimiento no encontrado.' });

      if (!this.esDelegado(req.user) && seg.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para modificar este seguimiento.' });
      }

      const dataUpdate = {};
      if (resultado !== undefined || estado !== undefined) {
        dataUpdate.resultado = resultado !== undefined
          ? String(resultado).trim()
          : `${seg.tipoAccion || 'Seguimiento'} (${estado})`;
      }
      if (observaciones !== undefined) dataUpdate.observaciones = String(observaciones).trim();
      if (compromisos !== undefined) dataUpdate.compromisos = compromisos ? String(compromisos).trim() : null;
      if (proximaActividad !== undefined) dataUpdate.proximaActividad = proximaActividad ? String(proximaActividad).trim() : null;
      if (fechaProgramada !== undefined) dataUpdate.fechaProgramada = fechaProgramada ? new Date(fechaProgramada) : null;
      if (tipo || tipoAccion) dataUpdate.tipoAccion = tipo || tipoAccion;

      const actualizado = await prisma.seguimientoCampo.update({
        where: { id },
        data: dataUpdate,
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true } },
          cliente: { select: { id: true, nom: true, tel: true, direccion: true } },
          clienteExterno: { select: { id: true, nombre: true, nitDoc: true, telefono: true, direccion: true, ciudad: true, etapaEmbudo: true } },
          prospecto: { select: { id: true, nombreComercial: true, direccion: true } }
        }
      });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_SEGUIMIENTO_UPDATE', { accion: 'ACTUALIZAR', seguimiento: actualizado, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_SEGUIMIENTO_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, seguimiento: actualizado });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarSeguimiento(req, res) {
    try {
      const { id } = req.params;
      const seg = await prisma.seguimientoCampo.findUnique({ where: { id } });
      if (!seg) return res.status(404).json({ error: 'Seguimiento no encontrado.' });

      if (!this.esDelegado(req.user) && seg.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar este seguimiento.' });
      }

      await prisma.seguimientoCampo.delete({ where: { id } });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_SEGUIMIENTO_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_SEGUIMIENTO_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Seguimiento eliminado correctamente.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- GESTIÓN AVANZADA DE ACTIVIDADES Y TAREAS ---
  async modificarActividad(req, res) {
    try {
      const { id } = req.params;
      const { titulo, descripcion, prioridad, fechaProgramada, horaEstimada, usuarioId, estado } = req.body;

      const actExistente = await prisma.actividadCampo.findUnique({ where: { id } });
      if (!actExistente) {
        return res.status(404).json({ error: 'Actividad / Tarea no encontrada' });
      }

      const esAdminODelegado = this.esDelegado(req.user);
      if (!esAdminODelegado && actExistente.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No tiene permisos para modificar esta actividad.' });
      }

      const updateData = {};
      if (titulo !== undefined) updateData.titulo = titulo.trim();
      if (descripcion !== undefined) updateData.descripcion = descripcion.trim();
      if (prioridad !== undefined) updateData.prioridad = prioridad;
      if (fechaProgramada !== undefined) {
        updateData.fechaProgramada = String(fechaProgramada).includes('T')
          ? new Date(fechaProgramada)
          : new Date(`${String(fechaProgramada).split('T')[0]}T12:00:00.000Z`);
      }
      if (horaEstimada !== undefined) updateData.horaEstimada = horaEstimada;
      // Auditoría detallada de cambios
      const existingComments = Array.isArray(actExistente.comentarios) ? [...actExistente.comentarios] : [];
      const userNom = `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user;

      if (usuarioId !== undefined && usuarioId !== actExistente.usuarioId && esAdminODelegado) {
        updateData.usuarioId = usuarioId;
        let oldResp = 'Anterior';
        let newResp = 'Nuevo';
        try {
          const uOld = await prisma.user.findUnique({ where: { id: actExistente.usuarioId }, select: { nombre: true, apellido: true } });
          if (uOld) oldResp = `${uOld.nombre} ${uOld.apellido || ''}`.trim();
          const uNew = await prisma.user.findUnique({ where: { id: usuarioId }, select: { nombre: true, apellido: true } });
          if (uNew) newResp = `${uNew.nombre} ${uNew.apellido || ''}`.trim();
        } catch (e) {}

        existingComments.push({
          fecha: new Date().toISOString(),
          usuarioId: req.user.id,
          usuario: userNom,
          accion: 'REASIGNACION',
          tipo: 'evento',
          responsableAnterior: oldResp,
          responsableActual: newResp,
          responsableActualId: usuarioId,
          texto: `Tarea reasignada de ${oldResp} a ${newResp} por el Delegado de Gerencia.`
        });

        // Notificar al nuevo asesor
        try {
          const notifId = `NOTIF-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
          await prisma.notificacion.create({
            data: {
              id: notifId,
              paraId: usuarioId,
              titulo: 'Tarea Reasignada por el Delegado',
              mensaje: `El Delegado de Gerencia ${userNom} le ha reasignado la tarea: "${actExistente.titulo}".`,
              de: userNom,
              tipo: 'actividad_reasignada',
              fecha: new Date(),
              leida: false,
              targetModule: 'comercial_campo'
            }
          });
        } catch (eNotif) {}
      }

      if (estado !== undefined && estado !== actExistente.estado) {
        updateData.estado = estado;
        if (estado === 'Finalizada' || estado === 'Completada' || estado === 'Aprobada') updateData.fechaFinalizacion = new Date();
        else updateData.fechaFinalizacion = null;

        existingComments.push({
          fecha: new Date().toISOString(),
          usuarioId: req.user.id,
          usuario: userNom,
          accion: 'CAMBIO_ESTADO',
          tipo: 'evento',
          estadoAnterior: actExistente.estado,
          estadoNuevo: estado,
          texto: `Estado modificado de "${actExistente.estado}" a "${estado}" por ${userNom}.`
        });
      }

      if (Object.keys(updateData).some(k => k === 'titulo' || k === 'descripcion' || k === 'prioridad' || k === 'fechaProgramada')) {
        existingComments.push({
          fecha: new Date().toISOString(),
          usuarioId: req.user.id,
          usuario: userNom,
          accion: 'MODIFICACION',
          tipo: 'evento',
          texto: `Parámetros actualizados por ${userNom}: ${Object.keys(updateData).filter(k => k !== 'comentarios').join(', ')}.`
        });
      }

      updateData.comentarios = existingComments;

      const actividadActualizada = await prisma.actividadCampo.update({
        where: { id },
        data: updateData,
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true } },
          asignadoPor: { select: { id: true, nombre: true, apellido: true } }
        }
      });

      await this.registrarAuditoria(req.user.id, 'CAMPO_ACTIVIDAD_MODIFICADA', {
        actividadId: id,
        camposModificados: Object.keys(updateData)
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'MODIFICAR', actividad: actividadActualizada, tarea: actividadActualizada });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'MODIFICAR', tarea: actividadActualizada, actividad: actividadActualizada });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, actividad: actividadActualizada, tarea: actividadActualizada });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Aprobar formalmente la gestión de una tarea o ruta
  async aprobarActividad(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede aprobar gestiones de campo.' });
      }
      const { id } = req.params;
      const { comentario, observacion } = req.body;
      const result = await actividadesService.actualizarEstado(req.user.id, id, {
        accion: 'APROBACION',
        estado: 'Aprobada',
        comentario: comentario || observacion || 'Gestión verificada y aprobada por el Delegado de Gerencia.'
      });
      if (!result.success) return res.status(400).json({ error: result.error });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'APROBAR', actividad: result.actividad, tarea: result.actividad });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'APROBAR', tarea: result.actividad });
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'APROBAR', ruta: result.actividad });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Gestión aprobada exitosamente.', actividad: result.actividad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Solicitar corrección / devolver tarea al asesor
  async solicitarCorreccionActividad(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede solicitar correcciones.' });
      }
      const { id } = req.params;
      const { instrucciones, observaciones, comentario } = req.body;
      const textoInstrucciones = instrucciones || observaciones || comentario;
      if (!textoInstrucciones || !textoInstrucciones.trim()) {
        return res.status(400).json({ error: 'Debe especificar las instrucciones o motivo de la corrección.' });
      }

      const result = await actividadesService.actualizarEstado(req.user.id, id, {
        accion: 'SOLICITUD_CORRECCION',
        estado: 'En Corrección',
        instrucciones: textoInstrucciones.trim(),
        comentario: textoInstrucciones.trim()
      });
      if (!result.success) return res.status(400).json({ error: result.error });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'SOLICITAR_CORRECCION', actividad: result.actividad, tarea: result.actividad });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'SOLICITAR_CORRECCION', tarea: result.actividad });
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'SOLICITAR_CORRECCION', ruta: result.actividad });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Solicitud de corrección enviada al asesor.', actividad: result.actividad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Reabrir tarea o ruta para seguimiento
  async reabrirActividad(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede reabrir actividades o rutas.' });
      }
      const { id } = req.params;
      const { motivo, nuevaFecha } = req.body;

      const result = await actividadesService.actualizarEstado(req.user.id, id, {
        accion: 'REAPERTURA',
        estado: 'En ejecucion',
        motivo: motivo || 'Reapertura para seguimiento gerencial.',
        nuevaFecha
      });
      if (!result.success) return res.status(400).json({ error: result.error });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'REABRIR', actividad: result.actividad, tarea: result.actividad });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'REABRIR', tarea: result.actividad });
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'REABRIR', ruta: result.actividad });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Actividad reabierta correctamente.', actividad: result.actividad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarActividad(req, res) {
    try {
      const { id } = req.params;
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar actividades/tareas asignadas.' });
      }

      await prisma.actividadCampo.delete({ where: { id } });

      this.registrarAuditoria(req.user.id, 'CAMPO_ACTIVIDAD_ELIMINADA', { actividadId: id }).catch(() => {});

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ELIMINAR', id });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'ELIMINAR', id });
        io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Tarea / Actividad eliminada correctamente.' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Eliminar TODAS las Actividades / Tareas Asignadas
  async eliminarTodasActividades(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar todas las tareas asignadas.' });
      }

      const { usuarioId } = req.query;
      const where = {
        AND: [
          { NOT: { codigo: { startsWith: 'RUT-' } } },
          { NOT: { codigo: { startsWith: 'INF-' } } },
          { NOT: { titulo: { contains: 'Ruta', mode: 'insensitive' } } }
        ]
      };

      if (usuarioId && usuarioId !== 'TODOS') {
        where.usuarioId = usuarioId;
      }

      const actividades = await prisma.actividadCampo.findMany({
        where,
        select: { id: true }
      });

      const ids = actividades.map(a => a.id);

      if (ids.length > 0) {
        await prisma.evidenciaCampo.deleteMany({
          where: { actividadId: { in: ids } }
        }).catch(() => {});

        const result = await prisma.actividadCampo.deleteMany({
          where: { id: { in: ids } }
        });

        await this.registrarAuditoria(req.user.id, 'CAMPO_TODAS_TAREAS_ELIMINADAS', {
          totalEliminadas: result.count,
          usuarioFiltro: usuarioId || 'TODOS'
        });

        const io = req.app ? req.app.get('io') : null;
        if (io) {
          io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ELIMINAR_TODAS', ids });
          io.emit('CAMPO_TAREA_UPDATE', { accion: 'ELIMINAR_TODAS', ids });
          io.emit('db_update', { type: 'CAMPO_TAREA_UPDATE', timestamp: Date.now() });
        }

        return res.json({
          success: true,
          count: result.count,
          message: `Se eliminaron ${result.count} tareas asignadas correctamente.`
        });
      }

      res.json({
        success: true,
        count: 0,
        message: 'No hay tareas asignadas para eliminar.'
      });
    } catch (err) {
      console.error('Error eliminando todas las tareas de campo:', err);
      res.status(500).json({ error: err.message });
    }
  }

  // --- ASIGNACIÓN DE RUTAS ---
  async asignarRuta(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Acceso restringido: Solo el Delegado de Gerencia puede asignar rutas.' });
      }

      const {
        nombreRuta,
        zonaId,
        zona,
        usuarioId: reqUsuarioId,
        comercialId,
        asignadoAId,
        fecha: reqFecha,
        fechaRuta,
        prioridad = 'Alta',
        clientesIds = [],
        cantidadParadas: reqCantidadParadas,
        puntosParada = '',
        notas = '',
        instrucciones = ''
      } = req.body;

      const usuarioId = reqUsuarioId || comercialId || asignadoAId;
      const fechaFinal = reqFecha || fechaRuta;

      if (!usuarioId) return res.status(400).json({ error: 'Debe seleccionar un comercial responsable para la ruta.' });
      if (!fechaFinal) return res.status(400).json({ error: 'Debe especificar la fecha de la ruta.' });

      const fechaObj = String(fechaFinal).includes('T')
        ? new Date(fechaFinal)
        : new Date(`${String(fechaFinal).split('T')[0]}T12:00:00.000Z`);
      const countAct = await prisma.actividadCampo.count();
      let codigoRuta = `RUT-${String(countAct + 1).padStart(5, '0')}`;
      const existsRuta = await prisma.actividadCampo.findUnique({ where: { codigo: codigoRuta } });
      if (existsRuta) {
        codigoRuta = `RUT-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 90 + 10)}`;
      }

      const nombreRutaLimpio = String(nombreRuta || (zona ? `Zona ${zona}` : 'Ruta Comercial')).trim();
      const puntosStr = puntosParada ? String(puntosParada).trim() : '';
      const instruccionesStr = String(instrucciones || notas || '').trim();
      const esNumeroMetaParadas = /^\d+$/.test(puntosStr);
      const listaParadasReales = (!esNumeroMetaParadas && puntosStr)
        ? puntosStr.split(/[\n,]+/).map(s => s.trim()).filter(s => s && !/^\d+$/.test(s))
        : [];
      const cantidadParadasNum = reqCantidadParadas !== undefined && reqCantidadParadas !== null && reqCantidadParadas !== ''
        ? Math.max(1, parseInt(reqCantidadParadas, 10) || 1)
        : null;
      const paradasCount = cantidadParadasNum
        || (Array.isArray(clientesIds) && clientesIds.length > 0
          ? clientesIds.length
          : (esNumeroMetaParadas ? Math.max(1, parseInt(puntosStr, 10)) : (listaParadasReales.length > 0 ? listaParadasReales.length : 1)));
      const detalleTexto = instruccionesStr || `Ruta asignada: ${nombreRutaLimpio}.`;

      // 1. Crear actividad matriz de la ruta (conservando exactamente los campos del formulario en META_RUTA_FORMULARIO)
      const actividadRuta = await prisma.actividadCampo.create({
        data: {
          codigo: codigoRuta,
          usuarioId,
          asignadoPorId: req.user.id,
          titulo: nombreRutaLimpio.startsWith('Ruta:') ? nombreRutaLimpio : `Ruta: ${nombreRutaLimpio}`,
          descripcion: `Actividad / Instrucciones: ${detalleTexto}\nCantidad de paradas: ${paradasCount}${puntosStr && !esNumeroMetaParadas ? `\nParadas e itinerario:\n${puntosStr}` : ''}`,
          prioridad,
          fechaProgramada: fechaObj,
          estado: 'Pendiente',
          evidencias: Array.isArray(req.body.evidencias || req.body.adjuntos) ? (req.body.evidencias || req.body.adjuntos) : [],
          comentarios: [
            {
              tipoRegistro: 'META_RUTA_FORMULARIO',
              nombreRuta: nombreRutaLimpio,
              cantidadParadas: paradasCount,
              puntosParada: esNumeroMetaParadas ? '' : puntosStr,
              instrucciones: instruccionesStr,
              zona: zona || 'Comercial',
              fechaRuta: String(fechaFinal).split('T')[0]
            },
            {
              fecha: new Date(),
              usuario: (`${req.user?.nombre || ''} ${req.user?.apellido || ''}`.trim()) || req.user?.username || req.user?.email || 'Delegado de Gerencia',
              accion: 'CREACION',
              estadoNuevo: 'Pendiente',
              texto: `Ruta programada por el Delegado de Gerencia.`
            }
          ]
        },
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, telefono: true } },
          asignadoPor: { select: { id: true, nombre: true, apellido: true } }
        }
      });
      if (this._bootstrapComercialCache) this._bootstrapComercialCache.clear();
      if (this._bootstrapGerencialCache) this._bootstrapGerencialCache.clear();

      // 2. Programar las paradas asociadas a la ruta en VisitaCampo (solo si son nombres reales de lugares/clientes, nunca números sueltos)
      const visitasCreadas = [];
      if (Array.isArray(clientesIds) && clientesIds.length > 0) {
        for (let i = 0; i < clientesIds.length; i++) {
          const rawClienteId = clientesIds[i];
          const clienteExt = await prisma.clienteExternoCampo.findUnique({ where: { id: rawClienteId } }).catch(() => null);
          const clienteInt = !clienteExt ? await prisma.cliente.findUnique({ where: { id: rawClienteId } }).catch(() => null) : null;
          const nombreParada = clienteExt?.nombre || clienteInt?.nom || `Parada #${i + 1}`;
          const dirParada = clienteExt?.direccion || clienteInt?.dir || '';

          const countVis = await prisma.visitaCampo.count();
          const codigoVis = `VIS-${Date.now().toString().slice(-5)}-${String(countVis + i + 1).padStart(3, '0')}`;

          const horaEstimadaMin = 8 * 60 + i * 60;
          const h = Math.floor(horaEstimadaMin / 60);
          const m = horaEstimadaMin % 60;
          const horaEstimadaStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

          const vis = await prisma.visitaCampo.create({
            data: {
              codigo: codigoVis,
              usuarioId,
              clienteId: clienteInt ? clienteInt.id : null,
              clienteExternoId: clienteExt ? clienteExt.id : null,
              tipoVisita: 'Ruta Asignada',
              estado: 'Programada',
              fechaProgramada: fechaObj,
              horaEstimada: horaEstimadaStr,
              resultadoResumen: nombreParada,
              contactoAtendio: clienteExt?.contacto || null,
              observaciones: `[Ruta ${codigoRuta}] Parada #${i + 1}: ${nombreParada}${dirParada ? ` (${dirParada})` : ''}. ${detalleTexto}`,
              compromisos: `Parada #${i + 1} de la ruta: ${nombreRuta || 'Asignada'}.`
            }
          });
          visitasCreadas.push(vis);
        }
      } else if (listaParadasReales.length > 0) {
        for (let i = 0; i < listaParadasReales.length; i++) {
          const nombreParada = listaParadasReales[i];
          const countVis = await prisma.visitaCampo.count();
          const codigoVis = `VIS-${Date.now().toString().slice(-5)}-${String(countVis + i + 1).padStart(3, '0')}`;

          const horaEstimadaMin = 8 * 60 + i * 60;
          const h = Math.floor(horaEstimadaMin / 60);
          const m = horaEstimadaMin % 60;
          const horaEstimadaStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

          const vis = await prisma.visitaCampo.create({
            data: {
              codigo: codigoVis,
              usuarioId,
              tipoVisita: 'Ruta Asignada',
              estado: 'Programada',
              fechaProgramada: fechaObj,
              horaEstimada: horaEstimadaStr,
              resultadoResumen: nombreParada,
              observaciones: `[Ruta ${codigoRuta}] Parada #${i + 1}: ${nombreParada}. ${detalleTexto}`,
              compromisos: `Parada #${i + 1} de la ruta: ${nombreRuta || 'Asignada'}.`
            }
          });
          visitasCreadas.push(vis);
        }
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_RUTA_ASIGNADA', {
        actividadRutaId: actividadRuta.id,
        usuarioAsignadoId: usuarioId,
        totalClientes: clientesIds.length,
        fecha: fechaFinal
      });

      // Notificar inmediatamente al Comercial en Campo sobre la ruta asignada
      try {
        const notifId = `NOTIF-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
        const fechaTexto = fechaFinal ? String(fechaFinal).split('T')[0] : 'próximamente';
        const nuevaNotif = await prisma.notificacion.create({
          data: {
            id: notifId,
            paraId: usuarioId,
            titulo: 'Nueva Ruta Comercial Asignada',
            mensaje: `El Delegado de Gerencia ${req.user.nombre || req.user.user} le ha asignado la ruta: "${nombreRuta || 'Ruta de Terreno'}" programada para el ${fechaTexto}. Zona: ${zona || 'Comercial'}.`,
            de: `${req.user.nombre || req.user.user}`,
            tipo: 'ruta_asignada',
            fecha: new Date(),
            leida: false,
            targetModule: 'comercial_campo'
          }
        });
        if (req.app && req.app.get('io')) {
          req.app.get('io').emit('notificacion:nueva', nuevaNotif);
        }
      } catch (errNotif) {
        console.error('Error generando notificación de ruta para comercial:', errNotif);
      }

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'CREAR', ruta: actividadRuta });
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'CREAR', actividad: actividadRuta, tarea: actividadRuta });
        io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
      }

      res.status(201).json({
        success: true,
        ruta: actividadRuta,
        actividadRuta,
        totalVisitas: visitasCreadas.length
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async getRutasAsignadas(req, res) {
    try {
      const { usuarioId, fecha } = req.query;
      const where = {
        AND: [
          { NOT: { codigo: { startsWith: 'INF-' } } },
          {
            OR: [
              { codigo: { startsWith: 'RUT-' } },
              { titulo: { contains: 'Ruta', mode: 'insensitive' } }
            ]
          }
        ]
      };

      if (this.esDelegado(req.user)) {
        if (usuarioId && usuarioId !== 'TODOS') where.usuarioId = usuarioId;
      } else {
        where.usuarioId = req.user.id;
      }

      if (fecha) {
        const start = new Date(fecha);
        start.setHours(0, 0, 0, 0);
        const end = new Date(fecha);
        end.setHours(23, 59, 59, 999);
        where.fechaProgramada = { gte: start, lte: end };
      }

      const rutas = await prisma.actividadCampo.findMany({
        where,
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true } },
          asignadoPor: { select: { id: true, nombre: true, apellido: true } }
        },
        orderBy: { fechaProgramada: 'desc' },
        take: 150
      });

      const hoyCol = getFechaColombia(new Date());

      // Optimización: 1 sola consulta en lote a VisitaCampo para todas las rutas (evita N*2 consultas y agotamiento del pool de Prisma)
      const rutaUserIds = Array.from(new Set(rutas.map(r => r.usuarioId).filter(Boolean)));
      const todasVisitasUsuariosDesc = rutaUserIds.length > 0
        ? await prisma.visitaCampo.findMany({
            where: { usuarioId: { in: rutaUserIds } },
            include: {
              clienteExterno: { select: { id: true, nombre: true, direccion: true, telefono: true, contacto: true } },
              cliente: { select: { id: true, nom: true, direccion: true, tel: true } }
            },
            orderBy: { createdAt: 'desc' },
            take: 500
          }).catch(() => [])
        : [];
      const todasVisitasUsuarios = [...todasVisitasUsuariosDesc].reverse();

      // Enriquecer cada ruta con el progreso real de sus paradas en VisitaCampo y su estado oficial (Pendiente, En Curso, Finalizada)
      const rutasEnriquecidas = rutas.map((r) => {
        const fechaProgStr = r.fechaProgramada ? getFechaColombia(r.fechaProgramada) : getFechaColombia(r.createdAt);

        const paradasExplicitas = r.codigo
          ? todasVisitasUsuarios.filter(p =>
              p.usuarioId === r.usuarioId &&
              String(p.observaciones || '').includes(`[Ruta ${r.codigo}]`)
            )
          : [];
        const visitasRealesDia = todasVisitasUsuarios.filter(v =>
          v.usuarioId === r.usuarioId &&
          v.checkInHora &&
          getFechaColombia(v.checkInHora) === fechaProgStr
        );

        const paradasMap = new Map();
        paradasExplicitas.forEach(p => {
          const resNom = String(p.resultadoResumen || '').trim();
          if (/^\d+$/.test(resNom) && !p.checkInHora) return;
          paradasMap.set(p.id, p);
        });
        visitasRealesDia.forEach(v => {
          if (!paradasMap.has(v.id)) paradasMap.set(v.id, v);
        });
        const paradasRuta = Array.from(paradasMap.values());

        const comentariosArr = Array.isArray(r.comentarios) ? r.comentarios : [];
        const metaRutaForm = comentariosArr.find(c => c && c.tipoRegistro === 'META_RUTA_FORMULARIO') || null;

        let metaParadas = metaRutaForm?.cantidadParadas ? Math.max(1, parseInt(metaRutaForm.cantidadParadas, 10) || 1) : 0;
        const descStr = String(r.descripcion || '');
        if (!metaParadas) {
          const matchParadas = descStr.match(/Cantidad de paradas:\s*(\d+)/i) || descStr.match(/Paradas:\s*(\d+)/i) || descStr.match(/Meta de paradas:\s*(\d+)/i) || descStr.match(/Paradas asignadas:\s*(\d+)/i);
          if (matchParadas && matchParadas[1]) {
            metaParadas = Math.max(0, parseInt(matchParadas[1], 10));
          }
        }

        const nombreRutaLimpio = (metaRutaForm?.nombreRuta || String(r.titulo || '').replace(/^Ruta:\s*/i, '') || 'Ruta Comercial').trim();
        const puntosParadaForm = metaRutaForm?.puntosParada != null
          ? String(metaRutaForm.puntosParada).trim()
          : '';
        const instruccionesForm = metaRutaForm?.instrucciones != null
          ? String(metaRutaForm.instrucciones).trim()
          : descStr
              .replace(/^Actividad\s*\/\s*Instrucciones:\s*/i, '')
              .replace(/^Instrucciones del Delegado:\s*/i, '')
              .replace(/\n?(Cantidad de paradas|Paradas asignadas):[\s\S]*$/i, '')
              .trim();

        const paradasCompletadasRuta = paradasRuta.filter(p => p.estado === 'Realizada' || p.checkOutHora != null).length;
        const paradasEnCursoRuta = paradasRuta.filter(p => p.estado === 'En Curso' || (p.checkInHora != null && p.checkOutHora == null)).length;
        const totalParadasRuta = Math.max(metaParadas, paradasRuta.length, 1);
        const progresoRutaPct = ['Completada', 'Finalizada', 'Aprobada'].includes(r.estado)
          ? 100
          : Math.min(100, Math.round((paradasCompletadasRuta / totalParadasRuta) * 100));

        // Extraer observaciones del asesor y comentarios del Delegado
        const obsEnriquecidas = actividadesService.enriquecerObservacionesActividad(r);
        const comentarioCierreObj = [...comentariosArr].reverse().find(c =>
          c.accion === 'CIERRE_RUTA' ||
          c.accion === 'EJECUCION' ||
          c.accion === 'OBSERVACION_ASESOR' ||
          c.estadoNuevo === 'Finalizada' ||
          c.estadoNuevo === 'Completada' ||
          Boolean(c.observacionGeneral)
        );
        const observacionCierre = obsEnriquecidas.observacionCierre || comentarioCierreObj?.observacionGeneral || comentarioCierreObj?.texto || '';
        const fechaHoraCierre = r.fechaFinalizacion
          ? formatHoraColombia(r.fechaFinalizacion)
          : (comentarioCierreObj?.fecha ? formatHoraColombia(comentarioCierreObj.fecha) : null);

        // Normalizar estrictamente a los 3 estados oficiales para la operación en campo: Pendiente, En Curso, Finalizada
        let estadoOficial = 'Pendiente';
        if (['Finalizada', 'Completada', 'Aprobada'].includes(r.estado)) {
          estadoOficial = 'Finalizada';
        } else if (
          ['En Curso', 'En ejecucion', 'En Progreso', 'En Corrección'].includes(r.estado) ||
          paradasCompletadasRuta > 0 ||
          paradasEnCursoRuta > 0
        ) {
          estadoOficial = 'En Curso';
        }

        const comentariosVisibles = comentariosArr.filter(c => c && c.tipoRegistro !== 'META_RUTA_FORMULARIO');

        return {
          ...r,
          ...obsEnriquecidas,
          comentarios: comentariosVisibles,
          nombreRuta: nombreRutaLimpio,
          cantidadParadas: metaParadas || totalParadasRuta,
          puntosParada: puntosParadaForm,
          instrucciones: instruccionesForm,
          zona: metaRutaForm?.zona || r.zona || 'Comercial',
          estado: estadoOficial,
          estadoOriginal: r.estado,
          solicitudCambioEstado: r.estado === 'Finalizada' || r.estado === 'Completada',
          aprobadaPorDelegado: r.estado === 'Aprobada',
          enCorreccion: r.estado === 'En Corrección',
          fechaColombia: fechaProgStr,
          esRutaDeHoy: fechaProgStr === hoyCol,
          observacionCierre,
          fechaHoraCierre,
          metaParadas,
          totalParadasRuta,
          paradasCompletadasRuta,
          paradasEnCursoRuta,
          progresoRutaPct,
          paradasDetalle: paradasRuta.map((p, idx) => ({
            id: p.id,
            codigo: p.codigo,
            orden: idx + 1,
            lugar: p.resultadoResumen || p.clienteExterno?.nombre || p.cliente?.nom || 'Parada en ruta',
            direccion: p.clienteExterno?.direccion || p.cliente?.direccion || p.observaciones || '',
            contacto: p.contactoAtendio || p.clienteExterno?.contacto || '',
            telefonoContacto: p.clienteExterno?.telefono || p.cliente?.tel || '',
            motivo: p.tipoVisita || 'Parada en Ruta',
            estado: p.checkOutHora ? 'Realizada' : (p.checkInHora ? 'En Curso' : 'Pendiente'),
            fecha: p.checkInHora ? getFechaColombia(p.checkInHora) : fechaProgStr,
            checkInHora: p.checkInHora || null,
            checkOutHora: p.checkOutHora || null,
            horaLlegada: p.checkInHora ? formatHoraColombia(p.checkInHora) : null,
            horaSalida: p.checkOutHora ? formatHoraColombia(p.checkOutHora) : null,
            duracionMin: p.duracionMin || 0,
            resultado: p.resultadoVisita || (p.checkOutHora ? 'Completada' : (p.checkInHora ? 'En Curso' : 'Pendiente')),
            actividadesRealizadas: p.actividadesRealizadas || '',
            observaciones: p.observaciones || '',
            compromisos: p.compromisos || '',
            lat: p.checkInLat || null,
            lng: p.checkInLng || null,
            evidencias: Array.isArray(p.evidencias) ? p.evidencias : [],
            firmaCliente: p.firmaCliente || null
          }))
        };
      });

      res.json(rutasEnriquecidas);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // Iniciar Ruta Asignada (pasa a estado "En Curso")
  async iniciarRutaAsignada(req, res) {
    try {
      const { id } = req.params;
      const { comentario = '' } = req.body || {};
      const result = await actividadesService.actualizarEstado(req.user.id, id, {
        estado: 'En Curso',
        accion: 'INICIAR_RUTA',
        comentario: comentario || 'Ruta iniciada por el asesor en operación de campo.'
      });
      if (!result.success) return res.status(400).json({ error: result.error });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'INICIAR_RUTA', ruta: result.actividad });
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ESTADO', actividad: result.actividad, tarea: result.actividad });
        io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, ruta: result.actividad, actividad: result.actividad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Cerrar / Finalizar Ruta Asignada con Observación General obligatoria para el Delegado
  async cerrarRutaAsignada(req, res) {
    try {
      const { id } = req.params;
      const { observacionGeneral, observacionCierre, comentario, evidencias = [], adjuntos = [] } = req.body || {};
      const obsFinal = (observacionGeneral || observacionCierre || comentario || '').trim();
      if (!obsFinal) {
        return res.status(400).json({ error: 'Debe ingresar una observación general del cierre de la ruta para el Delegado.' });
      }

      const result = await actividadesService.actualizarEstado(req.user.id, id, {
        estado: 'Finalizada',
        accion: 'CIERRE_RUTA',
        observacionGeneral: obsFinal,
        comentario: obsFinal,
        evidencias,
        adjuntos
      });
      if (!result.success) return res.status(400).json({ error: result.error });

      await this.registrarAuditoria(req.user.id, 'CAMPO_RUTA_FINALIZADA', {
        rutaId: id,
        codigo: result.actividad.codigo,
        observacionGeneral: obsFinal
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'CIERRE_RUTA', ruta: result.actividad, observacionCierre: obsFinal });
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ESTADO', actividad: result.actividad, tarea: result.actividad });
        io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, ruta: result.actividad, actividad: result.actividad });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Solicitar Acción / Exigir Seguimiento por parte del Delegado a un Asesor sobre Cliente, Ruta o Venta
  async solicitarAccionDelegado(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede emitir solicitudes de acción y exigir seguimiento.' });
      }

      const paramClienteId = req.params.id || null;
      const {
        usuarioId: bodyUsuarioId,
        comercialId,
        asesorId,
        clienteExternoId: bodyClienteId,
        clienteId,
        clienteNombre: bodyClienteNombre = '',
        rutaId = null,
        ventaId = null,
        tipoAccion = 'Seguimiento Obligatorio a Cliente',
        titulo = '',
        instrucciones: bodyInstrucciones = '',
        instruccion = '',
        observaciones = '',
        prioridad = 'Alta',
        fechaLimite = null
      } = req.body || {};

      const instrucciones = bodyInstrucciones || instruccion || '';
      let resolvedClienteId = paramClienteId || bodyClienteId || clienteId || null;
      let targetUserId = bodyUsuarioId || comercialId || asesorId || null;
      let nombreCliente = bodyClienteNombre || '';

      if (resolvedClienteId) {
        if (String(resolvedClienteId).startsWith('VIS-CLI-')) {
          const visId = String(resolvedClienteId).replace('VIS-CLI-', '');
          const visBase = await prisma.visitaCampo.findUnique({ where: { id: visId } }).catch(() => null);
          if (visBase) {
            targetUserId = targetUserId || visBase.usuarioId;
            nombreCliente = nombreCliente || visBase.resultadoResumen || 'Cliente en Terreno';
            // Promover a cliente formal para registrar el seguimiento exigido
            let formal = await prisma.clienteExternoCampo.findFirst({
              where: { nombre: { equals: nombreCliente, mode: 'insensitive' } }
            });
            if (!formal) {
              const codigoCliente = await nextClienteExternoCodigo(prisma);
              formal = await prisma.clienteExternoCampo.create({
                data: {
                  codigo: codigoCliente,
                  nombre: nombreCliente,
                  contacto: visBase.contactoAtendio || nombreCliente,
                  telefono: 'Registrado en campo',
                  ciudad: 'Cartagena',
                  direccion: visBase.observaciones || 'Visitado en terreno',
                  sectorEconomico: visBase.tipoVisita || 'Comercio',
                  origen: 'Visita en Terreno',
                  tipoRegistro: 'Cliente Potencial',
                  etapaEmbudo: 'Seguimiento',
                  comercialId: targetUserId || req.user.id
                }
              });
            }
            resolvedClienteId = formal.id;
          }
        } else {
          const cliObj = await prisma.clienteExternoCampo.findUnique({ where: { id: resolvedClienteId } }).catch(() => null);
          if (cliObj) {
            targetUserId = targetUserId || cliObj.comercialId;
            nombreCliente = nombreCliente || cliObj.nombre;
          }
        }
      }

      if (!targetUserId && rutaId) {
        const rObj = await prisma.actividadCampo.findUnique({ where: { id: rutaId } }).catch(() => null);
        if (rObj) targetUserId = rObj.usuarioId;
      }

      if (!targetUserId && ventaId) {
        const vObj = await prisma.ventaExternaCampo.findUnique({ where: { id: ventaId }, include: { clienteExterno: true } }).catch(() => null);
        if (vObj) {
          targetUserId = vObj.comercialId;
          resolvedClienteId = resolvedClienteId || vObj.clienteExternoId;
          nombreCliente = nombreCliente || vObj.clienteExterno?.nombre || '';
        }
      }

      if (!targetUserId) {
        return res.status(400).json({ error: 'Debe indicar el asesor comercial responsable de ejecutar la acción.' });
      }

      const detalleInstrucciones = (instrucciones || observaciones || `Realizar seguimiento inmediato y reportar gestión comercial${nombreCliente ? ` al cliente ${nombreCliente}` : ''}.`).trim();
      const tituloAccion = (titulo || (nombreCliente ? `🚨 Seguimiento Exigido: ${nombreCliente}` : `🚨 Acción Exigida: ${tipoAccion}`)).trim();

      // 1. Crear Tarea / Solicitud de Acción de Alta Prioridad en ActividadCampo
      const actResult = await actividadesService.crearActividad(req.user.id, {
        usuarioId: targetUserId,
        titulo: tituloAccion,
        descripcion: detalleInstrucciones,
        prioridad: prioridad || 'Alta',
        fechaProgramada: fechaLimite || new Date(),
        prefijoCodigo: 'ACC',
        esSolicitudAccion: true,
        clienteExternoId: resolvedClienteId,
        clienteNombre: nombreCliente
      });

      // 2. Si está asociado a un cliente, dejar trazabilidad directa en SeguimientoCampo como exigencia del Delegado
      let seguimientoCreado = null;
      if (resolvedClienteId) {
        seguimientoCreado = await prisma.seguimientoCampo.create({
          data: {
            clienteExternoId: resolvedClienteId,
            usuarioId: targetUserId,
            tipoAccion: 'Solicitud del Delegado',
            resultado: 'Seguimiento Exigido por Delegado',
            observaciones: detalleInstrucciones,
            compromisos: detalleInstrucciones,
            proximaActividad: tituloAccion,
            fechaProgramada: fechaLimite ? new Date(fechaLimite) : new Date()
          },
          include: {
            clienteExterno: true,
            usuario: { select: { id: true, nombre: true, apellido: true } }
          }
        }).catch(() => null);
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_SOLICITUD_ACCION_DELEGADO', {
        usuarioId: targetUserId,
        clienteExternoId: resolvedClienteId,
        clienteNombre: nombreCliente,
        titulo: tituloAccion,
        instrucciones: detalleInstrucciones
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_ACCION_DELEGADO', {
          usuarioId: targetUserId,
          clienteExternoId: resolvedClienteId,
          clienteNombre: nombreCliente,
          actividad: actResult.actividad,
          seguimiento: seguimientoCreado,
          instrucciones: detalleInstrucciones,
          timestamp: Date.now()
        });
        io.emit('CAMPO_TAREA_UPDATE', { accion: 'CREAR', tarea: actResult.actividad, actividad: actResult.actividad });
        if (seguimientoCreado) {
          io.emit('CAMPO_SEGUIMIENTO_UPDATE', { accion: 'CREAR', seguimiento: seguimientoCreado });
        }
        io.emit('db_update', { type: 'CAMPO_ACCION_DELEGADO', timestamp: Date.now() });
      }

      res.status(201).json({
        success: true,
        message: 'Solicitud de acción enviada en tiempo real al asesor en campo.',
        actividad: actResult.actividad,
        seguimiento: seguimientoCreado
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // Actualizar / Editar una Ruta Asignada
  async actualizarRuta(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'No autorizado para modificar rutas asignadas.' });
      }

      const { id } = req.params;
      const {
        titulo,
        nombreRuta,
        descripcion,
        notas,
        instrucciones,
        cantidadParadas,
        puntosParada,
        zona,
        comercialId,
        usuarioId,
        fechaRuta,
        fechaProgramada,
        prioridad,
        estado,
        evidencias,
        adjuntos
      } = req.body;

      const rutaExistente = await prisma.actividadCampo.findUnique({
        where: { id }
      });

      if (!rutaExistente) {
        return res.status(404).json({ error: 'Ruta asignada no encontrada.' });
      }

      const updateData = {};
      const comentariosPrev = Array.isArray(rutaExistente.comentarios) ? [...rutaExistente.comentarios] : [];
      const metaPrevIdx = comentariosPrev.findIndex(c => c && c.tipoRegistro === 'META_RUTA_FORMULARIO');
      const metaPrev = metaPrevIdx >= 0 ? comentariosPrev[metaPrevIdx] : {};

      const nombreRutaFinal = String((titulo || nombreRuta || metaPrev.nombreRuta || rutaExistente.titulo || '').replace(/^Ruta:\s*/i, '')).trim();
      if (titulo || nombreRuta) {
        updateData.titulo = `Ruta: ${nombreRutaFinal}`;
      }

      const cantFinal = cantidadParadas !== undefined && cantidadParadas !== null && cantidadParadas !== ''
        ? Math.max(1, parseInt(cantidadParadas, 10) || 1)
        : (metaPrev.cantidadParadas || 1);
      const puntosFinal = puntosParada !== undefined ? String(puntosParada || '').trim() : (metaPrev.puntosParada || '');
      const instrFinal = (instrucciones !== undefined || notas !== undefined)
        ? String(instrucciones !== undefined ? instrucciones : notas || '').trim()
        : (metaPrev.instrucciones || '');

      if (descripcion !== undefined || notas !== undefined || instrucciones !== undefined || puntosParada !== undefined || cantidadParadas !== undefined) {
        if (descripcion !== undefined && notas === undefined && instrucciones === undefined && puntosParada === undefined && cantidadParadas === undefined) {
          updateData.descripcion = descripcion.trim();
        } else {
          const detalle = instrFinal || `Ruta asignada: ${nombreRutaFinal}.`;
          updateData.descripcion = `Actividad / Instrucciones: ${detalle}\nCantidad de paradas: ${cantFinal}${puntosFinal ? `\nParadas e itinerario:\n${puntosFinal}` : ''}`;
        }
        const nuevoMeta = {
          tipoRegistro: 'META_RUTA_FORMULARIO',
          nombreRuta: nombreRutaFinal,
          cantidadParadas: cantFinal,
          puntosParada: puntosFinal,
          instrucciones: instrFinal,
          zona: zona || metaPrev.zona || 'Comercial',
          fechaRuta: (fechaProgramada || fechaRuta) ? String(fechaProgramada || fechaRuta).split('T')[0] : (metaPrev.fechaRuta || '')
        };
        if (metaPrevIdx >= 0) {
          comentariosPrev[metaPrevIdx] = nuevoMeta;
        } else {
          comentariosPrev.unshift(nuevoMeta);
        }
        updateData.comentarios = comentariosPrev;
      }

      const nuevoUsuarioId = usuarioId || comercialId;
      if (nuevoUsuarioId) {
        updateData.usuarioId = nuevoUsuarioId;
      }

      const nuevaFecha = fechaProgramada || fechaRuta;
      if (nuevaFecha) {
        updateData.fechaProgramada = String(nuevaFecha).includes('T')
          ? new Date(nuevaFecha)
          : new Date(`${String(nuevaFecha).split('T')[0]}T12:00:00.000Z`);
      }

      if (prioridad) updateData.prioridad = prioridad;
      if (estado) {
        updateData.estado = estado;
        if (estado === 'Finalizada' || estado === 'Completada') {
          updateData.fechaFinalizacion = new Date();
        }
      }

      const files = evidencias || adjuntos;
      if (Array.isArray(files)) {
        updateData.evidencias = files;
      }

      const rutaActualizada = await prisma.actividadCampo.update({
        where: { id },
        data: updateData,
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, telefono: true } },
          asignadoPor: { select: { id: true, nombre: true, apellido: true } }
        }
      });
      if (this._bootstrapComercialCache) this._bootstrapComercialCache.clear();
      if (this._bootstrapGerencialCache) this._bootstrapGerencialCache.clear();

      await this.registrarAuditoria(req.user.id, 'CAMPO_RUTA_ACTUALIZADA', {
        id,
        codigo: rutaActualizada.codigo,
        titulo: rutaActualizada.titulo,
        cambios: updateData
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'MODIFICAR', ruta: rutaActualizada });
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'MODIFICAR', actividad: rutaActualizada, tarea: rutaActualizada });
        io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
      }

      res.json({
        success: true,
        message: 'Ruta actualizada correctamente.',
        ruta: rutaActualizada
      });
    } catch (err) {
      console.error('Error actualizando ruta de campo:', err);
      res.status(500).json({ error: err.message });
    }
  }

  // Eliminar una Ruta Asignada específica
  async eliminarRuta(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'No autorizado para eliminar rutas asignadas.' });
      }

      const { id } = req.params;

      const rutaExistente = await prisma.actividadCampo.findUnique({
        where: { id }
      });

      if (!rutaExistente) {
        return res.status(404).json({ error: 'Ruta asignada no encontrada.' });
      }

      // Eliminar evidencias hijas asociadas si las hay
      await prisma.evidenciaCampo.deleteMany({
        where: { actividadId: id }
      }).catch(() => {});

      await prisma.actividadCampo.delete({
        where: { id }
      });

      await this.registrarAuditoria(req.user.id, 'CAMPO_RUTA_ELIMINADA', {
        id,
        codigo: rutaExistente.codigo,
        titulo: rutaExistente.titulo
      });

      const io = req.app ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_RUTA_UPDATE', { accion: 'ELIMINAR', id });
        io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ELIMINAR', id });
        io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
      }

      res.json({
        success: true,
        message: 'Ruta eliminada correctamente.',
        id
      });
    } catch (err) {
      console.error('Error eliminando ruta de campo:', err);
      res.status(500).json({ error: err.message });
    }
  }

  // Eliminar TODAS las Rutas Asignadas
  async eliminarTodasRutas(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'No autorizado para eliminar todas las rutas asignadas.' });
      }

      const { usuarioId } = req.query;
      const where = {
        AND: [
          { NOT: { codigo: { startsWith: 'INF-' } } },
          {
            OR: [
              { codigo: { startsWith: 'RUT-' } },
              { titulo: { contains: 'Ruta', mode: 'insensitive' } }
            ]
          }
        ]
      };

      if (usuarioId) {
        where.usuarioId = usuarioId;
      }

      const rutas = await prisma.actividadCampo.findMany({
        where,
        select: { id: true }
      });

      const ids = rutas.map(r => r.id);

      if (ids.length > 0) {
        await prisma.evidenciaCampo.deleteMany({
          where: { actividadId: { in: ids } }
        }).catch(() => {});

        const result = await prisma.actividadCampo.deleteMany({
          where: { id: { in: ids } }
        });

        await this.registrarAuditoria(req.user.id, 'CAMPO_TODAS_RUTAS_ELIMINADAS', {
          totalEliminadas: result.count,
          usuarioFiltro: usuarioId || 'TODOS'
        });

        const io = req.app ? req.app.get('io') : null;
        if (io) {
          io.emit('CAMPO_RUTA_UPDATE', { accion: 'ELIMINAR_TODAS', ids });
          io.emit('CAMPO_ACTIVIDAD_UPDATE', { accion: 'ELIMINAR_TODAS', ids });
          io.emit('db_update', { type: 'CAMPO_RUTA_UPDATE', timestamp: Date.now() });
        }

        return res.json({
          success: true,
          count: result.count,
          message: `Se eliminaron ${result.count} rutas asignadas correctamente.`
        });
      }

      res.json({
        success: true,
        count: 0,
        message: 'No hay rutas asignadas para eliminar.'
      });
    } catch (err) {
      console.error('Error eliminando todas las rutas de campo:', err);
      res.status(500).json({ error: err.message });
    }
  }

  // --- TRAZABILIDAD COMPLETA DE CALLE POR FECHA ---
  async getHistorialDiaCompleto(req, res) {
    try {
      const { usuarioId, fecha } = req.query;
      const targetUserId = this.esDelegado(req.user) ? (usuarioId || req.user.id) : req.user.id;
      const fechaConsulta = fecha || getFechaColombia(new Date());

      const startOfDay = new Date(`${fechaConsulta}T00:00:00-05:00`);
      const endOfDay = new Date(`${fechaConsulta}T23:59:59.999-05:00`);

      // 1. Jornada laboral de ese día
      const jornada = await prisma.jornadaLaboral.findFirst({
        where: {
          usuarioId: targetUserId,
          fecha: { gte: startOfDay, lte: endOfDay }
        },
        include: {
          pausas: true
        },
        orderBy: { horaInicio: 'asc' }
      });

      // 2. Visitas comerciales programadas / ejecutadas de ese día
      const visitas = await prisma.visitaCampo.findMany({
        where: {
          usuarioId: targetUserId,
          fechaProgramada: { gte: startOfDay, lte: endOfDay }
        },
        include: {
          cliente: true,
          clienteExterno: true,
          prospecto: true,
          seguimientos: true
        },
        orderBy: { checkInHora: 'asc' }
      });

      // 3. Recorrido GPS y paradas
      const trackingData = await trackingService.getHistorialRecorrido(targetUserId, fechaConsulta);

      // 4. Actividades del día
      const actividades = await prisma.actividadCampo.findMany({
        where: {
          usuarioId: targetUserId,
          fechaProgramada: { gte: startOfDay, lte: endOfDay }
        },
        include: {
          asignadoPor: { select: { id: true, nombre: true, apellido: true } }
        }
      });

      // 5. Construir Timeline cronológico integrado
      const timeline = [];
      if (jornada) {
        timeline.push({
          tipo: 'JORNADA_INICIO',
          hora: jornada.horaInicio,
          titulo: 'Inicio de Jornada Laboral',
          descripcion: jornada.direccionInicio || 'Punto de partida',
          lat: jornada.latInicio,
          lng: jornada.lngInicio,
          dispositivo: jornada.dispositivo
        });

        (jornada.pausas || []).forEach(p => {
          timeline.push({
            tipo: 'PAUSA_INICIO',
            hora: p.horaInicio,
            titulo: `Inicio de ${p.tipo || 'Pausa'}`,
            descripcion: p.motivo || '',
            lat: p.lat,
            lng: p.lng
          });
          if (p.horaFin) {
            timeline.push({
              tipo: 'PAUSA_FIN',
              hora: p.horaFin,
              titulo: `Fin de ${p.tipo || 'Pausa'}`,
              descripcion: `Duración: ${p.duracionMin || 0} min`,
              lat: p.lat,
              lng: p.lng
            });
          }
        });
      }

      visitas.forEach(v => {
        const clienteNom = v.resultadoResumen || v.clienteExterno?.nombre || v.cliente?.nom || v.prospecto?.nombreComercial || 'Lugar de Visita';
        if (v.checkInHora) {
          timeline.push({
            tipo: 'VISITA_LLEGADA',
            hora: v.checkInHora,
            titulo: `Llegada a Visita: ${clienteNom}`,
            descripcion: `Check-in geoverificado (${v.tipoVisita})`,
            lat: v.checkInLat,
            lng: v.checkInLng,
            visitaId: v.id,
            clienteNom
          });
        }
        if (v.checkOutHora) {
          timeline.push({
            tipo: 'VISITA_SALIDA',
            hora: v.checkOutHora,
            titulo: `Salida de Visita: ${clienteNom}`,
            descripcion: `Resultado: ${v.resultadoVisita || 'Realizada'} - Estancia: ${v.duracionMin} min`,
            lat: v.checkOutLat,
            lng: v.checkOutLng,
            resultado: v.resultadoVisita,
            duracionMin: v.duracionMin,
            observaciones: v.observaciones,
            firmaCliente: v.firmaCliente,
            evidencias: v.evidencias
          });
        }
      });

      if (jornada && jornada.horaFin) {
        timeline.push({
          tipo: 'JORNADA_FIN',
          hora: jornada.horaFin,
          titulo: 'Cierre de Jornada Laboral',
          descripcion: `Tiempo trabajado: ${Math.round(jornada.tiempoTotalMin / 60)}h ${jornada.tiempoTotalMin % 60}m. Distancia: ${jornada.distanciaKm} km`,
          lat: jornada.latFin,
          lng: jornada.lngFin
        });
      }

      // Ordenar cronológicamente
      timeline.sort((a, b) => new Date(a.hora) - new Date(b.hora));

      res.json({
        success: true,
        fecha: fechaConsulta,
        usuarioId: targetUserId,
        jornada,
        visitas,
        recorrido: trackingData,
        timeline,
        actividades
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- PANEL OPERATIVO EN VIVO PARA EL DELEGADO DE GERENCIA ---
  async getPanelOperativo(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Acceso restringido al Delegado de Gerencia.' });
      }

      await autoCerrarJornadasVencidas(prisma);

      const ahora = new Date();
      const { startOfDay, endOfDay } = getColombiaDayBounds(ahora);

      // Consulta de presencia real conectada a la secuencia de inicio de sesión y telemetría
      let dataPresencia = null;
      try {
        dataPresencia = await auditoriaService.obtenerSesionesActivas(ahora);
      } catch (ePres) {
        console.warn('[getPanelOperativo] Error consultando auditoriaService:', ePres?.message);
      }
      const presenciaMap = new Map();
      (dataPresencia?.usuarios || []).forEach(p => {
        presenciaMap.set(String(p.id), p);
      });

      // 1. Obtener únicamente operadores con perfil Comercial en Campo (nunca Delegados ni Administradores)
      const comerciales = await prisma.user.findMany({
        where: this.getFiltroOperadoresCampo(),
        select: {
          id: true,
          nombre: true,
          apellido: true,
          cargo: true,
          user: true,
          telefono: true,
          correo: true,
          foto: true,
          isOnline: true,
          lat: true,
          lng: true,
          lastLocationUpdate: true,
          roleId: true,
          esComercialCampo: true,
          esDelegadoGerencia: true,
          role: { select: { id: true, name: true } }
        },
        orderBy: { nombre: 'asc' }
      });

      const comercialesIds = comerciales.map(c => c.id);

      // Delegado de Gerencia supervisor activo
      let delegadoSupervisor = await prisma.user.findFirst({
        where: { esDelegadoGerencia: true },
        select: { nombre: true, apellido: true, cargo: true }
      });
      if (!delegadoSupervisor) {
        delegadoSupervisor = await prisma.user.findFirst({
          where: {
            OR: [
              { roleId: '1' },
              { role: { name: { contains: 'director comercial', mode: 'insensitive' } } },
              { role: { name: { contains: 'dirección comercial', mode: 'insensitive' } } }
            ]
          },
          select: { nombre: true, apellido: true, cargo: true }
        });
      }
      const delegadoResponsableTexto = delegadoSupervisor
        ? `${delegadoSupervisor.nombre} ${delegadoSupervisor.apellido || ''}`.trim() + (delegadoSupervisor.cargo ? ` (${delegadoSupervisor.cargo})` : ' (Delegado de Gerencia)')
        : 'Delegación General de Gerencia';

      // 2. Todas las jornadas de HOY (estrictamente dentro de la fecha de hoy, orden cronológico)
      const todasJornadasHoy = await prisma.jornadaLaboral.findMany({
        where: {
          usuarioId: { in: comercialesIds },
          horaInicio: { gte: startOfDay, lte: endOfDay }
        },
        orderBy: { horaInicio: 'desc' }
      });

      const jornadasActivasPorUsuario = new Map();
      const ultimaJornadaPorUsuario = new Map();
      todasJornadasHoy.forEach(j => {
        const uId = String(j.usuarioId);
        if (!ultimaJornadaPorUsuario.has(uId)) {
          ultimaJornadaPorUsuario.set(uId, j);
        }
        if (['Iniciada', 'En Pausa', 'En Ruta', 'Activa'].includes(j.estado) && !j.horaFin && !jornadasActivasPorUsuario.has(uId)) {
          jornadasActivasPorUsuario.set(uId, j);
        }
      });

      // 3. Visitas del día (select liviano sin adjuntos/firmas de Cliente)
      const visitasHoy = await prisma.visitaCampo.findMany({
        where: {
          usuarioId: { in: comercialesIds },
          OR: [
            { fechaProgramada: { gte: startOfDay, lte: endOfDay } },
            { checkInHora: { gte: startOfDay, lte: endOfDay } },
            { createdAt: { gte: startOfDay, lte: endOfDay } }
          ]
        },
        include: {
          cliente: { select: { id: true, nom: true, direccion: true, tel: true } },
          prospecto: true,
          clienteExterno: true
        },
        take: 200
      });

      const visitasEnCursoPorUsuario = new Map();
      visitasHoy.filter(v => v.estado === 'En Curso').forEach(v => {
        visitasEnCursoPorUsuario.set(String(v.usuarioId), v);
      });

      // 4. Último ping GPS de hoy por comercial (evitar Prisma distinct en memoria; limitar a los más recientes)
      const ultimosPingsHoy = comercialesIds.length > 0
        ? await prisma.rastreoUbicacion.findMany({
            where: {
              usuarioId: { in: comercialesIds },
              timestamp: { gte: startOfDay }
            },
            orderBy: { timestamp: 'desc' },
            take: 150
          })
        : [];
      const pingPorUsuario = new Map();
      ultimosPingsHoy.forEach(p => {
        const uId = String(p.usuarioId);
        if (!pingPorUsuario.has(uId)) {
          pingPorUsuario.set(uId, p);
        }
      });

      // Helper formateador de hora
      const formatHora = (dateVal) => {
        if (!dateVal) return '--';
        const d = new Date(dateVal);
        if (isNaN(d.getTime())) return '--';
        return d.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: true });
      };

      // 5. Clasificar comerciales con información integral para "PERSONAL DE CAMPO"
      let conectadosCount = 0;
      let enVisitaCount = 0;
      let disponiblesCount = 0;

      const comercialesDetalle = comerciales.map(c => {
        const cKey = String(c.id);
        const pres = presenciaMap.get(cKey) || presenciaMap.get(String(c.id));
        const jActiva = jornadasActivasPorUsuario.get(cKey) || jornadasActivasPorUsuario.get(c.id);
        const jUltima = ultimaJornadaPorUsuario.get(cKey) || ultimaJornadaPorUsuario.get(c.id);
        const vEnCurso = visitasEnCursoPorUsuario.get(cKey) || visitasEnCursoPorUsuario.get(c.id);
        const pingGps = pingPorUsuario.get(cKey) || pingPorUsuario.get(c.id);

        const isOnlineReal = Boolean(pres?.isOnline || (pres?.estadoPresencia === 'EN_LINEA') || jActiva || c.isOnline);
        const primerIngreso = pres?.primerIngreso || (jActiva ? jActiva.horaInicio : null);
        const ultimoAccesoHoy = pres?.ultimoAccesoHoy || null;

        const updateTime = pingGps?.timestamp
          ? new Date(pingGps.timestamp).getTime()
          : (c.lastLocationUpdate ? Number(c.lastLocationUpdate) : null);
        const pingReciente = updateTime ? (ahora.getTime() - updateTime < 15 * 60 * 1000) : false;

        let estadoOperativo = 'desconectado';
        let estado = 'Fuera de Turno';
        let disponible = false;
        let detalleVisita = null;

        if (jActiva) {
          conectadosCount++;
          if (vEnCurso) {
            estadoOperativo = 'en_visita';
            estado = 'Visitando cliente';
            enVisitaCount++;
            const minutosEnVisita = vEnCurso.checkInHora
              ? Math.max(1, Math.round((ahora - new Date(vEnCurso.checkInHora)) / 60000))
              : 0;
            const nombreCliente = vEnCurso.clienteExterno?.nombre || vEnCurso.cliente?.nom || vEnCurso.prospecto?.nombreComercial || 'Cliente';
            detalleVisita = {
              visitaId: vEnCurso.id,
              clienteNombre: nombreCliente,
              minutosEnVisita,
              tipoVisita: vEnCurso.tipoVisita
            };
          } else if (jActiva.estado === 'En Pausa') {
            estadoOperativo = 'en_pausa';
            estado = 'En Pausa';
          } else {
            estadoOperativo = 'en_jornada';
            estado = pingReciente ? 'En Ruta' : 'En Ruta (Sin Señal)';
            disponible = true;
            disponiblesCount++;
          }
        } else if (jUltima?.estado === 'Finalizada') {
          estadoOperativo = 'finalizada';
          estado = 'Jornada finalizada';
        } else if (isOnlineReal) {
          estadoOperativo = 'en_espera';
          estado = 'En Línea (Sin Turno)';
          disponible = false;
        }

        // Ubicación
        let latVal = (pingReciente && pingGps?.lat) ? pingGps.lat : (c.lat || null);
        let lngVal = (pingReciente && pingGps?.lng) ? pingGps.lng : (c.lng || null);
        let ultimaUbicacion = 'Sin reporte GPS';
        if (latVal && lngVal && (jActiva || pingReciente)) {
          const horaGps = updateTime ? ` (${formatHora(updateTime)})` : '';
          ultimaUbicacion = `Lat: ${Number(latVal).toFixed(4)}, Lng: ${Number(lngVal).toFixed(4)}${horaGps}`;
        }

        // Jornada horas
        const jornadaIniciada = jUltima?.horaInicio ? formatHora(jUltima.horaInicio) : '--';
        const jornadaFinalizada = jUltima?.horaFin ? formatHora(jUltima.horaFin) : (jActiva ? 'En curso' : '--');
        const visitandoCliente = vEnCurso
          ? (vEnCurso.clienteExterno?.nombre || vEnCurso.cliente?.nom || vEnCurso.prospecto?.nombreComercial || 'Cliente en Visita')
          : 'Ninguno';

        // Batería real (0 simulación)
        const bateriaVal = (pingReciente && pingGps?.bateria != null)
          ? Number(pingGps.bateria)
          : (jActiva?.bateriaInicio != null ? Number(jActiva.bateriaInicio) : null);
        const velocidadVal = (pingReciente && pingGps?.velocidad != null)
          ? Math.round(Number(pingGps.velocidad))
          : 0;

        return {
          ...c,
          nombreCompleto: `${c.nombre} ${c.apellido || ''}`.trim(),
          perfil: c.role?.name || c.cargo || 'Comercial en Campo',
          cargo: c.cargo || 'Asesor Comercial',
          isOnline: isOnlineReal,
          primerIngreso,
          ultimoAccesoHoy,
          estadoPresencia: pres?.estadoPresencia || (isOnlineReal ? 'EN_LINEA' : 'DESCONECTADO'),
          estado,
          estadoOperativo,
          disponible,
          bateria: bateriaVal,
          velocidad: velocidadVal,
          jornadaIniciada,
          jornadaFinalizada,
          ultimaUbicacion,
          visitandoCliente,
          delegadoResponsable: delegadoResponsableTexto,
          jornadaActivaId: jActiva?.id || null,
          horaInicioJornada: jActiva?.horaInicio || null,
          latActual: latVal || null,
          lngActual: lngVal || null,
          enVivo: Boolean(jActiva && pingReciente && isOnlineReal),
          detalleVisita
        };
      });

      // 5. Métricas de visitas de hoy
      const totalVisitasHoy = visitasHoy.length;
      const realizadasHoy = visitasHoy.filter(v => v.estado === 'Realizada').length;
      const noEfectivasHoy = visitasHoy.filter(v => v.estado === 'No Efectiva').length;
      const programadasHoy = visitasHoy.filter(v => v.estado === 'Programada').length;

      // 6. Ventas y cotizaciones de hoy originadas en visitas
      let ventasMontoHoy = 0;
      let ventasCantidadHoy = 0;
      visitasHoy.forEach(v => {
        if (v.resultadoVisita === 'Venta realizada') ventasCantidadHoy++;
      });

      // 7. Seguimientos pendientes hoy
      const seguimientosPendientes = await prisma.seguimientoCampo.count({
        where: {
          usuarioId: { in: comercialesIds },
          fechaProgramada: { gte: startOfDay, lte: endOfDay }
        }
      });

      // 8. Rutas activas hoy
      const rutasActivas = await prisma.actividadCampo.count({
        where: {
          titulo: { startsWith: 'Ruta:' },
          fechaProgramada: { gte: startOfDay, lte: endOfDay },
          estado: { notIn: ['Finalizada', 'Completada', 'Cancelada'] }
        }
      });

      // 9. Actividades / Tareas asignadas hoy
      const actividadesHoy = await prisma.actividadCampo.findMany({
        where: {
          usuarioId: { in: comercialesIds },
          fechaProgramada: { gte: startOfDay, lte: endOfDay }
        },
        select: {
          id: true,
          estado: true
        }
      });
      const actAsignadasCount = actividadesHoy.length;
      const actCumplidasCount = actividadesHoy.filter(a => a.estado === 'Finalizada' || a.estado === 'Completada').length;
      const pctCumplimiento = actAsignadasCount > 0
        ? Math.round((actCumplidasCount / actAsignadasCount) * 100)
        : (totalVisitasHoy > 0 ? Math.round((realizadasHoy / totalVisitasHoy) * 100) : 0);

      res.json({
        success: true,
        fecha: ahora.toISOString().split('T')[0],
        metricas: {
          comercialesTotal: comerciales.length,
          conectados: conectadosCount,
          enVisita: enVisitaCount,
          disponibles: disponiblesCount,
          totalVisitasHoy,
          visitasRealizadas: realizadasHoy,
          visitasEnCurso: enVisitaCount,
          visitasProgramadas: programadasHoy,
          visitasNoEfectivas: noEfectivasHoy,
          ventasCantidadHoy,
          ventasMontoHoy,
          seguimientosPendientes,
          rutasActivas,
          actividadesAsignadas: actAsignadasCount,
          actividadesCumplidas: actCumplidasCount,
          tareasAsignadas: actAsignadasCount,
          tareasCumplidas: actCumplidasCount,
          pctCumplimiento
        },
        comerciales: comercialesDetalle,
        personalCampo: comercialesDetalle
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // =================================================================
  // --- OPERACIÓN COMERCIAL EXTERNA INDEPENDIENTE ---
  // =================================================================

  // --- CLASIFICACIONES CONFIGURABLES DE CLIENTES ---
  async getClasificaciones(req, res) {
    try {
      const data = await operacionExternaService.getClasificaciones(req.query.incluirInactivos === 'true');
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async crearClasificacion(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Operación restringida al Administrador o Delegado de Gerencia.' });
      }
      const data = await operacionExternaService.crearClasificacion(req.body);
      await this.registrarAuditoria(req.user.id, 'CREAR_CLASIFICACION_CLIENTE', { id: data.id, nombre: data.nombre }, null, req);
      res.status(201).json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarClasificacion(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Operación restringida al Administrador o Delegado de Gerencia.' });
      }
      const data = await operacionExternaService.actualizarClasificacion(req.params.id, req.body);
      await this.registrarAuditoria(req.user.id, 'ACTUALIZAR_CLASIFICACION_CLIENTE', { id: data.id, nombre: data.nombre }, null, req);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarClasificacion(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Operación restringida al Administrador o Delegado de Gerencia.' });
      }
      const data = await operacionExternaService.eliminarClasificacion(req.params.id);
      await this.registrarAuditoria(req.user.id, 'ELIMINAR_CLASIFICACION_CLIENTE', { id: req.params.id }, null, req);
      res.json({ success: true, data });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  applyPaginationHeaders(res, items, reqQuery = {}) {
    const list = Array.isArray(items) ? items : [];
    const total = list.length;
    const rawPage = reqQuery?.page != null ? parseInt(reqQuery.page, 10) : null;
    const rawLimit = reqQuery?.limit != null ? parseInt(reqQuery.limit, 10) : null;
    const hasPagination = Number.isFinite(rawPage) && rawPage > 0;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : (hasPagination ? 25 : Math.max(total, 1));
    const page = hasPagination ? rawPage : 1;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    if (res && typeof res.setHeader === 'function') {
      res.setHeader('X-Total-Count', String(total));
      res.setHeader('X-Page', String(page));
      res.setHeader('X-Limit', String(limit));
      res.setHeader('X-Total-Pages', String(totalPages));
    }
    if (!hasPagination) return list;
    const start = (page - 1) * limit;
    return list.slice(start, start + limit);
  }

  async getClientesExternos(req, res) {
    try {
      const { etapa, tipo, clasificacion, search, usuarioId } = req.query;
      const esDel = this.esDelegado(req.user);
      const targetUserId = esDel ? usuarioId : req.user.id;
      const data = await operacionExternaService.getClientesExternos({
        usuarioId: targetUserId,
        etapa,
        tipo,
        clasificacion,
        search,
        esDelegado: esDel
      });
      res.json(this.applyPaginationHeaders(res, data, req.query));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getClienteExternoById(req, res) {
    try {
      const data = await operacionExternaService.getClienteExternoById(req.params.id);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async crearClienteExterno(req, res) {
    try {
      const requestedComercialId = req.body?.comercialId || req.body?.usuarioId || null;
      const targetComercialId = (this.esDelegado(req.user) && requestedComercialId)
        ? requestedComercialId
        : req.user.id;
      const data = await operacionExternaService.crearClienteExterno(targetComercialId, req.body);
      
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_CLIENTE_UPDATE', {
          accion: 'CREAR',
          cliente: data,
          usuarioId: req.user.id,
          usuarioNombre: `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_CLIENTE_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CREAR_CLIENTE_EXTERNO', { id: data.id, nombre: data.nombre }, null, req);
      res.status(201).json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarClienteExterno(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);

      // Si el cliente proviene de una visita de campo (VIS-CLI-...), promoverlo al directorio formal
      if (String(id).startsWith('VIS-CLI-')) {
        const visitaId = String(id).replace('VIS-CLI-', '');
        const visitaBase = await prisma.visitaCampo.findUnique({ where: { id: visitaId } });
        if (!visitaBase) {
          return res.status(404).json({ error: 'Registro de cliente en terreno no encontrado.' });
        }
        const targetComercialId = req.body.comercialId || visitaBase.usuarioId || req.user.id;
        const nuevoFormal = await operacionExternaService.crearClienteExterno(targetComercialId, {
          nombre: req.body.nombre || visitaBase.resultadoResumen || 'Cliente en Terreno',
          nitDoc: req.body.nitDoc || null,
          contacto: req.body.contacto || visitaBase.contactoAtendio || null,
          telefono: req.body.telefono || 'Sin teléfono',
          correo: req.body.correo || null,
          ciudad: req.body.ciudad || 'Cartagena',
          direccion: req.body.direccion || visitaBase.observaciones || null,
          sectorEconomico: req.body.sectorEconomico || 'Comercio',
          etapaEmbudo: req.body.etapaEmbudo || 'Visita',
          notas: req.body.notas || visitaBase.actividadesRealizadas || null
        });
        await prisma.visitaCampo.updateMany({
          where: { resultadoResumen: { equals: visitaBase.resultadoResumen || '', mode: 'insensitive' } },
          data: { clienteExternoId: nuevoFormal.id, usuarioId: targetComercialId }
        }).catch(() => {});
        return res.json(nuevoFormal);
      }

      const cliente = await prisma.clienteExternoCampo.findUnique({ where: { id } });
      if (!cliente) {
        return res.status(404).json({ error: 'Cliente externo no encontrado.' });
      }
      if (!esDel && cliente.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para modificar este cliente externo.' });
      }

      const data = await operacionExternaService.actualizarClienteExterno(id, req.body);
      
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_CLIENTE_UPDATE', {
          accion: 'ACTUALIZAR',
          cliente: data,
          usuarioId: req.user.id,
          usuarioNombre: `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_CLIENTE_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'ACTUALIZAR_CLIENTE_EXTERNO', { id: data.id }, null, req);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async cambiarEtapaEmbudo(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const etapa = req.body.nuevaEtapa || req.body.etapaEmbudo || req.body.etapa;
      const nota = req.body.nota || req.body.observaciones || req.body.motivo || '';

      if (String(id).startsWith('VIS-CLI-')) {
        const visitaId = String(id).replace('VIS-CLI-', '');
        const visitaBase = await prisma.visitaCampo.findUnique({ where: { id: visitaId } });
        if (!visitaBase) return res.status(404).json({ error: 'Cliente no encontrado.' });
        const nuevoFormal = await operacionExternaService.crearClienteExterno(visitaBase.usuarioId || req.user.id, {
          nombre: visitaBase.resultadoResumen || 'Cliente en Terreno',
          contacto: visitaBase.contactoAtendio || null,
          telefono: 'Sin teléfono',
          ciudad: 'Cartagena',
          direccion: visitaBase.observaciones || null,
          etapaEmbudo: etapa || 'Visita',
          notas: nota || visitaBase.actividadesRealizadas || null
        });
        await prisma.visitaCampo.updateMany({
          where: { resultadoResumen: { equals: visitaBase.resultadoResumen || '', mode: 'insensitive' } },
          data: { clienteExternoId: nuevoFormal.id }
        }).catch(() => {});
        return res.json(nuevoFormal);
      }

      const cliente = await prisma.clienteExternoCampo.findUnique({ where: { id } });
      if (!cliente) {
        return res.status(404).json({ error: 'Cliente externo no encontrado.' });
      }
      if (!esDel && cliente.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para modificar este cliente externo.' });
      }

      const data = await operacionExternaService.cambiarEtapaEmbudo(id, req.user.id, etapa, nota);
      
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_CLIENTE_UPDATE', {
          accion: 'ETAPA',
          cliente: data,
          usuarioId: req.user.id,
          nuevaEtapa: etapa,
          timestamp: Date.now()
        });
      }

      await this.registrarAuditoria(req.user.id, 'CAMBIO_ETAPA_EMBUDO', { id: req.params.id, etapa }, null, req);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarClienteExterno(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);

      if (String(id).startsWith('VIS-CLI-')) {
        const visitaId = String(id).replace('VIS-CLI-', '');
        const visitaBase = await prisma.visitaCampo.findUnique({ where: { id: visitaId } });
        if (!visitaBase) return res.status(404).json({ error: 'Registro no encontrado.' });
        if (!esDel && visitaBase.usuarioId !== req.user.id) {
          return res.status(403).json({ error: 'No autorizado para eliminar este cliente.' });
        }
        await prisma.visitaCampo.deleteMany({
          where: { resultadoResumen: { equals: visitaBase.resultadoResumen || '', mode: 'insensitive' } }
        });
        return res.json({ success: true, message: 'Cliente y sus visitas eliminados correctamente.' });
      }

      const cliente = await prisma.clienteExternoCampo.findUnique({ where: { id } });
      if (!cliente) {
        return res.status(404).json({ error: 'Cliente externo no encontrado.' });
      }

      if (!esDel && cliente.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar este cliente.' });
      }

      await operacionExternaService.eliminarClienteExterno(id);

      await this.registrarAuditoria(req.user.id, 'ELIMINAR_CLIENTE_EXTERNO', { id, nombre: cliente.nombre }, null, req);

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_CLIENTE_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_CLIENTE_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Cliente externo y su historial eliminados correctamente.' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarTodosClientesExternos(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar la cartera completa de clientes.' });
      }

      const { usuarioId } = req.query;
      const result = await operacionExternaService.eliminarTodosClientesExternos({
        usuarioId: usuarioId || null,
        esDelegado: true
      });

      await this.registrarAuditoria(req.user.id, 'ELIMINAR_TODOS_CLIENTES_EXTERNOS', {
        totalEliminados: result.count,
        usuarioFiltro: usuarioId || 'TODOS'
      }, null, req);

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_CLIENTE_UPDATE', { accion: 'ELIMINAR_TODOS', timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_CLIENTE_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, count: result.count, message: `Se eliminaron ${result.count} clientes externos correctamente.` });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getCotizacionesExternas(req, res) {
    try {
      const { clienteExternoId, estado, usuarioId } = req.query;
      const esDel = this.esDelegado(req.user);
      const targetUserId = esDel ? usuarioId : req.user.id;
      const data = await operacionExternaService.getCotizacionesExternas({
        usuarioId: targetUserId,
        clienteExternoId,
        estado,
        esDelegado: esDel
      });
      res.json(this.applyPaginationHeaders(res, data, req.query));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async crearCotizacionExterna(req, res) {
    try {
      const data = await operacionExternaService.crearCotizacionExterna(req.user.id, req.body);
      await this.registrarAuditoria(req.user.id, 'CREAR_COTIZACION_EXTERNA', { id: data.id, codigo: data.codigo, total: data.total }, null, req);
      res.status(201).json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarCotizacionExterna(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const coti = await prisma.cotizacionExternaCampo.findUnique({ where: { id } });
      if (!coti) return res.status(404).json({ error: 'Cotización externa no encontrada.' });
      if (!esDel && coti.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para modificar esta cotización externa.' });
      }

      const data = await operacionExternaService.actualizarCotizacionExterna(id, req.user.id, req.body);
      await this.registrarAuditoria(req.user.id, 'ACTUALIZAR_COTIZACION_EXTERNA', { id: data.id, codigo: data.codigo, total: data.total }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_COTIZACION_EXTERNA_UPDATE', timestamp: Date.now() });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarCotizacionExterna(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const coti = await prisma.cotizacionExternaCampo.findUnique({ where: { id } });
      if (!coti) return res.status(404).json({ error: 'Cotización externa no encontrada.' });
      if (!esDel && coti.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar esta cotización externa.' });
      }

      await operacionExternaService.eliminarCotizacionExterna(id);
      await this.registrarAuditoria(req.user.id, 'ELIMINAR_COTIZACION_EXTERNA', { id }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_COTIZACION_EXTERNA_DELETE', timestamp: Date.now() });
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarTodasCotizacionesExternas(req, res) {
    try {
      const esDel = this.esDelegado(req.user);
      if (!esDel) {
        return res.status(403).json({ error: 'Solo la gerencia o delegados pueden realizar eliminación masiva de cotizaciones.' });
      }
      const targetUserId = req.query.usuarioId || null;
      const result = await operacionExternaService.eliminarTodasCotizacionesExternas(targetUserId);
      await this.registrarAuditoria(req.user.id, 'ELIMINAR_TODAS_COTIZACIONES_EXTERNAS', { count: result.count }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_COTIZACION_EXTERNA_CLEAR', timestamp: Date.now() });
      res.json({ success: true, eliminadas: result.count });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async cambiarEstadoCotizacion(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const coti = await prisma.cotizacionExternaCampo.findUnique({ where: { id } });
      if (!coti) return res.status(404).json({ error: 'Cotización externa no encontrada.' });
      if (!esDel && coti.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para cambiar el estado de esta cotización.' });
      }
      const { nuevoEstado, nota } = req.body;
      const data = await operacionExternaService.cambiarEstadoCotizacion(id, req.user.id, nuevoEstado, nota);
      await this.registrarAuditoria(req.user.id, 'CAMBIO_ESTADO_COTIZACION', { id, nuevoEstado }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_COTIZACION_EXTERNA_UPDATE', timestamp: Date.now() });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async agregarSeguimientoCotizacion(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const coti = await prisma.cotizacionExternaCampo.findUnique({ where: { id } });
      if (!coti) return res.status(404).json({ error: 'Cotización externa no encontrada.' });
      if (!esDel && coti.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para registrar seguimiento en esta cotización.' });
      }
      const data = await operacionExternaService.agregarSeguimientoCotizacion(id, req.user.id, {
        ...req.body,
        usuarioNombre: `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user
      });
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_COTIZACION_EXTERNA_UPDATE', timestamp: Date.now() });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async getVentasExternas(req, res) {
    try {
      const { clienteExternoId, usuarioId } = req.query;
      const esDel = this.esDelegado(req.user);
      const targetUserId = esDel ? usuarioId : req.user.id;
      const data = await operacionExternaService.getVentasExternas({
        usuarioId: targetUserId,
        clienteExternoId,
        esDelegado: esDel
      });
      res.json(this.applyPaginationHeaders(res, data, req.query));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async registrarVentaExterna(req, res) {
    try {
      const data = await operacionExternaService.registrarVentaExterna(req.user.id, req.body);
      await this.registrarAuditoria(req.user.id, 'REGISTRAR_VENTA_EXTERNA', { id: data.id, codigo: data.codigo, valor: data.valorVendido }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_VENTA_EXTERNA_CREATE', timestamp: Date.now() });
      res.status(201).json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async actualizarVentaExterna(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const venta = await prisma.ventaExternaCampo.findUnique({ where: { id } });
      if (!venta) return res.status(404).json({ error: 'Venta externa no encontrada.' });
      if (!esDel && venta.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para modificar esta venta externa.' });
      }

      const data = await operacionExternaService.actualizarVentaExterna(id, req.user.id, req.body);
      await this.registrarAuditoria(req.user.id, 'ACTUALIZAR_VENTA_EXTERNA', { id: data.id, codigo: data.codigo, valor: data.valorVendido }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_VENTA_EXTERNA_UPDATE', timestamp: Date.now() });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarVentaExterna(req, res) {
    try {
      const { id } = req.params;
      const esDel = this.esDelegado(req.user);
      const venta = await prisma.ventaExternaCampo.findUnique({ where: { id } });
      if (!venta) return res.status(404).json({ error: 'Venta externa no encontrada.' });
      if (!esDel && venta.comercialId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar esta venta externa.' });
      }

      await operacionExternaService.eliminarVentaExterna(id);
      await this.registrarAuditoria(req.user.id, 'ELIMINAR_VENTA_EXTERNA', { id }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_VENTA_EXTERNA_DELETE', timestamp: Date.now() });
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async eliminarTodasVentasExternas(req, res) {
    try {
      const esDel = this.esDelegado(req.user);
      if (!esDel) {
        return res.status(403).json({ error: 'Solo la gerencia o delegados pueden realizar eliminación masiva de ventas externas.' });
      }
      const targetUserId = req.query.usuarioId || null;
      const result = await operacionExternaService.eliminarTodasVentasExternas(targetUserId);
      await this.registrarAuditoria(req.user.id, 'ELIMINAR_TODAS_VENTAS_EXTERNAS', { count: result.count }, null, req);
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) io.emit('db_update', { type: 'CAMPO_VENTA_EXTERNA_CLEAR', timestamp: Date.now() });
      res.json({ success: true, eliminadas: result.count });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async getMetricasEmbudo(req, res) {
    try {
      const { usuarioId } = req.query;
      const esDel = this.esDelegado(req.user);
      const targetUserId = esDel ? usuarioId : req.user.id;
      const data = await operacionExternaService.getMetricasEmbudo(targetUserId);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- HISTORIAL DETALLADO DE VISITAS PARA AUDITORÍA GERENCIAL ---
  async getHistorialVisitas(req, res) {
    try {
      const esDel = this.esDelegado(req.user);
      const filtros = { ...req.query };
      if (!esDel) {
        filtros.usuarioId = req.user.id;
      }
      const visitas = await visitasService.getHistorialVisitas(filtros);
      res.json(this.applyPaginationHeaders(res, visitas, req.query));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- CIERRE ADMINISTRATIVO DE JORNADA DE CAMPO ---
  async cerrarJornadaAdministrativa(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Acceso restringido al Delegado de Gerencia.' });
      }
      const { jornadaId, motivo } = req.body;
      if (!jornadaId) return res.status(400).json({ error: 'jornadaId es requerido' });

      const resultado = await jornadaService.cerrarJornadaAdministrativa(jornadaId, req.user.id, motivo);

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_JORNADA_UPDATE', { accion: 'FIN', jornadaId, motivo, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_JORNADA_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_JORNADA_CIERRE_ADMIN', { jornadaId, motivo }, null, req);
      res.json({ success: true, jornada: resultado });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  // --- RESUMEN CONSOLIDADO DE GESTIÓN POR PERÍODO (DIARIO / SEMANAL / MENSUAL / HISTÓRICO) ---
  calcularDistanciaKm(lat1, lon1, lat2, lon2) {
    if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return 0;
    const nLat1 = Number(lat1);
    const nLon1 = Number(lon1);
    const nLat2 = Number(lat2);
    const nLon2 = Number(lon2);
    if (isNaN(nLat1) || isNaN(nLon1) || isNaN(nLat2) || isNaN(nLon2)) return 0;
    if ((nLat1 === 0 && nLon1 === 0) || (nLat2 === 0 && nLon2 === 0)) return 0;
    const R = 6371;
    const dLat = ((nLat2 - nLat1) * Math.PI) / 180;
    const dLon = ((nLon2 - nLon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((nLat1 * Math.PI) / 180) *
        Math.cos((nLat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const dist = R * c;
    return dist <= 150 ? dist : 0;
  }

  async getResumenPeriodoComercial(req, res) {
    try {
      await autoCerrarJornadasVencidas(prisma);

      const esDel = this.esDelegado(req.user);
      const { usuarioId, periodo = 'todos', fecha, fechaDesde, fechaHasta } = req.query;
      const targetUserId = usuarioId && usuarioId !== 'TODOS' ? usuarioId : (esDel ? null : req.user.id);

      const ahora = new Date();
      const hoyColombia = getFechaColombia(ahora);
      const { startOfDay: startOfToday, endOfDay: endOfToday } = getColombiaDayBounds(ahora);

      let inicio = startOfToday;
      let fin = endOfToday;
      let modoPeriodo = String(periodo || 'todos').toLowerCase();

      if (fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) && fecha !== 'TODOS') {
        inicio = new Date(`${fecha}T00:00:00-05:00`);
        fin = new Date(`${fecha}T23:59:59.999-05:00`);
        modoPeriodo = 'dia';
      } else if (modoPeriodo === 'todos') {
        inicio = new Date('2020-01-01T00:00:00-05:00');
        fin = new Date('2030-12-31T23:59:59.999-05:00');
      } else if (modoPeriodo === 'semana') {
        const sevenDaysAgo = new Date(ahora.getTime() - 7 * 24 * 3600 * 1000);
        const startStr = getFechaColombia(sevenDaysAgo);
        inicio = new Date(`${startStr}T00:00:00-05:00`);
        fin = endOfToday;
      } else if (modoPeriodo === 'mes') {
        const thirtyDaysAgo = new Date(ahora.getTime() - 30 * 24 * 3600 * 1000);
        const startStr = getFechaColombia(thirtyDaysAgo);
        inicio = new Date(`${startStr}T00:00:00-05:00`);
        fin = endOfToday;
      } else if (fechaDesde || fechaHasta) {
        if (fechaDesde) inicio = new Date(`${String(fechaDesde).split('T')[0]}T00:00:00-05:00`);
        if (fechaHasta) fin = new Date(`${String(fechaHasta).split('T')[0]}T23:59:59.999-05:00`);
      }

      // 0. Obtener lista oficial de operadores con perfil Comercial en Campo
      const usuariosCampo = await prisma.user.findMany({
        where: this.getFiltroOperadoresCampo(),
        select: {
          id: true,
          nombre: true,
          apellido: true,
          user: true,
          cargo: true,
          telefono: true,
          correo: true,
          foto: true,
          isOnline: true,
          lat: true,
          lng: true,
          lastLocationUpdate: true
        },
        orderBy: { nombre: 'asc' }
      });
      const usuariosCampoIds = usuariosCampo.map(u => u.id);
      const userMap = new Map(usuariosCampo.map((u, idx) => [u.id, { ...u, colorIndex: idx % 8 }]));

      const userWhere = targetUserId
        ? { usuarioId: targetUserId }
        : {};
      const comWhere = targetUserId
        ? { comercialId: targetUserId }
        : {};

      let asesorInfo = null;
      if (targetUserId && targetUserId !== 'TODOS') {
        asesorInfo = userMap.get(targetUserId) || await prisma.user.findUnique({
          where: { id: targetUserId },
          select: { id: true, nombre: true, apellido: true, user: true, cargo: true, telefono: true, correo: true, foto: true }
        });
      }

      // 1. Jornadas en el período y Jornadas de HOY para estado en vivo (con topes seguros de memoria)
      const [jornadas, jornadasHoy, pausasPeriodo, pingsHoy] = await Promise.all([
        prisma.jornadaLaboral.findMany({
          where: {
            ...userWhere,
            ...(modoPeriodo !== 'todos' ? { horaInicio: { gte: inicio, lte: fin } } : {})
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } },
            pausas: { orderBy: { horaInicio: 'desc' } }
          },
          orderBy: { horaInicio: 'desc' },
          take: 200
        }),
        prisma.jornadaLaboral.findMany({
          where: {
            usuarioId: { in: usuariosCampoIds },
            horaInicio: { gte: startOfToday, lte: endOfToday }
          },
          include: {
            pausas: { orderBy: { horaInicio: 'desc' } }
          },
          orderBy: { horaInicio: 'desc' },
          take: 100
        }),
        prisma.pausaJornada.findMany({
          where: {
            ...(modoPeriodo !== 'todos' ? { horaInicio: { gte: inicio, lte: fin } } : {}),
            jornada: userWhere
          },
          include: {
            jornada: {
              include: {
                usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } }
              }
            }
          },
          orderBy: { horaInicio: 'desc' },
          take: 200
        }).catch(() => []),
        prisma.rastreoUbicacion.findMany({
          where: {
            usuarioId: { in: usuariosCampoIds },
            timestamp: { gte: startOfToday, lte: endOfToday }
          },
          orderBy: { timestamp: 'desc' },
          take: 200
        }).catch(() => [])
      ]);

      // 2. Visitas reales ejecutadas (con checkInHora real) en el período (tope seguro para evitar OOM en Render)
      const visitasRawDesc = await prisma.visitaCampo.findMany({
        where: {
          ...userWhere,
          checkInHora: modoPeriodo !== 'todos' ? { gte: inicio, lte: fin } : { not: null }
        },
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true, telefono: true } },
          cliente: { select: { id: true, nom: true, direccion: true, tel: true, ciudad: true } },
          clienteExterno: { select: { id: true, nombre: true, direccion: true, telefono: true, ciudad: true, contacto: true } },
          prospecto: { select: { id: true, nombreComercial: true, razonSocial: true, ciudad: true, contactoTelefono: true } },
          evidenciasRelacionadas: { select: { id: true, url: true, tipo: true, observaciones: true } }
        },
        orderBy: { checkInHora: 'desc' },
        take: 300
      });
      const visitasRaw = [...visitasRawDesc].reverse();

      // Procesar visitas cronológicamente por asesor y día para calcular traslados y distancia real
      const ultimoCheckOutPorGrupo = {};
      const ultimaCoordPorGrupo = {};
      const diasOperativosSet = new Set();
      let minutosVisitasTotal = 0;
      let minutosTransitoTotal = 0;
      let kmRecorridosVisitas = 0;

      const visitasEnriquecidasAsc = visitasRaw.map((v, idx) => {
        const checkIn = new Date(v.checkInHora);
        const fechaCol = getFechaColombia(checkIn);
        diasOperativosSet.add(`${v.usuarioId}_${fechaCol}`);

        let checkOut = v.checkOutHora ? new Date(v.checkOutHora) : null;
        let durMin = Math.min(480, Math.max(0, v.duracionMin || 0));
        if (checkOut && checkOut < checkIn) {
          durMin = durMin > 1 ? durMin : 15;
          checkOut = new Date(checkIn.getTime() + durMin * 60000);
        } else if (checkOut && durMin <= 0) {
          durMin = Math.min(480, Math.max(1, Math.round((checkOut - checkIn) / 60000)));
        } else if (!checkOut) {
          if (fechaCol !== hoyColombia) {
            durMin = durMin > 0 ? durMin : 15;
            checkOut = new Date(checkIn.getTime() + durMin * 60000);
          } else {
            durMin = Math.min(240, Math.max(1, Math.round((ahora - checkIn) / 60000)));
          }
        }
        minutosVisitasTotal += durMin;

        const grupoKey = `${v.usuarioId}_${fechaCol}`;
        let tiempoTransitoAntesMin = 0;
        if (ultimoCheckOutPorGrupo[grupoKey]) {
          const diffT = Math.round((checkIn - new Date(ultimoCheckOutPorGrupo[grupoKey])) / 60000);
          if (diffT > 0 && diffT <= 180) {
            tiempoTransitoAntesMin = diffT;
            minutosTransitoTotal += diffT;
          }
        }
        if (checkOut) {
          ultimoCheckOutPorGrupo[grupoKey] = checkOut;
        }

        let distanciaDesdeAnteriorKm = 0;
        if (v.checkInLat != null && v.checkInLng != null) {
          const prevC = ultimaCoordPorGrupo[grupoKey];
          if (prevC) {
            distanciaDesdeAnteriorKm = Number(this.calcularDistanciaKm(prevC.lat, prevC.lng, v.checkInLat, v.checkInLng).toFixed(2));
            kmRecorridosVisitas += distanciaDesdeAnteriorKm;
          }
          ultimaCoordPorGrupo[grupoKey] = { lat: v.checkInLat, lng: v.checkInLng };
        }

        const lugarNombre = v.resultadoResumen || v.clienteExterno?.nombre || v.cliente?.nom || v.prospecto?.nombreComercial || 'Cliente Visitado';
        let direccionReal = v.clienteExterno?.direccion || v.cliente?.direccion || '';
        if (!direccionReal && v.observaciones && v.observaciones.includes('(') && v.observaciones.includes(')')) {
          const m = v.observaciones.match(/\((.*?)\)/);
          if (m && m[1] && !m[1].includes('Cierre por')) direccionReal = m[1];
        }

        const asesorNombre = `${v.usuario?.nombre || ''} ${v.usuario?.apellido || ''}`.trim() || v.usuario?.user || 'Asesor';
        const estadoReal = checkOut ? 'Realizada' : 'En Sitio';

        return {
          ...v,
          lugar: lugarNombre,
          clienteNombre: lugarNombre,
          direccion: direccionReal || 'Sin dirección registrada',
          asesorNombre,
          usuarioNombre: asesorNombre,
          usuarioCargo: v.usuario?.cargo || 'Asesor Comercial',
          usuarioFoto: v.usuario?.foto || null,
          usuarioTelefono: v.usuario?.telefono || null,
          fecha: fechaCol,
          horaLlegada: formatHoraColombia(checkIn),
          horaLlegadaColombia: formatHoraColombia(checkIn),
          horaSalida: checkOut ? formatHoraColombia(checkOut) : 'En Sitio Ahora',
          horaSalidaColombia: checkOut ? formatHoraColombia(checkOut) : null,
          checkOutHora: checkOut ? checkOut.toISOString() : null,
          duracionMin: durMin,
          duracionTexto: durMin >= 60 ? `${Math.floor(durMin / 60)}h ${durMin % 60}m` : `${durMin} min`,
          tiempoTransitoAntesMin,
          tiempoTransitoAntesTexto: tiempoTransitoAntesMin > 0 ? `${tiempoTransitoAntesMin} min en traslado` : null,
          distanciaDesdeAnteriorKm,
          estado: estadoReal,
          resultadoVisita: v.resultadoVisita || (checkOut ? 'Visita Exitosa' : 'En Sitio'),
          resultado: v.resultadoVisita || (checkOut ? 'Visita Exitosa' : 'En Sitio'),
          contacto: v.contactoAtendio || v.clienteExterno?.contacto || ''
        };
      });

      const visitas = [...visitasEnriquecidasAsc].reverse();

      // 3. Calcular Jornadas, Horas Efectivas y Distancia Real (consolidando turnos JornadaLaboral + visitas en campo)
      let minutosTurnosTotal = 0;
      let kmTurnosTotal = 0;
      jornadas.forEach(j => {
        if (j.horaInicio) {
          diasOperativosSet.add(`${j.usuarioId}_${getFechaColombia(j.horaInicio)}`);
        }
        const durJ = j.tiempoTotalMin || (j.horaFin ? Math.max(1, Math.round((new Date(j.horaFin) - new Date(j.horaInicio)) / 60000)) : Math.max(1, Math.round((ahora - new Date(j.horaInicio)) / 60000)));
        minutosTurnosTotal += durJ;
        kmTurnosTotal += Number(j.distanciaKm) || 0;
      });

      const totalJornadas = Math.max(diasOperativosSet.size, jornadas.length);
      const minutosTotalesEfectivos = Math.max(minutosVisitasTotal, minutosTurnosTotal);
      const horasTotales = Number((minutosTotalesEfectivos / 60).toFixed(1));
      const tiempoEfectivoTexto = minutosTotalesEfectivos >= 60
        ? `${Math.floor(minutosTotalesEfectivos / 60)}h ${minutosTotalesEfectivos % 60}m`
        : `${minutosTotalesEfectivos} min`;
      const tiempoTransitoTexto = minutosTransitoTotal >= 60
        ? `${Math.floor(minutosTransitoTotal / 60)}h ${minutosTransitoTotal % 60}m`
        : `${minutosTransitoTotal} min`;

      const kmTotales = Number(Math.max(kmRecorridosVisitas, kmTurnosTotal).toFixed(2));

      const totalVisitas = visitas.length;
      const visitasEfectivas = visitas.filter(v => v.estado === 'Realizada' || Boolean(v.checkOutHora)).length;
      const visitasEnCurso = visitas.filter(v => v.estado === 'En Sitio' || !v.checkOutHora).length;
      const visitasProgramadas = await prisma.visitaCampo.count({
        where: {
          ...userWhere,
          estado: 'Programada',
          checkInHora: null
        }
      });
      const efectividadPct = totalVisitas > 0 ? Math.round((visitasEfectivas / totalVisitas) * 100) : 0;

      // 4. Cotizaciones (consolidando CotizacionExternaCampo + Cotizacion general del asesor sin duplicar)
      const vendWhere = targetUserId
        ? { vendedorId: targetUserId }
        : {};

      const [cotizacionesExt, cotizacionesGen] = await Promise.all([
        prisma.cotizacionExternaCampo.findMany({
          where: {
            ...comWhere,
            ...(modoPeriodo !== 'todos' ? { fecha: { gte: inicio, lte: fin } } : {})
          },
          include: {
            clienteExterno: { select: { id: true, nombre: true } },
            comercial: { select: { id: true, nombre: true, apellido: true } }
          },
          orderBy: { fecha: 'desc' },
          take: 200
        }),
        prisma.cotizacion.findMany({
          where: {
            ...vendWhere,
            ...(modoPeriodo !== 'todos' ? { fecha: { gte: inicio, lte: fin } } : {})
          },
          include: {
            cliente: { select: { id: true, nom: true } },
            vendedor: { select: { id: true, nombre: true, apellido: true } }
          },
          orderBy: { fecha: 'desc' },
          take: 200
        }).catch(() => [])
      ]);

      const codigosCotSet = new Set(cotizacionesExt.map(c => String(c.codigo || '').trim()).filter(Boolean));
      const cotizacionesGenNorm = (cotizacionesGen || [])
        .filter(cg => {
          const cod = String(cg.numCotizacion || cg.id || '').trim();
          return !codigosCotSet.has(cod);
        })
        .map(cg => ({
          id: cg.id,
          codigo: cg.numCotizacion || cg.id,
          fecha: cg.fecha,
          createdAt: cg.fecha,
          total: Number(cg.total || 0),
          estado: cg.estado || 'Emitida',
          comercialId: cg.vendedorId,
          comercial: cg.vendedor || null,
          clienteExterno: { id: cg.clienteId, nombre: cg.clienteNombre || cg.cliente?.nom || 'Cliente Comercial' }
        }));

      const cotizaciones = [...cotizacionesExt, ...cotizacionesGenNorm].sort(
        (a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0)
      );
      const totalCotizaciones = cotizaciones.length;
      const montoCotizado = cotizaciones.reduce((acc, c) => acc + (Number(c.total) || 0), 0);

      // 5. Ventas (consolidando VentaExternaCampo + Venta/Pedidos del asesor sin duplicar)
      const [ventasExt, ventasGen] = await Promise.all([
        prisma.ventaExternaCampo.findMany({
          where: {
            ...comWhere,
            ...(modoPeriodo !== 'todos' ? { fecha: { gte: inicio, lte: fin } } : {})
          },
          include: {
            clienteExterno: { select: { id: true, nombre: true } },
            comercial: { select: { id: true, nombre: true, apellido: true } }
          },
          orderBy: { fecha: 'desc' },
          take: 200
        }),
        prisma.venta.findMany({
          where: {
            ...vendWhere,
            ...(modoPeriodo !== 'todos' ? { fecha: { gte: inicio, lte: fin } } : {})
          },
          include: {
            cliente: { select: { id: true, nom: true } },
            vendedor: { select: { id: true, nombre: true, apellido: true } }
          },
          orderBy: { fecha: 'desc' },
          take: 200
        }).catch(() => [])
      ]);

      const codigosVenSet = new Set(ventasExt.map(v => String(v.codigo || '').trim()).filter(Boolean));
      const ventasGenNorm = (ventasGen || [])
        .filter(vg => {
          const cod = String(vg.numPedido || vg.id || '').trim();
          return !codigosVenSet.has(cod);
        })
        .map(vg => ({
          id: vg.id,
          codigo: vg.numPedido || vg.id,
          fecha: vg.fecha,
          fechaVenta: vg.fecha,
          createdAt: vg.fecha,
          valorVendido: Number(vg.total || 0),
          metodoPago: vg.metodoPago || 'Contado',
          comercialId: vg.vendedorId,
          comercial: vg.vendedor || null,
          clienteExterno: { id: vg.clienteId, nombre: vg.clienteNombre || vg.cliente?.nom || 'Cliente Comercial' }
        }));

      const ventas = [...ventasExt, ...ventasGenNorm].sort(
        (a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0)
      );
      const totalVentas = ventas.length;
      const montoVendido = ventas.reduce((acc, v) => acc + (parseFloat(v.valorVendido) || 0), 0);

      // 6. Tareas y Rutas Asignadas (EXCLUIR informes INF-* que guardan HTML multi-MB en descripcion)
      const actividades = await prisma.actividadCampo.findMany({
        where: {
          ...userWhere,
          NOT: { codigo: { startsWith: 'INF-' } },
          ...(modoPeriodo !== 'todos' ? { fechaProgramada: { gte: inicio, lte: fin } } : {})
        },
        select: {
          id: true,
          codigo: true,
          titulo: true,
          estado: true,
          prioridad: true,
          fechaProgramada: true,
          fechaFinalizacion: true,
          horaEstimada: true,
          usuarioId: true,
          asignadoPorId: true,
          comentarios: true,
          createdAt: true,
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true } }
        },
        orderBy: { fechaProgramada: 'desc' },
        take: 250
      });
      const totalTareas = actividades.length;
      const tareasCumplidas = actividades.filter(a => a.estado === 'Completada' || a.estado === 'Finalizada' || a.estado === 'Aprobada').length;

      // 7. Jornada Activa Hoy (reconociendo todos los estados activos)
      const jornadasActivasHoy = jornadasHoy.filter(
        j => ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(j.estado) && !j.horaFin && (!targetUserId || j.usuarioId === targetUserId)
      );
      const jornadaActivaHoy = jornadasActivasHoy[0] || null;

      // 8. Construir flujo cronológico minuto a minuto (Eventos Reales en Vivo e Historial)
      const eventosCronologicos = [];

      // 8.1 Aperturas y Cierres de Jornada
      jornadas.forEach(j => {
        const nomAsesor = `${j.usuario?.nombre || ''} ${j.usuario?.apellido || ''}`.trim() || 'Asesor en Campo';
        const durJMin = j.tiempoTotalMin || (j.horaFin ? Math.max(1, Math.round((new Date(j.horaFin) - new Date(j.horaInicio)) / 60000)) : Math.max(1, Math.round((ahora - new Date(j.horaInicio)) / 60000)));
        const durJTexto = durJMin >= 60 ? `${Math.floor(durJMin / 60)}h ${durJMin % 60}m` : `${durJMin} min`;
        if (j.horaInicio) {
          const dIni = new Date(j.horaInicio);
          eventosCronologicos.push({
            id: `EVT-JINI-${j.id}`,
            tipoEvento: 'INICIO_JORNADA',
            etiqueta: 'Inicio de Jornada en Campo',
            icono: 'fa-play',
            color: 'emerald',
            timestamp: dIni.getTime(),
            fechaIso: dIni.toISOString(),
            fechaColombia: getFechaColombia(dIni),
            horaColombia: formatHoraColombia(dIni),
            horaSalidaColombia: j.horaFin ? formatHoraColombia(j.horaFin) : 'En Turno',
            usuarioId: j.usuarioId,
            asesorNombre: nomAsesor,
            usuarioCargo: j.usuario?.cargo || 'Asesor Comercial',
            titulo: `${nomAsesor} inició turno laboral en campo`,
            descripcion: `Inicio de jornada registrado a las ${formatHoraColombia(dIni)}${j.horaFin ? ` → Cierre: ${formatHoraColombia(j.horaFin)} (${durJTexto})` : ` (${durJTexto} en curso)`}${j.distanciaKm ? ` • Recorrido GPS: ${Number(j.distanciaKm).toFixed(2)} km` : ''}${j.direccionInicio && !j.direccionInicio.includes('Sin señal') ? ` • ${j.direccionInicio}` : ''}.`,
            lat: j.latInicio && j.latInicio !== 0 ? j.latInicio : null,
            lng: j.lngInicio && j.lngInicio !== 0 ? j.lngInicio : null,
            bateria: j.bateriaInicio || null,
            duracionMin: durJMin,
            duracionTexto: durJTexto,
            distanciaKm: Number(j.distanciaKm || 0)
          });
        }
        if (j.horaFin) {
          const dFin = new Date(j.horaFin);
          eventosCronologicos.push({
            id: `EVT-JFIN-${j.id}`,
            tipoEvento: 'CIERRE_JORNADA',
            etiqueta: 'Cierre de Jornada Laboral',
            icono: 'fa-flag-checkered',
            color: 'slate',
            timestamp: dFin.getTime(),
            fechaIso: dFin.toISOString(),
            fechaColombia: getFechaColombia(dFin),
            horaColombia: formatHoraColombia(dFin),
            usuarioId: j.usuarioId,
            asesorNombre: nomAsesor,
            usuarioCargo: j.usuario?.cargo || 'Asesor Comercial',
            titulo: `${nomAsesor} finalizó su jornada laboral (${durJTexto})`,
            descripcion: `Turno realizado de ${formatHoraColombia(j.horaInicio)} a ${formatHoraColombia(dFin)} (${durJTexto} efectivos en terreno${j.distanciaKm ? ` • ${Number(j.distanciaKm).toFixed(2)} km recorridos` : ''}${j.observaciones ? ` • Obs: ${j.observaciones}` : ''}).`,
            lat: (j.latFin && j.latFin !== 0) ? j.latFin : ((j.latInicio && j.latInicio !== 0) ? j.latInicio : null),
            lng: (j.lngFin && j.lngFin !== 0) ? j.lngFin : ((j.lngInicio && j.lngInicio !== 0) ? j.lngInicio : null),
            duracionMin: durJMin,
            duracionTexto: durJTexto,
            distanciaKm: Number(j.distanciaKm || 0)
          });
        }
      });

      // 8.1b Eventos de Rutas y Tareas Asignadas (Inicio de Ruta, Observaciones del Asesor, Cierre de Ruta)
      actividades.forEach(act => {
        const nomAsesor = `${act.usuario?.nombre || ''} ${act.usuario?.apellido || ''}`.trim() || 'Asesor Comercial';
        const esRuta = String(act.codigo || '').startsWith('RUT-') || String(act.titulo || '').toLowerCase().includes('ruta');
        const comentariosArr = Array.isArray(act.comentarios) ? act.comentarios : [];
        comentariosArr.forEach((c, idx) => {
          if (!c || !c.fecha) return;
          const dEvt = new Date(c.fecha);
          if (isNaN(dEvt.getTime())) return;
          if (modoPeriodo !== 'todos' && (dEvt < inicio || dEvt > fin)) return;
          if (c.accion === 'CREACION') return;

          let etiquetaEvt = esRuta ? 'Gestión de Ruta Asignada' : 'Gestión de Tarea Operativa';
          let iconoEvt = 'fa-route';
          let colorEvt = 'blue';
          if (c.accion === 'INICIAR_RUTA') {
            etiquetaEvt = 'Inicio de Ruta Asignada';
            iconoEvt = 'fa-route';
            colorEvt = 'emerald';
          } else if (c.accion === 'CIERRE_RUTA' || c.estadoNuevo === 'Finalizada' || c.estadoNuevo === 'Completada') {
            etiquetaEvt = esRuta ? 'Cierre de Ruta por Asesor' : 'Tarea Finalizada por Asesor';
            iconoEvt = 'fa-circle-check';
            colorEvt = 'indigo';
          } else if (c.accion === 'OBSERVACION_ASESOR') {
            etiquetaEvt = 'Observación del Asesor en Ruta';
            iconoEvt = 'fa-comment-dots';
            colorEvt = 'purple';
          } else if (c.rol === 'delegado') {
            etiquetaEvt = 'Directriz / Revisión del Delegado';
            iconoEvt = 'fa-user-shield';
            colorEvt = 'amber';
          }

          eventosCronologicos.push({
            id: `EVT-ACT-${act.id}-${idx}`,
            codigo: act.codigo,
            tipoEvento: esRuta ? 'GESTION_RUTA' : 'GESTION_TAREA',
            etiqueta: etiquetaEvt,
            icono: iconoEvt,
            color: colorEvt,
            timestamp: dEvt.getTime(),
            fechaIso: dEvt.toISOString(),
            fechaColombia: getFechaColombia(dEvt),
            horaColombia: formatHoraColombia(dEvt),
            usuarioId: act.usuarioId,
            asesorNombre: nomAsesor,
            usuarioCargo: act.usuario?.cargo || 'Asesor Comercial',
            lugar: act.titulo,
            titulo: `${act.codigo ? `[${act.codigo}] ` : ''}${act.titulo}`,
            descripcion: c.observacionGeneral || c.texto || `Cambio de estado a ${c.estadoNuevo || act.estado}`
          });
        });
      });

      // 8.2 Pausas por Hora de Almuerzo y Reactivación
      pausasPeriodo.forEach(p => {
        const uP = p.jornada?.usuario;
        const nomAsesor = `${uP?.nombre || ''} ${uP?.apellido || ''}`.trim() || 'Asesor en Campo';
        const dIni = new Date(p.horaInicio);
        const dFin = p.horaFin ? new Date(p.horaFin) : null;
        const durMin = p.duracionMin || (dFin ? Math.max(1, Math.round((dFin - dIni) / 60000)) : Math.max(1, Math.round((ahora - dIni) / 60000)));
        const cumplio = durMin <= 60;

        eventosCronologicos.push({
          id: `EVT-ALM-${p.id}`,
          tipoEvento: 'PAUSA_ALMUERZO',
          etiqueta: 'Control Hora de Almuerzo',
          icono: 'fa-utensils',
          color: cumplio ? 'amber' : 'rose',
          timestamp: dIni.getTime(),
          fechaIso: dIni.toISOString(),
          fechaColombia: getFechaColombia(dIni),
          horaColombia: formatHoraColombia(dIni),
          horaSalidaColombia: dFin ? formatHoraColombia(dFin) : 'En Almuerzo Ahora',
          usuarioId: p.jornada?.usuarioId,
          asesorNombre: nomAsesor,
          titulo: `${nomAsesor} detuvo jornada por Hora de Almuerzo`,
          descripcion: dFin
            ? `Paró a las ${formatHoraColombia(dIni)} y reactivó jornada a las ${formatHoraColombia(dFin)} (${durMin} min detenido • ${cumplio ? 'Cumplió horario <= 60 min' : `Excedió por +${durMin - 60} min`}).`
            : `En hora de almuerzo desde las ${formatHoraColombia(dIni)} (${durMin} min transcurridos).`,
          duracionMin: durMin,
          cumpleAlmuerzo: cumplio,
          lat: p.lat || null,
          lng: p.lng || null
        });
      });

      // 8.3 Cada Parada / Visita a Cliente (Llegada, Traslado, Permanencia y Salida)
      visitas.forEach(v => {
        const dIn = new Date(v.checkInHora);
        eventosCronologicos.push({
          id: `EVT-VIS-${v.id}`,
          visitaId: v.id,
          codigo: v.codigo,
          tipoEvento: 'VISITA_CAMPO',
          etiqueta: v.estado === 'En Sitio' ? 'En Sitio con Cliente (En Vivo)' : 'Visita y Parada en Cliente',
          icono: v.estado === 'En Sitio' ? 'fa-location-dot' : 'fa-circle-check',
          color: v.estado === 'En Sitio' ? 'orange' : 'purple',
          timestamp: dIn.getTime(),
          fechaIso: dIn.toISOString(),
          fechaColombia: v.fecha,
          horaColombia: v.horaLlegada,
          horaSalidaColombia: v.horaSalida,
          usuarioId: v.usuarioId,
          asesorNombre: v.asesorNombre,
          usuarioCargo: v.usuarioCargo,
          lugar: v.lugar,
          direccion: v.direccion,
          contacto: v.contacto,
          titulo: `${v.lugar}`,
          descripcion: v.actividadesRealizadas || v.observaciones || 'Gestión comercial realizada en punto del cliente',
          observaciones: v.observaciones || '',
          actividadesRealizadas: v.actividadesRealizadas || '',
          resultado: v.resultadoVisita,
          duracionMin: v.duracionMin,
          duracionTexto: v.duracionTexto,
          tiempoTransitoAntesMin: v.tiempoTransitoAntesMin,
          tiempoTransitoAntesTexto: v.tiempoTransitoAntesTexto,
          distanciaDesdeAnteriorKm: v.distanciaDesdeAnteriorKm,
          lat: v.checkInLat,
          lng: v.checkInLng,
          evidencias: v.evidencias || [],
          firmaCliente: v.firmaCliente || null,
          visitaCompleta: v
        });
      });

      // 8.4 Cotizaciones Emitidas en Campo
      cotizaciones.forEach(c => {
        const dCot = new Date(c.fecha || c.createdAt);
        const nomAsesor = `${c.comercial?.nombre || ''} ${c.comercial?.apellido || ''}`.trim() || 'Asesor Comercial';
        const nomCli = c.clienteExterno?.nombre || 'Cliente Comercial';
        eventosCronologicos.push({
          id: `EVT-COT-${c.id}`,
          codigo: c.codigo,
          tipoEvento: 'COTIZACION_EMITIDA',
          etiqueta: 'Cotización Emitida en Campo',
          icono: 'fa-file-invoice-dollar',
          color: 'indigo',
          timestamp: dCot.getTime(),
          fechaIso: dCot.toISOString(),
          fechaColombia: getFechaColombia(dCot),
          horaColombia: formatHoraColombia(dCot),
          usuarioId: c.comercialId,
          asesorNombre: nomAsesor,
          lugar: nomCli,
          titulo: `Cotización ${c.codigo} emitida a ${nomCli}`,
          descripcion: `Propuesta comercial generada por valor de $${Number(c.total || 0).toLocaleString('es-CO')} (Estado: ${c.estado || 'Enviada'}).`,
          monto: c.total || 0
        });
      });

      // 8.5 Ventas / Pedidos Cerrados en Campo
      ventas.forEach(ve => {
        const dVen = new Date(ve.fecha || ve.createdAt);
        const nomAsesor = `${ve.comercial?.nombre || ''} ${ve.comercial?.apellido || ''}`.trim() || 'Asesor Comercial';
        const nomCli = ve.clienteExterno?.nombre || 'Cliente Comercial';
        eventosCronologicos.push({
          id: `EVT-VEN-${ve.id}`,
          codigo: ve.codigo,
          tipoEvento: 'PEDIDO_CERRADO',
          etiqueta: 'Venta Cerrada en Campo',
          icono: 'fa-sack-dollar',
          color: 'emerald',
          timestamp: dVen.getTime(),
          fechaIso: dVen.toISOString(),
          fechaColombia: getFechaColombia(dVen),
          horaColombia: formatHoraColombia(dVen),
          usuarioId: ve.comercialId,
          asesorNombre: nomAsesor,
          lugar: nomCli,
          titulo: `Pedido ${ve.codigo} cerrado con ${nomCli}`,
          descripcion: `Venta cerrada por valor de $${Number(ve.valorVendido || 0).toLocaleString('es-CO')}.`,
          monto: parseFloat(ve.valorVendido) || 0
        });
      });

      eventosCronologicos.sort((a, b) => b.timestamp - a.timestamp);

      // 9. Estado en Vivo por cada Asesor de Campo (para monitoreo directo del delegado)
      const estadoAsesores = usuariosCampo
        .filter(u => !targetUserId || u.id === targetUserId)
        .map(u => {
          const jHoy = jornadasHoy.find(j => j.usuarioId === u.id && ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(j.estado) && !j.horaFin)
            || jornadasHoy.find(j => j.usuarioId === u.id);
          const uJornadas = jornadas.filter(j => j.usuarioId === u.id);
          const ultJ = uJornadas[0] || jHoy || null;
          const uVisitas = visitas.filter(v => v.usuarioId === u.id);
          const uVisitasHoy = uVisitas.filter(v => v.fecha === hoyColombia);
          const paradaEnCursoHoy = uVisitasHoy.find(v => v.estado === 'En Sitio' || !v.checkOutHora);
          const ultimaParada = uVisitas[0] || null;
          const pausaActivaHoy = jHoy?.pausas?.find(p => !p.horaFin && jHoy.estado === 'En Pausa') || null;
          const tieneTurnoActivo = Boolean(
            (jHoy && ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(jHoy.estado) && !jHoy.horaFin) ||
            paradaEnCursoHoy
          );
          const pingHoyConBat = pingsHoy.find(p => p.usuarioId === u.id && p.bateria != null);
          const pingBatReciente = pingHoyConBat?.timestamp
            ? (ahora.getTime() - new Date(pingHoyConBat.timestamp).getTime()) < 10 * 60 * 1000
            : false;
          const batNum = pingHoyConBat?.bateria != null ? Number(pingHoyConBat.bateria) : null;
          const bateriaReal = (tieneTurnoActivo && pingBatReciente && batNum !== null && batNum > 0 && batNum < 100)
            ? batNum
            : null;

          let estadoVivo = 'Fuera de Turno';
          if (paradaEnCursoHoy) {
            estadoVivo = 'Visitando Cliente';
          } else if (pausaActivaHoy) {
            estadoVivo = 'En Hora de Almuerzo';
          } else if (tieneTurnoActivo) {
            estadoVivo = 'En Ruta Activa';
          } else if (jHoy && jHoy.horaFin) {
            estadoVivo = 'Jornada Finalizada Hoy';
          }

          const minVisitasAsesor = uVisitas.reduce((acc, v) => acc + (v.duracionMin || 0), 0);
          const minTurnosAsesor = uJornadas.reduce((acc, j) => {
            const dMin = j.tiempoTotalMin || (j.horaFin ? Math.max(1, Math.round((new Date(j.horaFin) - new Date(j.horaInicio)) / 60000)) : Math.max(1, Math.round((ahora - new Date(j.horaInicio)) / 60000)));
            return acc + dMin;
          }, 0);
          const minAsesor = Math.max(minVisitasAsesor, minTurnosAsesor);
          const kmVisitasAsesor = Number(uVisitas.reduce((acc, v) => acc + (v.distanciaDesdeAnteriorKm || 0), 0).toFixed(1));
          const kmTurnosAsesor = Number(uJornadas.reduce((acc, j) => acc + (Number(j.distanciaKm) || 0), 0).toFixed(2));
          const kmAsesor = Math.max(kmVisitasAsesor, kmTurnosAsesor);

          const historialTurnos = uJornadas.map(j => {
            const dMin = j.tiempoTotalMin || (j.horaFin ? Math.max(1, Math.round((new Date(j.horaFin) - new Date(j.horaInicio)) / 60000)) : Math.max(1, Math.round((ahora - new Date(j.horaInicio)) / 60000)));
            return {
              id: j.id,
              fecha: getFechaColombia(j.horaInicio),
              horaInicio: formatHoraColombia(j.horaInicio),
              horaFin: j.horaFin ? formatHoraColombia(j.horaFin) : 'En Turno',
              duracionMin: dMin,
              duracionTexto: dMin >= 60 ? `${Math.floor(dMin / 60)}h ${dMin % 60}m` : `${dMin} min`,
              distanciaKm: Number(j.distanciaKm || 0),
              estado: j.estado,
              latInicio: j.latInicio || null,
              lngInicio: j.lngInicio || null,
              latFin: j.latFin || null,
              lngFin: j.lngFin || null
            };
          });

          return {
            id: u.id,
            nombre: `${u.nombre || ''} ${u.apellido || ''}`.trim() || u.user,
            user: u.user,
            cargo: u.cargo || 'Asesor Comercial',
            foto: u.foto || null,
            telefono: u.telefono || null,
            enTurnoActivo: tieneTurnoActivo,
            estado: estadoVivo,
            horaInicioHoy: jHoy?.horaInicio ? formatHoraColombia(jHoy.horaInicio) : (paradaEnCursoHoy ? paradaEnCursoHoy.horaLlegada : null),
            bateriaReal,
            ultimoTurno: historialTurnos[0] || null,
            historialTurnos,
            totalTurnosPeriodo: uJornadas.length,
            paradaActual: paradaEnCursoHoy ? {
              codigo: paradaEnCursoHoy.codigo,
              lugar: paradaEnCursoHoy.lugar,
              direccion: paradaEnCursoHoy.direccion,
              horaLlegada: paradaEnCursoHoy.horaLlegada,
              duracionMin: paradaEnCursoHoy.duracionMin
            } : null,
            ultimaParada: ultimaParada ? {
              codigo: ultimaParada.codigo,
              lugar: ultimaParada.lugar,
              direccion: ultimaParada.direccion,
              fecha: ultimaParada.fecha,
              horaLlegada: ultimaParada.horaLlegada,
              horaSalida: ultimaParada.horaSalida,
              duracionMin: ultimaParada.duracionMin
            } : null,
            totalVisitasPeriodo: uVisitas.length,
            tiempoPeriodoMin: minAsesor,
            tiempoPeriodoTexto: minAsesor >= 60 ? `${Math.floor(minAsesor / 60)}h ${minAsesor % 60}m` : `${minAsesor} min`,
            tiempoEnClientesMin: minVisitasAsesor,
            tiempoEnTurnosMin: minTurnosAsesor,
            kmPeriodo: kmAsesor,
            lat: paradaEnCursoHoy?.checkInLat || ultJ?.latFin || ultJ?.latInicio || u.lat || ultimaParada?.checkInLat || null,
            lng: paradaEnCursoHoy?.checkInLng || ultJ?.lngFin || ultJ?.lngInicio || u.lng || ultimaParada?.checkInLng || null
          };
        });

      res.json({
        periodo: modoPeriodo,
        hoyColombia,
        fechaInicio: inicio.toISOString(),
        fechaFin: fin.toISOString(),
        usuarioId: targetUserId || 'TODOS',
        asesor: asesorInfo,
        operadoresCampo: usuariosCampo.map(u => ({
          id: u.id,
          nombre: `${u.nombre || ''} ${u.apellido || ''}`.trim() || u.user,
          user: u.user,
          cargo: u.cargo || 'Asesor Comercial',
          foto: u.foto || null
        })),
        jornadaActiva: jornadaActivaHoy,
        estadoAsesores,
        eventosCronologicos,
        pausasAlmuerzo: pausasPeriodo,
        jornadas,
        visitas,
        cotizaciones,
        ventas,
        actividades,
        kpis: {
          totalJornadas,
          horasTotales,
          tiempoEfectivoTexto,
          kmTotales,
          totalVisitas,
          visitasEfectivas,
          visitasEnCurso,
          visitasProgramadas,
          efectividadPct,
          totalPausasAlmuerzo: pausasPeriodo.length,
          totalCotizaciones,
          montoCotizado,
          totalVentas,
          montoVendido,
          totalTareas,
          tareasCumplidas
        }
      });
    } catch (err) {
      console.error('[getResumenPeriodoComercial Error]', err);
      res.status(500).json({ error: err.message });
    }
  }

  // --- 16. RUTAS DIARIAS Y CONTROL DE MOVIMIENTOS (LLEGADA / SALIDA POR LUGAR) ---
  async registrarLlegadaMovimiento(req, res) {
    try {
      const {
        lugar,
        direccion,
        motivo,
        clienteExternoId,
        clienteId,
        contacto,
        lat,
        lng,
        precision,
        notas,
        jornadaId,
        horaLlegada,
        horaSalida,
        fecha,
        actividadesRealizadas,
        resultado
      } = req.body;

      if (!lugar || !String(lugar).trim()) {
        return res.status(400).json({ error: 'Debe indicar el nombre del lugar o destino al que llega.' });
      }

      const targetUserId = (this.esDelegado(req.user) && req.body.usuarioId) ? req.body.usuarioId : req.user.id;
      const parsedLat = parseFloat(lat);
      const parsedLng = parseFloat(lng);
      const numLat = !Number.isNaN(parsedLat) ? parsedLat : null;
      const numLng = !Number.isNaN(parsedLng) ? parsedLng : null;

      // Resolver fecha y hora de llegada (hora oficial Colombia America/Bogota / UTC-5)
      let ahora;
      if (horaLlegada) {
        if (typeof horaLlegada === 'string' && horaLlegada.includes('T') && horaLlegada.includes('-05:00')) {
          ahora = new Date(horaLlegada);
        } else if (typeof horaLlegada === 'string' && horaLlegada.includes(':')) {
          ahora = parseColombiaDateTime(fecha, horaLlegada);
        } else {
          ahora = new Date(horaLlegada);
        }
      } else if (fecha) {
        ahora = parseColombiaDateTime(fecha, null);
      } else {
        ahora = new Date();
      }

      // Si también se envió hora de salida (parada ya concluida / registro completo)
      let checkOutDate = null;
      let duracionMin = 0;
      let estadoVisita = 'En Curso';
      if (horaSalida) {
        if (typeof horaSalida === 'string' && horaSalida.includes('T') && horaSalida.includes('-05:00')) {
          checkOutDate = new Date(horaSalida);
        } else if (typeof horaSalida === 'string' && horaSalida.includes(':')) {
          checkOutDate = parseColombiaDateTime(fecha || ahora, horaSalida);
        } else {
          checkOutDate = new Date(horaSalida);
        }
        if (checkOutDate > ahora) {
          duracionMin = Math.max(1, Math.round((checkOutDate - ahora) / 60000));
        } else {
          duracionMin = 0;
        }
        estadoVisita = 'Realizada';
      }

      // Buscar jornada activa del usuario hoy si no se proporcionó jornadaId (en zona horaria oficial Colombia)
      let resolvedJornadaId = jornadaId || null;
      const { startOfDay: sDayCol, endOfDay: eDayCol } = getColombiaDayBounds(ahora);
      const esCheckInDeHoy = getFechaColombia(ahora) === getFechaColombia(new Date());

      if (!resolvedJornadaId) {
        let jornadaHoy = await prisma.jornadaLaboral.findFirst({
          where: {
            usuarioId: targetUserId,
            horaInicio: { gte: sDayCol, lte: eDayCol }
          },
          orderBy: { horaInicio: 'desc' }
        });

        // Si el asesor está registrando una llegada en vivo hoy y no había iniciado turno, abrir o reactivar automáticamente su turno del día
        if (!jornadaHoy && esCheckInDeHoy && !checkOutDate) {
          jornadaHoy = await prisma.jornadaLaboral.create({
            data: {
              usuarioId: targetUserId,
              latInicio: numLat || 0,
              lngInicio: numLng || 0,
              direccionInicio: direccion ? String(direccion).trim() : String(lugar).trim(),
              dispositivo: 'Web / Móvil (Auto-Inicio en Parada)',
              estado: 'En Ruta',
              horaInicio: ahora,
              fecha: ahora,
              retrasoMin: 0,
              cumplimientoHorarioPct: 100
            }
          }).catch(() => null);
        } else if (jornadaHoy && esCheckInDeHoy && !checkOutDate && !['Iniciada', 'En Ruta', 'Activa'].includes(jornadaHoy.estado)) {
          jornadaHoy = await prisma.jornadaLaboral.update({
            where: { id: jornadaHoy.id },
            data: { estado: 'En Ruta', horaFin: null }
          }).catch(() => jornadaHoy);
        }

        if (jornadaHoy) resolvedJornadaId = jornadaHoy.id;
      }

      // Si el asesor ya tenía una parada "En Curso" y este NO es un registro cerrado histórico, cerrarla con la hora de llegada a este nuevo punto
      if (!checkOutDate) {
        const paradaAbierta = await prisma.visitaCampo.findFirst({
          where: {
            usuarioId: targetUserId,
            estado: 'En Curso',
            checkInHora: { not: null },
            checkOutHora: null
          },
          orderBy: { checkInHora: 'desc' }
        });

        if (paradaAbierta) {
          const checkInPrevio = new Date(paradaAbierta.checkInHora);
          const diffMinRaw = Math.max(1, Math.round((ahora - checkInPrevio) / 60000));
          const esMismoDia = getFechaColombia(ahora) === getFechaColombia(checkInPrevio);
          const duracionMinAuto = (esMismoDia && diffMinRaw <= 240) ? diffMinRaw : 30;
          const checkOutAuto = (esMismoDia && diffMinRaw <= 240)
            ? ahora
            : new Date(checkInPrevio.getTime() + duracionMinAuto * 60000);
          await prisma.visitaCampo.update({
            where: { id: paradaAbierta.id },
            data: {
              estado: 'Realizada',
              checkOutHora: checkOutAuto,
              checkOutLat: numLat ?? paradaAbierta.checkInLat,
              checkOutLng: numLng ?? paradaAbierta.checkInLng,
              duracionMin: duracionMinAuto,
              resultadoVisita: paradaAbierta.resultadoVisita || 'Salida automática por nueva llegada',
              observaciones: `${paradaAbierta.observaciones || ''} (Cierre por llegada a nueva parada).`.trim()
            }
          }).catch(() => {});
        }
      }

      // Verificar si corresponde a una parada programada (de Ruta Asignada o Agenda del día)
      let paradaProgramada = null;
      if (req.body.visitaProgramadaId) {
        paradaProgramada = await prisma.visitaCampo.findUnique({ where: { id: req.body.visitaProgramadaId } }).catch(() => null);
      } else {
        paradaProgramada = await prisma.visitaCampo.findFirst({
          where: {
            usuarioId: targetUserId,
            estado: 'Programada',
            checkInHora: null,
            OR: [
              ...(clienteExternoId ? [{ clienteExternoId }] : []),
              { resultadoResumen: { equals: String(lugar).trim(), mode: 'insensitive' } }
            ]
          },
          orderBy: { createdAt: 'desc' }
        }).catch(() => null);
      }

      // Resolver ruta asignada (explícita por rutaCodigo/rutaId o ruta en curso/del día del asesor)
      let resolvedRutaCodigo = req.body.rutaCodigo || null;
      if (!resolvedRutaCodigo && req.body.rutaId) {
        const rAct = await prisma.actividadCampo.findUnique({ where: { id: req.body.rutaId }, select: { codigo: true } }).catch(() => null);
        if (rAct?.codigo) resolvedRutaCodigo = rAct.codigo;
      }
      if (!resolvedRutaCodigo) {
        const rutasUsuario = await prisma.actividadCampo.findMany({
          where: {
            usuarioId: targetUserId,
            OR: [
              { codigo: { startsWith: 'RUT-' } },
              { titulo: { contains: 'Ruta', mode: 'insensitive' } }
            ]
          },
          orderBy: { fechaProgramada: 'desc' },
          take: 10
        }).catch(() => []);
        const fechaParadaStr = getFechaColombia(ahora);
        const rutaDeEsaFecha = rutasUsuario.find(r => getFechaColombia(r.fechaProgramada || r.createdAt) === fechaParadaStr);
        const rutaEnCurso = rutasUsuario.find(r => ['En Curso', 'En ejecucion', 'En Progreso'].includes(r.estado));
        const rutaElegida = rutaDeEsaFecha || rutaEnCurso || null;
        if (rutaElegida?.codigo) {
          resolvedRutaCodigo = rutaElegida.codigo;
          if (rutaElegida.estado === 'Pendiente') {
            await prisma.actividadCampo.update({
              where: { id: rutaElegida.id },
              data: { estado: 'En Curso' }
            }).catch(() => {});
          }
        }
      }

      const prefijoRutaObs = resolvedRutaCodigo ? `[Ruta ${resolvedRutaCodigo}] ` : '';

      let nuevoMovimiento;
      let codigo;

      if (paradaProgramada) {
        codigo = paradaProgramada.codigo;
        const obsPrev = paradaProgramada.observaciones || '';
        const obsConRuta = (resolvedRutaCodigo && !obsPrev.includes(`[Ruta ${resolvedRutaCodigo}]`))
          ? `${prefijoRutaObs}${obsPrev}`
          : obsPrev;
        nuevoMovimiento = await prisma.visitaCampo.update({
          where: { id: paradaProgramada.id },
          data: {
            jornadaId: resolvedJornadaId || paradaProgramada.jornadaId,
            clienteId: clienteId || paradaProgramada.clienteId || null,
            clienteExternoId: clienteExternoId || paradaProgramada.clienteExternoId || null,
            tipoVisita: motivo || paradaProgramada.tipoVisita || 'Parada en Ruta',
            estado: estadoVisita,
            checkInHora: ahora,
            checkInLat: numLat,
            checkInLng: numLng,
            checkInPrecision: precision ? parseFloat(precision) : null,
            checkOutHora: checkOutDate,
            checkOutLat: checkOutDate ? numLat : null,
            checkOutLng: checkOutDate ? numLng : null,
            duracionMin: duracionMin || (checkOutDate ? 1 : 0),
            resultadoResumen: String(lugar).trim(),
            actividadesRealizadas: (actividadesRealizadas || '').trim() || paradaProgramada.actividadesRealizadas || null,
            resultadoVisita: resultado || (checkOutDate ? 'Completada' : null),
            observaciones: notas ? `${obsConRuta} | ${notas}`.trim() : (obsConRuta || `${prefijoRutaObs}Llegada a ${String(lugar).trim()}`),
            contactoAtendio: contacto ? String(contacto).trim() : paradaProgramada.contactoAtendio,
            firmaCliente: req.body.firmaCliente || paradaProgramada.firmaCliente || null,
            evidencias: Array.isArray(req.body.evidencias) ? req.body.evidencias : (paradaProgramada.evidencias || [])
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true, foto: true } },
            cliente: true,
            clienteExterno: true
          }
        });
      } else {
        const count = await prisma.visitaCampo.count();
        codigo = `MOV-${Date.now().toString().slice(-6)}-${String(count + 1).slice(-3)}`;

        const baseObs = (notas || `Llegada a ${String(lugar).trim()}${direccion ? ` (${String(direccion).trim()})` : ''}`).trim();
        const obsFinal = (resolvedRutaCodigo && !baseObs.includes(`[Ruta ${resolvedRutaCodigo}]`))
          ? `${prefijoRutaObs}${baseObs}`
          : baseObs;

        nuevoMovimiento = await prisma.visitaCampo.create({
          data: {
            codigo,
            usuarioId: targetUserId,
            jornadaId: resolvedJornadaId,
            clienteId: clienteId || null,
            clienteExternoId: clienteExternoId || null,
            tipoVisita: motivo || 'Parada en Ruta',
            estado: estadoVisita,
            fechaProgramada: ahora,
            checkInHora: ahora,
            checkInLat: numLat,
            checkInLng: numLng,
            checkInPrecision: precision ? parseFloat(precision) : null,
            checkOutHora: checkOutDate,
            checkOutLat: checkOutDate ? numLat : null,
            checkOutLng: checkOutDate ? numLng : null,
            duracionMin: duracionMin || (checkOutDate ? 1 : 0),
            resultadoResumen: String(lugar).trim(),
            actividadesRealizadas: (actividadesRealizadas || '').trim() || null,
            resultadoVisita: resultado || (checkOutDate ? 'Completada' : null),
            observaciones: obsFinal,
            contactoAtendio: contacto ? String(contacto).trim() : null,
            firmaCliente: req.body.firmaCliente || null,
            evidencias: Array.isArray(req.body.evidencias) ? req.body.evidencias : []
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true, foto: true } },
            cliente: true,
            clienteExterno: true
          }
        });
      }

      // Actualizar posición en vivo del usuario y guardar punto en rastreoUbicacion si hay coordenadas reales
      if (numLat !== null && numLng !== null) {
        await prisma.rastreoUbicacion.create({
          data: {
            usuarioId: targetUserId,
            jornadaId: resolvedJornadaId,
            lat: numLat,
            lng: numLng,
            precision: precision ? parseFloat(precision) : null,
            enMovimiento: false,
            timestamp: ahora
          }
        }).catch(() => {});

        await prisma.user.update({
          where: { id: targetUserId },
          data: {
            lat: numLat,
            lng: numLng,
            lastLocationUpdate: Date.now(),
            isOnline: true
          }
        }).catch(() => {});
      }

      const usuarioNombre = `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user;
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_MOVIMIENTO_UPDATE', {
          accion: 'LLEGADA',
          movimiento: nuevoMovimiento,
          usuarioId: req.user.id,
          usuarioNombre,
          lugar: String(lugar).trim(),
          horaLlegada: ahora.toISOString(),
          lat: numLat,
          lng: numLng,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_MOVIMIENTO_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_MOVIMIENTO_LLEGADA', {
        movimientoId: nuevoMovimiento.id,
        codigo,
        lugar: String(lugar).trim(),
        motivo,
        lat: numLat,
        lng: numLng,
        hora: ahora.toISOString()
      }, { usuarioNombre }, req);

      res.status(201).json({
        success: true,
        message: `Llegada registrada exitosamente en ${String(lugar).trim()}.`,
        movimiento: nuevoMovimiento
      });
    } catch (err) {
      console.error('[registrarLlegadaMovimiento Error]', err);
      res.status(500).json({ error: err.message || 'Error registrando llegada a la parada.' });
    }
  }

  async registrarSalidaMovimiento(req, res) {
    try {
      const {
        movimientoId,
        lat,
        lng,
        actividadesRealizadas,
        observaciones,
        resultado,
        evidencias
      } = req.body;

      if (!movimientoId) {
        return res.status(400).json({ error: 'Debe especificar el ID del movimiento a finalizar.' });
      }

      const movimiento = await prisma.visitaCampo.findUnique({
        where: { id: movimientoId },
        include: { usuario: true }
      });

      if (!movimiento) {
        return res.status(404).json({ error: 'Movimiento no encontrado.' });
      }

      if (!this.esDelegado(req.user) && movimiento.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para modificar este registro.' });
      }

      let checkOutHora = new Date();
      if (req.body.horaSalida) {
        if (typeof req.body.horaSalida === 'string' && req.body.horaSalida.includes('T') && req.body.horaSalida.includes('-05:00')) {
          checkOutHora = new Date(req.body.horaSalida);
        } else if (typeof req.body.horaSalida === 'string' && req.body.horaSalida.includes(':')) {
          const baseDateStr = req.body.fecha || (movimiento.checkInHora ? getFechaColombia(movimiento.checkInHora) : getFechaColombia(new Date()));
          checkOutHora = parseColombiaDateTime(baseDateStr, req.body.horaSalida);
        }
      }
      const inicio = movimiento.checkInHora ? new Date(movimiento.checkInHora) : checkOutHora;
      const duracionMin = Math.max(1, Math.round((checkOutHora - inicio) / 60000));
      const parsedOutLat = parseFloat(lat);
      const parsedOutLng = parseFloat(lng);
      const numLat = !Number.isNaN(parsedOutLat) ? parsedOutLat : (movimiento.checkInLat || null);
      const numLng = !Number.isNaN(parsedOutLng) ? parsedOutLng : (movimiento.checkInLng || null);

      const obsTexto = (observaciones || actividadesRealizadas || movimiento.observaciones || 'Salida registrada correctamente').trim();
      const resultadoFinal = resultado || 'Completada';
      const existingEvidencias = Array.isArray(movimiento.evidencias) ? movimiento.evidencias : [];
      const adjuntosArr = Array.isArray(evidencias) && evidencias.length > 0 ? [...existingEvidencias, ...evidencias] : existingEvidencias;

      const actualizado = await prisma.visitaCampo.update({
        where: { id: movimientoId },
        data: {
          estado: 'Realizada',
          checkOutHora,
          checkOutLat: numLat,
          checkOutLng: numLng,
          duracionMin,
          actividadesRealizadas: (actividadesRealizadas || '').trim() || movimiento.actividadesRealizadas || null,
          observaciones: obsTexto,
          resultadoVisita: resultadoFinal,
          firmaCliente: req.body.firmaCliente || movimiento.firmaCliente || null,
          evidencias: adjuntosArr
        },
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true, foto: true } },
          cliente: true,
          clienteExterno: true
        }
      });

      // Actualizar ubicación en vivo del usuario si hay coordenadas reales
      if (numLat !== null && numLng !== null) {
        await prisma.user.update({
          where: { id: movimiento.usuarioId },
          data: {
            lat: numLat,
            lng: numLng,
            lastLocationUpdate: Date.now()
          }
        }).catch(() => {});
      }

      // Si la parada pertenece a una Ruta Asignada ([Ruta RUT-XXXXX]), sincronizar el avance de la ruta
      const matchRuta = (actualizado.observaciones || '').match(/\[Ruta (RUT-[^\]]+)\]/);
      if (matchRuta && matchRuta[1]) {
        const codigoRuta = matchRuta[1];
        const paradasDeRuta = await prisma.visitaCampo.findMany({
          where: {
            usuarioId: movimiento.usuarioId,
            observaciones: { contains: `[Ruta ${codigoRuta}]` }
          }
        }).catch(() => []);
        if (paradasDeRuta.length > 0) {
          const todasRealizadas = paradasDeRuta.every(p => p.estado === 'Realizada' || p.checkOutHora != null);
          const algunaIniciada = paradasDeRuta.some(p => p.checkInHora != null);
          await prisma.actividadCampo.updateMany({
            where: { codigo: codigoRuta, estado: { notIn: ['Aprobada'] } },
            data: {
              estado: todasRealizadas ? 'Completada' : (algunaIniciada ? 'En Curso' : 'Pendiente'),
              ...(todasRealizadas ? { fechaFinalizacion: checkOutHora } : {})
            }
          }).catch(() => {});
        }
      }

      const usuarioNombre = `${actualizado.usuario?.nombre || ''} ${actualizado.usuario?.apellido || ''}`.trim() || actualizado.usuario?.user || 'Asesor';
      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_MOVIMIENTO_UPDATE', {
          accion: 'SALIDA',
          movimiento: actualizado,
          usuarioId: movimiento.usuarioId,
          usuarioNombre,
          lugar: actualizado.resultadoResumen,
          horaSalida: checkOutHora.toISOString(),
          duracionMin,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_MOVIMIENTO_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_MOVIMIENTO_SALIDA', {
        movimientoId,
        codigo: actualizado.codigo,
        lugar: actualizado.resultadoResumen,
        duracionMin,
        resultado: resultadoFinal,
        horaSalida: checkOutHora.toISOString()
      }, { usuarioNombre }, req);

      res.json({
        success: true,
        message: `Salida registrada exitosamente. Permanencia: ${duracionMin} minutos.`,
        movimiento: actualizado
      });
    } catch (err) {
      console.error('[registrarSalidaMovimiento Error]', err);
      res.status(500).json({ error: err.message || 'Error registrando salida del lugar.' });
    }
  }

  async actualizarMovimiento(req, res) {
    try {
      const { id } = req.params;
      const {
        lugar,
        direccion,
        motivo,
        contacto,
        horaLlegada,
        horaSalida,
        fecha,
        actividadesRealizadas,
        observaciones,
        resultado
      } = req.body;

      const movimiento = await prisma.visitaCampo.findUnique({
        where: { id },
        include: { usuario: true, cliente: true, clienteExterno: true }
      });

      if (!movimiento) {
        return res.status(404).json({ error: 'Movimiento o parada no encontrada.' });
      }

      if (!this.esDelegado(req.user) && movimiento.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para editar este movimiento.' });
      }

      // Resolver fecha base de la parada en Colombia (UTC-5)
      let targetFechaStr = fecha;
      if (!targetFechaStr) {
        if (movimiento.checkInHora) {
          targetFechaStr = getFechaColombia(movimiento.checkInHora);
        } else if (movimiento.fechaProgramada) {
          targetFechaStr = getFechaColombia(movimiento.fechaProgramada);
        } else {
          targetFechaStr = getFechaColombia(new Date());
        }
      }

      // Resolver hora de llegada en hora oficial Colombia
      let newCheckIn = movimiento.checkInHora;
      if (horaLlegada) {
        if (typeof horaLlegada === 'string' && horaLlegada.includes('T') && horaLlegada.includes('-05:00')) {
          newCheckIn = new Date(horaLlegada);
        } else if (typeof horaLlegada === 'string' && horaLlegada.includes(':')) {
          newCheckIn = parseColombiaDateTime(targetFechaStr, horaLlegada);
        } else {
          newCheckIn = new Date(horaLlegada);
        }
      } else if (fecha && movimiento.checkInHora) {
        // Se cambió fecha pero se mantiene la hora original de llegada
        const oldHora = getHoraColombia(movimiento.checkInHora);
        newCheckIn = parseColombiaDateTime(targetFechaStr, oldHora);
      }

      // Resolver hora de salida en hora oficial Colombia
      let newCheckOut = movimiento.checkOutHora;
      if (horaSalida !== undefined) {
        if (!horaSalida || !String(horaSalida).trim()) {
          newCheckOut = null;
        } else if (typeof horaSalida === 'string' && horaSalida.includes('T') && horaSalida.includes('-05:00')) {
          newCheckOut = new Date(horaSalida);
        } else if (typeof horaSalida === 'string' && horaSalida.includes(':')) {
          newCheckOut = parseColombiaDateTime(targetFechaStr, horaSalida);
        } else {
          newCheckOut = new Date(horaSalida);
        }
      } else if (fecha && movimiento.checkOutHora) {
        // Se cambió fecha pero se mantiene la hora original de salida
        const oldOutHora = getHoraColombia(movimiento.checkOutHora);
        newCheckOut = parseColombiaDateTime(targetFechaStr, oldOutHora);
      }

      let duracionMin = movimiento.duracionMin || 0;
      if (newCheckIn && newCheckOut) {
        duracionMin = Math.max(1, Math.round((new Date(newCheckOut) - new Date(newCheckIn)) / 60000));
      } else if (newCheckIn && !newCheckOut) {
        duracionMin = Math.max(1, Math.round((Date.now() - new Date(newCheckIn)) / 60000));
      }

      const estado = newCheckOut ? 'Realizada' : (newCheckIn ? 'En Curso' : movimiento.estado);

      const dataToUpdate = {
        estado,
        checkInHora: newCheckIn,
        checkOutHora: newCheckOut,
        duracionMin,
        fechaProgramada: newCheckIn ? new Date(newCheckIn) : (fecha ? parseColombiaDateTime(targetFechaStr, '12:00') : movimiento.fechaProgramada)
      };

      if (lugar !== undefined && String(lugar).trim()) dataToUpdate.resultadoResumen = String(lugar).trim();
      if (motivo !== undefined && String(motivo).trim()) dataToUpdate.tipoVisita = String(motivo).trim();
      if (contacto !== undefined) dataToUpdate.contactoAtendio = String(contacto).trim();
      if (actividadesRealizadas !== undefined) dataToUpdate.actividadesRealizadas = String(actividadesRealizadas).trim() || null;
      if (observaciones !== undefined) dataToUpdate.observaciones = String(observaciones).trim() || null;
      if (resultado !== undefined && String(resultado).trim()) dataToUpdate.resultadoVisita = String(resultado).trim();

      if (direccion !== undefined) {
        const dirTrimmed = String(direccion).trim();
        if (movimiento.clienteExternoId) {
          await prisma.clienteExternoCampo.update({
            where: { id: movimiento.clienteExternoId },
            data: { direccion: dirTrimmed }
          }).catch(() => {});
        }
        if (dirTrimmed) {
          let obs = dataToUpdate.observaciones !== undefined ? (dataToUpdate.observaciones || '') : (movimiento.observaciones || '');
          if (obs.includes('(') && obs.includes(')')) {
            obs = obs.replace(/\((.*?)\)/, `(${dirTrimmed})`);
          } else {
            obs = obs ? `${obs} (${dirTrimmed})` : `(${dirTrimmed})`;
          }
          dataToUpdate.observaciones = obs;
        }
      }

      const actualizado = await prisma.visitaCampo.update({
        where: { id },
        data: dataToUpdate,
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true, foto: true } },
          cliente: true,
          clienteExterno: true
        }
      });

      const usuarioNombre = `${actualizado.usuario?.nombre || ''} ${actualizado.usuario?.apellido || ''}`.trim() || actualizado.usuario?.user || 'Asesor';

      let dirRetorno = actualizado.clienteExterno?.direccion || actualizado.cliente?.dir || (typeof direccion === 'string' ? direccion : '') || '';
      if (!dirRetorno && actualizado.observaciones && actualizado.observaciones.includes('(') && actualizado.observaciones.includes(')')) {
        const match = actualizado.observaciones.match(/\((.*?)\)/);
        if (match && match[1]) dirRetorno = match[1];
      }

      const movimientoRetorno = {
        ...actualizado,
        usuarioNombre,
        asesorNombre: usuarioNombre,
        usuarioCargo: actualizado.usuario?.cargo || 'Asesor Comercial',
        lugar: actualizado.resultadoResumen || actualizado.clienteExterno?.nombre || actualizado.cliente?.nom || 'Punto de Ruta',
        direccion: dirRetorno,
        motivo: actualizado.tipoVisita,
        contacto: actualizado.contactoAtendio || actualizado.clienteExterno?.contacto || '',
        resultado: actualizado.resultadoVisita || (actualizado.checkOutHora ? 'Completada' : 'En Curso'),
        duracionMin,
        estado: actualizado.checkOutHora ? 'Realizada' : (actualizado.checkInHora ? 'En el Lugar' : actualizado.estado),
        checkInHora: actualizado.checkInHora,
        checkOutHora: actualizado.checkOutHora
      };

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_MOVIMIENTO_UPDATE', {
          accion: 'EDICION',
          movimiento: movimientoRetorno,
          usuarioId: movimiento.usuarioId,
          usuarioNombre,
          lugar: actualizado.resultadoResumen,
          fecha: targetFechaStr,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_MOVIMIENTO_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_MOVIMIENTO_EDITADO', {
        id,
        codigo: actualizado.codigo,
        lugar: actualizado.resultadoResumen,
        checkInHora: newCheckIn?.toISOString(),
        checkOutHora: newCheckOut?.toISOString(),
        duracionMin
      }, { usuarioNombre }, req);

      res.json({
        success: true,
        message: 'Ruta / Parada actualizada exitosamente.',
        movimiento: movimientoRetorno
      });
    } catch (err) {
      console.error('[actualizarMovimiento Error]', err);
      res.status(500).json({ error: err.message || 'Error actualizando el movimiento.' });
    }
  }

  async getMovimientoActivo(req, res) {
    try {
      const movimientoActivo = await prisma.visitaCampo.findFirst({
        where: {
          usuarioId: req.user.id,
          estado: 'En Curso',
          checkInHora: { not: null },
          checkOutHora: null
        },
        include: {
          cliente: { select: { id: true, nom: true, direccion: true, tel: true, ciudad: true } },
          clienteExterno: true
        },
        orderBy: { checkInHora: 'desc' }
      });

      if (!movimientoActivo) {
        return res.json({ success: true, movimientoActivo: null });
      }

      const ahora = new Date();
      const inicio = new Date(movimientoActivo.checkInHora);
      const minutosTranscurridos = Math.max(1, Math.round((ahora - inicio) / 60000));

      res.json({
        success: true,
        movimientoActivo: {
          ...movimientoActivo,
          minutosTranscurridos
        }
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // --- CONTROL GERENCIAL: PANELES INDEPENDIENTES POR ASESOR COMERCIAL ---
  async getPanelGerencialMovimientos(req, res) {
    try {
      const { fecha, usuarioId, busqueda } = req.query;
      const esDel = this.esDelegado(req.user);

      // 1. Obtener lista estricta de usuarios con perfil Comercial en Campo (excluir Delegados y Administradores)
      const whereUsers = {
        ...this.getFiltroOperadoresCampo()
      };

      if (!esDel && req.user?.id) {
        whereUsers.id = String(req.user.id);
      } else if (usuarioId && usuarioId !== 'TODOS') {
        whereUsers.id = String(usuarioId);
      }

      const usuariosCampo = await prisma.user.findMany({
        where: whereUsers,
        select: {
          id: true,
          nombre: true,
          apellido: true,
          user: true,
          cargo: true,
          telefono: true,
          correo: true,
          foto: true,
          isOnline: true,
          lat: true,
          lng: true,
          lastLocationUpdate: true,
          roleId: true,
          esComercialCampo: true,
          esDelegadoGerencia: true,
          role: { select: { id: true, name: true } }
        },
        orderBy: { nombre: 'asc' }
      });

      const userIds = usuariosCampo.map(u => u.id);

      // Si el usuario actual no es delegado y no está en la lista (por alguna configuración de cargo), incluirlo para que pueda ver su panel
      if (!esDel && !userIds.includes(req.user.id)) {
        const me = await prisma.user.findUnique({
          where: { id: req.user.id },
          select: {
            id: true,
            nombre: true,
            apellido: true,
            user: true,
            cargo: true,
            telefono: true,
            correo: true,
            foto: true,
            isOnline: true,
            lat: true,
            lng: true,
            lastLocationUpdate: true,
            roleId: true,
            esComercialCampo: true,
            esDelegadoGerencia: true,
            role: { select: { id: true, name: true } }
          }
        });
        if (me) {
          usuariosCampo.push(me);
          userIds.push(me.id);
        }
      }

      // 2. Resolver filtro de fecha para las visitas
      // NOTA: Para no perder histórico permanente, si fecha es 'TODOS' o vacía, no se filtra por fecha.
      let fechaStr = fecha;
      const whereVisitas = {
        usuarioId: { in: userIds }
      };

      if (fecha && fecha !== 'TODOS' && fecha !== 'ALL' && /^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
        const startOfDay = new Date(`${fecha}T00:00:00-05:00`);
        const endOfDay = new Date(`${fecha}T23:59:59.999-05:00`);
        whereVisitas.OR = [
          { checkInHora: { gte: startOfDay, lte: endOfDay } },
          { checkInHora: null, fechaProgramada: { gte: startOfDay, lte: endOfDay } }
        ];
      } else {
        fechaStr = 'TODOS';
      }

      // 3. Consultar visitas de base de datos ordenadas cronológicamente (select liviano sin adjuntos/firmas de Cliente)
      const todasVisitasDesc = await prisma.visitaCampo.findMany({
        where: whereVisitas,
        include: {
          usuario: {
            select: { id: true, nombre: true, apellido: true, user: true, cargo: true }
          },
          cliente: { select: { id: true, nom: true, direccion: true, tel: true, ciudad: true } },
          clienteExterno: { select: { id: true, nombre: true, direccion: true, telefono: true, contacto: true } },
          prospecto: { select: { id: true, nombreComercial: true, direccion: true } }
        },
        orderBy: [
          { checkInHora: 'desc' },
          { createdAt: 'desc' }
        ],
        take: 300
      });
      const todasVisitas = [...todasVisitasDesc].reverse();

      // 4. Consultar jornadas activas / recientes de estos usuarios
      const ahora = new Date();
      const startOfToday = new Date(ahora);
      startOfToday.setHours(0, 0, 0, 0);

      const jornadasRecientes = await prisma.jornadaLaboral.findMany({
        where: {
          usuarioId: { in: userIds },
          OR: [
            { estado: { in: ['Iniciada', 'En Pausa', 'En Ruta', 'Activa'] } },
            { horaInicio: { gte: startOfToday } }
          ]
        },
        orderBy: { horaInicio: 'desc' },
        take: 100
      });

      const jornadaPorUsuario = new Map();
      jornadasRecientes.forEach(j => {
        if (!jornadaPorUsuario.has(j.usuarioId)) {
          jornadaPorUsuario.set(j.usuarioId, j);
        }
      });

      // 5. Agrupar visitas por usuario y calcular métricas individuales
      const visitasPorUsuario = new Map();
      todasVisitas.forEach(v => {
        const uId = v.usuarioId;
        if (!visitasPorUsuario.has(uId)) {
          visitasPorUsuario.set(uId, []);
        }
        visitasPorUsuario.get(uId).push(v);
      });

      const asesoresPaneles = usuariosCampo.map(u => {
        const uVisitas = visitasPorUsuario.get(u.id) || [];
        const j = jornadaPorUsuario.get(u.id);

        // Parada en curso si existe
        const paradaEnCurso = uVisitas.find(v => v.estado === 'En Curso' || v.estado === 'En el Lugar' || (v.checkInHora && !v.checkOutHora));

        // Determinar estado oficial para el banner:
        // "Visitando Cliente", "En ruta", "En pausa", "Finalizada", "Disponible", "Sin actividad"
        let estado = 'Sin actividad';
        let estadoColor = 'gray';

        if (paradaEnCurso) {
          estado = 'Visitando Cliente';
          estadoColor = 'amber';
        } else if (j && ['Iniciada', 'En Ruta', 'Activa'].includes(j.estado)) {
          estado = 'En ruta';
          estadoColor = 'emerald';
        } else if (j && j.estado === 'En Pausa') {
          estado = 'En pausa';
          estadoColor = 'orange';
        } else if (j && j.estado === 'Finalizada') {
          estado = 'Finalizada';
          estadoColor = 'slate';
        } else if (u.isOnline) {
          estado = 'Disponible';
          estadoColor = 'blue';
        } else if (uVisitas.length > 0) {
          estado = 'Finalizada';
          estadoColor = 'slate';
        }

        // Determinar última actividad registrada
        let ultimaActividad = {
          tipo: 'NINGUNA',
          hora: '--:--',
          horaIso: null,
          descripcion: 'Sin actividad reciente',
          lugar: null
        };

        // Buscar el evento más reciente entre visitas y jornada
        let eventos = [];
        uVisitas.forEach(v => {
          if (v.checkOutHora) {
            eventos.push({
              fecha: new Date(v.checkOutHora),
              tipo: 'SALIDA',
              lugar: v.resultadoResumen || 'Cliente',
              descripcion: `Salida de ${v.resultadoResumen || 'Cliente'}`
            });
          }
          if (v.checkInHora) {
            eventos.push({
              fecha: new Date(v.checkInHora),
              tipo: 'LLEGADA',
              lugar: v.resultadoResumen || 'Cliente',
              descripcion: `Llegada a ${v.resultadoResumen || 'Cliente'}`
            });
          }
        });

        if (j?.horaInicio) {
          eventos.push({
            fecha: new Date(j.horaInicio),
            tipo: 'INICIO_TURNO',
            lugar: 'Punto de partida',
            descripcion: 'Inicio de Jornada en Campo'
          });
        }
        if (j?.horaFin) {
          eventos.push({
            fecha: new Date(j.horaFin),
            tipo: 'FIN_TURNO',
            lugar: 'Fin de jornada',
            descripcion: 'Finalización de Jornada'
          });
        }

        eventos.sort((a, b) => b.fecha - a.fecha);

        if (eventos.length > 0) {
          const ult = eventos[0];
          ultimaActividad = {
            tipo: ult.tipo,
            hora: formatHoraColombia(ult.fecha),
            horaIso: ult.fecha.toISOString(),
            descripcion: ult.descripcion,
            lugar: ult.lugar
          };
        }

        // Tiempos y totales (incluyendo tiempo real de traslado entre paradas)
        let tiempoTotalMin = 0;
        let tiempoTransitoAsesorMin = 0;
        let prevCheckOut = null;

        const movimientosCronologicos = uVisitas.map((item, idx) => {
          let durMin = item.duracionMin || 0;
          if (item.checkInHora && !item.checkOutHora) {
            durMin = Math.max(1, Math.round((ahora - new Date(item.checkInHora)) / 60000));
          }
          tiempoTotalMin += durMin;

          let tiempoTransitoAntesMin = 0;
          if (item.checkInHora && prevCheckOut) {
            const diffTr = Math.round((new Date(item.checkInHora) - new Date(prevCheckOut)) / 60000);
            if (diffTr > 0 && diffTr < 480) {
              tiempoTransitoAntesMin = diffTr;
              tiempoTransitoAsesorMin += diffTr;
            }
          }
          if (item.checkOutHora) {
            prevCheckOut = item.checkOutHora;
          }

          const lugarNombre = item.resultadoResumen || item.clienteExterno?.nombre || item.cliente?.nom || item.prospecto?.nombreComercial || 'Punto de Ruta';
          let direccionLugar = item.clienteExterno?.direccion || item.cliente?.direccion || item.cliente?.dir || item.prospecto?.direccion || '';
          if (!direccionLugar && item.observaciones && item.observaciones.includes('(') && item.observaciones.includes(')')) {
            const match = item.observaciones.match(/\((.*?)\)/);
            if (match && match[1]) direccionLugar = match[1];
          }

          const rawDate = item.checkInHora || item.fechaProgramada || item.createdAt;
          const fechaCol = rawDate ? getFechaColombia(new Date(rawDate)) : getFechaColombia();
          const tieneGpsReal = item.checkInLat !== null && item.checkInLat !== undefined && item.checkInLng !== null && item.checkInLng !== undefined;

          return {
            id: item.id,
            codigo: item.codigo || `MOV-${idx + 1}`,
            numeroParada: idx + 1,
            paradaNumero: idx + 1,
            fecha: fechaCol,
            fechaIso: rawDate,
            horaLlegada: item.checkInHora ? formatHoraColombia(item.checkInHora) : (item.horaEstimada ? `Prog: ${item.horaEstimada}` : '--:--'),
            horaLlegadaIso: item.checkInHora,
            horaSalida: item.checkOutHora ? formatHoraColombia(item.checkOutHora) : (item.checkInHora ? 'En el Lugar' : 'Programada'),
            horaSalidaIso: item.checkOutHora,
            clienteVisitado: lugarNombre,
            lugar: lugarNombre,
            direccion: direccionLugar,
            clienteExternoId: item.clienteExternoId || null,
            clienteId: item.clienteId || null,
            checkInLat: item.checkInLat,
            checkInLng: item.checkInLng,
            checkOutLat: item.checkOutLat,
            checkOutLng: item.checkOutLng,
            checkInHora: item.checkInHora,
            checkOutHora: item.checkOutHora,
            coordenadas: tieneGpsReal ? {
              lat: item.checkInLat,
              lng: item.checkInLng
            } : null,
            duracionMin: durMin,
            tiempoPermanenciaMin: durMin,
            tiempoPermanenciaFormateado: durMin >= 60 ? `${Math.floor(durMin / 60)}h ${durMin % 60}m` : `${durMin} min`,
            tiempoTransitoAntesMin,
            tiempoTransitoAntesTexto: tiempoTransitoAntesMin > 0 ? `${tiempoTransitoAntesMin} min en traslado` : null,
            observaciones: item.observaciones || '',
            actividadesRealizadas: item.actividadesRealizadas || '',
            resultado: item.resultadoVisita || (item.checkOutHora ? 'Completada' : (item.checkInHora ? 'En Curso' : 'Programada')),
            resultadoVisita: item.resultadoVisita || (item.checkOutHora ? 'Completada' : (item.checkInHora ? 'En Curso' : 'Programada')),
            firmaCliente: item.firmaCliente || null,
            fotografias: Array.isArray(item.evidencias) ? item.evidencias : [],
            evidencias: Array.isArray(item.evidencias) ? item.evidencias : [],
            geolocalizacion: {
              lat: item.checkInLat,
              lng: item.checkInLng,
              precision: item.checkInPrecision || null,
              disponible: tieneGpsReal
            },
            estado: item.checkOutHora ? 'Realizada' : (item.checkInHora ? 'En el Lugar' : (item.estado || 'Programada')),
            motivo: item.tipoVisita || 'Visita Comercial',
            tipoVisita: item.tipoVisita || 'Visita Comercial',
            contacto: item.contactoAtendio || item.clienteExterno?.contacto || '',
            telefonoContacto: item.clienteExterno?.telefono || item.cliente?.tel || ''
          };
        });

        const horasTotal = Math.floor(tiempoTotalMin / 60);
        const minsTotal = tiempoTotalMin % 60;
        const tiempoEnCampoFormateado = horasTotal > 0 ? `${horasTotal} h ${minsTotal} min` : `${minsTotal} min`;

        return {
          id: u.id,
          nombre: `${u.nombre} ${u.apellido || ''}`.trim(),
          usuario: u.user,
          user: u.user,
          cargo: u.cargo || 'Asesor Comercial',
          foto: u.foto || null,
          telefono: u.telefono || null,
          correo: u.correo || null,
          estado,
          estadoAsesor: estado,
          estadoColor,
          estadoAsesorColor: estadoColor,
          ultimaActividad: ultimaActividad.descripcion,
          ultimaActividadHora: ultimaActividad.hora,
          ultimaActividadObj: ultimaActividad,
          totalVisitas: uVisitas.length,
          visitasCompletadas: uVisitas.filter(v => v.checkOutHora).length,
          visitasEnCurso: paradaEnCurso ? 1 : 0,
          tiempoEnCampoMinutos: tiempoTotalMin,
          tiempoEnCampoMin: tiempoTotalMin,
          tiempoEnCampoFormateado,
          tiempoEnCampoTexto: tiempoEnCampoFormateado,
          tiempoTransitoMin: tiempoTransitoAsesorMin,
          tiempoTransitoFormateado: tiempoTransitoAsesorMin >= 60 ? `${Math.floor(tiempoTransitoAsesorMin / 60)}h ${tiempoTransitoAsesorMin % 60}m` : `${tiempoTransitoAsesorMin} min`,
          jornadaId: j?.id || null,
          horaInicioJornada: j?.horaInicio ? formatHoraColombia(j.horaInicio) : null,
          horaFinJornada: j?.horaFin ? formatHoraColombia(j.horaFin) : null,
          paradaActiva: paradaEnCurso ? {
            id: paradaEnCurso.id,
            lugar: paradaEnCurso.resultadoResumen,
            checkInHora: paradaEnCurso.checkInHora,
            horaLlegada: formatHoraColombia(paradaEnCurso.checkInHora),
            motivo: paradaEnCurso.tipoVisita
          } : null,
          movimientoActivo: paradaEnCurso ? {
            id: paradaEnCurso.id,
            lugar: paradaEnCurso.resultadoResumen,
            resultadoResumen: paradaEnCurso.resultadoResumen,
            checkInHora: paradaEnCurso.checkInHora,
            horaLlegada: formatHoraColombia(paradaEnCurso.checkInHora),
            tipoVisita: paradaEnCurso.tipoVisita,
            motivo: paradaEnCurso.tipoVisita
          } : null,
          trazabilidad: movimientosCronologicos,
          movimientos: movimientosCronologicos
        };
      });

      // Si hay término de búsqueda, filtrar asesores
      let asesoresResultado = asesoresPaneles;
      if (busqueda && String(busqueda).trim()) {
        const q = String(busqueda).trim().toLowerCase();
        asesoresResultado = asesoresPaneles.filter(a => {
          const matchAsesor = a.nombre.toLowerCase().includes(q) || a.user.toLowerCase().includes(q) || a.cargo.toLowerCase().includes(q);
          const matchVisitas = a.trazabilidad.some(t =>
            t.clienteVisitado.toLowerCase().includes(q) ||
            t.direccion.toLowerCase().includes(q) ||
            t.observaciones.toLowerCase().includes(q) ||
            t.actividadesRealizadas.toLowerCase().includes(q)
          );
          return matchAsesor || matchVisitas;
        });
      }

      // Métricas globales para el Delegado
      const totalAsesores = asesoresResultado.length;
      const enRutaCount = asesoresResultado.filter(a => a.estado === 'En ruta').length;
      const visitandoCount = asesoresResultado.filter(a => a.estado === 'Visitando Cliente').length;
      const finalizadasCount = asesoresResultado.filter(a => a.estado === 'Finalizada').length;
      const totalVisitasGlobal = asesoresResultado.reduce((acc, a) => acc + a.totalVisitas, 0);
      const tiempoGlobalMin = asesoresResultado.reduce((acc, a) => acc + a.tiempoEnCampoMinutos, 0);
      const promedioMinPorParada = totalVisitasGlobal > 0 ? Math.round(tiempoGlobalMin / totalVisitasGlobal) : 0;
      const tiempoTotalTexto = `${Math.floor(tiempoGlobalMin / 60)}h ${tiempoGlobalMin % 60}m`;

      res.json({
        success: true,
        fecha: fechaStr,
        metricasGlobales: {
          totalAsesores,
          enRuta: enRutaCount,
          visitandoCliente: visitandoCount,
          finalizadas: finalizadasCount,
          totalVisitas: totalVisitasGlobal,
          tiempoTotalMinutos: tiempoGlobalMin,
          tiempoTotalFormateado: tiempoTotalTexto,
          tiempoTotalTexto,
          promedioMinutosPorParada: promedioMinPorParada
        },
        resumenGlobal: {
          totalAsesores,
          asesoresEnRuta: enRutaCount,
          asesoresVisitando: visitandoCount,
          totalVisitas: totalVisitasGlobal,
          tiempoTotalMin: tiempoGlobalMin,
          tiempoTotalTexto,
          tiempoPromedioPorVisitaMin: promedioMinPorParada
        },
        asesores: asesoresResultado
      });
    } catch (err) {
      console.error('[getPanelGerencialMovimientos Error]', err);
      res.status(500).json({ error: err.message });
    }
  }

  async getMovimientosDia(req, res) {
    try {
      const { fecha, periodo, usuarioId, desde, hasta, ligero } = req.query || {};
      const esLigero = ligero === '1' || ligero === 'true';
      const esDel = this.esDelegado(req.user);
      const esGerencial = req.query?.modulo === 'control_gerencial' || req.headers?.['x-modulo'] === 'control_gerencial' || esDel;
      const targetUserId = esGerencial ? (usuarioId && usuarioId !== 'TODOS' ? usuarioId : null) : (usuarioId && usuarioId !== 'TODOS' ? usuarioId : req.user?.id);

      const cacheKey = `${esLigero ? 'L' : 'F'}|${targetUserId || 'ALL'}|${periodo || ''}|${fecha || ''}|${desde || ''}|${hasta || ''}`;
      const useCoalescing = process.env.NODE_ENV !== 'test';
      if (useCoalescing) {
        const cached = _movimientosDiaCache.get(cacheKey);
        if (cached && (Date.now() - cached.ts) < MOVIMIENTOS_DIA_CACHE_TTL_MS) {
          return res.json(cached.payload);
        }
        if (_movimientosDiaInFlight.has(cacheKey)) {
          const sharedPayload = await _movimientosDiaInFlight.get(cacheKey);
          return res.json(sharedPayload);
        }
      }

      const computePayload = async () => {
      await autoCerrarJornadasVencidas(prisma);

      const ahora = new Date();
      const hoyColombia = getFechaColombia(ahora);

      let dataPresencia = null;
      if (!esLigero) {
        try {
          dataPresencia = await auditoriaService.obtenerSesionesActivas(ahora);
        } catch (ePres) {}
      }
      const presenciaMap = new Map();
      (dataPresencia?.usuarios || []).forEach(p => {
        presenciaMap.set(String(p.id), p);
      });

      const where = {
        checkInHora: { not: null }
      };
      if (targetUserId) {
        where.usuarioId = targetUserId;
      }

      // Periodo o rango inteligente (estrictamente sobre checkInHora real en zona horaria Colombia)
      let modoPeriodo = (periodo || '').toLowerCase();
      let fechaStr = fecha || 'TODOS';

      if (fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) && fecha !== 'TODOS' && !modoPeriodo) {
        modoPeriodo = 'dia';
      } else if (!modoPeriodo && (!fecha || fecha === 'TODOS' || fecha === 'ALL')) {
        modoPeriodo = 'todos';
      }

      if (modoPeriodo === 'hoy') {
        const startOfDay = new Date(`${hoyColombia}T00:00:00-05:00`);
        const endOfDay = new Date(`${hoyColombia}T23:59:59.999-05:00`);
        where.checkInHora = { gte: startOfDay, lte: endOfDay };
        fechaStr = hoyColombia;
      } else if (modoPeriodo === 'semana') {
        const sevenDaysAgo = new Date(ahora.getTime() - 7 * 24 * 3600 * 1000);
        const startStr = getFechaColombia(sevenDaysAgo);
        const startOfDay = new Date(`${startStr}T00:00:00-05:00`);
        where.checkInHora = { gte: startOfDay };
        fechaStr = 'SEMANA_ACTUAL';
      } else if (modoPeriodo === 'mes') {
        const thirtyDaysAgo = new Date(ahora.getTime() - 30 * 24 * 3600 * 1000);
        const startStr = getFechaColombia(thirtyDaysAgo);
        const startOfDay = new Date(`${startStr}T00:00:00-05:00`);
        where.checkInHora = { gte: startOfDay };
        fechaStr = 'MES_ACTUAL';
      } else if (modoPeriodo === 'rango' && desde && hasta) {
        const startOfDay = new Date(`${desde}T00:00:00-05:00`);
        const endOfDay = new Date(`${hasta}T23:59:59.999-05:00`);
        where.checkInHora = { gte: startOfDay, lte: endOfDay };
        fechaStr = `${desde} a ${hasta}`;
      } else if (modoPeriodo === 'dia' && /^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
        const startOfDay = new Date(`${fecha}T00:00:00-05:00`);
        const endOfDay = new Date(`${fecha}T23:59:59.999-05:00`);
        where.checkInHora = { gte: startOfDay, lte: endOfDay };
        fechaStr = fecha;
      } else {
        modoPeriodo = 'todos';
        fechaStr = 'TODOS';
      }

      // 1. Obtener únicamente Operadores con perfil Comercial en Campo (nunca Delegados ni Administradores)
      const { startOfDay: startOfToday, endOfDay: endOfToday } = getColombiaDayBounds(ahora);
      const usuariosCampo = await prisma.user.findMany({
        where: this.getFiltroOperadoresCampo(),
        select: {
          id: true,
          nombre: true,
          apellido: true,
          user: true,
          cargo: true,
          foto: true,
          telefono: true,
          isOnline: true,
          lat: true,
          lng: true,
          lastLocationUpdate: true,
          esComercialCampo: true,
          esDelegadoGerencia: true
        },
        orderBy: { nombre: 'asc' }
      });

      const usuariosCampoIds = usuariosCampo.map(u => u.id);
      if (targetUserId) {
        where.usuarioId = targetUserId;
      }

      // 2. Obtener las visitas REALES ejecutadas (select liviano sin adjuntos/firmas de Cliente y tope seguro de RAM)
      const rawItems = await prisma.visitaCampo.findMany({
        where,
        include: {
          usuario: {
            select: { id: true, nombre: true, apellido: true, user: true, cargo: true, telefono: true, isOnline: true }
          },
          cliente: { select: { id: true, nom: true, direccion: true, tel: true, ciudad: true } },
          clienteExterno: { select: { id: true, nombre: true, direccion: true, telefono: true, contacto: true } },
          prospecto: { select: { id: true, nombreComercial: true, direccion: true } }
        },
        orderBy: modoPeriodo === 'todos'
          ? [{ checkInHora: 'desc' }, { createdAt: 'desc' }]
          : [{ checkInHora: 'asc' }, { createdAt: 'asc' }],
        take: 300
      });
      const items = modoPeriodo === 'todos' ? rawItems.reverse() : rawItems;

      // 3. Asignar un color fijo/determinístico a cada operador
      const advisorColorMap = {};
      usuariosCampo.forEach((u, i) => {
        advisorColorMap[u.id] = i % 8;
      });

      // 4. Obtener datos complementarios en 2 lotes controlados (en modo ligero solo devolvemos movimientos y resumen, ahorrando 10 consultas)
      const usuariosSet = new Set(usuariosCampoIds);

      const [jornadas, ultimasJornadasHist, ultimosPings, pingsHoy, rutasActividadRaw] = esLigero
        ? [[], [], [], [], []]
        : await Promise.all([
        prisma.jornadaLaboral.findMany({
          where: {
            usuarioId: targetUserId ? targetUserId : { in: usuariosCampoIds },
            horaInicio: { gte: startOfToday, lte: endOfToday }
          },
          include: {
            pausas: { orderBy: { horaInicio: 'desc' } }
          },
          orderBy: { horaInicio: 'desc' },
          take: 50
        }),
        prisma.jornadaLaboral.findMany({
          where: {
            usuarioId: targetUserId ? targetUserId : { in: usuariosCampoIds },
            ...(modoPeriodo !== 'todos' && where.checkInHora ? { horaInicio: where.checkInHora } : {})
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } },
            pausas: { orderBy: { horaInicio: 'desc' } }
          },
          orderBy: { horaInicio: 'desc' },
          take: 150
        }),
        prisma.rastreoUbicacion.findMany({
          where: {
            usuarioId: { in: usuariosCampoIds }
          },
          orderBy: { timestamp: 'desc' },
          take: 120
        }),
        prisma.rastreoUbicacion.findMany({
          where: {
            usuarioId: targetUserId ? targetUserId : { in: usuariosCampoIds },
            timestamp: { gte: startOfToday, lte: endOfToday }
          },
          orderBy: { timestamp: 'asc' },
          take: 300
        }),
        prisma.actividadCampo.findMany({
          where: {
            ...(targetUserId ? { usuarioId: targetUserId } : { usuarioId: { in: usuariosCampoIds } }),
            NOT: { codigo: { startsWith: 'INF-' } },
            OR: [
              { codigo: { startsWith: 'RUT-' } },
              { titulo: { contains: 'Ruta', mode: 'insensitive' } }
            ]
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } },
            asignadoPor: { select: { id: true, nombre: true, apellido: true } }
          },
          orderBy: { createdAt: 'desc' },
          take: 50
        }).catch(() => [])
      ]);

      const [paradasRutaRaw, pausasRaw, visitasRealesParaRutas, ventasCampoRaw, clientesCampoRaw] = esLigero
        ? [[], [], [], [], []]
        : await Promise.all([
        prisma.visitaCampo.findMany({
          where: {
            ...(targetUserId ? { usuarioId: targetUserId } : { usuarioId: { in: usuariosCampoIds } }),
            OR: [
              { tipoVisita: 'Ruta Asignada' },
              { observaciones: { contains: '[Ruta RUT-' } }
            ]
          },
          select: {
            id: true,
            codigo: true,
            usuarioId: true,
            tipoVisita: true,
            estado: true,
            fechaProgramada: true,
            checkInHora: true,
            checkOutHora: true,
            duracionMin: true,
            resultadoResumen: true,
            observaciones: true,
            createdAt: true
          },
          orderBy: { createdAt: 'desc' },
          take: 250
        }).then(rows => rows.reverse()).catch(() => []),
        prisma.pausaJornada.findMany({
          where: {
            ...(modoPeriodo !== 'todos' && where.checkInHora ? { horaInicio: where.checkInHora } : {}),
            jornada: {
              usuarioId: targetUserId ? targetUserId : { in: usuariosCampoIds }
            }
          },
          include: {
            jornada: {
              include: {
                usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } }
              }
            }
          },
          orderBy: { horaInicio: 'desc' },
          take: 100
        }).catch(() => []),
        modoPeriodo === 'todos'
          ? Promise.resolve(items.filter((v) => targetUserId ? v.usuarioId === targetUserId : usuariosSet.has(v.usuarioId)))
          : prisma.visitaCampo.findMany({
              where: {
                ...(targetUserId ? { usuarioId: targetUserId } : { usuarioId: { in: usuariosCampoIds } }),
                checkInHora: { not: null }
              },
              select: {
                id: true,
                codigo: true,
                usuarioId: true,
                estado: true,
                checkInHora: true,
                checkOutHora: true,
                duracionMin: true,
                resultadoResumen: true,
                observaciones: true,
                createdAt: true
              },
              orderBy: { checkInHora: 'desc' },
              take: 250
            }).then(rows => rows.reverse()).catch(() => []),
        prisma.ventaExternaCampo.findMany({
          where: {
            ...(targetUserId ? { comercialId: targetUserId } : { comercialId: { in: usuariosCampoIds } })
          },
          include: {
            clienteExterno: true,
            comercial: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } }
          },
          orderBy: { fecha: 'desc' },
          take: 200
        }).catch(() => []),
        prisma.clienteExternoCampo.findMany({
          where: {
            ...(targetUserId ? { comercialId: targetUserId } : { comercialId: { in: usuariosCampoIds } })
          },
          include: {
            comercial: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } },
            seguimientos: { orderBy: { fechaHora: 'desc' }, take: 10 },
            _count: { select: { visitas: true, seguimientos: true, cotizaciones: true, ventas: true } }
          },
          orderBy: { createdAt: 'desc' },
          take: 200
        }).catch(() => [])
      ]);

      const jornadasPorUsuario = new Map();
      jornadas.forEach(j => {
        const existing = jornadasPorUsuario.get(j.usuarioId);
        const esActiva = ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(j.estado) && !j.horaFin;
        const existingActiva = existing && ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(existing.estado) && !existing.horaFin;
        if (!existing || (esActiva && !existingActiva)) {
          jornadasPorUsuario.set(j.usuarioId, j);
        }
      });
      const ultimaJornadaPorUsuario = new Map();
      const turnosPorUsuarioMap = new Map();
      const turnosFormateados = (ultimasJornadasHist || []).map(j => {
        if (!ultimaJornadaPorUsuario.has(j.usuarioId)) {
          ultimaJornadaPorUsuario.set(j.usuarioId, j);
        }
        const dIni = new Date(j.horaInicio);
        const dFin = j.horaFin ? new Date(j.horaFin) : null;
        const fechaTurno = getFechaColombia(dIni);
        const esTurnoDeHoy = fechaTurno === hoyColombia;
        const enCurso = esTurnoDeHoy && !dFin && ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(j.estado);
        let durMin = j.tiempoTotalMin != null ? Number(j.tiempoTotalMin) : 0;
        if (enCurso) {
          durMin = Math.max(1, Math.round((ahora - dIni) / 60000));
        } else if (dFin && durMin <= 0) {
          durMin = Math.max(1, Math.round((dFin - dIni) / 60000));
        }
        const durTexto = durMin >= 60 ? `${Math.floor(durMin / 60)}h ${durMin % 60}m` : `${durMin} min`;
        const fechaLegible = new Intl.DateTimeFormat('es-CO', {
          timeZone: 'America/Bogota',
          day: '2-digit',
          month: 'short',
          year: 'numeric'
        }).format(dIni);
        const uInfo = j.usuario || usuariosCampo.find(u => u.id === j.usuarioId) || {};
        const nomAsesorJ = `${uInfo.nombre || ''} ${uInfo.apellido || ''}`.trim() || uInfo.user || 'Asesor';

        const turnoItem = {
          id: j.id,
          usuarioId: j.usuarioId,
          asesorNombre: nomAsesorJ,
          usuarioCargo: uInfo.cargo || 'Asesor Comercial',
          usuarioFoto: uInfo.foto || null,
          colorIndex: advisorColorMap[j.usuarioId] !== undefined ? advisorColorMap[j.usuarioId] : 0,
          fecha: fechaTurno,
          fechaLegible,
          esDeHoy: esTurnoDeHoy,
          enCurso,
          horaInicioIso: dIni.toISOString(),
          horaInicio: formatHoraColombia(dIni),
          horaFinIso: dFin ? dFin.toISOString() : null,
          horaFin: dFin ? formatHoraColombia(dFin) : (enCurso ? 'En Turno Ahora' : 'Cierre Automático'),
          duracionMin: durMin,
          duracionTexto: durTexto,
          distanciaKm: Number(j.distanciaKm || 0),
          bateriaInicio: j.bateriaInicio != null ? Number(j.bateriaInicio) : null,
          bateriaFin: j.bateriaFin != null ? Number(j.bateriaFin) : null,
          latInicio: (j.latInicio && j.latInicio !== 0) ? Number(j.latInicio) : null,
          lngInicio: (j.lngInicio && j.lngInicio !== 0) ? Number(j.lngInicio) : null,
          latFin: (j.latFin && j.latFin !== 0) ? Number(j.latFin) : null,
          lngFin: (j.lngFin && j.lngFin !== 0) ? Number(j.lngFin) : null,
          direccionInicio: j.direccionInicio || '',
          direccionFin: j.direccionFin || '',
          estado: enCurso ? 'En Turno / En Ruta' : (j.estado || 'Finalizada'),
          observaciones: j.observaciones || '',
          dispositivo: j.dispositivo || 'Web / Móvil'
        };

        if (!turnosPorUsuarioMap.has(j.usuarioId)) {
          turnosPorUsuarioMap.set(j.usuarioId, []);
        }
        turnosPorUsuarioMap.get(j.usuarioId).push(turnoItem);
        return turnoItem;
      });
      const pingPorUsuario = new Map();
      ultimosPings.forEach(p => {
        if (!pingPorUsuario.has(p.usuarioId)) {
          pingPorUsuario.set(p.usuarioId, p);
        }
      });
      const pingsHoyPorUsuario = new Map();
      pingsHoy.forEach(p => {
        if (!pingsHoyPorUsuario.has(p.usuarioId)) {
          pingsHoyPorUsuario.set(p.usuarioId, []);
        }
        pingsHoyPorUsuario.get(p.usuarioId).push(p);
      });

      // Construir Trazabilidad Real de Hora de Almuerzo y Pausas de Jornada
      const LIMITE_ALMUERZO_MIN = 60;
      const pausasAlmuerzo = (pausasRaw || []).map(p => {
        const uPausa = p.jornada?.usuario;
        const uIdPausa = p.jornada?.usuarioId;
        const nombreAsesorPausa = `${uPausa?.nombre || ''} ${uPausa?.apellido || ''}`.trim() || uPausa?.user || 'Asesor';
        const inicioDate = new Date(p.horaInicio);
        const fechaPausa = getFechaColombia(inicioDate);
        const jornadaSigueEnPausaHoy = Boolean(
          fechaPausa === hoyColombia &&
          !p.horaFin &&
          !p.jornada?.horaFin &&
          p.jornada?.estado === 'En Pausa'
        );

        const finDate = p.horaFin ? new Date(p.horaFin) : null;

        const enCurso = jornadaSigueEnPausaHoy && !finDate;
        let duracionMin = p.duracionMin != null ? Number(p.duracionMin) : 0;
        if (enCurso) {
          duracionMin = Math.max(1, Math.round((ahora - inicioDate) / 60000));
        } else if (finDate && duracionMin <= 0) {
          duracionMin = Math.max(1, Math.round((finDate - inicioDate) / 60000));
        }

        const cumpleHorario = duracionMin <= LIMITE_ALMUERZO_MIN;
        const excesoMin = Math.max(0, duracionMin - LIMITE_ALMUERZO_MIN);
        const duracionTexto = duracionMin >= 60
          ? `${Math.floor(duracionMin / 60)}h ${duracionMin % 60}m`
          : `${duracionMin} min`;

        return {
          id: p.id,
          jornadaId: p.jornadaId,
          usuarioId: uIdPausa,
          asesorNombre: nombreAsesorPausa,
          usuarioCargo: uPausa?.cargo || 'Asesor Comercial',
          usuarioFoto: uPausa?.foto || null,
          colorIndex: advisorColorMap[uIdPausa] !== undefined ? advisorColorMap[uIdPausa] : 0,
          tipo: p.tipo || 'Almuerzo',
          motivo: p.motivo || 'Hora de Almuerzo',
          fecha: fechaPausa,
          esDeHoy: fechaPausa === hoyColombia,
          horaInicioIso: inicioDate.toISOString(),
          horaSalidaAlmuerzo: formatHoraColombia(inicioDate),
          horaFinIso: finDate ? finDate.toISOString() : null,
          horaActivacionJornada: finDate ? formatHoraColombia(finDate) : (enCurso ? 'En Almuerzo Ahora' : 'Sin registro de reactivación'),
          enCurso,
          duracionMin,
          duracionTexto,
          limiteAlmuerzoMin: LIMITE_ALMUERZO_MIN,
          cumpleHorario,
          excesoMin,
          estadoCumplimiento: enCurso
            ? (duracionMin > LIMITE_ALMUERZO_MIN ? `En almuerzo (+${excesoMin} min excedido)` : 'En Hora de Almuerzo')
            : (cumpleHorario ? 'Cumplió horario de almuerzo' : `Se demoró +${excesoMin} min en activar`),
          lat: p.lat || null,
          lng: p.lng || null
        };
      });

      // Construir Ventas de Campo y Auditoría de Clientes sin Seguimiento
      const ventasFormateadas = (ventasCampoRaw || []).map(v => {
        const dVenta = new Date(v.fecha || v.createdAt);
        const fechaColVenta = getFechaColombia(dVenta);
        const nomAsesorV = `${v.comercial?.nombre || ''} ${v.comercial?.apellido || ''}`.trim() || v.comercial?.user || 'Asesor';
        return {
          id: v.id,
          codigo: v.codigo,
          comercialId: v.comercialId,
          usuarioId: v.comercialId,
          asesorNombre: nomAsesorV,
          clienteExternoId: v.clienteExternoId,
          clienteNombre: v.clienteExterno?.nombre || 'Cliente Comercial',
          clienteTelefono: v.clienteExterno?.telefono || '',
          clienteDireccion: v.clienteExterno?.direccion || '',
          valorVendido: Number(v.valorVendido || 0),
          metodoPago: v.metodoPago || 'Contado',
          observaciones: v.observaciones || '',
          items: Array.isArray(v.items) ? v.items : [],
          estado: v.estado || 'Cerrada',
          fecha: fechaColVenta,
          fechaIso: dVenta.toISOString(),
          hora: formatHoraColombia(dVenta),
          esDeHoy: fechaColVenta === hoyColombia
        };
      });
      const ventasDia = ventasFormateadas.filter(v => v.esDeHoy);

      const clientesAuditados = (clientesCampoRaw || []).map(c => {
        const segs = Array.isArray(c.seguimientos) ? c.seguimientos : [];
        const segsReales = segs.filter(s => !(s.tipoAccion === 'Observacion' && String(s.resultado || '').startsWith('Registro Inicial')));
        const solicitudDelegado = segs.find(s =>
          s.tipoAccion === 'Solicitud del Delegado' ||
          String(s.resultado || '').toLowerCase().includes('exigido por delegado')
        );
        const segsPosteriores = solicitudDelegado
          ? segsReales.filter(s => s.id !== solicitudDelegado.id && new Date(s.fechaHora) > new Date(solicitudDelegado.fechaHora))
          : [];
        const tieneSolicitudAccionPendiente = Boolean(solicitudDelegado && segsPosteriores.length === 0);
        const visitasRealesCliente = (visitasRealesParaRutas || []).filter(v =>
          v.clienteExternoId === c.id ||
          (c.nombre && String(v.resultadoResumen || '').trim().toLowerCase() === String(c.nombre).trim().toLowerCase())
        ).length;
        const totalVisitasC = Math.max(c._count?.visitas || 0, visitasRealesCliente);
        const sinSeguimientoPostRegistro = segsReales.length === 0 && totalVisitasC === 0;
        const ultimaFechaG = segsReales[0]?.fechaHora || c.updatedAt || c.createdAt;
        const diasSinSeg = ultimaFechaG ? Math.max(0, Math.floor((ahora.getTime() - new Date(ultimaFechaG).getTime()) / (24 * 3600 * 1000))) : 0;
        const requiereSeguimientoObligatorio = sinSeguimientoPostRegistro || tieneSolicitudAccionPendiente || diasSinSeg >= 3;
        const nomAsesorC = `${c.comercial?.nombre || ''} ${c.comercial?.apellido || ''}`.trim() || c.comercial?.user || 'Asesor';

        return {
          id: c.id,
          codigo: c.codigo,
          nombre: c.nombre,
          contacto: c.contacto || c.nombre,
          telefono: c.telefono || '',
          direccion: c.direccion || '',
          ciudad: c.ciudad || 'Cartagena',
          etapaEmbudo: c.etapaEmbudo || 'Prospecto',
          tipoRegistro: c.tipoRegistro || 'Cliente Potencial',
          comercialId: c.comercialId,
          asesorNombre: nomAsesorC,
          fechaRegistro: getFechaColombia(c.createdAt),
          seguimientosRealesCount: segsReales.length,
          totalVisitas: totalVisitasC,
          sinSeguimientoPostRegistro,
          tieneSolicitudAccionPendiente,
          solicitudAccionInstrucciones: tieneSolicitudAccionPendiente ? (solicitudDelegado.observaciones || 'Realizar seguimiento comercial inmediato') : null,
          diasSinSeguimiento: diasSinSeg,
          requiereSeguimientoObligatorio,
          motivoExigencia: tieneSolicitudAccionPendiente
            ? 'Acción Exigida por el Delegado'
            : (sinSeguimientoPostRegistro ? 'Cliente registrado sin seguimiento posterior' : `${diasSinSeg} días sin seguimiento`)
        };
      });
      const clientesSinSeguimiento = clientesAuditados.filter(c => c.requiereSeguimientoObligatorio);

      // Construir Rutas Asignadas con estado oficial (Pendiente, En Curso, Finalizada), paradas reales del día y observación general de cierre
      const rutasAsignadas = rutasActividadRaw.map(r => {
        const fechaProgStr = r.fechaProgramada ? getFechaColombia(r.fechaProgramada) : getFechaColombia(r.createdAt);
        const paradasExplicitas = paradasRutaRaw.filter(p =>
          p.usuarioId === r.usuarioId &&
          r.codigo &&
          (p.observaciones || '').includes(`[Ruta ${r.codigo}]`) &&
          !(/^\d+$/.test(String(p.resultadoResumen || '').trim()) && !p.checkInHora)
        );
        const visitasRealesEnFechaRuta = (visitasRealesParaRutas || []).filter(v =>
          v.usuarioId === r.usuarioId &&
          v.checkInHora &&
          getFechaColombia(v.checkInHora) === fechaProgStr
        );

        const paradasMap = new Map();
        paradasExplicitas.forEach(p => paradasMap.set(p.id, p));
        visitasRealesEnFechaRuta.forEach(v => {
          if (!paradasMap.has(v.id)) paradasMap.set(v.id, v);
        });
        const paradasCombinadas = Array.from(paradasMap.values());

        let metaParadas = 0;
        const descStr = String(r.descripcion || '');
        const matchMeta = descStr.match(/Paradas:\s*(\d+)/i) || descStr.match(/Meta de paradas:\s*(\d+)/i) || descStr.match(/Paradas asignadas:\s*(\d+)/i);
        if (matchMeta && matchMeta[1]) {
          metaParadas = Math.max(0, parseInt(matchMeta[1], 10));
        }

        const paradasFormateadas = paradasCombinadas.map((p, idx) => {
          const tieneCheckIn = Boolean(p.checkInHora);
          const tieneCheckOut = Boolean(p.checkOutHora);
          const fechaParadaCol = tieneCheckIn ? getFechaColombia(p.checkInHora) : null;
          const cerradaEfectiva = tieneCheckOut || (tieneCheckIn && fechaParadaCol !== hoyColombia);
          const estadoParada = cerradaEfectiva ? 'Realizada' : (tieneCheckIn ? 'En Sitio' : 'Pendiente');
          let durMin = p.duracionMin || 0;
          if (tieneCheckIn && !cerradaEfectiva) {
            durMin = Math.min(240, Math.max(1, Math.round((ahora - new Date(p.checkInHora)) / 60000)));
          } else if (cerradaEfectiva && durMin <= 0 && tieneCheckIn && tieneCheckOut) {
            durMin = Math.max(1, Math.round((new Date(p.checkOutHora) - new Date(p.checkInHora)) / 60000));
          }
          return {
            id: p.id,
            numero: idx + 1,
            codigo: p.codigo,
            lugar: p.resultadoResumen || 'Parada de Ruta',
            direccion: p.observaciones || '',
            estado: estadoParada,
            checkInHora: p.checkInHora,
            checkOutHora: p.checkOutHora,
            horaLlegada: p.checkInHora ? formatHoraColombia(p.checkInHora) : null,
            horaSalida: p.checkOutHora ? formatHoraColombia(p.checkOutHora) : (tieneCheckIn ? (cerradaEfectiva ? 'Cerrada' : 'En Sitio') : null),
            fechaReal: fechaParadaCol,
            duracionMin: durMin,
            duracionTexto: tieneCheckIn ? (durMin >= 60 ? `${Math.floor(durMin / 60)}h ${durMin % 60}m` : `${durMin} min`) : 'Pendiente',
            lat: p.checkInLat || null,
            lng: p.checkInLng || null
          };
        });

        const completadasCount = paradasFormateadas.filter(p => p.estado === 'Realizada').length;
        const enSitioCount = paradasFormateadas.filter(p => p.estado === 'En Sitio').length;
        const totalP = Math.max(metaParadas, paradasFormateadas.length, 1);

        // Extraer observación general de cierre de la ruta
        const comentariosRuta = Array.isArray(r.comentarios) ? r.comentarios : [];
        const cierreCommentObj = [...comentariosRuta].reverse().find(c =>
          c.accion === 'CIERRE_RUTA' ||
          c.accion === 'EJECUCION' ||
          c.estadoNuevo === 'Finalizada' ||
          c.estadoNuevo === 'Completada' ||
          Boolean(c.observacionGeneral)
        );
        const observacionCierre = cierreCommentObj?.observacionGeneral || cierreCommentObj?.texto || '';
        const horaCierre = r.fechaFinalizacion
          ? formatHoraColombia(r.fechaFinalizacion)
          : (cierreCommentObj?.fecha ? formatHoraColombia(cierreCommentObj.fecha) : null);

        // Estado oficial de la ruta: Pendiente, En Curso, Finalizada
        let estadoRutaReal = 'Pendiente';
        if (['Finalizada', 'Completada', 'Aprobada'].includes(r.estado)) {
          estadoRutaReal = 'Finalizada';
        } else if (
          ['En Curso', 'En ejecucion', 'En Progreso', 'En Corrección'].includes(r.estado) ||
          completadasCount > 0 ||
          enSitioCount > 0
        ) {
          estadoRutaReal = 'En Curso';
        }

        const progresoPct = estadoRutaReal === 'Finalizada'
          ? 100
          : Math.min(100, Math.round((completadasCount / totalP) * 100));

        const nombreAsesorRuta = `${r.usuario?.nombre || ''} ${r.usuario?.apellido || ''}`.trim() || r.usuario?.user || 'Asesor';
        const instruccionesLimpia = descStr
          .replace(/^Instrucciones del Delegado:\s*/i, '')
          .replace(/\nParadas asignadas:.*$/i, '')
          .trim();

        return {
          id: r.id,
          codigo: r.codigo,
          titulo: r.titulo,
          nombreZona: String(r.titulo || '').replace(/^Ruta:\s*/i, '').trim() || r.titulo,
          objetivo: instruccionesLimpia || r.titulo || 'Ruta comercial asignada',
          descripcion: r.descripcion || '',
          instrucciones: instruccionesLimpia,
          usuarioId: r.usuarioId,
          asesorNombre: nombreAsesorRuta,
          colorIndex: advisorColorMap[r.usuarioId] !== undefined ? advisorColorMap[r.usuarioId] : 0,
          fecha: fechaProgStr,
          fechaProgramada: fechaProgStr,
          esRutaDeHoy: fechaProgStr === hoyColombia,
          fechaCreacion: getFechaColombia(r.createdAt),
          horaCreacion: formatHoraColombia(r.createdAt),
          estado: estadoRutaReal,
          estadoOriginal: r.estado,
          observacionCierre,
          horaCierre,
          comentarios: comentariosRuta,
          prioridad: r.prioridad || 'Alta',
          metaParadas,
          totalParadas: totalP,
          paradasCompletadas: completadasCount,
          paradasEnSitio: enSitioCount,
          paradasPendientes: Math.max(0, totalP - completadasCount - enSitioCount),
          progresoPct,
          paradas: paradasFormateadas
        };
      });

      // 5. Procesamiento de Movimientos Reales y Detección de Anomalías
      const paradasPorUsuarioYFecha = {};
      const ultimoCheckOutPorUsuario = {};
      const clientesUnicosSet = new Set();
      const anomaliasGlobales = [];
      let tiempoEfectivoTotalMin = 0;
      let tiempoTransitoEstimadoMin = 0;

      const movimientos = items.map((item, index) => {
        const uId = item.usuarioId;
        const checkInDate = new Date(item.checkInHora);
        const fechaCol = getFechaColombia(checkInDate);

        // Normalizar checkOutHora si por algún cierre automático anterior quedó con timestamp menor a checkInHora
        let checkOutEfectivo = item.checkOutHora ? new Date(item.checkOutHora) : null;
        let duracionMin = Math.min(480, Math.max(0, item.duracionMin || 0));
        if (checkOutEfectivo && checkOutEfectivo < checkInDate) {
          const fallbackMin = duracionMin > 1 ? duracionMin : 15;
          checkOutEfectivo = new Date(checkInDate.getTime() + fallbackMin * 60000);
          duracionMin = fallbackMin;
        } else if (checkOutEfectivo) {
          duracionMin = Math.min(720, Math.max(1, Math.round((checkOutEfectivo - checkInDate) / 60000)));
        } else if (!checkOutEfectivo) {
          // Si es de un día anterior y quedó sin checkOut, tratar como cerrada al final de esa visita (~20 min) para no mostrar falso "En Sitio" eterno
          if (fechaCol !== hoyColombia) {
            const fallbackMin = duracionMin > 0 ? duracionMin : 20;
            checkOutEfectivo = new Date(checkInDate.getTime() + fallbackMin * 60000);
            duracionMin = fallbackMin;
          } else {
            const rawOpenMin = Math.max(1, Math.round((ahora - checkInDate) / 60000));
            duracionMin = Math.min(240, rawOpenMin);
          }
        }
        tiempoEfectivoTotalMin += duracionMin;

        const keyGrupo = `${uId}_${fechaCol}`;
        if (!paradasPorUsuarioYFecha[keyGrupo]) paradasPorUsuarioYFecha[keyGrupo] = 0;
        paradasPorUsuarioYFecha[keyGrupo] += 1;
        const paradaNum = paradasPorUsuarioYFecha[keyGrupo];

        const lugarNombre = item.resultadoResumen || item.clienteExterno?.nombre || item.cliente?.nom || item.prospecto?.nombreComercial || 'Punto de Ruta';
        if (lugarNombre) clientesUnicosSet.add(lugarNombre.trim().toLowerCase());

        let direccionLugar = item.clienteExterno?.direccion || item.cliente?.dir || item.prospecto?.direccion || '';
        if (!direccionLugar && item.observaciones && item.observaciones.includes('(') && item.observaciones.includes(')')) {
          const match = item.observaciones.match(/\((.*?)\)/);
          if (match && match[1]) direccionLugar = match[1];
        }

        const nombreAsesor = `${item.usuario?.nombre || ''} ${item.usuario?.apellido || ''}`.trim() || item.usuario?.user || 'Asesor';

        // --- VERIFICACIÓN DE PARADAS ABIERTAS SIN SALIDA E INTERVALOS DE TRÁNSITO ---
        const anomaliasParada = [];

        if (!checkOutEfectivo && fechaCol === hoyColombia && duracionMin >= 180) {
          anomaliasParada.push({
            tipo: 'CHECKIN_SIN_SALIDA',
            label: 'Check-In Abierto sin Salida',
            motivo: `Visita iniciada sin registro de salida (>3h).`,
            severidad: 'danger'
          });
        }

        let tiempoTransitoAntesMin = 0;
        if (ultimoCheckOutPorUsuario[keyGrupo]) {
          const minutosDesdeUltimaSalida = Math.round((checkInDate - new Date(ultimoCheckOutPorUsuario[keyGrupo])) / 60000);
          if (minutosDesdeUltimaSalida > 0 && minutosDesdeUltimaSalida <= 240) {
            tiempoTransitoAntesMin = minutosDesdeUltimaSalida;
            tiempoTransitoEstimadoMin += minutosDesdeUltimaSalida;
          }
        }

        if (checkOutEfectivo) {
          ultimoCheckOutPorUsuario[keyGrupo] = checkOutEfectivo;
        }

        const esSospechosa = anomaliasParada.length > 0;
        const esJustificada = !esSospechosa && (Boolean(item.actividadesRealizadas) || Boolean(item.observaciones) || (Array.isArray(item.evidencias) && item.evidencias.length > 0));

        if (esSospechosa) {
          anomaliasGlobales.push({
            movimientoId: item.id,
            codigo: item.codigo || `MOV-${index + 1}`,
            asesor: nombreAsesor,
            usuarioId: uId,
            lugar: lugarNombre,
            fecha: fechaCol,
            hora: formatHoraColombia(checkInDate),
            anomalias: anomaliasParada
          });
        }

        const colorIdx = advisorColorMap[uId] !== undefined ? advisorColorMap[uId] : 0;
        const estadoReal = checkOutEfectivo ? 'Realizada' : 'En Curso';

        return {
          id: item.id,
          codigo: item.codigo || `MOV-${index + 1}`,
          fecha: fechaCol,
          fechaIso: checkInDate.toISOString(),
          paradaNumero: paradaNum,
          numeroParada: paradaNum,
          usuarioId: item.usuarioId,
          usuarioNombre: nombreAsesor,
          asesorNombre: nombreAsesor,
          usuarioCargo: item.usuario?.cargo || 'Asesor Comercial',
          usuarioFoto: item.usuario?.foto || null,
          usuarioTelefono: item.usuario?.telefono || null,
          colorIndex: colorIdx,
          lugar: lugarNombre,
          direccion: direccionLugar,
          motivo: item.tipoVisita || 'Visita Comercial',
          contacto: item.contactoAtendio || item.clienteExterno?.contacto || '',
          telefonoContacto: item.clienteExterno?.telefono || item.cliente?.tel || item.prospecto?.contactoTelefono || '',
          compromisos: item.compromisos || '',
          checkInHora: checkInDate.toISOString(),
          horaLlegada: formatHoraColombia(checkInDate),
          horaLlegadaColombia: formatHoraColombia(checkInDate),
          checkInLat: item.checkInLat,
          checkInLng: item.checkInLng,
          checkOutHora: checkOutEfectivo ? checkOutEfectivo.toISOString() : null,
          horaSalida: checkOutEfectivo ? formatHoraColombia(checkOutEfectivo) : null,
          horaSalidaColombia: checkOutEfectivo ? formatHoraColombia(checkOutEfectivo) : null,
          checkOutLat: item.checkOutLat,
          checkOutLng: item.checkOutLng,
          duracionMin,
          duracionTexto: duracionMin >= 60 ? `${Math.floor(duracionMin / 60)}h ${duracionMin % 60}m` : `${duracionMin} min`,
          tiempoTransitoAntesMin,
          tiempoTransitoAntesTexto: tiempoTransitoAntesMin > 0 ? `${tiempoTransitoAntesMin} min traslado` : null,
          firmaCliente: item.firmaCliente || null,
          estado: estadoReal,
          actividadesRealizadas: item.actividadesRealizadas || '',
          observaciones: item.observaciones || '',
          resultado: item.resultadoVisita || (checkOutEfectivo ? 'Completada' : 'En Curso'),
          evidencias: Array.isArray(item.evidencias) ? item.evidencias : [],
          anomalias: anomaliasParada,
          esSospechosa,
          esJustificada,
          clienteExternoId: item.clienteExternoId,
          clienteId: item.clienteId,
          jornadaId: item.jornadaId,
          createdAt: item.createdAt
        };
      });

      // Ordenar movimientos en orden descendente (más reciente primero) para la visualización cronológica ejecutiva
      const movimientosDesc = [...movimientos].reverse();

      // 6. Directorio Operativo de Asesores con Ficha Ejecutiva en Tiempo Real
      const asesoresDetalle = usuariosCampo.map(u => {
        const uMovs = movimientos.filter(m => m.usuarioId === u.id);
        const uMovsHoy = uMovs.filter(m => m.fecha === hoyColombia);
        const j = jornadasPorUsuario.get(u.id);
        const ultJ = ultimaJornadaPorUsuario.get(u.id);
        const pres = presenciaMap.get(String(u.id));
        const isOnlineReal = Boolean(pres?.isOnline || (pres?.estadoPresencia === 'EN_LINEA'));
        const paradaActiva = uMovsHoy.find(m => m.estado === 'En Curso' || (m.checkInHora && !m.checkOutHora));

        const tieneJornadaActivaHoy = Boolean(j && ['Iniciada', 'En Ruta', 'Activa', 'En Pausa'].includes(j.estado) && !j.horaFin);
        const enTurnoActivo = tieneJornadaActivaHoy || Boolean(paradaActiva);

        let estadoOperativo = 'Fuera de Turno';
        let estadoColor = 'slate';

        if (paradaActiva) {
          estadoOperativo = 'Visitando Cliente';
          estadoColor = 'amber';
        } else if (j && ['Iniciada', 'En Ruta', 'Activa'].includes(j.estado) && !j.horaFin) {
          estadoOperativo = 'En ruta';
          estadoColor = 'emerald';
        } else if (j && j.estado === 'En Pausa' && !j.horaFin) {
          estadoOperativo = 'En pausa';
          estadoColor = 'orange';
        } else if (j && (j.estado === 'Finalizada' || j.horaFin)) {
          estadoOperativo = 'Finalizada';
          estadoColor = 'slate';
        } else if (isOnlineReal) {
          estadoOperativo = 'Disponible';
          estadoColor = 'blue';
        }

        const uTurnos = turnosPorUsuarioMap.get(u.id) || [];
        const turnoHoyObj = uTurnos.find(t => t.esDeHoy) || null;
        const ultimoTurnoObj = uTurnos[0] || null;
        const tiempoEnClientesMin = uMovs.reduce((acc, m) => acc + (m.duracionMin || 0), 0);
        const tiempoEnTurnosMin = uTurnos.reduce((acc, t) => acc + (t.duracionMin || 0), 0);
        const tiempoEnCampoMin = Math.max(tiempoEnClientesMin, tiempoEnTurnosMin);
        const tiempoHoyClientesMin = uMovsHoy.reduce((acc, m) => acc + (m.duracionMin || 0), 0);
        const tiempoHoyMin = Math.max(tiempoHoyClientesMin, turnoHoyObj?.duracionMin || 0);
        const distanciaTotalKm = Number(uTurnos.reduce((acc, t) => acc + (Number(t.distanciaKm) || 0), 0).toFixed(2));
        const completadas = uMovs.filter(m => m.estado === 'Realizada').length;
        const efectividadPct = uMovs.length > 0 ? Math.round((completadas / uMovs.length) * 100) : 0;
        const anomaliasAsesor = anomaliasGlobales.filter(a => a.usuarioId === u.id);

        const ultimaParada = uMovs.length > 0 ? uMovs[uMovs.length - 1] : null;
        const pingGps = pingPorUsuario.get(u.id);
        const pingsDeHoy = pingsHoyPorUsuario.get(u.id) || [];

        // Resolver coordenadas reales del operador priorizando estrictamente el evento GPS con timestamp real más reciente
        const candidatosCoord = [];
        if (paradaActiva?.checkInLat && paradaActiva?.checkInLng && (paradaActiva.checkInLat !== 0 || paradaActiva.checkInLng !== 0)) {
          candidatosCoord.push({
            lat: Number(paradaActiva.checkInLat),
            lng: Number(paradaActiva.checkInLng),
            ts: new Date(paradaActiva.checkInHora).getTime()
          });
        }
        if (pingGps?.lat != null && pingGps?.lng != null && (pingGps.lat !== 0 || pingGps.lng !== 0)) {
          candidatosCoord.push({
            lat: Number(pingGps.lat),
            lng: Number(pingGps.lng),
            ts: pingGps.timestamp ? new Date(pingGps.timestamp).getTime() : 0
          });
        }
        if (ultJ?.latFin != null && ultJ?.lngFin != null && (ultJ.latFin !== 0 || ultJ.lngFin !== 0) && ultJ.horaFin) {
          candidatosCoord.push({
            lat: Number(ultJ.latFin),
            lng: Number(ultJ.lngFin),
            ts: new Date(ultJ.horaFin).getTime()
          });
        }
        if (ultJ?.latInicio != null && ultJ?.lngInicio != null && (ultJ.latInicio !== 0 || ultJ.lngInicio !== 0) && ultJ.horaInicio) {
          candidatosCoord.push({
            lat: Number(ultJ.latInicio),
            lng: Number(ultJ.lngInicio),
            ts: new Date(ultJ.horaInicio).getTime()
          });
        }
        if (ultimaParada && (ultimaParada.checkOutLat || ultimaParada.checkInLat)) {
          candidatosCoord.push({
            lat: Number(ultimaParada.checkOutLat || ultimaParada.checkInLat),
            lng: Number(ultimaParada.checkOutLng || ultimaParada.checkInLng),
            ts: new Date(ultimaParada.checkOutHora || ultimaParada.checkInHora).getTime()
          });
        }
        if (u.lat != null && u.lng != null && (u.lat !== 0 || u.lng !== 0)) {
          candidatosCoord.push({
            lat: Number(u.lat),
            lng: Number(u.lng),
            ts: u.lastLocationUpdate ? Number(u.lastLocationUpdate) : 0
          });
        }
        candidatosCoord.sort((a, b) => b.ts - a.ts);
        const mejorCoord = candidatosCoord[0] || null;
        const latReal = mejorCoord ? mejorCoord.lat : null;
        const lngReal = mejorCoord ? mejorCoord.lng : null;

        const coordsObj = (latReal != null && lngReal != null && !isNaN(latReal) && !isNaN(lngReal))
          ? { lat: latReal, lng: lngReal }
          : null;

        // Determinar texto de última actividad/ubicación comparando la fecha real del último turno vs última parada
        const tsUltTurno = ultJ?.horaFin ? new Date(ultJ.horaFin).getTime() : (ultJ?.horaInicio ? new Date(ultJ.horaInicio).getTime() : 0);
        const tsUltParada = ultimaParada?.checkInHora ? new Date(ultimaParada.checkInHora).getTime() : 0;

        let textoUbicacion = 'Sin reporte GPS';
        const gpsEsReciente = Boolean(coordsObj && mejorCoord?.ts && (ahora.getTime() - mejorCoord.ts) < 15 * 60 * 1000);
        if (paradaActiva) {
          textoUbicacion = `En sitio: ${paradaActiva.lugar} (desde ${paradaActiva.horaLlegadaColombia})`;
        } else if (enTurnoActivo && gpsEsReciente && coordsObj) {
          textoUbicacion = `En ruta • GPS en vivo (${formatHoraColombia(new Date(mejorCoord.ts))}) • ${coordsObj.lat.toFixed(4)}, ${coordsObj.lng.toFixed(4)}`;
        } else if (ultimoTurnoObj && tsUltTurno > tsUltParada) {
          textoUbicacion = `Último turno: ${ultimoTurnoObj.fechaLegible} (${ultimoTurnoObj.horaInicio} → ${ultimoTurnoObj.horaFin} • ${ultimoTurnoObj.duracionTexto}${ultimoTurnoObj.distanciaKm ? ` • ${ultimoTurnoObj.distanciaKm} km` : ''})`;
        } else if (ultimaParada) {
          textoUbicacion = `Última parada: ${ultimaParada.lugar} (${ultimaParada.fecha} • ${ultimaParada.horaLlegadaColombia})`;
        } else if (coordsObj) {
          const fechaHoraGps = mejorCoord?.ts
            ? `${getFechaColombia(new Date(mejorCoord.ts))} ${formatHoraColombia(new Date(mejorCoord.ts))}`
            : '';
          textoUbicacion = gpsEsReciente
            ? `GPS en vivo (${formatHoraColombia(new Date(mejorCoord.ts))}) • ${coordsObj.lat.toFixed(4)}, ${coordsObj.lng.toFixed(4)}`
            : `Último GPS registrado${fechaHoraGps ? ` (${fechaHoraGps})` : ''}: ${coordsObj.lat.toFixed(4)}, ${coordsObj.lng.toFixed(4)}`;
        }

        // Recorrido real de hoy (breadcrumbs GPS + paradas de hoy)
        const recorridoHoy = [];
        pingsDeHoy.forEach(p => {
          if (p.lat && p.lng && (p.lat !== 0 || p.lng !== 0)) {
            recorridoHoy.push({ lat: Number(p.lat), lng: Number(p.lng) });
          }
        });
        uMovsHoy.forEach(m => {
          if (m.checkInLat && m.checkInLng) {
            recorridoHoy.push({ lat: Number(m.checkInLat), lng: Number(m.checkInLng) });
          }
        });

        const rutasAsesor = rutasAsignadas
          .filter(r => r.usuarioId === u.id)
          .sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || '')));
        const rutaHoy = rutasAsesor.find(r => r.esRutaDeHoy || r.fecha === hoyColombia) || null;
        const ultimaRuta = rutasAsesor[0] || null;
        const rutaPrincipal = rutaHoy || ultimaRuta || null;

        const ventasAsesor = ventasFormateadas.filter(v => v.comercialId === u.id);
        const ventasHoyAsesor = ventasAsesor.filter(v => v.esDeHoy);
        const ventasHoyMonto = ventasHoyAsesor.reduce((acc, v) => acc + (v.valorVendido || 0), 0);
        const ventasPeriodoMonto = ventasAsesor.reduce((acc, v) => acc + (v.valorVendido || 0), 0);

        const clientesAsesor = clientesAuditados.filter(c => c.comercialId === u.id);
        const clientesSinSegAsesor = clientesAsesor.filter(c => c.requiereSeguimientoObligatorio);

        const pausasAsesor = pausasAlmuerzo.filter(p => p.usuarioId === u.id);
        const pausasHoyAsesor = pausasAsesor.filter(p => p.esDeHoy);
        const pausaActiva = pausasHoyAsesor.find(p => p.enCurso) || null;
        const almuerzoHoy = pausaActiva || pausasHoyAsesor[0] || null;
        const ultimoAlmuerzo = pausasAsesor[0] || null;

        if (pausaActiva && !paradaActiva) {
          estadoOperativo = 'En Almuerzo';
          estadoColor = 'orange';
        }

        // Batería 100% real reportada por el dispositivo HOY (nunca inventada ni de días anteriores)
        const ultimoPingHoyConBateria = [...pingsDeHoy].reverse().find(p => p.bateria != null);
        const pingBatRecienteHoy = ultimoPingHoyConBateria?.timestamp ? (ahora.getTime() - new Date(ultimoPingHoyConBateria.timestamp).getTime()) < 10 * 60 * 1000 : false;
        const batHoyNum = ultimoPingHoyConBateria?.bateria != null ? Number(ultimoPingHoyConBateria.bateria) : null;
        const bateriaRealHoy = (enTurnoActivo && pingBatRecienteHoy && batHoyNum !== null && batHoyNum > 0 && batHoyNum < 100) ? batHoyNum : null;
        const bateriaHoraHoy = (bateriaRealHoy !== null && ultimoPingHoyConBateria?.timestamp) ? formatHoraColombia(ultimoPingHoyConBateria.timestamp) : null;

        const horaInicioHoyStr = j?.horaInicio
          ? formatHoraColombia(j.horaInicio)
          : (paradaActiva?.checkInHora ? formatHoraColombia(paradaActiva.checkInHora) : null);
        const horaInicioHoyIso = j?.horaInicio
          ? new Date(j.horaInicio).toISOString()
          : (paradaActiva?.checkInHora || null);

        return {
          id: u.id,
          nombre: `${u.nombre} ${u.apellido || ''}`.trim() || u.user,
          user: u.user,
          cargo: u.cargo || 'Operador en Campo',
          foto: u.foto || null,
          telefono: u.telefono || null,
          esComercialCampo: true,
          esDelegadoGerencia: false,
          isOnline: isOnlineReal || enTurnoActivo,
          enTurnoActivo,
          enAlmuerzoAhora: Boolean(pausaActiva),
          primerIngreso: pres?.primerIngreso || (j ? j.horaInicio : null),
          colorIndex: advisorColorMap[u.id] !== undefined ? advisorColorMap[u.id] : 0,
          estado: estadoOperativo,
          estadoColor,
          horaInicio: horaInicioHoyStr || '--:--',
          horaInicioHoy: horaInicioHoyStr,
          horaInicioIso: horaInicioHoyIso,
          horaFinHoy: j?.horaFin ? formatHoraColombia(j.horaFin) : null,
          bateria: bateriaRealHoy,
          bateriaHora: bateriaHoraHoy,
          velocidad: pingsDeHoy.length > 0 ? (pingsDeHoy[pingsDeHoy.length - 1]?.velocidad ?? 0) : 0,
          pausaActiva,
          almuerzoHoy,
          ultimoAlmuerzo,
          historialAlmuerzos: pausasAsesor,
          turnoHoy: turnoHoyObj,
          ultimoTurno: ultimoTurnoObj,
          historialTurnos: uTurnos,
          totalTurnos: uTurnos.length,
          distanciaTotalKm,
          ubicacionActual: textoUbicacion,
          direccionActual: paradaActiva ? paradaActiva.direccion : (ultimaParada ? ultimaParada.direccion : ''),
          coordenadasActuales: coordsObj,
          lat: coordsObj ? coordsObj.lat : null,
          lng: coordsObj ? coordsObj.lng : null,
          lastLocationUpdate: mejorCoord?.ts ? new Date(mejorCoord.ts).toISOString() : (pingGps?.timestamp || (u.lastLocationUpdate ? new Date(Number(u.lastLocationUpdate)).toISOString() : null)),
          totalVisitas: uMovs.length,
          totalParadas: uMovs.length,
          visitasHoy: uMovsHoy.length,
          visitasCompletadas: completadas,
          visitasEnCurso: paradaActiva ? 1 : 0,
          tiempoEnCampoMin,
          tiempoEnCampoFormateado: tiempoEnCampoMin >= 60 ? `${Math.floor(tiempoEnCampoMin / 60)}h ${tiempoEnCampoMin % 60}m` : `${tiempoEnCampoMin}m`,
          tiempoEnClientesMin,
          tiempoEnClientesFormateado: tiempoEnClientesMin >= 60 ? `${Math.floor(tiempoEnClientesMin / 60)}h ${tiempoEnClientesMin % 60}m` : `${tiempoEnClientesMin}m`,
          tiempoEnTurnosMin,
          tiempoEnTurnosFormateado: tiempoEnTurnosMin >= 60 ? `${Math.floor(tiempoEnTurnosMin / 60)}h ${tiempoEnTurnosMin % 60}m` : `${tiempoEnTurnosMin}m`,
          tiempoHoyMin,
          tiempoHoyFormateado: tiempoHoyMin >= 60 ? `${Math.floor(tiempoHoyMin / 60)}h ${tiempoHoyMin % 60}m` : `${tiempoHoyMin}m`,
          efectividadPct,
          totalAnomalias: anomaliasAsesor.length,
          paradaActiva: paradaActiva ? {
            id: paradaActiva.id,
            codigo: paradaActiva.codigo,
            lugar: paradaActiva.lugar,
            direccion: paradaActiva.direccion,
            motivo: paradaActiva.motivo,
            contacto: paradaActiva.contacto || '',
            telefonoContacto: paradaActiva.telefonoContacto || '',
            checkInHora: paradaActiva.checkInHora,
            horaLlegada: paradaActiva.horaLlegadaColombia,
            duracionMin: paradaActiva.duracionMin,
            actividadesRealizadas: paradaActiva.actividadesRealizadas || '',
            observaciones: paradaActiva.observaciones || '',
            lat: paradaActiva.checkInLat,
            lng: paradaActiva.checkInLng
          } : null,
          ultimaParadaDetalle: ultimaParada ? {
            id: ultimaParada.id,
            codigo: ultimaParada.codigo,
            lugar: ultimaParada.lugar,
            direccion: ultimaParada.direccion,
            motivo: ultimaParada.motivo,
            contacto: ultimaParada.contacto || '',
            telefonoContacto: ultimaParada.telefonoContacto || '',
            fecha: ultimaParada.fecha,
            checkInHora: ultimaParada.checkInHora,
            checkOutHora: ultimaParada.checkOutHora,
            horaLlegada: ultimaParada.horaLlegadaColombia,
            horaSalida: ultimaParada.horaSalidaColombia || 'En Sitio',
            duracionMin: ultimaParada.duracionMin,
            duracionTexto: ultimaParada.duracionTexto,
            resultado: ultimaParada.resultado,
            actividadesRealizadas: ultimaParada.actividadesRealizadas || '',
            observaciones: ultimaParada.observaciones || '',
            compromisos: ultimaParada.compromisos || '',
            evidencias: ultimaParada.evidencias || [],
            firmaCliente: ultimaParada.firmaCliente || null,
            lat: ultimaParada.checkInLat,
            lng: ultimaParada.checkInLng
          } : null,
          rutasAsignadas: rutasAsesor,
          rutaHoy,
          ultimaRuta,
          rutaPrincipal: rutaPrincipal ? {
            ...rutaPrincipal,
            esRutaDeHoy: Boolean(rutaHoy),
            etiquetaAsignacion: rutaHoy
              ? 'Ruta Asignada de Hoy'
              : `Última Ruta Asignada (${rutaPrincipal.fecha})`
          } : null,
          ventasHoy: ventasHoyAsesor,
          ventasHoyCount: ventasHoyAsesor.length,
          ventasHoyMonto,
          ventasPeriodo: ventasAsesor,
          ventasPeriodoCount: ventasAsesor.length,
          ventasPeriodoMonto,
          clientesRegistradosCount: clientesAsesor.length,
          clientesSinSeguimientoCount: clientesSinSegAsesor.length,
          clientesSinSeguimientoLista: clientesSinSegAsesor.slice(0, 10),
          recorridoHoy,
          trazabilidad: [...uMovs].reverse().map(({ evidencias, firmaCliente, usuarioFoto, ...restMov }) => restMov)
        };
      });

      // 7. Agregados para Gráficas y Evolución Temporal
      // Evolución Diaria
      const diasMap = {};
      movimientos.forEach(m => {
        const dia = m.fecha;
        if (!diasMap[dia]) {
          diasMap[dia] = { fecha: dia, visitas: 0, tiempoEfectivoMin: 0, finalizadas: 0, asesores: new Set() };
        }
        diasMap[dia].visitas += 1;
        diasMap[dia].tiempoEfectivoMin += m.duracionMin || 0;
        if (m.estado === 'Realizada') diasMap[dia].finalizadas += 1;
        diasMap[dia].asesores.add(m.usuarioId);
      });

      const evolucionDiaria = Object.keys(diasMap).sort().map(dia => ({
        fecha: dia,
        visitas: diasMap[dia].visitas,
        finalizadas: diasMap[dia].finalizadas,
        tiempoEfectivoMin: diasMap[dia].tiempoEfectivoMin,
        tiempoEfectivoHoras: Number((diasMap[dia].tiempoEfectivoMin / 60).toFixed(1)),
        asesoresActivos: diasMap[dia].asesores.size
      }));

      // Evolución Mensual
      const mesesMap = {};
      movimientos.forEach(m => {
        const mesKey = m.fecha.substring(0, 7); // YYYY-MM
        if (!mesesMap[mesKey]) {
          mesesMap[mesKey] = { mes: mesKey, visitas: 0, tiempoEfectivoMin: 0 };
        }
        mesesMap[mesKey].visitas += 1;
        mesesMap[mesKey].tiempoEfectivoMin += m.duracionMin || 0;
      });
      const evolucionMensual = Object.keys(mesesMap).sort().map(mes => ({
        mes,
        visitas: mesesMap[mes].visitas,
        tiempoEfectivoMin: mesesMap[mes].tiempoEfectivoMin,
        tiempoEfectivoHoras: Number((mesesMap[mes].tiempoEfectivoMin / 60).toFixed(1))
      }));

      // Productividad por Asesor (con tiempo de tránsito real calculado entre paradas)
      const productividadPorAsesor = asesoresDetalle.map(a => {
        const tiempoHoras = Number((a.tiempoEnCampoMin / 60).toFixed(1));
        let transitoAsesorMin = 0;
        let lastOut = null;
        (a.trazabilidad || []).forEach(m => {
          if (m.checkInHora && lastOut) {
            const diffMin = Math.round((new Date(m.checkInHora) - new Date(lastOut)) / 60000);
            if (diffMin > 0 && diffMin < 480) transitoAsesorMin += diffMin;
          }
          if (m.checkOutHora) lastOut = m.checkOutHora;
        });
        const tiempoTransitoHoras = Number((transitoAsesorMin / 60).toFixed(1));
        const score = (a.totalVisitas * 10) + (a.visitasCompletadas * 5) + Math.min(20, Math.round(a.tiempoEnCampoMin / 30));
        return {
          usuarioId: a.id,
          nombre: a.nombre,
          user: a.user,
          cargo: a.cargo,
          colorIndex: a.colorIndex,
          totalVisitas: a.totalVisitas,
          visitasCompletadas: a.visitasCompletadas,
          tiempoEnCampoMin: a.tiempoEnCampoMin,
          tiempoEnCampoHoras: tiempoHoras,
          tiempoTransitoMin: transitoAsesorMin,
          tiempoTransitoHoras,
          efectividadPct: a.efectividadPct,
          anomaliasCount: a.totalAnomalias,
          score
        };
      }).sort((a, b) => b.score - a.score);

      // 8. Métricas Globales Ejecutivas
      const totalMovimientos = movimientos.length;
      const completados = movimientos.filter(m => m.estado === 'Realizada').length;
      const enCurso = movimientos.filter(m => m.estado === 'En Curso').length;
      const paradasSospechosasCount = movimientos.filter(m => m.esSospechosa).length;
      const paradasJustificadasCount = totalMovimientos - paradasSospechosasCount;
      const cumplimientoRutaPct = totalMovimientos > 0 ? Math.round((completados / totalMovimientos) * 100) : 0;
      const asesoresConActividad = asesoresDetalle.filter(a => a.totalVisitas > 0 || a.estado === 'En ruta' || a.estado === 'Visitando Cliente').length;
      const asesoresSinActividad = Math.max(0, asesoresDetalle.length - asesoresConActividad);

      const metricas = {
        totalVisitas: totalMovimientos,
        totalParadas: totalMovimientos,
        completadas: completados,
        finalizadas: completados,
        enCurso,
        clientesUnicos: clientesUnicosSet.size,
        tiempoEfectivoMin: tiempoEfectivoTotalMin,
        tiempoEfectivoHoras: `${Math.floor(tiempoEfectivoTotalMin / 60)}h ${tiempoEfectivoTotalMin % 60}m`,
        tiempoTransitoEstimadoMin,
        tiempoTransitoHoras: `${Math.floor(tiempoTransitoEstimadoMin / 60)}h ${tiempoTransitoEstimadoMin % 60}m`,
        tiempoImproductivoMin: tiempoTransitoEstimadoMin,
        paradasJustificadas: paradasJustificadasCount,
        paradasSospechosas: paradasSospechosasCount,
        cumplimientoRutaPct,
        asesoresActivos: asesoresConActividad,
        asesoresSinActividad,
        totalAsesores: asesoresDetalle.length,
        totalAnomalias: anomaliasGlobales.length
      };

      return {
        success: true,
        periodo: modoPeriodo,
        fecha: fechaStr,
        fechaConsulta: hoyColombia,
        metricas,
        resumen: {
          ...metricas,
          totalMovimientos,
          tiempoTotalMinutos: tiempoEfectivoTotalMin,
          promedioMinutosPorParada: totalMovimientos > 0 ? Math.round(tiempoEfectivoTotalMin / totalMovimientos) : 0
        },
        anomalias: anomaliasGlobales,
        rankingProductividad: productividadPorAsesor,
        productividadPorAsesor,
        evolucionDiaria,
        evolucionMensual,
        turnos: turnosFormateados,
        rutasAsignadas,
        pausasAlmuerzo,
        ventasDia,
        ventasRecientes: ventasFormateadas,
        clientesSinSeguimiento,
        asesores: asesoresDetalle,
        movimientos: movimientosDesc
      };
      };

      let payloadPromise;
      if (useCoalescing) {
        payloadPromise = computePayload();
        _movimientosDiaInFlight.set(cacheKey, payloadPromise);
      }
      try {
        const responsePayload = payloadPromise ? await payloadPromise : await computePayload();
        if (useCoalescing) {
          const nowCacheMs = Date.now();
          for (const [k, v] of _movimientosDiaCache.entries()) {
            if ((nowCacheMs - v.ts) >= MOVIMIENTOS_DIA_CACHE_TTL_MS) {
              _movimientosDiaCache.delete(k);
            }
          }
          if (_movimientosDiaCache.size >= 6) {
            _movimientosDiaCache.clear();
          }
          _movimientosDiaCache.set(cacheKey, { ts: nowCacheMs, payload: responsePayload });
        }
        return res.json(responsePayload);
      } finally {
        if (useCoalescing) {
          _movimientosDiaInFlight.delete(cacheKey);
        }
      }
    } catch (err) {
      console.error('[getMovimientosDia Error]', err);
      res.status(500).json({ error: err.message });
    }
  }

  async eliminarMovimiento(req, res) {
    try {
      const { id } = req.params;
      const movimiento = await prisma.visitaCampo.findUnique({ where: { id } });
      if (!movimiento) {
        return res.status(404).json({ error: 'Movimiento o parada no encontrada.' });
      }

      if (!this.esDelegado(req.user) && movimiento.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar este movimiento.' });
      }

      await prisma.seguimientoCampo.deleteMany({ where: { visitaId: id } }).catch(() => {});
      await prisma.visitaCampo.delete({ where: { id } });

      await this.registrarAuditoria(req.user.id, 'CAMPO_MOVIMIENTO_ELIMINADO', {
        id,
        codigo: movimiento.codigo,
        lugar: movimiento.resultadoResumen
      });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_MOVIMIENTO_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_MOVIMIENTO_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Parada eliminada correctamente.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async eliminarMovimientosDia(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar todas las paradas/movimientos del día.' });
      }
      const { fecha, usuarioId } = req.query;
      let fechaStr = fecha;
      if (!fechaStr) {
        fechaStr = getFechaColombia(new Date());
      }
      const startOfDay = new Date(`${fechaStr}T00:00:00-05:00`);
      const endOfDay = new Date(`${fechaStr}T23:59:59.999-05:00`);

      const where = {
        OR: [
          { checkInHora: { gte: startOfDay, lte: endOfDay } },
          { checkInHora: null, fechaProgramada: { gte: startOfDay, lte: endOfDay } }
        ]
      };
      if (usuarioId && usuarioId !== 'TODOS') {
        where.usuarioId = usuarioId;
      }

      const visitas = await prisma.visitaCampo.findMany({ where, select: { id: true } });
      const ids = visitas.map(v => v.id);

      if (ids.length > 0) {
        await prisma.seguimientoCampo.deleteMany({ where: { visitaId: { in: ids } } }).catch(() => {});
        const result = await prisma.visitaCampo.deleteMany({ where: { id: { in: ids } } });

        await this.registrarAuditoria(req.user.id, 'CAMPO_MOVIMIENTOS_DIA_ELIMINADOS', {
          fecha: fechaStr,
          usuarioId: usuarioId || 'TODOS',
          totalEliminados: result.count
        });

        const io = req.app?.get ? req.app.get('io') : null;
        if (io) {
          io.emit('CAMPO_MOVIMIENTO_UPDATE', { accion: 'ELIMINAR_TODOS', fecha: fechaStr, timestamp: Date.now() });
          io.emit('db_update', { type: 'CAMPO_MOVIMIENTO_UPDATE', timestamp: Date.now() });
        }

        return res.json({ success: true, count: result.count, message: `Se eliminaron ${result.count} paradas de la fecha ${fechaStr}.` });
      }

      res.json({ success: true, count: 0, message: 'No hay paradas registradas para la fecha seleccionada.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async eliminarVisita(req, res) {
    try {
      const { id } = req.params;
      const visita = await prisma.visitaCampo.findUnique({ where: { id } });
      if (!visita) {
        return res.status(404).json({ error: 'Visita no encontrada.' });
      }

      if (!this.esDelegado(req.user) && visita.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar esta visita.' });
      }

      await prisma.seguimientoCampo.deleteMany({ where: { visitaId: id } }).catch(() => {});
      await prisma.visitaCampo.delete({ where: { id } });

      this.registrarAuditoria(req.user.id, 'CAMPO_VISITA_ELIMINADA', {
        id,
        codigo: visita.codigo
      }).catch(() => {});

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_VISITA_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('CAMPO_MOVIMIENTO_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_VISITA_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Visita eliminada correctamente.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async eliminarTodasVisitas(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede eliminar todas las visitas.' });
      }
      const { usuarioId } = req.query;
      const where = {};
      if (usuarioId && usuarioId !== 'TODOS') {
        where.usuarioId = usuarioId;
      }

      const visitas = await prisma.visitaCampo.findMany({ where, select: { id: true } });
      const ids = visitas.map(v => v.id);

      if (ids.length > 0) {
        await prisma.seguimientoCampo.deleteMany({ where: { visitaId: { in: ids } } }).catch(() => {});
        const result = await prisma.visitaCampo.deleteMany({ where: { id: { in: ids } } });

        await this.registrarAuditoria(req.user.id, 'CAMPO_TODAS_VISITAS_ELIMINADAS', {
          totalEliminadas: result.count,
          usuarioFiltro: usuarioId || 'TODOS'
        });

        const io = req.app?.get ? req.app.get('io') : null;
        if (io) {
          io.emit('CAMPO_VISITA_UPDATE', { accion: 'ELIMINAR_TODAS', timestamp: Date.now() });
          io.emit('db_update', { type: 'CAMPO_VISITA_UPDATE', timestamp: Date.now() });
        }

        return res.json({ success: true, count: result.count, message: `Se eliminaron ${result.count} visitas correctamente.` });
      }

      res.json({ success: true, count: 0, message: 'No hay visitas para eliminar.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // =========================================================================
  // 17. PLATAFORMA DE INFORMES SEMANALES DE RUTA (EDITOR CORPORATIVO TIPO WORD)
  // =========================================================================

  /**
   * Obtiene los datos reales de la ruta semanal de los asesores en campo, calcula
   * las gráficas reales de gestión y genera las tablas oficiales (sin texto preestablecido).
   */
  async getDatosSemanaInforme(req, res) {
    try {
      const esDel = this.esDelegado(req.user);

      // Obtener la lista real de asesores comerciales en campo
      const asesoresCampo = await prisma.user.findMany({
        where: this.getFiltroOperadoresCampo(),
        select: {
          id: true,
          nombre: true,
          apellido: true,
          cargo: true,
          user: true,
          telefono: true,
          correo: true,
          codigoAsesor: true
        },
        orderBy: { nombre: 'asc' }
      });

      const idsAsesoresCampo = asesoresCampo.map(a => String(a.id));
      const reqUserEsAsesorCampo = idsAsesoresCampo.includes(String(req.user.id));

      const queryUserId = req.query.usuarioId ? String(req.query.usuarioId).trim() : '';
      let modoConsolidado = false;
      let usuarioIdsFiltro = [];
      let targetUserId = req.user.id;

      if (queryUserId && queryUserId !== 'TODOS' && queryUserId !== 'ALL') {
        targetUserId = queryUserId;
        usuarioIdsFiltro = [queryUserId];
      } else if (queryUserId === 'TODOS' || queryUserId === 'ALL' || esDel || !reqUserEsAsesorCampo) {
        // Si quien consulta es el Delegado / Directora (ej. Stephanie Carrasquilla) o seleccionó TODOS,
        // consolidamos los datos reales de todos los asesores de campo para no mostrar 0 paradas de un usuario administrativo.
        modoConsolidado = true;
        usuarioIdsFiltro = idsAsesoresCampo.length > 0 ? idsAsesoresCampo : [req.user.id];
      } else {
        targetUserId = req.user.id;
        usuarioIdsFiltro = [req.user.id];
      }

      // Calcular lunes y domingo de la semana en Colombia si no se envían fechas
      const hoyStr = getFechaColombia(new Date());
      let fechaInicioStr = req.query.fechaInicio ? String(req.query.fechaInicio).split('T')[0] : null;
      let fechaFinStr = req.query.fechaFin ? String(req.query.fechaFin).split('T')[0] : null;

      if (!fechaInicioStr || !fechaFinStr) {
        const refDate = new Date(`${hoyStr}T12:00:00-05:00`);
        const day = refDate.getDay(); // 0=Dom, 1=Lun, ...
        const diffToMonday = day === 0 ? -6 : 1 - day;
        const monday = new Date(refDate);
        monday.setDate(refDate.getDate() + diffToMonday);
        const sunday = new Date(monday);
        sunday.setDate(monday.getDate() + 6);
        fechaInicioStr = fechaInicioStr || getFechaColombia(monday);
        fechaFinStr = fechaFinStr || getFechaColombia(sunday);
      }

      const startOfRange = new Date(`${fechaInicioStr}T00:00:00-05:00`);
      const endOfRange = new Date(`${fechaFinStr}T23:59:59.999-05:00`);

      const [
        asesorUnico,
        jornadasRaw,
        rutasRaw,
        visitasRaw,
        clientesNuevosRaw,
        cotizaciones,
        ventas,
        seguimientosRaw
      ] = await Promise.all([
        !modoConsolidado
          ? prisma.user.findUnique({
              where: { id: targetUserId },
              select: {
                id: true,
                nombre: true,
                apellido: true,
                cargo: true,
                user: true,
                telefono: true,
                correo: true,
                codigoAsesor: true
              }
            })
          : Promise.resolve(null),
        prisma.jornadaLaboral.findMany({
          where: {
            usuarioId: { in: usuarioIdsFiltro },
            horaInicio: { gte: startOfRange, lte: endOfRange }
          },
          include: {
            pausas: true,
            usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true } }
          },
          orderBy: { horaInicio: 'asc' }
        }).catch(() => []),
        prisma.actividadCampo.findMany({
          where: {
            usuarioId: { in: usuarioIdsFiltro },
            AND: [
              { NOT: { codigo: { startsWith: 'INF-' } } },
              {
                OR: [
                  { codigo: { startsWith: 'RUT-' } },
                  { titulo: { startsWith: 'Ruta:' } }
                ]
              },
              {
                OR: [
                  { fechaProgramada: { gte: startOfRange, lte: endOfRange } },
                  { createdAt: { gte: startOfRange, lte: endOfRange } }
                ]
              }
            ]
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true } }
          },
          orderBy: { fechaProgramada: 'asc' }
        }).catch(() => []),
        prisma.visitaCampo.findMany({
          where: {
            usuarioId: { in: usuarioIdsFiltro },
            OR: [
              { checkInHora: { gte: startOfRange, lte: endOfRange } },
              { checkInHora: null, fechaProgramada: { gte: startOfRange, lte: endOfRange } }
            ]
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true } },
            clienteExterno: { select: { id: true, nombre: true, nitDoc: true, telefono: true, direccion: true, contacto: true } },
            cliente: { select: { id: true, nom: true, tel: true, direccion: true } }
          },
          orderBy: { checkInHora: 'asc' }
        }).catch(() => []),
        prisma.clienteExternoCampo.findMany({
          where: {
            comercialId: { in: usuarioIdsFiltro },
            createdAt: { gte: startOfRange, lte: endOfRange }
          },
          orderBy: { createdAt: 'asc' }
        }).catch(() => []),
        prisma.cotizacionExternaCampo.findMany({
          where: {
            comercialId: { in: usuarioIdsFiltro },
            fecha: { gte: startOfRange, lte: endOfRange }
          },
          include: {
            clienteExterno: { select: { id: true, nombre: true } }
          },
          orderBy: { fecha: 'asc' }
        }).catch(() => []),
        prisma.ventaExternaCampo.findMany({
          where: {
            comercialId: { in: usuarioIdsFiltro },
            fecha: { gte: startOfRange, lte: endOfRange }
          },
          include: {
            clienteExterno: { select: { id: true, nombre: true } }
          },
          orderBy: { fecha: 'asc' }
        }).catch(() => []),
        prisma.seguimientoCampo.findMany({
          where: {
            usuarioId: { in: usuarioIdsFiltro },
            fechaHora: { gte: startOfRange, lte: endOfRange }
          },
          include: {
            clienteExterno: { select: { id: true, nombre: true } },
            cliente: { select: { id: true, nom: true } }
          },
          orderBy: { fechaHora: 'asc' }
        }).catch(() => [])
      ]);

      const formatUserName = (u) => {
        if (!u) return 'Asesor Comercial';
        return `${u.nombre || ''} ${u.apellido || ''}`.trim() || u.user || 'Asesor Comercial';
      };

      const asesorNombre = modoConsolidado
        ? `Equipo Comercial en Campo (${asesoresCampo.map(a => formatUserName(a)).join(', ')})`
        : (asesorUnico ? formatUserName(asesorUnico) : formatUserName(req.user));
      const asesorCargo = modoConsolidado
        ? 'Consolidado Operativo de Asesores en Terreno'
        : (asesorUnico?.cargo || req.user.cargo || 'Asesor Comercial en Campo');

      // 1. Procesar Paradas reales de la semana primero (para cruzar tiempos reales con turnos y rutas)
      const paradasSemana = visitasRaw
        .filter(v => {
          const nom = String(v.resultadoResumen || '').trim();
          if (/^\d+$/.test(nom) && !v.checkInHora) return false;
          return true;
        })
        .map((v, idx) => {
          const lugar = (v.resultadoResumen || v.clienteExterno?.nombre || v.cliente?.nom || 'Cliente en Terreno').trim();
          const dMin = v.duracionMin || (v.checkInHora && v.checkOutHora
            ? Math.max(1, Math.round((new Date(v.checkOutHora) - new Date(v.checkInHora)) / 60000))
            : 0);
          const obsLimpia = String(v.observaciones || '').replace(/\[Ruta [^\]]+\]\s*/g, '').trim();
          const actLimpia = String(v.actividadesRealizadas || '').replace(/\[Ruta [^\]]+\]\s*/g, '').trim();
          const textoGestion = actLimpia || obsLimpia || 'Visita comercial realizada en sitio';
          const requiereSeguimiento = Boolean(
            v.compromisos ||
            /seguimiento|interesad|cotiza|llamar|pendiente|enviar|propuesta|visitar|diciembre|agenda/i.test(`${textoGestion} ${obsLimpia}`)
          );
          return {
            id: v.id,
            numero: idx + 1,
            codigo: v.codigo || `PAR-${idx + 1}`,
            usuarioId: v.usuarioId,
            asesorNombre: formatUserName(v.usuario),
            fecha: getFechaColombia(v.checkInHora || v.fechaProgramada || v.createdAt),
            checkInIso: v.checkInHora ? new Date(v.checkInHora).toISOString() : null,
            checkOutIso: v.checkOutHora ? new Date(v.checkOutHora).toISOString() : null,
            horaLlegada: v.checkInHora ? formatHoraColombia(v.checkInHora) : 'Programada',
            horaSalida: v.checkOutHora ? formatHoraColombia(v.checkOutHora) : (v.checkInHora ? 'Completada' : '--'),
            duracionMin: dMin,
            duracionTexto: dMin > 0 ? `${dMin} min` : '--',
            lugar,
            contacto: v.contactoAtendio || v.clienteExterno?.contacto || lugar,
            telefono: v.clienteExterno?.telefono || v.cliente?.tel || '--',
            direccion: obsLimpia || v.clienteExterno?.direccion || v.cliente?.direccion || '--',
            tipoVisita: v.tipoVisita || 'Comercial',
            resultado: v.resultadoVisita || v.estado || 'Realizada',
            actividades: textoGestion,
            observaciones: obsLimpia,
            compromisos: v.compromisos || (requiereSeguimiento ? obsLimpia || textoGestion : ''),
            requiereSeguimiento
          };
        });

      // 2. Procesar Turnos Reales de la semana (corrigiendo cierres automáticos de medianoche y sumando días con ruta real en terreno)
      const ahora = new Date();
      const turnosMap = new Map();

      jornadasRaw.forEach(j => {
        const fechaJ = getFechaColombia(j.horaInicio);
        const key = `${j.usuarioId}_${fechaJ}`;
        const paradasDelDia = paradasSemana.filter(p => String(p.usuarioId) === String(j.usuarioId) && p.fecha === fechaJ);

        const esCierreMedianoche = j.estado === 'Cierre Automatico' ||
          (j.horaFin && /12:00\s*a\.?\s*m\.?/i.test(formatHoraColombia(j.horaFin)));

        let horaFinTexto = j.horaFin ? formatHoraColombia(j.horaFin) : (fechaJ === hoyStr ? 'En Turno Activo' : 'Jornada Finalizada');
        let dMin = j.tiempoTotalMin || 0;
        let estadoTurno = j.estado === 'Cierre Automatico' ? 'Jornada Finalizada' : (j.estado || 'Finalizada');

        if (esCierreMedianoche) {
          if (paradasDelDia.length > 0) {
            const ultimaParada = paradasDelDia[paradasDelDia.length - 1];
            horaFinTexto = ultimaParada.horaSalida !== '--' ? ultimaParada.horaSalida : ultimaParada.horaLlegada;
            const finRef = ultimaParada.checkOutIso || ultimaParada.checkInIso;
            if (finRef) {
              const calcMin = Math.round((new Date(finRef) - new Date(j.horaInicio)) / 60000);
              dMin = calcMin > 0 ? calcMin : paradasDelDia.reduce((acc, p) => acc + (p.duracionMin || 0), 0);
            } else {
              dMin = paradasDelDia.reduce((acc, p) => acc + (p.duracionMin || 0), 0);
            }
          } else {
            // Si fue un turno sin paradas que se cerró automáticamente a medianoche, no inventar 10h 0m
            return;
          }
        } else if (!dMin && j.horaFin) {
          dMin = Math.max(1, Math.round((new Date(j.horaFin) - new Date(j.horaInicio)) / 60000));
        } else if (!dMin && !j.horaFin && fechaJ === hoyStr) {
          dMin = Math.max(1, Math.round((ahora - new Date(j.horaInicio)) / 60000));
        }

        const pausaAlmuerzo = (j.pausas || [])[0] || null;
        let almuerzoTexto = 'Sin pausa registrada';
        if (pausaAlmuerzo) {
          if (pausaAlmuerzo.horaFin) {
            almuerzoTexto = `${formatHoraColombia(pausaAlmuerzo.horaInicio)} - ${formatHoraColombia(pausaAlmuerzo.horaFin)}`;
          } else if (fechaJ === hoyStr && j.estado === 'Activa') {
            almuerzoTexto = `${formatHoraColombia(pausaAlmuerzo.horaInicio)} - En curso`;
          } else {
            almuerzoTexto = `${formatHoraColombia(pausaAlmuerzo.horaInicio)} (Registrada)`;
          }
        }

        turnosMap.set(key, {
          id: j.id,
          usuarioId: j.usuarioId,
          asesorNombre: formatUserName(j.usuario),
          fecha: fechaJ,
          horaInicio: formatHoraColombia(j.horaInicio),
          horaFin: horaFinTexto,
          duracionMin: dMin,
          duracionTexto: dMin >= 60 ? `${Math.floor(dMin / 60)}h ${dMin % 60}m` : `${dMin} min`,
          distanciaKm: Number((j.distanciaKm || 0).toFixed(2)),
          paradasCount: paradasDelDia.length,
          estado: estadoTurno,
          almuerzoTexto
        });
      });

      // Agregar jornadas operativas reales de días en que el asesor registró paradas en terreno pero no pulsó "Iniciar Jornada"
      const gruposParadasPorAsesorDia = new Map();
      paradasSemana.forEach(p => {
        const key = `${p.usuarioId}_${p.fecha}`;
        if (!gruposParadasPorAsesorDia.has(key)) gruposParadasPorAsesorDia.set(key, []);
        gruposParadasPorAsesorDia.get(key).push(p);
      });

      gruposParadasPorAsesorDia.forEach((listaParadas, key) => {
        if (turnosMap.has(key) || listaParadas.length === 0) return;
        const primera = listaParadas[0];
        const ultima = listaParadas[listaParadas.length - 1];
        const minEnClientes = listaParadas.reduce((acc, p) => acc + (p.duracionMin || 0), 0);
        let spanMin = minEnClientes;
        if (primera.checkInIso && (ultima.checkOutIso || ultima.checkInIso)) {
          const diff = Math.round((new Date(ultima.checkOutIso || ultima.checkInIso) - new Date(primera.checkInIso)) / 60000);
          if (diff > minEnClientes) spanMin = diff;
        }
        turnosMap.set(key, {
          id: `TERRENO-${key}`,
          usuarioId: primera.usuarioId,
          asesorNombre: primera.asesorNombre,
          fecha: primera.fecha,
          horaInicio: primera.horaLlegada,
          horaFin: ultima.horaSalida !== '--' ? ultima.horaSalida : ultima.horaLlegada,
          duracionMin: spanMin,
          duracionTexto: spanMin >= 60 ? `${Math.floor(spanMin / 60)}h ${spanMin % 60}m` : `${spanMin} min`,
          distanciaKm: 0,
          paradasCount: listaParadas.length,
          estado: `Recorrido en Terreno (${listaParadas.length} paradas)`,
          almuerzoTexto: 'En ruta comercial'
        });
      });

      const turnosSemana = Array.from(turnosMap.values()).sort((a, b) => a.fecha.localeCompare(b.fecha));

      // 3. Procesar Rutas Asignadas en la semana con su avance real de paradas
      const rutasSemana = rutasRaw.map(r => {
        const obsEnriq = actividadesService.enriquecerObservacionesActividad(r);
        const fProg = getFechaColombia(r.fechaProgramada || r.createdAt);
        const paradasDeRuta = paradasSemana.filter(p =>
          String(p.usuarioId) === String(r.usuarioId) &&
          (p.fecha === fProg || String(p.actividades || '').includes(r.codigo) || String(p.observaciones || '').includes(r.codigo))
        );
        const matchMeta = String(r.descripcion || '').match(/Meta de paradas:\s*(\d+)|Paradas:\s*(\d+)/i);
        const metaParadas = matchMeta ? Math.max(1, parseInt(matchMeta[1] || matchMeta[2], 10)) : Math.max(1, paradasDeRuta.length || 1);
        const pctAvance = Math.min(100, Math.round((paradasDeRuta.length / metaParadas) * 100));
        const finalizadaReal = ['Finalizada', 'Completada', 'Aprobada'].includes(r.estado) || pctAvance >= 100;

        return {
          id: r.id,
          codigo: r.codigo || 'RUT',
          usuarioId: r.usuarioId,
          asesorNombre: formatUserName(r.usuario),
          nombreRuta: (r.titulo || '').replace(/^Ruta:\s*/i, '') || 'Ruta Comercial',
          fecha: fProg,
          estado: r.estado === 'Aprobada'
            ? 'Aprobada por Delegado'
            : (finalizadaReal ? 'Cumplida en Terreno' : (['En Curso', 'En ejecucion'].includes(r.estado) || paradasDeRuta.length > 0 ? 'En Curso' : 'Pendiente')),
          instrucciones: r.descripcion || '',
          paradasEjecutadas: paradasDeRuta.length,
          metaParadas,
          pctAvance,
          finalizadaReal,
          observacionAsesor: obsEnriq.observacionCierre || '',
          comentarioDelegado: obsEnriq.ultimoComentarioDelegado?.texto || ''
        };
      });

      // 4. Consolidar Clientes Gestionados y Compromisos de Seguimiento reales (de CRM + Paradas en Terreno)
      const clientesUnicosMap = new Map();
      clientesNuevosRaw.forEach(cli => {
        const key = String(cli.nombre || cli.id).trim().toLowerCase();
        clientesUnicosMap.set(key, {
          id: cli.id,
          codigo: cli.codigo || 'CLI',
          fecha: getFechaColombia(cli.createdAt),
          nombre: cli.nombre,
          contacto: cli.contacto || '--',
          telefono: cli.telefono || '--',
          etapa: cli.etapaEmbudo || 'Prospecto',
          detalle: cli.notas || cli.direccion || 'Cliente registrado en CRM de campo'
        });
      });

      paradasSemana.forEach(p => {
        const key = String(p.lugar || '').trim().toLowerCase();
        if (!key || clientesUnicosMap.has(key)) return;
        clientesUnicosMap.set(key, {
          id: p.id,
          codigo: p.codigo,
          fecha: p.fecha,
          nombre: p.lugar,
          contacto: p.contacto || p.lugar,
          telefono: p.telefono || '--',
          etapa: p.requiereSeguimiento ? 'En Seguimiento' : p.resultado,
          detalle: `${p.actividades}${p.observaciones && p.observaciones !== p.actividades ? ` — ${p.observaciones}` : ''}`
        });
      });

      const clientesNuevos = Array.from(clientesUnicosMap.values());

      const seguimientosConsolidados = [
        ...seguimientosRaw.map(s => ({
          id: s.id,
          fecha: getFechaColombia(s.fechaHora),
          cliente: s.clienteExterno?.nombre || s.cliente?.nom || 'Cliente en Seguimiento',
          tipo: s.tipoSeguimiento || 'Seguimiento Comercial',
          detalle: s.descripcion || s.compromiso || 'Seguimiento programado',
          resultado: s.resultado || 'En gestión'
        })),
        ...paradasSemana
          .filter(p => p.requiereSeguimiento)
          .map(p => ({
            id: `SEG-${p.id}`,
            fecha: p.fecha,
            cliente: p.lugar,
            asesorNombre: p.asesorNombre,
            tipo: 'Seguimiento de Visita en Ruta',
            detalle: p.compromisos || p.observaciones || p.actividades,
            resultado: p.resultado
          }))
      ];

      const tiempoTotalRutaMin = turnosSemana.reduce((acc, t) => acc + (t.duracionMin || 0), 0);
      const tiempoTotalClientesMin = paradasSemana.reduce((acc, p) => acc + (p.duracionMin || 0), 0);
      const distanciaTotalKm = Number(turnosSemana.reduce((acc, t) => acc + (t.distanciaKm || 0), 0).toFixed(2));
      const montoCotizado = cotizaciones.reduce((acc, c) => acc + (Number(c.valorCotizado) || 0), 0);
      const montoVendido = ventas.reduce((acc, v) => acc + (Number(v.valorVendido) || 0), 0);
      const rutasFinalizadasCount = rutasSemana.filter(r => r.finalizadaReal).length;
      const cumplimientoRutasPct = rutasSemana.length > 0
        ? Math.round(rutasSemana.reduce((acc, r) => acc + (r.finalizadaReal ? 100 : r.pctAvance), 0) / rutasSemana.length)
        : 0;

      const kpisSemana = {
        fechaInicio: fechaInicioStr,
        fechaFin: fechaFinStr,
        totalTurnos: turnosSemana.length,
        tiempoTotalRutaMin,
        tiempoTotalRutaTexto: tiempoTotalRutaMin >= 60 ? `${Math.floor(tiempoTotalRutaMin / 60)}h ${tiempoTotalRutaMin % 60}m` : `${tiempoTotalRutaMin} min`,
        distanciaTotalKm,
        totalRutasAsignadas: rutasSemana.length,
        rutasFinalizadas: rutasFinalizadasCount,
        cumplimientoRutasPct,
        totalParadas: paradasSemana.length,
        paradasRealizadas: paradasSemana.filter(p => p.horaSalida !== '--' && p.horaSalida !== 'Programada').length,
        tiempoTotalClientesMin,
        tiempoTotalClientesTexto: tiempoTotalClientesMin >= 60 ? `${Math.floor(tiempoTotalClientesMin / 60)}h ${tiempoTotalClientesMin % 60}m` : `${tiempoTotalClientesMin} min`,
        totalClientesNuevos: clientesNuevos.length,
        totalSeguimientos: seguimientosConsolidados.length,
        totalCotizaciones: cotizaciones.length,
        montoCotizado,
        totalVentas: ventas.length,
        montoVendido
      };

      // =========================================================================
      // 5. CONSTRUIR DATOS DE GRÁFICAS REALES DE LA GESTIÓN SEMANAL (graficasSemana)
      // =========================================================================
      const nombresDias = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
      const nombresDiasLargos = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
      const diasSemana = [];
      const cursorDia = new Date(`${fechaInicioStr}T12:00:00-05:00`);
      const finDiaRef = new Date(`${fechaFinStr}T12:00:00-05:00`);
      while (cursorDia <= finDiaRef && diasSemana.length < 14) {
        const fStr = getFechaColombia(cursorDia);
        const dIdx = cursorDia.getDay();
        const paradasDia = paradasSemana.filter(p => p.fecha === fStr);
        const minDia = paradasDia.reduce((acc, p) => acc + (p.duracionMin || 0), 0);
        const segDia = paradasDia.filter(p => p.requiereSeguimiento).length;
        const turnosDia = turnosSemana.filter(t => t.fecha === fStr).length;
        diasSemana.push({
          fecha: fStr,
          diaCorto: `${nombresDias[dIdx]} ${fStr.slice(8, 10)}`,
          diaNombre: `${nombresDiasLargos[dIdx]} ${fStr}`,
          paradas: paradasDia.length,
          minutosClientes: minDia,
          seguimientos: segDia,
          turnos: turnosDia
        });
        cursorDia.setDate(cursorDia.getDate() + 1);
      }

      const maxParadasDia = Math.max(1, ...diasSemana.map(d => d.paradas));
      const maxMinutosDia = Math.max(1, ...diasSemana.map(d => d.minutosClientes));

      const porAsesor = asesoresCampo.map(a => {
        const uId = String(a.id);
        const paradasAsesor = paradasSemana.filter(p => String(p.usuarioId) === uId);
        const minAsesor = paradasAsesor.reduce((acc, p) => acc + (p.duracionMin || 0), 0);
        const rutasAsesor = rutasSemana.filter(r => String(r.usuarioId) === uId);
        const turnosAsesor = turnosSemana.filter(t => String(t.usuarioId) === uId);
        const segAsesor = paradasAsesor.filter(p => p.requiereSeguimiento).length;
        const ventasAsesor = ventas.filter(v => String(v.comercialId) === uId).length;
        return {
          id: uId,
          nombre: formatUserName(a),
          cargo: a.cargo || 'Asesor Comercial',
          paradas: paradasAsesor.length,
          minutosClientes: minAsesor,
          tiempoTexto: minAsesor >= 60 ? `${Math.floor(minAsesor / 60)}h ${minAsesor % 60}m` : `${minAsesor} min`,
          rutasAsignadas: rutasAsesor.length,
          turnos: turnosAsesor.length,
          seguimientos: segAsesor,
          ventas: ventasAsesor
        };
      }).filter(a => modoConsolidado || String(a.id) === String(targetUserId));

      const maxParadasAsesor = Math.max(1, ...porAsesor.map(a => a.paradas));

      const graficasSemana = {
        porDia: diasSemana,
        porAsesor,
        indicadoresGestion: [
          {
            label: 'Paradas y Visitas Realizadas en Terreno',
            valor: `${kpisSemana.totalParadas} visitas`,
            porcentaje: kpisSemana.totalParadas > 0 ? 100 : 0,
            color: '#002060'
          },
          {
            label: 'Tiempo Efectivo Frente a Clientes vs. Tiempo en Ruta',
            valor: `${kpisSemana.tiempoTotalClientesTexto} / ${kpisSemana.tiempoTotalRutaTexto}`,
            porcentaje: kpisSemana.tiempoTotalRutaMin > 0
              ? Math.min(100, Math.round((kpisSemana.tiempoTotalClientesMin / kpisSemana.tiempoTotalRutaMin) * 100))
              : (kpisSemana.tiempoTotalClientesMin > 0 ? 100 : 0),
            color: '#0f766e'
          },
          {
            label: 'Cumplimiento de Rutas Asignadas por el Delegado',
            valor: `${kpisSemana.rutasFinalizadas}/${kpisSemana.totalRutasAsignadas} rutas (${kpisSemana.cumplimientoRutasPct}%)`,
            porcentaje: kpisSemana.cumplimientoRutasPct,
            color: '#1d4ed8'
          },
          {
            label: 'Clientes con Compromiso de Seguimiento Comercial',
            valor: `${kpisSemana.totalSeguimientos} de ${kpisSemana.totalClientesNuevos} clientes`,
            porcentaje: kpisSemana.totalClientesNuevos > 0
              ? Math.min(100, Math.round((kpisSemana.totalSeguimientos / kpisSemana.totalClientesNuevos) * 100))
              : 0,
            color: '#d97706'
          }
        ]
      };

      // =========================================================================
      // 6. GENERAR BLOQUES HTML DE GRÁFICAS Y TABLAS REALES (CERO TEXTO PREESTABLECIDO)
      // =========================================================================
      const barrasDiariasHtml = diasSemana.map(d => {
        const alturaPct = d.paradas > 0 ? Math.max(14, Math.round((d.paradas / maxParadasDia) * 100)) : 4;
        const barColor = d.paradas > 0 ? 'linear-gradient(180deg, #1d4ed8 0%, #002060 100%)' : '#e2e8f0';
        return `
          <td style="vertical-align:bottom;text-align:center;padding:4px 6px;width:${Math.floor(100 / Math.max(1, diasSemana.length))}%;">
            <div style="font-size:10px;font-weight:900;color:${d.paradas > 0 ? '#002060' : '#94a3b8'};margin-bottom:4px;">
              ${d.paradas} vis.
            </div>
            <div style="height:110px;display:flex;align-items:flex-end;justify-content:center;background:#f8fafc;border-radius:6px;padding:4px 6px;border:1px solid #e2e8f0;">
              <div style="width:100%;max-width:34px;height:${alturaPct}%;background:${barColor};border-radius:4px 4px 0 0;"></div>
            </div>
            <div style="font-size:10px;font-weight:800;color:#1e293b;margin-top:5px;">${d.diaCorto}</div>
            <div style="font-size:9px;color:#0f766e;font-weight:700;">${d.minutosClientes} min</div>
          </td>`;
      }).join('');

      const barrasIndicadoresHtml = graficasSemana.indicadoresGestion.map(ind => `
        <div style="margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;font-size:11px;font-weight:800;color:#1e293b;margin-bottom:3px;">
            <span>${ind.label}</span>
            <span style="color:${ind.color};">${ind.valor} (${ind.porcentaje}%)</span>
          </div>
          <div style="width:100%;height:11px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
            <div style="width:${Math.max(ind.porcentaje, ind.porcentaje > 0 ? 6 : 0)}%;height:100%;background:${ind.color};border-radius:999px;"></div>
          </div>
        </div>
      `).join('');

      const barrasAsesoresHtml = porAsesor.map(a => {
        const pct = a.paradas > 0 ? Math.max(10, Math.round((a.paradas / maxParadasAsesor) * 100)) : 0;
        return `
          <div style="margin-bottom:9px;">
            <div style="display:flex;justify-content:space-between;font-size:11px;font-weight:800;color:#0f172a;margin-bottom:3px;">
              <span>${a.nombre} <span style="font-weight:600;color:#64748b;font-size:10px;">(${a.cargo})</span></span>
              <span style="color:#002060;">${a.paradas} paradas • ${a.tiempoTexto} en clientes • ${a.rutasAsignadas} rutas</span>
            </div>
            <div style="width:100%;height:10px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
              <div style="width:${pct}%;height:100%;background:#0284c7;border-radius:999px;"></div>
            </div>
          </div>`;
      }).join('');

      const filasTurnosHtml = turnosSemana.length > 0
        ? turnosSemana.map((t, i) => `
            <tr>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;font-weight:700;">${i + 1}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${t.fecha}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#002060;">${t.asesorNombre}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;">${t.horaInicio}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;">${t.horaFin}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#0f766e;">${t.duracionTexto}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;">${t.almuerzoTexto}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${t.estado}</td>
            </tr>`).join('')
        : `<tr><td colspan="8" style="border:1px solid #cbd5e1;padding:10px;text-align:center;color:#64748b;">Sin turnos registrados en el periodo (${fechaInicioStr} a ${fechaFinStr}).</td></tr>`;

      const filasRutasHtml = rutasSemana.length > 0
        ? rutasSemana.map(r => `
            <tr>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-family:monospace;font-weight:700;color:#1e40af;">${r.codigo}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${r.fecha}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#002060;">${r.asesorNombre}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${r.nombreRuta}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;font-weight:700;">${r.paradasEjecutadas} paradas (${r.pctAvance}%)</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:${r.finalizadaReal ? '#047857' : '#b45309'};">${r.estado}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;">${r.observacionAsesor || r.instrucciones || '--'}</td>
            </tr>`).join('')
        : `<tr><td colspan="7" style="border:1px solid #cbd5e1;padding:10px;text-align:center;color:#64748b;">Sin rutas asignadas en este periodo.</td></tr>`;

      const filasParadasHtml = paradasSemana.length > 0
        ? paradasSemana.map(p => `
            <tr>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;font-weight:700;">${p.numero}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;white-space:nowrap;font-weight:700;">${p.fecha}<br/><span style="font-size:10px;color:#0f766e;">${p.horaLlegada} → ${p.horaSalida}</span></td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#002060;">${p.asesorNombre}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#0f172a;">${p.lugar}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;font-weight:700;color:#0369a1;">${p.duracionTexto}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;">${p.actividades}${p.observaciones && p.observaciones !== p.actividades ? `<br/><span style="color:#475569;font-size:10.5px;">Obs: ${p.observaciones}</span>` : ''}</td>
              <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#047857;">${p.resultado}</td>
            </tr>`).join('')
        : `<tr><td colspan="7" style="border:1px solid #cbd5e1;padding:10px;text-align:center;color:#64748b;">Sin paradas registradas en este rango semanal.</td></tr>`;

      const filasComercialHtml = (ventas.length > 0 || cotizaciones.length > 0 || seguimientosConsolidados.length > 0)
        ? [
            ...ventas.map(v => `
              <tr>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#047857;">VENTA CERRADA (${v.codigo || 'VEN'})</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;">${getFechaColombia(v.fecha || v.createdAt)}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${v.clienteExterno?.nombre || 'Cliente Comercial'}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;font-weight:800;color:#047857;">$${Number(v.valorVendido || 0).toLocaleString('es-CO')}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;">${v.productosVendidos || v.observaciones || '--'}</td>
              </tr>`),
            ...cotizaciones.map(c => `
              <tr>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#1d4ed8;">COTIZACIÓN (${c.codigo || 'COT'})</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;">${getFechaColombia(c.fecha || c.createdAt)}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${c.clienteExterno?.nombre || 'Cliente Comercial'}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;font-weight:700;color:#1e40af;">$${Number(c.valorCotizado || 0).toLocaleString('es-CO')}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;">Estado: ${c.estado || 'Enviada'} — ${c.descripcionProductos || ''}</td>
              </tr>`),
            ...seguimientosConsolidados.map(s => `
              <tr>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#b45309;">SEGUIMIENTO CLIENTE</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;">${s.fecha}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;font-weight:700;color:#0f172a;">${s.cliente}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;font-weight:700;color:#002060;">${s.resultado || 'En Seguimiento'}</td>
                <td style="border:1px solid #cbd5e1;padding:6px 8px;">${s.detalle}</td>
              </tr>`)
          ].join('')
        : `<tr><td colspan="5" style="border:1px solid #cbd5e1;padding:10px;text-align:center;color:#64748b;">Sin ventas, cotizaciones o compromisos de seguimiento registrados en este corte semanal.</td></tr>`;

      const tablasDatosHtml = `
        <div style="font-family:'Segoe UI',Arial,sans-serif;color:#0f172a;line-height:1.5;font-size:12px;">
          <h2 style="color:#002060;font-size:14px;font-weight:900;text-transform:uppercase;border-bottom:2px solid #002060;padding-bottom:4px;margin:0 0 10px 0;">
            1. Indicadores Reales de Operación en Campo (${fechaInicioStr} al ${fechaFinStr})
          </h2>

          <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11.5px;">
            <thead>
              <tr style="background:#002060;color:#ffffff;">
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Días / Turnos Ruta</th>
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Tiempo en Terreno</th>
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Rutas Asignadas</th>
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Paradas / Visitas</th>
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Tiempo en Clientes</th>
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Clientes / Seguim.</th>
                <th style="border:1px solid #002060;padding:7px 8px;text-align:center;">Ventas Cerradas</th>
              </tr>
            </thead>
            <tbody>
              <tr style="background:#f8fafc;text-align:center;font-weight:800;">
                <td style="border:1px solid #cbd5e1;padding:8px;">${kpisSemana.totalTurnos} jornadas</td>
                <td style="border:1px solid #cbd5e1;padding:8px;color:#0f766e;">${kpisSemana.tiempoTotalRutaTexto}</td>
                <td style="border:1px solid #cbd5e1;padding:8px;color:#1e40af;">${kpisSemana.rutasFinalizadas}/${kpisSemana.totalRutasAsignadas} (${kpisSemana.cumplimientoRutasPct}%)</td>
                <td style="border:1px solid #cbd5e1;padding:8px;color:#b45309;">${kpisSemana.totalParadas} paradas</td>
                <td style="border:1px solid #cbd5e1;padding:8px;color:#0369a1;">${kpisSemana.tiempoTotalClientesTexto}</td>
                <td style="border:1px solid #cbd5e1;padding:8px;">${kpisSemana.totalClientesNuevos} clientes / ${kpisSemana.totalSeguimientos} seg.</td>
                <td style="border:1px solid #cbd5e1;padding:8px;color:#047857;">${kpisSemana.totalVentas} ($${kpisSemana.montoVendido.toLocaleString('es-CO')})</td>
              </tr>
            </tbody>
          </table>

          <h2 style="color:#002060;font-size:14px;font-weight:900;text-transform:uppercase;border-bottom:2px solid #002060;padding-bottom:4px;margin:18px 0 10px 0;">
            2. Gráficas de Gestión Semanal en Terreno
          </h2>
          <div style="border:1px solid #cbd5e1;border-radius:8px;padding:12px;background:#ffffff;margin-bottom:16px;">
            <div style="font-size:11px;font-weight:900;color:#002060;text-transform:uppercase;margin-bottom:8px;">
              A) Curva Diaria de Paradas y Minutos Efectivos en Clientes (Lunes a Domingo)
            </div>
            <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
              <tbody>
                <tr>${barrasDiariasHtml}</tr>
              </tbody>
            </table>

            <div style="font-size:11px;font-weight:900;color:#002060;text-transform:uppercase;margin:10px 0 8px 0;">
              B) Indicadores de Cumplimiento y Efectividad de Gestión Comercial
            </div>
            ${barrasIndicadoresHtml}

            <div style="font-size:11px;font-weight:900;color:#002060;text-transform:uppercase;margin:12px 0 8px 0;">
              C) Productividad en Terreno por Asesor Comercial
            </div>
            ${barrasAsesoresHtml}
          </div>

          <h2 style="color:#002060;font-size:14px;font-weight:900;text-transform:uppercase;border-bottom:2px solid #002060;padding-bottom:4px;margin:18px 0 10px 0;">
            3. Control de Jornadas y Recorridos en Ruta Semanal
          </h2>
          <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px;">
            <thead>
              <tr style="background:#f1f5f9;color:#1e293b;text-transform:uppercase;">
                <th style="border:1px solid #cbd5e1;padding:6px 8px;width:32px;">#</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Fecha</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Asesor</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Inicio Ruta</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Fin Ruta</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Duración</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Almuerzo / Pausa</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Estado</th>
              </tr>
            </thead>
            <tbody>
              ${filasTurnosHtml}
            </tbody>
          </table>

          <h2 style="color:#002060;font-size:14px;font-weight:900;text-transform:uppercase;border-bottom:2px solid #002060;padding-bottom:4px;margin:18px 0 10px 0;">
            4. Cumplimiento de Rutas Asignadas por el Delegado de Gerencia
          </h2>
          <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px;">
            <thead>
              <tr style="background:#f1f5f9;color:#1e293b;text-transform:uppercase;">
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Código</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Fecha</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Asesor Asignado</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Ruta / Zona Asignada</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">Avance Real</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Estado</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Instrucciones / Observación de Cierre</th>
              </tr>
            </thead>
            <tbody>
              ${filasRutasHtml}
            </tbody>
          </table>

          <h2 style="color:#002060;font-size:14px;font-weight:900;text-transform:uppercase;border-bottom:2px solid #002060;padding-bottom:4px;margin:18px 0 10px 0;">
            5. Bitácora Cronológica de Paradas y Clientes Visitados en la Semana (${paradasSemana.length})
          </h2>
          <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px;">
            <thead>
              <tr style="background:#f1f5f9;color:#1e293b;text-transform:uppercase;">
                <th style="border:1px solid #cbd5e1;padding:6px 8px;width:32px;">#</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Fecha y Horario</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Asesor</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Cliente / Punto Visitado</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">Estancia</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Gestión Realizada y Observaciones</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Resultado</th>
              </tr>
            </thead>
            <tbody>
              ${filasParadasHtml}
            </tbody>
          </table>

          <h2 style="color:#002060;font-size:14px;font-weight:900;text-transform:uppercase;border-bottom:2px solid #002060;padding-bottom:4px;margin:18px 0 10px 0;">
            6. Seguimientos Obligatorios a Clientes, Cotizaciones y Ventas Cerradas
          </h2>
          <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px;">
            <thead>
              <tr style="background:#f1f5f9;color:#1e293b;text-transform:uppercase;">
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Tipo de Gestión</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Fecha</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Cliente / Cuenta</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;">Estado / Valor</th>
                <th style="border:1px solid #cbd5e1;padding:6px 8px;">Compromiso / Detalle de Seguimiento</th>
              </tr>
            </thead>
            <tbody>
              ${filasComercialHtml}
            </tbody>
          </table>
        </div>
      `;

      res.json({
        success: true,
        modoConsolidado,
        fechaInicio: fechaInicioStr,
        fechaFin: fechaFinStr,
        asesoresDisponibles: asesoresCampo.map(a => ({
          id: a.id,
          nombre: formatUserName(a),
          cargo: a.cargo || 'Asesor Comercial'
        })),
        asesor: {
          id: modoConsolidado ? 'TODOS' : targetUserId,
          nombre: asesorNombre,
          cargo: asesorCargo,
          telefono: asesorUnico?.telefono || '',
          correo: asesorUnico?.correo || ''
        },
        kpisSemana,
        graficasSemana,
        turnosSemana,
        rutasSemana,
        paradasSemana,
        clientesNuevos,
        cotizaciones,
        ventas,
        seguimientos: seguimientosConsolidados,
        tablasDatosHtml,
        plantillaHtml: tablasDatosHtml
      });
    } catch (err) {
      console.error('[getDatosSemanaInforme Error]:', err);
      res.status(500).json({ error: err.message || 'Error al consolidar los datos de la ruta semanal.' });
    }
  }

  /**
   * Formatea un registro ActividadCampo (INF-SEM-*) como objeto de Informe Semanal
   */
  formatearRegistroInformeSemanal(act, { incluirHtml = true } = {}) {
    const rawMeta = Array.isArray(act.comentarios)
      ? (act.comentarios.find(c => c && c.tipoRegistro === 'META_INFORME_SEMANAL') || act.comentarios[0] || {})
      : (typeof act.comentarios === 'object' && act.comentarios !== null ? act.comentarios : {});
    const revisiones = Array.isArray(act.comentarios)
      ? act.comentarios.filter(c => c && c.tipoRegistro === 'REVISION_DELEGADO')
      : (Array.isArray(rawMeta.historialRevisiones) ? rawMeta.historialRevisiones : []);
    const ultimaRev = revisiones.length > 0 ? revisiones[revisiones.length - 1] : null;
    const revRecepcion = revisiones.find(c =>
      c && (c.accion === 'RECEPCION' || c.estado === 'Recibido')
    ) || null;
    const recepcionConfirmada = Boolean(
      revRecepcion ||
      ['Recibido', 'Con Observaciones', 'En Revisión', 'En Corrección', 'Aprobado'].includes(act.estado)
    );
    const fechaRecepcion = revRecepcion?.fecha || (recepcionConfirmada ? (revisiones[0]?.fecha || rawMeta.fechaRecepcion || null) : null);
    const recibidoPorNombre = revRecepcion?.delegadoNombre || (recepcionConfirmada ? (revisiones[0]?.delegadoNombre || rawMeta.revisadoPorNombre || '') : '');
    const asesorNombre = act.usuario
      ? (`${act.usuario.nombre || ''} ${act.usuario.apellido || ''}`.trim() || act.usuario.user)
      : (rawMeta.asesorNombre || 'Asesor Comercial');
    const asesorCargo = act.usuario?.cargo || rawMeta.asesorCargo || 'Asesor Comercial en Campo';

    return {
      id: act.id,
      codigo: act.codigo,
      usuarioId: act.usuarioId,
      asesorNombre,
      asesorCargo,
      usuario: act.usuario || null,
      titulo: act.titulo || 'Informe Semanal de Ruta en Campo',
      fechaInicio: rawMeta.fechaInicio || getFechaColombia(act.fechaProgramada || act.createdAt),
      fechaFin: rawMeta.fechaFin || getFechaColombia(act.fechaProgramada || act.createdAt),
      semanaTexto: rawMeta.semanaTexto || `${rawMeta.fechaInicio || ''} al ${rawMeta.fechaFin || ''}`,
      estado: act.estado || 'Borrador',
      recepcionConfirmada,
      fechaRecepcion,
      recibidoPorNombre,
      totalComentarios: revisiones.length,
      contenidoHtml: incluirHtml ? (act.descripcion || '') : '',
      contenidoCargado: incluirHtml,
      resumenEjecutivo: rawMeta.resumenEjecutivo || '',
      kpisSemana: rawMeta.kpisSemana || {},
      comentarioDelegado: ultimaRev?.comentario || rawMeta.comentarioDelegado || '',
      revisadoPorNombre: ultimaRev?.delegadoNombre || rawMeta.revisadoPorNombre || '',
      fechaRevision: ultimaRev?.fecha || rawMeta.fechaRevision || null,
      historialRevisiones: revisiones,
      fechaRadicacion: rawMeta.fechaRadicacion || act.fechaFinalizacion || act.createdAt,
      createdAt: act.createdAt
    };
  }

  /**
   * Lista los Informes Semanales guardados o radicados al Delegado de Gerencia.
   * Soporta ?resumen=1 para omitir el HTML completo (evita consumo alto de RAM/red en listados).
   */
  async getInformesSemanales(req, res) {
    try {
      const esDel = this.esDelegado(req.user);
      const { usuarioId, estado, resumen, sinHtml } = req.query;
      const soloResumen = resumen === '1' || resumen === 'true' || sinHtml === '1' || sinHtml === 'true';

      const where = {
        codigo: { startsWith: 'INF-' }
      };

      if (esDel) {
        if (usuarioId && usuarioId !== 'TODOS') {
          where.usuarioId = String(usuarioId);
        }
      } else {
        where.usuarioId = req.user.id;
      }

      if (estado && estado !== 'TODOS' && estado !== 'TODAS') {
        where.estado = estado;
      }

      const selectFields = {
        id: true,
        codigo: true,
        usuarioId: true,
        titulo: true,
        estado: true,
        fechaProgramada: true,
        fechaFinalizacion: true,
        comentarios: true,
        createdAt: true,
        usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true, telefono: true } },
        asignadoPor: { select: { id: true, nombre: true, apellido: true } }
      };
      if (!soloResumen) {
        selectFields.descripcion = true;
      }

      const rawPage = req.query?.page != null ? parseInt(req.query.page, 10) : 1;
      const rawLimit = req.query?.limit != null ? parseInt(req.query.limit, 10) : 50;
      const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 50;

      const [total, registros] = await Promise.all([
        prisma.actividadCampo.count({ where }),
        prisma.actividadCampo.findMany({
          where,
          select: selectFields,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit
        })
      ]);

      const totalPages = Math.max(1, Math.ceil(total / limit));
      if (res && typeof res.setHeader === 'function') {
        res.setHeader('X-Total-Count', String(total));
        res.setHeader('X-Page', String(page));
        res.setHeader('X-Limit', String(limit));
        res.setHeader('X-Total-Pages', String(totalPages));
      }

      const informes = registros.map(r => this.formatearRegistroInformeSemanal(r, { incluirHtml: !soloResumen }));
      res.json({
        success: true,
        informes,
        pagination: { page, limit, total, totalPages }
      });
    } catch (err) {
      console.error('[getInformesSemanales Error]:', err);
      res.status(500).json({ error: err.message || 'Error al listar informes semanales.' });
    }
  }

  /**
   * Obtiene el detalle completo (incluyendo contenidoHtml) de un solo Informe Semanal bajo demanda.
   */
  async getInformeSemanalById(req, res) {
    try {
      const { id } = req.params;
      const registro = await prisma.actividadCampo.findUnique({
        where: { id: String(id) },
        select: {
          id: true,
          codigo: true,
          usuarioId: true,
          titulo: true,
          descripcion: true,
          estado: true,
          fechaProgramada: true,
          fechaFinalizacion: true,
          comentarios: true,
          createdAt: true,
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true, telefono: true } },
          asignadoPor: { select: { id: true, nombre: true, apellido: true } }
        }
      });

      if (!registro) {
        return res.status(404).json({ error: 'Informe semanal no encontrado.' });
      }
      if (!this.esDelegado(req.user) && registro.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para consultar este informe.' });
      }

      res.json({
        success: true,
        informe: this.formatearRegistroInformeSemanal(registro, { incluirHtml: true })
      });
    } catch (err) {
      console.error('[getInformeSemanalById Error]:', err);
      res.status(500).json({ error: err.message || 'Error al cargar el detalle del informe semanal.' });
    }
  }

  /**
   * Crea o actualiza un Informe Semanal de Ruta (Borrador o Enviado/Radicado al Delegado)
   */
  async guardarInformeSemanal(req, res) {
    try {
      const {
        id: bodyId,
        titulo,
        fechaInicio,
        fechaFin,
        contenidoHtml,
        resumenEjecutivo,
        kpisSemana,
        estado = 'Radicado',
        enviarAlDelegado = true,
        conservarEstado = false
      } = req.body || {};
      const id = bodyId || req.params?.id || null;

      if (!contenidoHtml || !String(contenidoHtml).trim()) {
        return res.status(400).json({ error: 'El documento del informe semanal no puede estar vacío.' });
      }

      const asesorNombre = `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user || 'Asesor Comercial';
      const asesorCargo = req.user.cargo || 'Asesor Comercial en Campo';
      const fIni = fechaInicio || getFechaColombia(new Date());
      const fFin = fechaFin || getFechaColombia(new Date());
      const tituloFinal = (titulo || `Informe Semanal de Ruta (${fIni} al ${fFin}) — ${asesorNombre}`).trim();
      let estadoFinal = enviarAlDelegado ? 'Enviado al Delegado' : (estado || 'Borrador');

      const metaObj = {
        tipoRegistro: 'META_INFORME_SEMANAL',
        fechaInicio: fIni,
        fechaFin: fFin,
        semanaTexto: `${fIni} al ${fFin}`,
        asesorId: req.user.id,
        asesorNombre,
        asesorCargo,
        resumenEjecutivo: resumenEjecutivo || '',
        kpisSemana: kpisSemana || {},
        fechaRadicacion: new Date().toISOString()
      };

      let registro;
      if (id) {
        const existente = await prisma.actividadCampo.findUnique({
        where: { id: String(id) },
        select: { id: true, usuarioId: true, codigo: true }
      });
        if (!existente) {
          return res.status(404).json({ error: 'Informe semanal no encontrado.' });
        }
        if (!this.esDelegado(req.user) && existente.usuarioId !== req.user.id) {
          return res.status(403).json({ error: 'No autorizado para editar este informe.' });
        }
        const prevComentarios = Array.isArray(existente.comentarios) ? existente.comentarios : [];
        const prevMeta = prevComentarios.find(c => c && c.tipoRegistro === 'META_INFORME_SEMANAL') || {};
        const prevRevisiones = prevComentarios.filter(c => c && c.tipoRegistro === 'REVISION_DELEGADO');
        if (!enviarAlDelegado && conservarEstado && existente.estado) {
          estadoFinal = existente.estado;
        }
        const metaActualizada = {
          ...prevMeta,
          ...metaObj,
          kpisSemana: (kpisSemana && Object.keys(kpisSemana).length > 0) ? kpisSemana : (prevMeta.kpisSemana || {}),
          fechaRadicacion: enviarAlDelegado ? new Date().toISOString() : (prevMeta.fechaRadicacion || metaObj.fechaRadicacion),
          fechaUltimaEdicion: new Date().toISOString()
        };

        registro = await prisma.actividadCampo.update({
          where: { id: String(id) },
          data: {
            titulo: tituloFinal,
            descripcion: String(contenidoHtml),
            estado: estadoFinal,
            fechaProgramada: new Date(`${fFin}T12:00:00-05:00`),
            fechaFinalizacion: enviarAlDelegado ? new Date() : existente.fechaFinalizacion,
            comentarios: [metaActualizada, ...prevRevisiones]
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true, telefono: true } }
          }
        });
      } else {
        const totalInf = await prisma.actividadCampo.count({
          where: { codigo: { startsWith: 'INF-' } }
        });
        let codigoInf = `INF-SEM-${String(totalInf + 1).padStart(4, '0')}`;
        const dup = await prisma.actividadCampo.findUnique({ where: { codigo: codigoInf } }).catch(() => null);
        if (dup) {
          codigoInf = `INF-SEM-${Date.now().toString().slice(-5)}`;
        }

        registro = await prisma.actividadCampo.create({
          data: {
            codigo: codigoInf,
            usuarioId: req.user.id,
            asignadoPorId: req.user.id,
            titulo: tituloFinal,
            descripcion: String(contenidoHtml),
            prioridad: 'Alta',
            fechaProgramada: new Date(`${fFin}T12:00:00-05:00`),
            fechaFinalizacion: enviarAlDelegado ? new Date() : null,
            estado: estadoFinal,
            comentarios: [metaObj],
            evidencias: []
          },
          include: {
            usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true, foto: true, telefono: true } }
          }
        });
      }

      const informeFormateado = this.formatearRegistroInformeSemanal(registro);

      // Si se radica/envía al Delegado, crear Notificación en base de datos y emitir Socket.IO en vivo
      if (enviarAlDelegado || estadoFinal === 'Enviado al Delegado' || estadoFinal === 'Radicado') {
        try {
          const delegados = await prisma.user.findMany({
            where: {
              OR: [
                { esDelegadoGerencia: true },
                { roleId: '1' }
              ]
            },
            select: { id: true }
          });
          for (const del of delegados) {
            await prisma.notificacion.create({
              data: {
                id: `NOTIF-INF-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
                paraId: del.id,
                titulo: `📄 Nuevo Informe Semanal Radicado (${registro.codigo})`,
                mensaje: `${asesorNombre} ha presentado el Informe Semanal de Ruta (${fIni} al ${fFin}) para revisión de Gerencia.`,
                de: asesorNombre,
                tipo: 'informe_semanal_campo',
                fecha: new Date(),
                leida: false,
                targetModule: 'control_gerencial'
              }
            }).catch(() => {});
          }
        } catch (eNotif) {}
      }

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        const informeLigeroSocket = { ...informeFormateado, contenidoHtml: '', contenidoCargado: false };
        io.emit('CAMPO_INFORME_SEMANAL_UPDATE', {
          accion: enviarAlDelegado ? 'RADICADO' : 'GUARDADO',
          informe: informeLigeroSocket,
          usuarioId: req.user.id,
          asesorNombre,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_INFORME_SEMANAL_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, 'CAMPO_INFORME_SEMANAL_GUARDADO', {
        id: registro.id,
        codigo: registro.codigo,
        semana: `${fIni} al ${fFin}`,
        estado: estadoFinal
      });

      res.status(id ? 200 : 201).json({
        success: true,
        message: enviarAlDelegado
          ? `Informe Semanal ${registro.codigo} radicado y enviado exitosamente al Delegado de Gerencia.`
          : `Borrador del Informe Semanal ${registro.codigo} guardado correctamente.`,
        informe: informeFormateado
      });
    } catch (err) {
      console.error('[guardarInformeSemanal Error]:', err);
      res.status(500).json({ error: err.message || 'Error al guardar el informe semanal.' });
    }
  }

  /**
   * Permite al Delegado de Gerencia confirmar recepción, registrar comentarios/observaciones,
   * solicitar corrección o aprobar el Informe Semanal.
   */
  async revisarInformeSemanal(req, res) {
    try {
      if (!this.esDelegado(req.user)) {
        return res.status(403).json({ error: 'Solo el Delegado de Gerencia puede gestionar o calificar informes semanales.' });
      }

      const { id } = req.params;
      const {
        estado: reqEstado,
        accion: reqAccion = '',
        comentarioDelegado = '',
        observacion = '',
        mantenerEstado = false
      } = req.body || {};

      const existente = await prisma.actividadCampo.findUnique({
        where: { id: String(id) },
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true } }
        }
      });

      if (!existente) {
        return res.status(404).json({ error: 'Informe semanal no encontrado.' });
      }

      const accionNorm = String(reqAccion || '').trim().toUpperCase();
      const textoIngresado = String(comentarioDelegado || observacion || '').trim();

      let estadoFinal = reqEstado || existente.estado || 'Recibido';
      let tipoAccion = accionNorm;

      if (accionNorm === 'RECEPCION' || reqEstado === 'Recibido') {
        tipoAccion = 'RECEPCION';
        estadoFinal = existente.estado === 'Aprobado' ? 'Aprobado' : 'Recibido';
      } else if (accionNorm === 'COMENTARIO' || accionNorm === 'OBSERVACION' || reqEstado === 'Con Observaciones') {
        tipoAccion = accionNorm === 'COMENTARIO' ? 'COMENTARIO' : 'OBSERVACION';
        if (!textoIngresado) {
          return res.status(400).json({ error: 'Escriba el comentario u observación antes de registrar.' });
        }
        estadoFinal = mantenerEstado
          ? (existente.estado === 'Enviado al Delegado' || existente.estado === 'Radicado' ? 'Recibido' : existente.estado)
          : (existente.estado === 'Aprobado' ? 'Aprobado' : 'Con Observaciones');
      } else if (reqEstado === 'En Corrección' || accionNorm === 'CORRECCION') {
        tipoAccion = 'CORRECCION';
        estadoFinal = 'En Corrección';
      } else if (reqEstado === 'Aprobado' || accionNorm === 'APROBACION') {
        tipoAccion = 'APROBACION';
        estadoFinal = 'Aprobado';
      }

      const comentarioPorDefecto = tipoAccion === 'RECEPCION'
        ? 'Recepción del informe confirmada oficialmente por el Delegado de Gerencia.'
        : tipoAccion === 'APROBACION'
          ? 'Informe semanal revisado y aprobado satisfactoriamente por el Delegado de Gerencia.'
          : tipoAccion === 'CORRECCION'
            ? 'Por favor complementar o ajustar la información indicada por Control Gerencial.'
            : 'Observación registrada por el Delegado de Gerencia.';

      const delegadoNombre = `${req.user.nombre || ''} ${req.user.apellido || ''}`.trim() || req.user.user || 'Delegado de Gerencia';
      const prevComentarios = Array.isArray(existente.comentarios) ? [...existente.comentarios] : [];
      const nuevaRevision = {
        tipoRegistro: 'REVISION_DELEGADO',
        accion: tipoAccion || 'REVISION',
        fecha: new Date().toISOString(),
        delegadoId: req.user.id,
        delegadoNombre,
        estado: estadoFinal,
        comentario: textoIngresado || comentarioPorDefecto
      };

      const actualizado = await prisma.actividadCampo.update({
        where: { id: String(id) },
        data: {
          estado: estadoFinal,
          comentarios: [...prevComentarios, nuevaRevision]
        },
        include: {
          usuario: { select: { id: true, nombre: true, apellido: true, cargo: true, user: true, foto: true, telefono: true } }
        }
      });

      const informeFormateado = this.formatearRegistroInformeSemanal(actualizado);

      const tituloNotif = tipoAccion === 'RECEPCION'
        ? `📥 Recepción confirmada del Informe ${existente.codigo}`
        : (tipoAccion === 'COMENTARIO' || tipoAccion === 'OBSERVACION')
          ? `💬 Nueva observación en Informe ${existente.codigo}`
          : tipoAccion === 'APROBACION'
            ? `✅ Informe ${existente.codigo} Aprobado`
            : `⚠️ Revisión de Informe ${existente.codigo}: ${estadoFinal}`;

      // Notificar al asesor comercial dueño del informe
      try {
        await prisma.notificacion.create({
          data: {
            id: `NOTIF-REV-INF-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
            paraId: existente.usuarioId,
            titulo: tituloNotif,
            mensaje: `El Delegado de Gerencia (${delegadoNombre}) registró [${estadoFinal}]: "${nuevaRevision.comentario}"`,
            de: delegadoNombre,
            tipo: 'revision_informe_semanal',
            fecha: new Date(),
            leida: false,
            targetModule: 'comercial_campo'
          }
        });
      } catch (eNotif) {}

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        const informeLigeroSocket = { ...informeFormateado, contenidoHtml: '', contenidoCargado: false };
        io.emit('CAMPO_INFORME_SEMANAL_UPDATE', {
          accion: tipoAccion || 'REVISION_DELEGADO',
          informe: informeLigeroSocket,
          estado: estadoFinal,
          comentarioDelegado: nuevaRevision.comentario,
          timestamp: Date.now()
        });
        io.emit('db_update', { type: 'CAMPO_INFORME_SEMANAL_UPDATE', timestamp: Date.now() });
      }

      await this.registrarAuditoria(req.user.id, `CAMPO_INFORME_${tipoAccion || 'REVISION'}`, {
        informeId: existente.id,
        codigo: existente.codigo,
        estado: estadoFinal,
        comentario: nuevaRevision.comentario
      });

      const msgRespuesta = tipoAccion === 'RECEPCION'
        ? `Recepción del informe ${existente.codigo} confirmada exitosamente.`
        : (tipoAccion === 'COMENTARIO' || tipoAccion === 'OBSERVACION')
          ? `Comentario / observación registrado y notificado al asesor en ${existente.codigo}.`
          : `Informe ${existente.codigo} actualizado a estado "${estadoFinal}".`;

      res.json({
        success: true,
        message: msgRespuesta,
        informe: informeFormateado
      });
    } catch (err) {
      console.error('[revisarInformeSemanal Error]:', err);
      res.status(500).json({ error: err.message || 'Error al registrar gestión del informe semanal.' });
    }
  }

  /**
   * Elimina un Informe Semanal
   */
  async eliminarInformeSemanal(req, res) {
    try {
      const { id } = req.params;
      const existente = await prisma.actividadCampo.findUnique({
        where: { id: String(id) },
        select: { id: true, usuarioId: true, codigo: true }
      });
      if (!existente) {
        return res.status(404).json({ error: 'Informe semanal no encontrado.' });
      }
      if (!this.esDelegado(req.user) && existente.usuarioId !== req.user.id) {
        return res.status(403).json({ error: 'No autorizado para eliminar este informe semanal.' });
      }

      await prisma.actividadCampo.delete({ where: { id: String(id) } });

      const io = req.app?.get ? req.app.get('io') : null;
      if (io) {
        io.emit('CAMPO_INFORME_SEMANAL_UPDATE', { accion: 'ELIMINAR', id, timestamp: Date.now() });
        io.emit('db_update', { type: 'CAMPO_INFORME_SEMANAL_UPDATE', timestamp: Date.now() });
      }

      res.json({ success: true, message: 'Informe semanal eliminado correctamente.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  /**
   * Helper interno para ejecutar controladores existentes y capturar su JSON
   * sin duplicar lógica de negocio ni permisos.
   */
  async invokeInternal(handlerFn, baseReq, queryOverride = {}, timeoutMs = 12000) {
    return new Promise((resolve) => {
      let statusCode = 200;
      let resolved = false;
      const finish = (val) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (statusCode >= 400) {
          console.warn(`[invokeInternal:${handlerFn?.name || 'handler'}] HTTP ${statusCode}:`, val?.error || val);
        }
        resolve(statusCode >= 200 && statusCode < 300 ? val : null);
      };
      const timer = setTimeout(() => {
        console.warn(`[invokeInternal:${handlerFn?.name || 'handler'}] Timeout >${timeoutMs}ms`);
        finish(null);
      }, timeoutMs);
      const fakeReq = {
        user: baseReq.user,
        headers: baseReq.headers,
        params: {},
        body: {},
        query: { ...queryOverride },
        app: baseReq.app
      };
      const fakeRes = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(payload) {
          finish(payload);
          return this;
        },
        send(payload) {
          finish(payload);
          return this;
        }
      };
      Promise.resolve()
        .then(() => handlerFn.call(this, fakeReq, fakeRes))
        .catch((err) => {
          console.warn(`[invokeInternal:${handlerFn?.name || 'handler'}] Error:`, err?.message || err);
          finish(null);
        });
    });
  }

  /**
   * GET /api/campo/bootstrap
   * Consolida en una sola petición los 12 bloques de datos de ComercialCampo.jsx
   * respetando exactamente el contrato esperado por el frontend.
   */
  async getBootstrapComercial(req, res) {
    try {
      const usuarioId = req.query.usuarioId || '';
      const fechaVisitas = req.query.fechaVisitas || 'TODAS';
      const fechaRuta = req.query.fechaRuta || 'TODOS';
      const periodo = req.query.periodo || 'hoy';
      const uidQuery = usuarioId ? { usuarioId } : {};

      const inflightKey = `${req.user?.id || 'anon'}:${usuarioId}:${fechaVisitas}:${fechaRuta}:${periodo}`;
      if (!this._bootstrapComercialInFlight) {
        this._bootstrapComercialInFlight = new Map();
      }
      if (!this._bootstrapComercialCache) {
        this._bootstrapComercialCache = new Map();
      }
      const cachedBoot = this._bootstrapComercialCache.get(inflightKey);
      if (cachedBoot && (Date.now() - cachedBoot.ts) < 15000) {
        return res.json(cachedBoot.payload);
      }
      if (this._bootstrapComercialInFlight.has(inflightKey)) {
        const sharedPayload = await this._bootstrapComercialInFlight.get(inflightKey);
        return res.json(sharedPayload);
      }

      const workPromise = (async () => {
        // Ejecutar en 2 lotes acotados (máx. 7s por subconsulta -> <=14s total, siempre bajo el timeout de proxy de Render)
        const [jornada, movimientoActivo, clasificaciones, actividades, ventas, clientes] = await Promise.all([
          this.invokeInternal(this.getJornadaActiva, req, {}, 7000),
          this.invokeInternal(this.getMovimientoActivo, req, {}, 7000),
          this.invokeInternal(this.getClasificaciones, req, {}, 7000),
          this.invokeInternal(this.getActividades, req, uidQuery, 7000),
          this.invokeInternal(this.getVentasExternas, req, uidQuery, 7000),
          this.invokeInternal(this.getClientesExternos, req, uidQuery, 7000)
        ]);

        const [visitas, seguimientos, rutas, movimientos, panelGerencial, resumenPeriodo] = await Promise.all([
          this.invokeInternal(this.getAgenda, req, { fecha: fechaVisitas, ...uidQuery }, 7000),
          this.invokeInternal(this.getSeguimientos, req, uidQuery, 7000),
          this.invokeInternal(this.getRutasAsignadas, req, uidQuery, 7000),
          this.invokeInternal(this.getMovimientosDia, req, { fecha: fechaRuta, ligero: '1', ...uidQuery }, 7000),
          this.invokeInternal(this.getPanelGerencialMovimientos, req, { fecha: fechaRuta }, 7000),
          this.invokeInternal(this.getResumenPeriodoComercial, req, { periodo, ...uidQuery }, 7000)
        ]);

        return {
          success: true,
          jornada,
          clientes,
          visitas,
          seguimientos,
          rutas,
          actividades,
          clasificaciones,
          movimientos,
          movimientoActivo,
          panelGerencial,
          resumenPeriodo,
          ventas
        };
      })();

      this._bootstrapComercialInFlight.set(inflightKey, workPromise);
      try {
        const payload = await workPromise;
        this._bootstrapComercialCache.set(inflightKey, { ts: Date.now(), payload });
        if (this._bootstrapComercialCache.size > 40) {
          const oldestKey = this._bootstrapComercialCache.keys().next().value;
          this._bootstrapComercialCache.delete(oldestKey);
        }
        return res.json(payload);
      } finally {
        this._bootstrapComercialInFlight.delete(inflightKey);
      }
    } catch (err) {
      console.error('[getBootstrapComercial Error]:', err);
      return res.status(500).json({ error: err.message || 'Error en bootstrap comercial.' });
    }
  }

  /**
   * GET /api/campo/bootstrap-gerencial
   * Consolida en una sola petición los 11 bloques de datos de ControlGerencial.jsx
   * respetando exactamente el contrato esperado por el frontend.
   */
  async getBootstrapGerencial(req, res) {
    try {
      const fecha = req.query.fecha || '';
      const inflightKey = `${req.user?.id || 'anon'}:${fecha}`;
      if (!this._bootstrapGerencialInFlight) {
        this._bootstrapGerencialInFlight = new Map();
      }
      if (!this._bootstrapGerencialCache) {
        this._bootstrapGerencialCache = new Map();
      }
      const cachedGer = this._bootstrapGerencialCache.get(inflightKey);
      if (cachedGer && (Date.now() - cachedGer.ts) < 15000) {
        return res.json(cachedGer.payload);
      }
      if (this._bootstrapGerencialInFlight.has(inflightKey)) {
        const sharedPayload = await this._bootstrapGerencialInFlight.get(inflightKey);
        return res.json(sharedPayload);
      }

      const workPromise = (async () => {
        // Ejecutar en 3 lotes rápidos con límite de 7s por subconsulta (máx. ~21s, bajo el timeout de Render)
        const [comerciales, tracking, panel] = await Promise.all([
          this.invokeInternal(this.getComercialesEnCampo, req, {}, 7000),
          this.invokeInternal(this.getUltimasUbicaciones, req, {}, 7000),
          this.invokeInternal(this.getPanelOperativo, req, {}, 7000)
        ]);

        const [actividades, rutas, visitas, historialVisitas] = await Promise.all([
          this.invokeInternal(this.getActividades, req, {}, 7000),
          this.invokeInternal(this.getRutasAsignadas, req, {}, 7000),
          this.invokeInternal(this.getAgenda, req, fecha ? { fecha } : {}, 7000),
          this.invokeInternal(this.getHistorialVisitas, req, {}, 7000)
        ]);

        const [cotizaciones, ventas, clientes, novedades, informesSemanales] = await Promise.all([
          this.invokeInternal(this.getCotizacionesExternas, req, {}, 7000),
          this.invokeInternal(this.getVentasExternas, req, {}, 7000),
          this.invokeInternal(this.getClientesExternos, req, {}, 7000),
          this.invokeInternal(this.getNovedadesComercial, req, {}, 7000),
          this.invokeInternal(this.getInformesSemanales, req, { resumen: '1' }, 7000)
        ]);

        return {
          success: true,
          comerciales,
          tracking,
          panel,
          actividades,
          rutas,
          visitas,
          historialVisitas,
          cotizaciones,
          ventas,
          clientes,
          novedades,
          informesSemanales
        };
      })();

      this._bootstrapGerencialInFlight.set(inflightKey, workPromise);
      try {
        const payload = await workPromise;
        this._bootstrapGerencialCache.set(inflightKey, { ts: Date.now(), payload });
        if (this._bootstrapGerencialCache.size > 30) {
          const oldestKey = this._bootstrapGerencialCache.keys().next().value;
          this._bootstrapGerencialCache.delete(oldestKey);
        }
        return res.json(payload);
      } finally {
        this._bootstrapGerencialInFlight.delete(inflightKey);
      }
    } catch (err) {
      console.error('[getBootstrapGerencial Error]:', err);
      return res.status(500).json({ error: err.message || 'Error en bootstrap gerencial.' });
    }
  }
}

module.exports = new CampoController();

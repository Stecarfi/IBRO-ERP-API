const prisma = require('../../prisma');
const geofenceService = require('./geofence.service');

class VisitasService {
  /**
   * Agenda una nueva visita para un cliente existente o prospecto
   */
  async programarVisita(usuarioId, data) {
    const {
      clienteId,
      clienteExternoId: reqClienteExternoId,
      prospectoId,
      tipoVisita = 'Comercial Prospeccion',
      fechaProgramada,
      horaEstimada = '09:00',
      compromisos = ''
    } = data;

    let resolvedClienteId = clienteId || null;
    let resolvedClienteExternoId = reqClienteExternoId || null;

    if (clienteId && !resolvedClienteExternoId) {
      const esExt = await prisma.clienteExternoCampo.findUnique({ where: { id: clienteId } });
      if (esExt) {
        resolvedClienteExternoId = clienteId;
        resolvedClienteId = null;
      }
    }

    const count = await prisma.visitaCampo.count();
    const codigo = `VIS-${String(count + 1).padStart(5, '0')}`;

    // Asociar a jornada activa si existe hoy
    const jornadaHoy = await prisma.jornadaLaboral.findFirst({
      where: {
        usuarioId,
        estado: { in: ['Iniciada', 'En Pausa'] }
      },
      orderBy: { horaInicio: 'desc' }
    });

    const visita = await prisma.visitaCampo.create({
      data: {
        codigo,
        usuarioId,
        jornadaId: jornadaHoy?.id || null,
        clienteId: resolvedClienteId,
        clienteExternoId: resolvedClienteExternoId,
        prospectoId: prospectoId || null,
        tipoVisita,
        estado: 'Programada',
        fechaProgramada: new Date(fechaProgramada),
        horaEstimada,
        compromisos,
        evidencias: Array.isArray(data.evidencias || data.adjuntos) ? (data.evidencias || data.adjuntos) : []
      },
      include: {
        cliente: true,
        clienteExterno: true,
        prospecto: true
      }
    });

    return visita;
  }

  /**
   * Obtiene la agenda de visitas del día para el usuario o para todo el equipo si es Delegado
   */
  async getAgendaUsuario(usuarioId, fechaStr, esDelegado = false) {
    const where = {};
    if (usuarioId && usuarioId !== 'TODOS') {
      where.usuarioId = usuarioId;
    } else if (!esDelegado && usuarioId) {
      where.usuarioId = usuarioId;
    }

    if (fechaStr && fechaStr !== 'TODAS') {
      const datePart = fechaStr.includes('T') ? fechaStr.split('T')[0] : fechaStr;
      const startOfDay = new Date(`${datePart}T00:00:00-05:00`);
      const endOfDay = new Date(`${datePart}T23:59:59.999-05:00`);
      where.OR = [
        { fechaProgramada: { gte: startOfDay, lte: endOfDay } },
        { checkInHora: { gte: startOfDay, lte: endOfDay } },
        { createdAt: { gte: startOfDay, lte: endOfDay } }
      ];
    }

    const CLIENTE_VISITA_SELECT = { id: true, doc: true, nom: true, direccion: true, tel: true, ciudad: true };
    const COTIZACION_VISITA_SELECT = { id: true, numCotizacion: true, total: true, fecha: true };
    const VENTA_VISITA_SELECT = { id: true, numPedido: true, total: true, fecha: true };

    const visitas = await prisma.visitaCampo.findMany({
      where,
      include: {
        usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } },
        cliente: { select: CLIENTE_VISITA_SELECT },
        clienteExterno: true,
        prospecto: true,
        cotizacion: { select: COTIZACION_VISITA_SELECT },
        venta: { select: VENTA_VISITA_SELECT }
      },
      orderBy: [
        { checkInHora: 'desc' },
        { fechaProgramada: 'desc' },
        { createdAt: 'desc' }
      ],
      take: 200
    });

    return visitas.map(v => {
      const nombreLugar = v.resultadoResumen || v.clienteExterno?.nombre || v.cliente?.nom || v.prospecto?.nombreComercial || 'Cliente en Terreno';
      return {
        ...v,
        lugar: nombreLugar,
        clienteNombre: nombreLugar
      };
    });
  }

  /**
   * Consulta auditora completa del historial de visitas con filtros
   */
  async getHistorialVisitas(filtros = {}) {
    const { usuarioId, fechaDesde, fechaHasta, estado, resultadoVisita, search } = filtros;
    const where = {};

    if (usuarioId && usuarioId !== 'TODOS') {
      where.usuarioId = usuarioId;
    }

    if (estado && estado !== 'TODOS') {
      where.estado = estado;
    }

    if (resultadoVisita && resultadoVisita !== 'TODOS') {
      where.resultadoVisita = resultadoVisita;
    }

    if (fechaDesde || fechaHasta) {
      const start = fechaDesde ? new Date(`${fechaDesde}T00:00:00.000Z`) : null;
      const end = fechaHasta ? new Date(new Date(`${fechaHasta}T23:59:59.999Z`).getTime() + 6 * 3600 * 1000) : null;
      where.OR = [];
      if (start && end) {
        where.OR.push(
          { fechaProgramada: { gte: start, lte: end } },
          { checkInHora: { gte: start, lte: end } },
          { createdAt: { gte: start, lte: end } }
        );
      } else if (start) {
        where.OR.push(
          { fechaProgramada: { gte: start } },
          { checkInHora: { gte: start } },
          { createdAt: { gte: start } }
        );
      } else if (end) {
        where.OR.push(
          { fechaProgramada: { lte: end } },
          { checkInHora: { lte: end } },
          { createdAt: { lte: end } }
        );
      }
    }

    if (search && search.trim()) {
      const q = search.trim();
      const searchConditions = [
        { codigo: { contains: q, mode: 'insensitive' } },
        { clienteExterno: { nombre: { contains: q, mode: 'insensitive' } } },
        { cliente: { nom: { contains: q, mode: 'insensitive' } } },
        { prospecto: { nombreComercial: { contains: q, mode: 'insensitive' } } },
        { observaciones: { contains: q, mode: 'insensitive' } },
        { resultadoResumen: { contains: q, mode: 'insensitive' } }
      ];
      if (where.OR && where.OR.length > 0) {
        where.AND = [{ OR: searchConditions }];
      } else {
        where.OR = searchConditions;
      }
    }

    const CLIENTE_VISITA_SELECT = { id: true, doc: true, nom: true, direccion: true, tel: true, ciudad: true };
    const COTIZACION_VISITA_SELECT = { id: true, numCotizacion: true, total: true, fecha: true };
    const VENTA_VISITA_SELECT = { id: true, numPedido: true, total: true, fecha: true };

    return prisma.visitaCampo.findMany({
      where,
      include: {
        usuario: { select: { id: true, nombre: true, apellido: true, user: true, cargo: true } },
        cliente: { select: CLIENTE_VISITA_SELECT },
        clienteExterno: true,
        prospecto: true,
        cotizacion: { select: COTIZACION_VISITA_SELECT },
        venta: { select: VENTA_VISITA_SELECT }
      },
      orderBy: { createdAt: 'desc' },
      take: 200
    });
  }

  /**
   * Check-In geoverificado al llegar al destino
   */
  async checkIn(usuarioId, data, io = null) {
    const { visitaId, lat, lng, precision, foto, bateria } = data;

    const visita = await prisma.visitaCampo.findUnique({
      where: { id: visitaId },
      include: { cliente: true, clienteExterno: true, prospecto: true }
    });

    if (!visita || visita.usuarioId !== usuarioId) {
      return { success: false, error: 'Visita no encontrada o no pertenece al usuario' };
    }

    // Determinar coordenadas objetivo del cliente o prospecto
    let targetLat = null;
    let targetLng = null;

    if (visita.cliente && visita.cliente.lat && visita.cliente.lng) {
      targetLat = visita.cliente.lat;
      targetLng = visita.cliente.lng;
    } else if (visita.clienteExterno && visita.clienteExterno.lat && visita.clienteExterno.lng) {
      targetLat = visita.clienteExterno.lat;
      targetLng = visita.clienteExterno.lng;
    } else if (visita.prospecto && visita.prospecto.lat && visita.prospecto.lng) {
      targetLat = visita.prospecto.lat;
      targetLng = visita.prospecto.lng;
    }

    let distanciaM = 0;
    if (targetLat && targetLng) {
      distanciaM = geofenceService.calcularDistanciaMetros(
        parseFloat(lat),
        parseFloat(lng),
        parseFloat(targetLat),
        parseFloat(targetLng)
      );
    }

    const checkInHora = new Date();

    // Asociar a la jornada laboral activa actual si no la tenía
    const jornadaActiva = await prisma.jornadaLaboral.findFirst({
      where: {
        usuarioId,
        estado: { in: ['Iniciada', 'En Pausa'] }
      },
      orderBy: { horaInicio: 'desc' }
    });

    const visitaActualizada = await prisma.visitaCampo.update({
      where: { id: visitaId },
      data: {
        estado: 'En Curso',
        jornadaId: visita.jornadaId || jornadaActiva?.id || null,
        checkInHora,
        checkInLat: parseFloat(lat),
        checkInLng: parseFloat(lng),
        checkInPrecision: precision ? parseFloat(precision) : null,
        checkInDistanciaM: distanciaM,
        checkInFoto: foto || null
      },
      include: {
        cliente: true,
        clienteExterno: true,
        prospecto: true
      }
    });

    // Notificar en vivo al mapa gerencial
    if (io) {
      io.emit('CAMPO_CHECKIN_EVENT', {
        visitaId,
        usuarioId,
        clienteNombre: visita.clienteExterno?.nombre || visita.cliente?.nom || visita.prospecto?.nombreComercial || 'Cliente',
        lat: parseFloat(lat),
        lng: parseFloat(lng),
        distanciaM,
        alertaDesviacion: distanciaM > 100,
        hora: checkInHora.toISOString()
      });
    }

    return {
      success: true,
      visita: visitaActualizada,
      alertaDesviacion: distanciaM > 100,
      distanciaMetros: distanciaM
    };
  }

  /**
   * Check-Out de la visita con balance de compromisos y firmas
   */
  async checkOut(usuarioId, data, io = null) {
    const {
      visitaId,
      lat,
      lng,
      resultadoResumen,
      resultadoVisita,
      observaciones,
      actividadesRealizadas,
      hallazgos,
      compromisosAdquiridos,
      situacionesObservadas,
      recomendaciones,
      proximaActividad,
      compromisos = '',
      proximaVisita = null,
      contactoAtendio = '',
      firmaCliente = null,
      evidencias = [],
      motivoNoEfectiva = null,
      cotizacionId = null,
      ventaId = null
    } = data;

    const obsText = (observaciones || resultadoResumen || '').trim();
    if (!obsText) {
      return {
        success: false,
        error: 'Las observaciones son obligatorias para finalizar la visita. Registre las actividades realizadas, hallazgos, compromisos o recomendaciones.'
      };
    }

    const visita = await prisma.visitaCampo.findUnique({ where: { id: visitaId } });
    if (!visita || visita.usuarioId !== usuarioId) {
      return { success: false, error: 'Visita no encontrada o no pertenece al usuario' };
    }

    const checkOutHora = new Date();
    const inicio = visita.checkInHora ? new Date(visita.checkInHora) : checkOutHora;
    const duracionMin = Math.max(1, Math.round((checkOutHora - inicio) / 60000));

    const estadoFinal = motivoNoEfectiva ? 'No Efectiva' : 'Realizada';
    const resultadoFinal = resultadoVisita || (motivoNoEfectiva ? 'Cliente no encontrado' : 'Visita realizada exitosamente');

    const visitaFinalizada = await prisma.visitaCampo.update({
      where: { id: visitaId },
      data: {
        estado: estadoFinal,
        checkOutHora,
        checkOutLat: parseFloat(lat),
        checkOutLng: parseFloat(lng),
        duracionMin,
        resultadoResumen: obsText,
        resultadoVisita: resultadoFinal,
        observaciones: obsText,
        actividadesRealizadas: actividadesRealizadas || null,
        hallazgos: hallazgos || null,
        compromisosAdquiridos: compromisosAdquiridos || compromisos || null,
        situacionesObservadas: situacionesObservadas || null,
        recomendaciones: recomendaciones || null,
        compromisos: compromisosAdquiridos || compromisos,
        proximaVisita: proximaVisita ? new Date(proximaVisita) : null,
        contactoAtendio,
        firmaCliente,
        evidencias: Array.isArray(evidencias) ? evidencias : [],
        motivoNoEfectiva,
        cotizacionId,
        ventaId
      },
      include: {
        cliente: true,
        prospecto: true
      }
    });

    // Registrar historial de seguimiento permanente
    try {
      await prisma.seguimientoCampo.create({
        data: {
          visitaId,
          clienteId: visita.clienteId,
          clienteExternoId: visita.clienteExternoId,
          prospectoId: visita.prospectoId,
          usuarioId,
          resultado: resultadoFinal,
          observaciones: obsText,
          compromisos: compromisosAdquiridos || compromisos || null,
          proximaActividad: proximaActividad || null,
          fechaProgramada: proximaVisita ? new Date(proximaVisita) : null,
          evidencias: Array.isArray(evidencias) ? evidencias : []
        }
      });
    } catch (segErr) {
      console.warn('[Seguimiento Auto Error]', segErr.message);
    }

    // Si generó próxima visita sugerida, agendarla automáticamente
    if (proximaVisita) {
      const count = await prisma.visitaCampo.count();
      await prisma.visitaCampo.create({
        data: {
          codigo: `VIS-${String(count + 1).padStart(5, '0')}`,
          usuarioId,
          clienteId: visita.clienteId,
          clienteExternoId: visita.clienteExternoId,
          prospectoId: visita.prospectoId,
          tipoVisita: 'Comercial Seguimiento',
          estado: 'Programada',
          fechaProgramada: new Date(proximaVisita),
          compromisos: `Seguimiento automático pactado en visita ${visita.codigo}: ${compromisos}`
        }
      });
    }

    if (io) {
      io.emit('CAMPO_CHECKOUT_EVENT', {
        visitaId,
        usuarioId,
        duracionMin,
        estado: estadoFinal
      });
    }

    return { success: true, visita: visitaFinalizada };
  }

  /**
   * Registro rápido de prospecto en campo
   */
  async crearProspecto(usuarioId, data) {
    const count = await prisma.prospectoCampo.count();
    const codigo = `PROS-${String(count + 1).padStart(5, '0')}`;

    const prospecto = await prisma.prospectoCampo.create({
      data: {
        codigo,
        nombreComercial: data.nombreComercial,
        razonSocial: data.razonSocial || null,
        nitRut: data.nitRut || null,
        contactoNombre: data.contactoNombre,
        contactoTelefono: data.contactoTelefono,
        contactoCorreo: data.contactoCorreo || null,
        direccion: data.direccion,
        barrio: data.barrio || null,
        ciudad: data.ciudad || 'Barranquilla',
        lat: parseFloat(data.lat),
        lng: parseFloat(data.lng),
        origen: data.origen || 'En Frio / Puerta a Puerta',
        interesDetalle: data.interesDetalle || null,
        presupuestoEst: data.presupuestoEst ? parseFloat(data.presupuestoEst) : 0,
        probabilidadPct: data.probabilidadPct ? parseInt(data.probabilidadPct) : 20,
        creadoPorId: usuarioId
      }
    });

    return prospecto;
  }

  /**
   * Convierte un prospecto a Cliente formal del ERP
   */
  async convertirACliente(prospectoId, usuarioId) {
    const prospecto = await prisma.prospectoCampo.findUnique({ where: { id: prospectoId } });
    if (!prospecto) throw new Error('Prospecto no encontrado');

    const nit = prospecto.nitRut || `NIT-${Date.now().toString().slice(-8)}`;
    const nuevoCliente = await prisma.cliente.create({
      data: {
        id: `cli_${Date.now()}`,
        doc_tipo: 'NIT',
        doc: nit,
        nom: prospecto.nombreComercial,
        tipo_cliente: 'Comercial',
        tel: prospecto.contactoTelefono,
        correo: prospecto.contactoCorreo || 'comercial@campo.com',
        direccion: prospecto.direccion,
        barrio: prospecto.barrio,
        ciudad: prospecto.ciudad,
        contactoComercial: prospecto.contactoNombre,
        owner: usuarioId
      }
    });

    await prisma.prospectoCampo.update({
      where: { id: prospectoId },
      data: {
        etapa: 'Cerrado Ganado',
        clienteId: nuevoCliente.id
      }
    });

    return nuevoCliente;
  }
}

module.exports = new VisitasService();

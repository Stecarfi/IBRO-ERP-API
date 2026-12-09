/**
 * Generadores seguros de códigos únicos para Operaciones en Campo.
 * Evitan colisiones de unique constraint cuando se han eliminado registros previos
 * (donde `count() + 1` chocaba con códigos existentes).
 */

async function nextClienteExternoCodigo(dbClient) {
  const rows = await dbClient.clienteExternoCampo.findMany({
    where: { codigo: { startsWith: 'CLEX-' } },
    select: { codigo: true }
  });

  let maxNum = 0;
  for (const row of rows) {
    const match = String(row.codigo || '').match(/^CLEX-(\d+)$/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }

  return `CLEX-${String(maxNum + 1).padStart(5, '0')}`;
}

async function ensureUniqueCotizacionExternaCodigo(dbClient, desiredCodigo, currentId = null) {
  const base = String(desiredCodigo || '').trim();
  if (base) {
    const conflict = await dbClient.cotizacionExternaCampo.findFirst({
      where: {
        codigo: base,
        ...(currentId ? { id: { not: String(currentId) } } : {})
      },
      select: { id: true }
    });
    if (!conflict) return base;
  }

  const rows = await dbClient.cotizacionExternaCampo.findMany({
    where: { codigo: { startsWith: 'EXT-COT-' } },
    select: { codigo: true }
  });

  let maxNum = 0;
  for (const row of rows) {
    const match = String(row.codigo || '').match(/^EXT-COT-(\d+)$/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }

  return `EXT-COT-${String(maxNum + 1).padStart(4, '0')}`;
}

module.exports = {
  nextClienteExternoCodigo,
  ensureUniqueCotizacionExternaCodigo
};

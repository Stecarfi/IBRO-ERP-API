const test = require('node:test');
const assert = require('node:assert/strict');
const {
  nextClienteExternoCodigo,
  ensureUniqueCotizacionExternaCodigo
} = require('../src/utils/campoCodeGenerator');

test('nextClienteExternoCodigo computes max + 1 even when earlier records were deleted', async () => {
  const mockDb = {
    clienteExternoCampo: {
      findMany: async () => [
        { codigo: 'CLEX-00003' },
        { codigo: 'CLEX-00004' },
        { codigo: 'CLEX-00005' },
        { codigo: 'CLEX-00006' }
      ]
    }
  };
  const next = await nextClienteExternoCodigo(mockDb);
  assert.equal(next, 'CLEX-00007');
});

test('ensureUniqueCotizacionExternaCodigo preserves non-conflicting code and bumps conflicting code', async () => {
  const mockDbNoConflict = {
    cotizacionExternaCampo: {
      findFirst: async () => null
    }
  };
  assert.equal(await ensureUniqueCotizacionExternaCodigo(mockDbNoConflict, 'EXT-COT-0007'), 'EXT-COT-0007');

  const mockDbConflict = {
    cotizacionExternaCampo: {
      findFirst: async () => ({ id: 'other-id' }),
      findMany: async () => [
        { codigo: 'EXT-COT-0004' },
        { codigo: 'EXT-COT-0007' }
      ]
    }
  };
  assert.equal(await ensureUniqueCotizacionExternaCodigo(mockDbConflict, 'EXT-COT-0007', 'new-id'), 'EXT-COT-0008');
});

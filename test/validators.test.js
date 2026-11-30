const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSyncPayload } = require('../src/validators');

test('validateSyncPayload does not crash on Zod v4 warnings (issues instead of errors)', () => {
  const result = validateSyncPayload({
    clientes: { upserted: [{ id: 123, nom: '' }] },
    inventario: { upserted: [{ id: 'inv_1', cod: '', nom: 'Equipo', cant: 'abc' }] },
    ventas: { upserted: [{ id: 'v_1', total: null }] }
  });
  assert.equal(result.success, true);
});

test('validateSyncPayload throws on invalid root payload', () => {
  assert.throws(() => validateSyncPayload(null), /Estructura de payload/);
});

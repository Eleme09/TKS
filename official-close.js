'use strict';

const { getQuincenaHistory } = require('./chaturbate-lib');

function officialOrTracked(official, tracked) {
  return Number.isSafeInteger(official) && official >= 0 ? official : tracked;
}

function validateOfficialClose(input, now = Date.now()) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const previousPeriods = getQuincenaHistory(6, now).slice(1);
  const period = previousPeriods.find(p => p.startDate === body.periodStart);
  if (!period) return { error: 'Selecciona una quincena cerrada del historial.' };
  const validTokens = n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647;
  const evidence = typeof body.evidence === 'string' ? body.evidence.trim() : '';
  if (!validTokens(body.officialTokens) || !validTokens(body.expectedTracked) ||
      evidence.length < 3 || evidence.length > 160) {
    return { error: 'Indica el total oficial en tokens y una referencia al comprobante.' };
  }
  if (body.confirm !== true) return { error: 'Confirma que el total corresponde solo a Chaturbate y a esta quincena completa.' };
  return { period, officialTokens: body.officialTokens, expectedTracked: body.expectedTracked, evidence };
}

// La fuente oficial se guarda una sola vez. Si dos operadores confirman a
// la vez, la restricción única serializa la decisión; el segundo nunca pisa
// el importe del primero. Volver a enviar el mismo total es idempotente.
async function reconcileOfficialClose({ record, expectedTracked, readOfficial, readTracked, insertOfficial }) {
  const checkExisting = existing => existing.official_tokens === record.official_tokens
    ? { status: 200, already: true }
    : { status: 409, error: 'La quincena ya tiene otro total oficial. No se sobrescribió.' };
  const previous = await readOfficial(record);
  if (previous) return checkExisting(previous);
  const tracked = await readTracked();
  if (tracked !== expectedTracked) {
    return { status: 409, error: 'El estimado cambió. Actualiza el desprendible y vuelve a comparar.' };
  }
  if (await insertOfficial({ ...record, tracked_tokens: tracked })) return { status: 200, already: false };
  const winner = await readOfficial(record);
  if (winner) return checkExisting(winner);
  throw new Error('El guardado no se pudo verificar');
}

module.exports = { officialOrTracked, validateOfficialClose, reconcileOfficialClose };

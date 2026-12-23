'use strict';

const { hashSecret } = require('./lib');
const ADMIN_ROTATION_SALT_PREFIX = 'tfv2_';

function makeAdminPasswordChange({ findAdmin, replaceHash, now = Date.now }) {
  const attempts = new Map();
  const windowMs = 15 * 60 * 1000;
  return async function changeAdminPassword(actor, body, verifyActor) {
    const { username, adminPassword, newPassword, confirmPassword } = body || {};
    if (typeof username !== 'string' || !/^[a-z0-9_.]{1,128}$/.test(username.trim().toLowerCase())
      || typeof adminPassword !== 'string' || !adminPassword || adminPassword.length > 256
      || typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256
      || newPassword !== confirmPassword || newPassword === adminPassword) {
      return { status: 400, error: 'Verifica el usuario y que la nueva contraseña sea distinta, coincida y tenga entre 8 y 256 caracteres.' };
    }
    const target = username.trim().toLowerCase();
    const time = now();
    for (const [key, entry] of attempts) if (entry.until <= time) attempts.delete(key);
    const entry = attempts.get(actor) || { count: 0, until: time + windowMs };
    if (entry.count >= 8) return { status: 429, error: 'Demasiados intentos. Espera unos minutos.' };
    entry.count += 1;
    attempts.set(actor, entry);
    try {
      if (!(await verifyActor(adminPassword))) {
        return { status: 403, error: 'La contraseña de tu cuenta de TKS no es correcta.' };
      }
      const admin = await findAdmin(target);
      if (!admin) return { status: 404, error: 'No se encontró ese usuario administrador de Tienda.' };
      if (!(await replaceHash(admin, hashSecret(newPassword, ADMIN_ROTATION_SALT_PREFIX)))) {
        return { status: 409, error: 'La cuenta cambió mientras guardabas. Revisa los datos e inténtalo nuevamente.' };
      }
      return { status: 200, username: target };
    } catch {
      return { status: 503, error: 'No se pudo guardar la contraseña de Tienda. Inténtalo nuevamente.' };
    }
  };
}

module.exports = { makeAdminPasswordChange, ADMIN_ROTATION_SALT_PREFIX };

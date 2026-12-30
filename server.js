// Chaturbate token tracker — backend con persistencia real en Supabase.
// Escucha la Events API oficial server-side (sin problema de CORS) y guarda
// cada tip / evento de transmision en Postgres, para que el historial
// sobreviva reinicios y redespliegues (a diferencia de un archivo local).

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const webpush = require('web-push');
const nodemailer = require('nodemailer');
const {
  getQuincena, getQuincenaHistory, stripchatQuincenaWindow, sanitizeUsername,
  hashPassword, verifyPassword, resolveChaturbateTokens,
  isNearChaturbateCashout, parseChaturbateTransactionsCsv,
  sumChaturbateCsvEarningsForPeriod,
  studioDateStr, studioTimeStr, studioScheduledMs, studioWallToMs, studioQuincenaRange, previousAttendancePeriod, pickWorkDate,
  ARRIVAL_KINDS, isArrivalOffSchedule, expectedExitMs, applyExtraReference,
  EARLY_EXIT_CHARGE_ENABLED, isStudioSunday, setSundayKindOverrides, sundayKindOverride, resolveCorrectionEntryMs, findBroadcastEarlyExit, computeLateMinutes, sumLateMinutes, sumEarlyExitMinutes, computeEarlyExitMinutes, lateDebtHours, lateDebtCop, lateDebtCopCapped,
  ATTENDANCE_SHIFTS, normalizeClock, shiftById, shiftFromTimes, shiftLabel,
  SHIFT_NO_SHOW_LIMIT, isShiftClaimBlocked,
  isHttpStatusApiError, API_ERROR_BURST_WINDOW_MS, API_ERROR_BURST_THRESHOLD, evaluateApiErrorBurst,
  studioInstantAfter, shiftDurationMinutes, computeBroadcastSummary, classifyBroadcastColor,
  resolveOwesAlertMessage,
  DEFAULT_OWES_ALERT_MESSAGE,
  isAttendanceDemoSession, ATTENDANCE_DEMO_USERNAME,
} = require('./chaturbate-lib');
const { officialOrTracked, validateOfficialClose, reconcileOfficialClose } = require('./official-close');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const EVENTS_BASE = 'https://eventsapi.chaturbate.com/events/';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
// Clave de servicio (solo en el servidor, nunca en el navegador). Si está
// puesta, el servidor la usa y las tablas cb_* dejan de depender del rol anon.
// Sin ella, sigue funcionando con la anon de siempre (comportamiento anterior).
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const SUPABASE_API_KEY = SUPABASE_SERVICE_KEY || SUPABASE_ANON_KEY;
const OFFICIAL_CLOSES_ENABLED = process.env.TKS_OFFICIAL_CLOSES_ENABLED === '1' && !!SUPABASE_SERVICE_KEY;
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SESSION_SECRET) {
  console.error('Faltan variables de entorno (SUPABASE_URL, SUPABASE_ANON_KEY, SESSION_SECRET). Revisa env.bat (local) o las Environment Variables en Render.');
  process.exit(1);
}

// Notificaciones push: opcionales. Si faltan las llaves VAPID, el servidor sigue
// funcionando normal, solo que sin poder mandar notificaciones al celular.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT;
const PUSH_ENABLED = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT);
if (PUSH_ENABLED) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.log('Notificaciones push desactivadas (faltan VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY o VAPID_SUBJECT).');
}

// Respaldo por correo para las alertas realmente graves (caida de conexion,
// error de API), independiente de si el push llega o no al celular del
// administrador — el push por si solo puede fallar en silencio (ej. iOS
// revoca la suscripcion sin avisar), y ese es justo el caso donde mas
// importa enterarse. Opcional: sin GMAIL_USER/GMAIL_APP_PASSWORD el
// servidor sigue funcionando normal, solo sin este respaldo (mismo patron
// que VAPID/STRIPCHAT). GMAIL_APP_PASSWORD es una "contraseña de
// aplicacion" generada en myaccount.google.com/apppasswords, no la
// contraseña normal de la cuenta.
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const EMAIL_ALERT_ENABLED = !!(GMAIL_USER && GMAIL_APP_PASSWORD);
const ALERT_EMAIL_TO = 'menajeiner@gmail.com';
let emailTransporter = null;
if (EMAIL_ALERT_ENABLED) {
  emailTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });
} else {
  console.log('Respaldo de alertas por correo desactivado (faltan GMAIL_USER o GMAIL_APP_PASSWORD).');
}

// Fire-and-forget, sin reintentos — es un respaldo de aviso, no dinero. No
// debe frenar ni tumbar al llamador si Gmail falla o no esta configurado.
async function sendAlertEmail(subject, body) {
  if (!EMAIL_ALERT_ENABLED) return;
  try {
    await emailTransporter.sendMail({
      from: GMAIL_USER,
      to: ALERT_EMAIL_TO,
      subject: 'Placer Studios — ' + subject,
      text: body,
    });
  } catch (e) {
    console.error('No se pudo mandar el correo de respaldo:', e.message);
  }
}
// Integracion con la Studio API oficial de Stripchat: opcional. Si faltan las
// dos variables, el servidor sigue funcionando normal, solo que sin traer los
// tokens de Stripchat solos (el formulario manual de pegar/procesar sigue
// funcionando siempre, con o sin esto).
const STRIPCHAT_API_KEY = process.env.STRIPCHAT_API_KEY;
const STRIPCHAT_STUDIO_USERNAME = process.env.STRIPCHAT_STUDIO_USERNAME;
const STRIPCHAT_ENABLED = !!(STRIPCHAT_API_KEY && STRIPCHAT_STUDIO_USERNAME);
const STRIPCHAT_BASE = 'https://stripchat.com';
const STRIPCHAT_POLL_INTERVAL_MS = 10 * 60 * 1000; // 10 minutos

// Chaturbate Stats API (oficial, con token propio de cada modelo — no es
// login, es el mismo tipo de credencial que el Events API Token). Solo trae
// token_balance, no un desglose, pero el balance sube con CUALQUIER ingreso
// (propina, privado, spy, fan club, contenido) y Chaturbate le hace un retiro
// automatico diario a cada modelo que deja el balance en $0 — verificado con
// datos reales que la suma de esos retiros diarios coincide exacto con
// "Ganancias del periodo" de la propia Chaturbate. Viendo el balance subir
// entre sondeos (y nunca restando cuando baja, porque bajar = retiro, no
// gasto) se reconstruye el total real completo, 100% automatico, sin login.
const CHATURBATE_STATS_BASE = 'https://chaturbate.com/statsapi/';

// Chaturbate le vacia el balance a 0 a cada modelo una vez al dia (retiro
// automatico). El ultimo valor que se alcance a leer ANTES de ese vaciado es
// el total real del dia, asi que cerca de esa hora se sondea denso en vez de
// cada par de minutos. CHATURBATE_CASHOUT_UTC_HOUR/MINUTE y
// CASHOUT_WINDOW_MINUTES ahora viven en chaturbate-lib.js junto con
// isNearChaturbateCashout — ver el require de arriba para la explicacion de
// por que es 04:30 UTC y no 21:30/23:30.
const BALANCE_TICK_MS = 20 * 1000;          // latido base del sondeo
const BALANCE_NORMAL_EVERY_TICKS = 6;       // fuera de la ventana: cada 2 min
// Dentro de la ventana pre-retiro: cada 60s, NO cada 20s. El 2026-09-04 el
// sondeo cada 20s (6 modelos x 3 consultas/min = 18 req/min) hizo que
// Chaturbate nos devolviera HTTP 403 a todo desde las 04:23 hasta las 04:40 —
// justo encima del corte diario, que es exactamente el momento que la ventana
// densa existe para no perderse. Como la propia API se refresca sola cada 5
// minutos (ver la nota de abajo), sondear cada 20s no aportaba ni un dato
// extra: era solo la forma mas rapida de que nos bloquearan.
const BALANCE_DENSE_EVERY_TICKS = 3;        // en la ventana: cada 60 s
// Cuanto esperar como minimo entre PATCH de last_cursor por modelo en
// pollLoop (ver el comentario junto a sbSaveCursor). Subido de 10s a 60s
// el 2026-10-01: verificado con pg_stat_statements que 10s casi no frenaba
// nada en la practica (el ritmo natural de eventos por modelo ya rondaba
// esa frecuencia, asi que el throttle rara vez llegaba a activarse --
// ~57.000 PATCH/dia con 8 modelos, casi igual a los ~59.000/dia sin
// ningun control de antes de la crisis del 402). 60s sigue siendo un
// margen trivial para el resume-desde-cursor (no hay perdida de dinero
// posible, solo un puñado de eventos ya vistos reenviados, bloqueados por
// el UNIQUE(username, event_id) de cb_tips/cb_broadcast_events) y baja el
// techo real a 1.440/dia/modelo en vez de 8.640/dia/modelo.
// Vuelto a 60 s (2026-11-26): con 5 min el cursor guardado quedaba viejo y
// Chaturbate lo rechazaba (HTTP 400) al reiniciar, dejando las modelos
// desconectadas aunque estuvieran transmitiendo. Ver el log "[online]".
const CURSOR_SAVE_MIN_INTERVAL_MS = 60 * 1000;

// Eventos sin valor de dinero ni de estado: no se guardan en cb_unhandled_events.
const NO_STORE_EVENT_METHODS = new Set([
  'userEnter', 'userLeave', 'chatMessage', 'follow', 'unfollow', 'roomSubjectChange',
]);
// Si la API contesta 403/429 (limite de consultas), dejar de insistir por un
// rato en vez de seguir golpeando: ese dia se siguio consultando en vano
// durante 17 minutos, lo que probablemente estiro el bloqueo.
const BALANCE_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

// Excusas medicas (2026-09-22, fusionado con Justificaciones -- ver
// CLAUDE.md): antes vivian en su propia tabla/tarjeta separada
// (cb_attendance_excuses), duplicando el mismo concepto que una
// justificacion normal ("por que paso algo raro un dia"). Ahora una
// justificacion puede llevar, opcionalmente, un archivo adjunto -- las
// columnas excuse_* de cb_attendance_justifications. El archivo se guarda en
// base64 dentro de la misma fila en vez de en un bucket aparte: para el
// volumen real de esto (una excusa suelta cada tanto, 7 modelos) es mas
// simple y no suma infraestructura nueva. El tope de 2.5 MB existe para que
// la base no se llene con fotos de 12 MP; si alguna vez esto crece mucho, la
// senal para mudarlo a almacenamiento de archivos es el tamaño de esa tabla.
const ATTENDANCE_EXCUSE_MAX_BYTES = Math.round(5 * 1024 * 1024);
// base64 infla ~33%, y ademas viaja dentro de un JSON: se deja margen
// (5 MB reales de archivo ya pesan ~6.7 MB en base64 solo).
const ATTENDANCE_EXCUSE_BODY_LIMIT = 7 * 1024 * 1024;
// Hora de reloj real: \d{2}:\d{2} a secas dejaba pasar cosas como "25:99",
// que Postgres despues rechaza con un 500 poco util para quien la escribio.
const VALID_HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ATTENDANCE_EXCUSE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
// Nota honesta sobre el limite: la Stats API de Chaturbate se refresca sola
// "una vez cada 5 minutos" (su documentacion oficial), asi que sondear cada 20s
// no da mas resolucion real — lo que asegura es leer el valor mas fresco que
// exista justo antes del corte, en vez de arriesgar que el unico sondeo de la
// franja caiga 5 minutos antes del vaciado.

const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
const MIN_PASSWORD_LENGTH = 8;
const SB_HEADERS = {
  apikey: SUPABASE_API_KEY,
  Authorization: 'Bearer ' + SUPABASE_API_KEY,
  'Content-Type': 'application/json',
};

// PostgREST tapa cada respuesta a 1000 filas por defecto y lo hace en
// silencio (200/206, sin error) -- confirmado 2026-09-11 pidiendo
// "Range: 0-99999" a la API real de este proyecto y recibiendo de vuelta
// solo 1000 filas ("content-range: 0-999/4767"). Cualquier consulta que
// traiga TODAS las modelos de una quincena entera (miles de propinas/ticks
// combinados) puede superar eso, y de hecho lo hacia: era la causa real del
// bug Desprendibles-vs-Modelos con numeros de tokens distintos para la misma
// quincena (ver CLAUDE.md). Este helper pagina con el header Range hasta
// traer todo -- usarlo en cualquier fetch de varias modelos a la vez que no
// venga ya acotado por username (las consultas de un solo usuario rara vez
// se acercan a 1000 filas, pero si alguna llega a ese volumen tambien lo
// necesita).
async function sbFetchAllRows(table, qs) {
  const rows = [];
  let offset = 0;
  const pageSize = 1000;
  for (;;) {
    const r = await fetch(SUPABASE_URL + '/rest/v1/' + table + qs, {
      headers: Object.assign({}, SB_HEADERS, { 'Range-Unit': 'items', Range: offset + '-' + (offset + pageSize - 1) }),
    });
    // Antes devolvia lo que llevara (a veces []) si una pagina fallaba: un
    // total de tokens cortado en silencio terminaba mostrado (y cacheado)
    // como el pago real. Ahora falla fuerte para que el endpoint responda
    // 500 en vez de un numero menor.
    if (!r.ok) throw new Error('Supabase ' + table + ' respondio HTTP ' + r.status);
    const page = await r.json();
    rows.push(...page);
    if (page.length < pageSize) return rows;
    offset += pageSize;
  }
}

// Lectura de una tabla que alimenta un pago: si Supabase falla, lanzar en vez
// de devolver [] (un [] se veria como "esta modelo gano 0" y quedaria cacheado
// en /api/models o mostrado en /api/payslips como pago real).
async function sbFetchMoneyRows(table, qs) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/' + table + qs, { headers: SB_HEADERS });
  if (!r.ok) throw new Error('Supabase ' + table + ' respondio HTTP ' + r.status);
  return r.json();
}

// Fuente de tipo de cambio USD -> moneda local. Cambia CURRENCY si hace falta.
const CURRENCY = 'COP';
const RATE_CACHE_MS = 5 * 60 * 1000;
let rateCache = { rate: null, marketRate: null, updatedAt: 0, error: null };

// Tarifa de pago a la modelo: USD por token.
const PAYOUT_RATE_USD_PER_TOKEN = 0.023;

// Tarifa del ESTUDIO (lo que el estudio recibe por token, distinto de lo que
// el estudio le paga a cada modelo): USD por token. Pedido explicito del
// usuario 2026-09-09 — usada UNICAMENTE en el resumen agregado
// "Desprendible del estudio" (RESUMEN DEL ESTUDIO, admin+ceo), nunca en el
// desprendible individual de una modelo (ese sigue en PAYOUT_RATE_USD_PER_TOKEN).
const STUDIO_PAYOUT_RATE_USD_PER_TOKEN = 0.05;

// Paxum (con lo que realmente se paga) cambia el dolar mas barato que la tasa
// general del mercado. La diferencia ronda los 200-210 COP; usamos el punto medio.
const PAXUM_SPREAD_COP = 205;

// Cuantos intentos seguidos fallidos (a 5s cada uno) antes de avisar que una
// modelo lleva un rato sin poder conectar, para no avisar por un tropiezo suelto.
const ERROR_ALERT_THRESHOLD = 6;

// Cuantos 401/403/404 SEGUIDOS antes de dar por muerto el tracker de verdad.
// BUG REAL encontrado 2026-10-16: un 401/403/404 mataba el tracker para
// siempre desde el PRIMER intento, sin reintentar -- pero ese mismo dia
// Chaturbate tiro un bache real (503/401/502 alternado) que tumbo a las 8
// modelos a la vez con el MISMO token de siempre, y 7 de las 8 reconectaron
// perfecto con ese mismo token apenas se reinicio el proceso (prueba de que
// el token nunca estuvo invalido, era un bache pasajero del lado de
// Chaturbate). Esto era la causa real detras de "cada quincena toca renovar
// tokens a mano" que el usuario reportaba: la mayoria de esas "muertes" no
// eran tokens vencidos, eran baches que un simple reintento hubiera resuelto
// solo. Ahora un 401/403/404 se trata como cualquier otro error (mismo
// backoff/fresh-url de abajo) hasta completar este umbral de intentos
// seguidos; recien ahi se declara token invalido de verdad y se avisa.
const EVENTS_AUTH_ERROR_DEATH_THRESHOLD = 5;

// Al retomar desde un cursor guardado, cuanto tan viejo puede ser el ultimo
// "start" registrado para todavia confiar en el y marcar a la modelo como en
// linea de una vez (en vez de esperar un evento nuevo). Mas viejo que esto,
// se asume que el "stop" real se perdio en el pasado y no se confia.
const ONLINE_SEED_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 horas

// Cuanto esperar como maximo la respuesta de UN fetch del long-poll de la
// Events API antes de abortarlo y reintentar. La URL ya lleva su propio
// ?timeout=10 (el long-poll de Chaturbate responde solo en <=10s, con o sin
// eventos) pero eso es un parametro que CHATURBATE puede ignorar de su lado
// -- de este lado no habia ningun limite propio. BUG REAL encontrado
// 2026-10-05: sin esto, si la conexion queda a medias (sin error, sin
// respuesta, sin que se cierre el socket), el `await fetch(...)` se cuelga
// PARA SIEMPRE -- no tira excepcion, no entra al backoff, no reintenta
// nunca. Pasó de verdad: conni_f00x, iris_f00x, jax_f00x, pinky_f00x y
// kitty_f00x quedaron asi desde el 2026-10-04 (varias clavadas justo en la
// ventana de corte 04:30 UTC) sin que nada las reconectara, mientras el
// proceso seguia vivo y sin reiniciarse -- sus tokens dejaron de contarse
// en la app mientras seguian ganando en Chaturbate de verdad.
const EVENTS_POLL_TIMEOUT_MS = 30 * 1000;
// Tope para llamadas a APIs externas que no son el long-poll (Stats API de
// Chaturbate, Studio API de Stripchat, tasa de cambio). Sin esto una conexion
// colgada dejaba balancePollRunning en true para siempre (el finally nunca
// llegaba) y el sondeo de balance no volvia a correr.
const EXTERNAL_FETCH_TIMEOUT_MS = 20 * 1000;

// Un tracker en memoria por cada modelo activa. La clave es el username en minúsculas.
// El token vive aquí en memoria Y se guarda en cb_models.token (sbUpsertModel) para poder reconectar tras un reinicio; nunca se escribe a disco.
const trackers = new Map();

// getQuincena, getQuincenaHistory, toDateStr, sanitizeUsername, hashPassword,
// verifyPassword ahora viven en chaturbate-lib.js (funciones puras,
// testeadas ahi mismo con node --test). Ver el require de arriba.

// ---- Sesiones (cookie firmada, sin estado en el servidor) ----

function signSession(payload) {
  const body = { ...payload, exp: Date.now() + SESSION_MAX_AGE_MS };
  const b64 = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(b64).digest('base64url');
  return b64 + '.' + sig;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(b64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString());
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function safeDecode(v) {
  try { return decodeURIComponent(v); } catch (e) { return v; }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = safeDecode(part.slice(idx + 1).trim());
  }
  return out;
}

// Cache corta del session_version actual de cada cuenta, para no consultar
// Supabase en cada request autenticado. Al "cerrar sesiones" el cambio tarda
// hasta SESSION_VERSION_CACHE_MS en notarse en sesiones ya abiertas en otros
// dispositivos, lo cual es aceptable para esta herramienta interna.
const sessionVersionCache = new Map(); // key: type+':'+username -> { version, mustChangePassword, updatedAt }
const SESSION_VERSION_CACHE_MS = 15 * 1000;

async function getSessionAccountInfo(type, username) {
  const key = type + ':' + username;
  const cached = sessionVersionCache.get(key);
  const now = Date.now();
  if (cached && now - cached.updatedAt < SESSION_VERSION_CACHE_MS) return cached;
  const row = type === 'model' ? await sbFindModelAuth(username) : await sbFindAdmin(username);
  if (!row) return null;
  const info = { version: row.session_version || 1, mustChangePassword: !!row.must_change_password, updatedAt: now };
  sessionVersionCache.set(key, info);
  return info;
}

async function getSession(req) {
  const cookies = parseCookies(req);
  const payload = verifySession(cookies.session);
  if (!payload) return null;
  const info = await getSessionAccountInfo(payload.type, payload.username);
  if (!info) return null; // la cuenta ya no existe
  if ((payload.v || 1) < info.version) return null; // sesion cerrada remotamente
  // Admin en "vista de modelo": la app la ve como modelo, pero real_role conserva
  // el permiso de administrador para requireAdmin/requireAdminOrCeo.
  if (payload.view === 'modelo' && payload.role === 'administrador') {
    return { ...payload, real_role: 'administrador', role: 'modelo', must_change_password: info.mustChangePassword };
  }
  return { ...payload, must_change_password: info.mustChangePassword };
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV !== 'development' ? '; Secure' : '';
  res.setHeader('Set-Cookie', 'session=' + encodeURIComponent(token) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + Math.floor(SESSION_MAX_AGE_MS / 1000) + secure);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}

// ---- Supabase (Postgres via REST/PostgREST) ----

async function sbUpsertModel(username, token) {
  try {
    const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_models?on_conflict=username', {
      method: 'POST',
      headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ username, role: 'modelo', token }),
    });
    return resp.ok;
  } catch (e) { return false; }
}

// Borra una modelo y todo lo suyo. Antes solo borraba la fila de cb_models y
// devolvía "ok" aunque fallara: varias tablas (balances, bases de quincena,
// etc.) la referencian sin ON DELETE CASCADE, así que el borrado se rechazaba
// en silencio y la modelo seguía ahí (2026-10-22). Ahora borra primero lo
// dependiente (en tandas para las tablas grandes, porque el rol anon de
// PostgREST corta las consultas largas) y devuelve true solo si la fila de la
// modelo ya no existe. Las noticias que escribió se dejan (son del hilo).
async function sbDeleteByUsernameBatched(table, username) {
  for (let guard = 0; guard < 200; guard++) {
    const r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?select=id&username=eq.' + encodeURIComponent(username) + '&limit=1000', { headers: SB_HEADERS });
    if (!r.ok) return false;
    const rows = await r.json();
    if (!rows.length) return true;
    const ids = rows.map((x) => x.id).join(',');
    const d = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?id=in.(' + ids + ')', { method: 'DELETE', headers: SB_HEADERS });
    if (!d.ok) return false;
  }
  return false;
}

// Devuelve null si todo quedo borrado, o un string con el detalle del paso que
// fallo (para mostrarselo tal cual al usuario, no un "ok" falso). No guarda
// ninguna copia de los datos (pedido del dueno 2026-11-26).
// Causa del "no funciona" original: cb_shifts.claimed_by tiene FK a cb_models
// y no se limpiaba -> cualquier modelo que alguna vez reclamo una extra/
// recuperacion rechazaba el DELETE final de cb_models; ademas cb_attendance_corrections
// quedaba huerfana y el error real se tragaba como un generico.
async function sbDeleteModel(username) {
  let step = 'inicio';
  try {
    for (const table of ['cb_unhandled_events', 'cb_balance_ticks', 'cb_balance_resets', 'cb_tips', 'cb_broadcast_events']) {
      step = table;
      if (!(await sbDeleteByUsernameBatched(table, username))) return 'fallo borrando ' + table;
    }
    // Turnos extra/recuperacion que reclamo: se liberan (el cupo lo publico el
    // admin, no ella), solo se quita su nombre.
    step = 'cb_shifts';
    const sh = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?claimed_by=eq.' + encodeURIComponent(username), {
      method: 'PATCH',
      headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
      body: JSON.stringify({ claimed_by: null, claimed_at: null, confirmation_sent_at: null, confirmed: null, attendance_status: 'pendiente' }),
    });
    if (!sh.ok) return 'fallo liberando sus turnos (cb_shifts): HTTP ' + sh.status;
    for (const table of ['cb_chaturbate_period_base', 'cb_chaturbate_extra_earnings', 'cb_stripchat_earnings', 'cb_shift_overrides',
      'cb_attendance_justifications', 'cb_attendance_corrections', 'cb_attendance_days', 'cb_attendance_schedule', 'cb_push_subscriptions', 'cb_news_reads']) {
      step = table;
      const d = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?username=eq.' + encodeURIComponent(username), { method: 'DELETE', headers: SB_HEADERS });
      if (!d.ok) return 'fallo borrando ' + table + ': HTTP ' + d.status;
    }
    step = 'cb_models';
    const m = await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username), { method: 'DELETE', headers: SB_HEADERS });
    if (!m.ok) {
      let detail = '';
      try { detail = (await m.text()).slice(0, 200); } catch (e) {}
      return 'fallo borrando la modelo (cb_models): HTTP ' + m.status + ' ' + detail;
    }
    const left = await fetch(SUPABASE_URL + '/rest/v1/cb_models?select=username&username=eq.' + encodeURIComponent(username), { headers: SB_HEADERS });
    if (!left.ok) return 'no se pudo verificar el borrado (HTTP ' + left.status + ')';
    if ((await left.json()).length !== 0) return 'la modelo sigue existiendo en cb_models tras el borrado';
    return null;
  } catch (e) {
    console.error('Error borrando modelo ' + username + ' (' + step + '): ' + e.message);
    return 'error en ' + step + ': ' + e.message;
  }
}

async function sbFetchModelsWithTokens() {
  // Lanza si Supabase falla: devolver [] al arrancar dejaba el servidor sin
  // ningun tracker (cero propinas registradas) hasta el siguiente deploy.
  return sbFetchMoneyRows('cb_models', '?select=username,token,last_cursor&token=not.is.null');
}

async function sbFetchSavedToken(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username) + '&select=token,last_cursor', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

// Guarda el punto exacto donde se quedo escuchando cada modelo, para que un
// reinicio (por deploy o caida) reconecte desde ahi y no pierda tips que
// hayan llegado justo durante el reinicio.
async function sbSaveCursor(username, nextUrl) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ last_cursor: nextUrl }),
  }).catch(() => {});
}

async function sbFindAdmin(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_admins?username=eq.' + encodeURIComponent(username) + '&select=username,password_hash,role,gender,hide_name,display_name,session_version,must_change_password', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbFindModelAuth(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username) + '&select=password_hash,session_version,must_change_password', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbCreateAdmin(username, passwordHash, role, gender) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_admins', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ username, password_hash: passwordHash, role, gender: gender || null }),
  });
  return resp.ok;
}

async function sbListAdmins() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_admins?select=username,role,gender,hide_name,display_name,created_at&order=created_at.asc', { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbSetAdminPassword(username, passwordHash) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_admins?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ password_hash: passwordHash, must_change_password: false }),
  });
  return resp.ok;
}

async function sbSetAdminHideName(username, hide) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_admins?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ hide_name: !!hide }),
  });
  return resp.ok;
}

async function sbSetAdminDisplayName(username, displayName) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_admins?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ display_name: displayName }),
  });
  return resp.ok;
}

// ---- Notificaciones push (cuando una modelo se conecta) ----

async function sbSaveSubscription(username, sub, role) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_push_subscriptions?on_conflict=username,endpoint', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ username, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, role }),
  });
  return resp.ok;
}

async function sbDeleteSubscriptionByEndpoint(endpoint) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_push_subscriptions?endpoint=eq.' + encodeURIComponent(endpoint), {
    method: 'DELETE',
    headers: SB_HEADERS,
  }).catch(() => {});
}

// Sin `role`, trae todas las suscripciones de cualquier rol; con `role` (string
// o arreglo de strings), solo las de ese rol o esos roles.
async function sbListPushSubscriptions(role) {
  let url = SUPABASE_URL + '/rest/v1/cb_push_subscriptions?select=username,endpoint,p256dh,auth';
  if (Array.isArray(role)) {
    url += '&role=in.(' + role.map(encodeURIComponent).join(',') + ')';
  } else if (role) {
    url += '&role=eq.' + encodeURIComponent(role);
  }
  const r = await fetch(url, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sendPushToRole(role, body, options) {
  if (!PUSH_ENABLED) return;
  const opts = options || {};
  let subs = await sbListPushSubscriptions(role);
  if (opts.excludeUsername) subs = subs.filter((row) => row.username !== opts.excludeUsername);
  if (!subs.length) return;
  const payload = JSON.stringify({ title: 'Placer Studios', body, tag: opts.tag });
  await Promise.all(subs.map(async (row) => {
    const sub = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
    try {
      await webpush.sendNotification(sub, payload);
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await sbDeleteSubscriptionByEndpoint(row.endpoint);
      }
    }
  }));
}

async function sbListPushSubscriptionsForUser(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_push_subscriptions?select=username,endpoint,p256dh,auth&username=eq.' + encodeURIComponent(username), { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

// Igual que sendPushToRole pero a UNA cuenta puntual (todos sus dispositivos
// suscritos) — para avisos que solo le sirven a ella, como la confirmacion
// de una extra/recuperacion que reclamo.
async function sendPushToUser(username, body, options) {
  if (!PUSH_ENABLED) return;
  const opts = options || {};
  const subs = await sbListPushSubscriptionsForUser(username);
  if (!subs.length) return;
  const payload = JSON.stringify({ title: 'Placer Studios', body, tag: opts.tag });
  await Promise.all(subs.map(async (row) => {
    const sub = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
    try {
      await webpush.sendNotification(sub, payload);
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await sbDeleteSubscriptionByEndpoint(row.endpoint);
      }
    }
  }));
}

// "Modelo conectada" es un aviso de vitrina para el CEO, no algo accionable
// por el administrador — por eso va solo al rol ceo (2026-09-02, pedido
// explicito del usuario: no quiere estas notificaciones a el mismo).
async function sendOnlineNotifications(modelUsername) {
  await sendPushToRole('ceo', modelUsername + ' está en línea ahora.', { tag: 'placer-online' });
}

// Avisa cuando el tracker de una modelo se cae de verdad (token vencido/invalido,
// o lleva un rato sin poder conectar), para que no pase desapercibido.
// Administrador puede actuar reconectando; CEO al menos se entera de que algo
// esta mal. No incluye a modelo -- es un problema tecnico que ella no puede
// resolver, y ahora que las modelos tambien pueden suscribirse (para
// Noticias) hay que ser explicito aqui en vez de mandarla a todos.
// Modelos cuyas alertas (push y correo) están silenciadas mientras su cuenta
// está bloqueada en Chaturbate (pedido 2026-12-28, madison_f00x). Siguen
// conectadas y los errores siguen guardados en cb_api_errors; solo no avisan.
const ALERTS_MUTED_MODELS = new Set(['madison_f00x']);
function isAlertMuted(text) {
  const t = String(text || '');
  for (const u of ALERTS_MUTED_MODELS) if (t.includes(u)) return true;
  return false;
}

async function sendConnectionAlert(modelUsername, reason) {
  if (ALERTS_MUTED_MODELS.has(modelUsername)) return;
  const msg = 'Se cayó la conexión de ' + modelUsername + ': ' + reason;
  await sendPushToRole(['administrador', 'ceo'], msg, { tag: 'placer-conn-alert' });
  sendAlertEmail('Se cayó la conexión de ' + modelUsername, msg).catch(() => {});
}

// Avisa a los demas suscritos (admin/CEO) cuando se publica una noticia nueva,
// menos al autor (no tiene sentido notificarlo de su propia publicacion).
async function sendNewsNotification(authorUsername, title) {
  await sendPushToRole(null, 'Nueva noticia: ' + title, { tag: 'placer-news', excludeUsername: authorUsername });
}

async function sbDeleteAdmin(username) {
  try {
    const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_admins?username=eq.' + encodeURIComponent(username), {
      method: 'DELETE',
      headers: SB_HEADERS,
    });
    return resp.ok;
  } catch (e) { return false; }
}

async function sbSetModelPassword(username, passwordHash) {
  try {
    const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username), {
      method: 'PATCH',
      headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
      body: JSON.stringify({ password_hash: passwordHash, must_change_password: false }),
    });
    return resp.ok;
  } catch (e) { return false; }
}

// Invalida todas las sesiones existentes de una cuenta (admin o modelo).
// Se usa al resetear una contraseña y en el boton "cerrar mis sesiones".
async function sbBumpSessionVersion(type, username) {
  const table = type === 'model' ? 'cb_models' : 'cb_admins';
  const r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?username=eq.' + encodeURIComponent(username) + '&select=session_version', { headers: SB_HEADERS });
  const rows = await r.json().catch(() => []);
  const current = rows && rows[0] ? (rows[0].session_version || 1) : 1;
  await fetch(SUPABASE_URL + '/rest/v1/' + table + '?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ session_version: current + 1 }),
  }).catch(() => {});
  sessionVersionCache.delete(type + ':' + username);
}

// ---- Registro de auditoria ----

async function sbLogAudit(session, action, target, details) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_audit_log', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({
      actor_username: session.username,
      actor_role: session.role,
      action,
      target: target || null,
      details: details || null,
    }),
  }).catch(() => {});
}

async function sbListAuditLog(limit) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_audit_log?select=*&order=created_at.desc&limit=' + (limit || 100), { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

// ---- Chequeo de salud manual (Cuentas -> Salud del sistema) ----
// Mismas 4 senales que el vigia diario automatico (Routine de Claude Code),
// pero corridas por el propio servidor a pedido del admin -- para cuando
// ese chequeo automatico no pueda correr (p.ej. sin cuota de Claude para
// esa sesion) y el admin quiera ver lo mismo sin depender de eso. Fecha
// aqui, no una copia de la logica: sbLogApiError y el resto del pipeline
// de avisos siguen igual, esto es solo una lectura on-demand de las mismas
// tablas.

const KNOWN_UNHANDLED_EVENT_METHODS = new Set([
  'userEnter', 'userLeave', 'follow', 'unfollow', 'chatMessage',
  'roomSubjectChange', 'privateMessage', 'fanclubJoin', 'mediaPurchase',
]);

async function sbCheckUnhandledEvents() {
  const r = await fetch(
    SUPABASE_URL + '/rest/v1/cb_unhandled_events?select=method,created_at&created_at=gte.'
      + encodeURIComponent(new Date(Date.now() - 7 * 24 * 3600000).toISOString()),
    { headers: SB_HEADERS },
  );
  const rows = r.ok ? await r.json() : [];
  const byMethod = {};
  for (const row of rows) {
    if (KNOWN_UNHANDLED_EVENT_METHODS.has(row.method)) continue;
    const cur = byMethod[row.method] || { count: 0, last: null };
    cur.count += 1;
    if (!cur.last || row.created_at > cur.last) cur.last = row.created_at;
    byMethod[row.method] = cur;
  }
  return Object.entries(byMethod).map(([method, v]) => ({ method, count: v.count, last: v.last }));
}

async function sbCheckApiErrorBursts() {
  const r = await fetch(
    SUPABASE_URL + '/rest/v1/cb_api_errors?select=source,message,created_at&created_at=gte.'
      + encodeURIComponent(new Date(Date.now() - 24 * 3600000).toISOString()),
    { headers: SB_HEADERS },
  );
  const rows = r.ok ? await r.json() : [];
  const bySource = {};
  const shapeChanges = [];
  for (const row of rows) {
    const cur = bySource[row.source] || { count: 0, last: null, lastMessage: null };
    cur.count += 1;
    if (!cur.last || row.created_at > cur.last) { cur.last = row.created_at; cur.lastMessage = row.message; }
    bySource[row.source] = cur;
    if (!isHttpStatusApiError(row.message)) shapeChanges.push({ source: row.source, message: row.message, created_at: row.created_at });
  }
  return {
    bySource: Object.entries(bySource).map(([source, v]) => ({ source, count: v.count, last: v.last, lastMessage: v.lastMessage })),
    shapeChanges,
  };
}

async function sbCheckStaleBalances() {
  const r = await fetch(
    SUPABASE_URL + '/rest/v1/cb_models?select=username,last_balance_at&stats_api_token=not.is.null',
    { headers: SB_HEADERS },
  );
  const rows = r.ok ? await r.json() : [];
  const cutoff = Date.now() - 2 * 3600000;
  return rows
    .filter((m) => !m.last_balance_at || new Date(m.last_balance_at).getTime() < cutoff)
    .map((m) => ({ username: m.username, last_balance_at: m.last_balance_at || null }));
}

// Cuenta, por modelo, cuantos retiros automaticos de la quincena ACTUAL
// cayeron en el patron que causo la perdida real de tokens del 2026-10-15
// (balance bajo pero no a 0 -- senal de que hubo un hueco de conexion justo
// encima de un retiro). Desde ese fix ya se acreditan solos como tick, asi
// que esto no es una alarma de plata perdida -- es visibilidad temprana de
// que modelo tiene la conexion mas floja, para no enterarse solo cuando
// ella reclama que sus numeros no cuadran.
async function sbCheckPartialResets() {
  const period = getQuincena(Date.now());
  const r = await fetch(
    SUPABASE_URL + '/rest/v1/cb_balance_resets?select=username,to_balance,detected_at&to_balance=gt.0&detected_at=gte.' +
      encodeURIComponent(new Date(period.start).toISOString()),
    { headers: SB_HEADERS },
  );
  const rows = r.ok ? await r.json() : [];
  const byUser = {};
  for (const row of rows) {
    byUser[row.username] = byUser[row.username] || { username: row.username, count: 0, tokens_recuperados: 0 };
    byUser[row.username].count++;
    byUser[row.username].tokens_recuperados += row.to_balance;
  }
  return Object.values(byUser);
}

// Cuantos errores de la Stats API (403/429/etc, el "HTTP ### para <modelo>"
// de sbLogApiError) antes de avisar que una modelo tiene la conexion
// cronicamente floja esta quincena -- distinto de sbCheckApiErrorBursts
// (rachas de minutos) y sbCheckStaleBalances (2h+ sin actualizar): el
// patron real encontrado 2026-10-16 con pinky_f00x (y amaranta_f00x/
// iris_f00x en el mismo chequeo) es errores ESPARCIDOS a lo largo de toda
// la quincena, nunca una racha ni un hueco de 2h -- el balance sigue
// actualizandose entre fallo y fallo, asi que ninguna de las otras dos
// senales lo detecta. Pinky acumulo 241 en 15 dias (vs. 1-10 de una modelo
// sana) y terminó con 896 tokens de verdad perdidos que solo se notaron
// porque ella reclamó al cierre de la quincena. El umbral de 50 dentro de
// la quincena en curso deja margen de sobra sobre una modelo sana (que no
// pasa de 10) y se alcanza a los pocos dias con el ritmo real de una
// conexion rota -- avisa a tiempo de renovar el token antes del cierre,
// en vez de descubrirlo cuando ya no se puede hacer nada mas que corregir
// el numero a mano.
const FLAKY_STATS_ERROR_THRESHOLD = 50;

async function sbCheckFlakyStatsTokens() {
  const period = getQuincena(Date.now());
  const r = await fetch(
    SUPABASE_URL + '/rest/v1/cb_api_errors?select=message,created_at&source=eq.chaturbate_stats&created_at=gte.' +
      encodeURIComponent(new Date(period.start).toISOString()),
    { headers: SB_HEADERS },
  );
  const rows = r.ok ? await r.json() : [];
  const byUser = {};
  for (const row of rows) {
    const m = /^HTTP \d+ para (.+)$/.exec(row.message || '');
    if (!m) continue;
    const username = m[1];
    byUser[username] = (byUser[username] || 0) + 1;
  }
  return Object.entries(byUser)
    .filter(([, count]) => count >= FLAKY_STATS_ERROR_THRESHOLD)
    .map(([username, count]) => ({ username, count }));
}

async function sbCheckStripchatSync() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_stripchat_earnings?select=username,updated_at', { headers: SB_HEADERS });
  const rows = r.ok ? await r.json() : [];
  let mostRecent = null;
  for (const row of rows) {
    if (!mostRecent || row.updated_at > mostRecent) mostRecent = row.updated_at;
  }
  const staleHours = mostRecent ? (Date.now() - new Date(mostRecent).getTime()) / 3600000 : null;
  return { most_recent: mostRecent, stale: mostRecent == null || staleHours > 24, hours_since: mostRecent ? Math.round(staleHours * 10) / 10 : null };
}

// ---- Noticias (anuncios de admin/CEO; el hilo de comentarios queda abierto a todos) ----

// undefined = no se pudo leer; null = sin restriccion; number = inicio (ms).
async function sbFetchModelNewsVisibleFrom(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username) + '&select=news_visible_from', { headers: SB_HEADERS });
  if (!r.ok) return undefined;
  const rows = await r.json();
  if (!rows.length) return null;
  const v = rows[0].news_visible_from;
  return v ? Date.parse(v) : null;
}

async function sbListNewsPosts(limit) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_news_posts?select=*&order=created_at.desc&limit=' + (limit || 50), { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbCreateNewsPost(authorUsername, authorRole, authorGender, authorAnonymous, authorDisplayName, postType, title, body) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_news_posts', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify({ author_username: authorUsername, author_role: authorRole, author_gender: authorGender || null, author_anonymous: !!authorAnonymous, author_display_name: authorDisplayName || null, post_type: postType, title, body }),
  });
  if (!resp.ok) return null;
  const rows = await resp.json();
  return rows.length ? rows[0] : null;
}

async function sbDeleteNewsPost(id) {
  try {
    const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_news_posts?id=eq.' + encodeURIComponent(id), {
      method: 'DELETE',
      headers: SB_HEADERS,
    });
    return resp.ok;
  } catch (e) { return false; }
}

async function sbFetchNewsPostType(postId) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_news_posts?id=eq.' + encodeURIComponent(postId) + '&select=post_type', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0].post_type : null;
}

async function sbFetchNewsPostTitle(postId) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_news_posts?id=eq.' + encodeURIComponent(postId) + '&select=title', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0].title : null;
}

// Cambiar hilo <-> aviso DESPUES de publicado (pedido 2026-09-09) — solo
// administrador, ver el endpoint /api/news/set-type.
async function sbSetNewsPostType(id, postType) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_news_posts?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ post_type: postType }),
  });
  return r.ok;
}

async function sbListNewsCommentsForPosts(postIds) {
  if (!postIds.length) return [];
  const qs = '?select=*&post_id=in.(' + postIds.join(',') + ')&order=created_at.asc';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_news_comments' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbCreateNewsComment(postId, authorUsername, authorRole, authorGender, authorAnonymous, authorDisplayName, body) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_news_comments', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ post_id: postId, author_username: authorUsername, author_role: authorRole, author_gender: authorGender || null, author_anonymous: !!authorAnonymous, author_display_name: authorDisplayName || null, body }),
  });
  return resp.ok;
}

async function sbDeleteNewsComment(id) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_news_comments?id=eq.' + encodeURIComponent(id), {
    method: 'DELETE',
    headers: SB_HEADERS,
  }).catch(() => {});
}

// ---- Noticias: quien vio cada publicacion (solo se muestra a admin/CEO, y solo lectores rol modelo) ----

const newsReadMarked = new Map(); // 'rol:usuario' -> Set de post_id ya marcados como leidos

async function sbMarkNewsRead(postIds, username, role) {
  if (!postIds.length) return;
  const body = postIds.map((id) => ({ post_id: id, username, role }));
  await fetch(SUPABASE_URL + '/rest/v1/cb_news_reads?on_conflict=post_id,username', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(body),
  }).catch(() => {});
}

async function sbListNewsModeloReadsForPosts(postIds) {
  if (!postIds.length) return [];
  const qs = '?select=post_id,username,read_at&post_id=in.(' + postIds.join(',') + ')&role=eq.modelo&order=read_at.asc';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_news_reads' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

// ---- Turnos / horas extra ----

async function sbListShifts() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?select=*&order=shift_date.asc,start_time.asc', { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

// Cache de 30s sobre sbListShifts(), mismo patron y misma razon que
// buildModelReportsCached (ver su comentario): trae TODO el historial de
// turnos sin filtro de fecha, y GET /api/shifts (la unica consulta real de
// la pestana Extras) la llama sin cache en cada poll de 180s de hasta 9
// sesiones -- 2026-10-01, confirmado en pg_stat_statements: 65.493 SELECT
// en 31 dias, el tercer mas alto de todo el sistema. 30s es invisible para
// un calendario de turnos (nadie necesita ver un turno nuevo con menos de
// 30s de diferencia) y corta la gran mayoria de esas llamadas redundantes.
const payslipsCache = new Map(); // clave -> { at, payload }
const PAYSLIPS_CACHE_MS = 60000;

let shiftsListCache = null;
let shiftsListCacheAt = 0;
const SHIFTS_LIST_CACHE_MS = 30000;

function invalidateShiftsCache() { shiftsListCache = null; shiftsListCacheAt = 0; }

async function sbListShiftsCached() {
  const now = Date.now();
  if (shiftsListCache && (now - shiftsListCacheAt) < SHIFTS_LIST_CACHE_MS) return shiftsListCache;
  shiftsListCache = await sbListShifts();
  shiftsListCacheAt = Date.now();
  return shiftsListCache;
}

async function sbCreateShift(shiftDate, startTime, endTime, kind) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({
      shift_date: shiftDate,
      start_time: startTime,
      end_time: endTime || null,
      kind: kind || 'extra',
    }),
  });
  invalidateShiftsCache();
  return resp.ok;
}

async function sbDeleteShift(id) {
  try {
    const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id), {
      method: 'DELETE',
      headers: SB_HEADERS,
    });
    invalidateShiftsCache();
    return resp.ok;
  } catch (e) { return false; }
}

// Solo reclama si claimed_by todavia es null (evita que dos se apunten al mismo horario a la vez).
async function sbClaimShift(id, username) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id) + '&claimed_by=is.null', {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify({ claimed_by: username, claimed_at: new Date().toISOString() }),
  });
  invalidateShiftsCache();
  if (!resp.ok) return false;
  const rows = await resp.json();
  return rows.length > 0;
}

// Al liberar el cupo (cancele ella misma, un admin la quite, o responda que
// NO va a tomar la extra) se resetean tambien los campos de confirmacion:
// si no, quien reclame despues heredaria un "confirmation_sent_at"/"confirmed"
// que no le corresponde y la UI mostraria un estado que no es el suyo.
async function sbUnclaimShift(id) {
  try {
    const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
      body: JSON.stringify({ claimed_by: null, claimed_at: null, confirmation_sent_at: null, confirmed: null }),
    });
    if (resp.ok) invalidateShiftsCache();
    return resp.ok;
  } catch (e) { return false; }
}

// Confirmacion de que SI va a tomar la extra/recuperacion a la que se apunto.
async function sbSetShiftConfirmed(id, confirmed) {
  const resp = await fetch(
    SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id) + '&claimed_by=not.is.null',
    { method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=representation' }, body: JSON.stringify({ confirmed }) }
  );
  invalidateShiftsCache();
  if (!resp.ok) return false;
  const rows = await resp.json();
  return rows.length > 0;
}

// Marca que ya se le mando el aviso de confirmacion automatico (6h antes).
// El filtro confirmation_sent_at=is.null actua de mutex: si dos corridas del
// chequeo se pisan, solo una consigue marcarla y manda el push.
async function sbMarkShiftConfirmationSent(id) {
  const resp = await fetch(
    SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id) + '&confirmation_sent_at=is.null',
    { method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=representation' }, body: JSON.stringify({ confirmation_sent_at: new Date().toISOString() }) }
  );
  invalidateShiftsCache();
  if (!resp.ok) return false;
  const rows = await resp.json();
  return rows.length > 0;
}

// Envio MANUAL (admin, boton en Cuentas): a diferencia del automatico, no le
// importa si ya se habia mandado antes — vuelve a preguntar de cero, por eso
// tambien resetea `confirmed` a null.
async function sbForceShiftConfirmationSent(id) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ confirmation_sent_at: new Date().toISOString(), confirmed: null }),
  });
  invalidateShiftsCache();
  return resp.ok;
}

async function sbFetchShift(id) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id) + '&select=*', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

// Marca si la modelo cumplió o no una extra/recuperación a la que se apuntó.
// Solo tiene sentido sobre un turno ya reclamado (claimed_by no nulo) — el
// filtro por claimed_by=not.is.null evita marcar cumplimiento de un turno
// abierto que nadie tomó.
async function sbSetShiftAttendance(id, status) {
  const resp = await fetch(
    SUPABASE_URL + '/rest/v1/cb_shifts?id=eq.' + encodeURIComponent(id) + '&claimed_by=not.is.null',
    {
      method: 'PATCH',
      headers: { ...SB_HEADERS, Prefer: 'return=representation' },
      body: JSON.stringify({ attendance_status: status }),
    }
  );
  invalidateShiftsCache();
  if (!resp.ok) return false;
  const rows = await resp.json();
  return rows.length > 0;
}

// Permisos de admin/CEO para levantar el bloqueo de 3 incumplimientos antes
// de que termine la quincena — ver isShiftClaimBlocked en chaturbate-lib.js.
async function sbListShiftOverrides(periodStart) {
  const r = await fetch(
    SUPABASE_URL + '/rest/v1/cb_shift_overrides?select=username&period_start=eq.' + encodeURIComponent(periodStart),
    { headers: SB_HEADERS }
  );
  return r.ok ? r.json() : [];
}

async function sbGrantShiftOverride(username, periodStart, grantedBy) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_shift_overrides', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ username, period_start: periodStart, granted_by: grantedBy, granted_at: new Date().toISOString() }),
  });
  return resp.ok;
}

// Cuenta incumplimientos de extras/recuperaciones en la quincena ACTUAL del
// estudio (no la del calendario que la persona esté mirando) y arma el
// bloqueo de agendar: 3 no-shows sin un permiso vigente de admin/CEO para
// esta misma quincena. Reusa la lista completa de sbListShifts() en vez de
// pedirle otra consulta a Supabase — esa lista ya trae todo.
async function computeShiftBlockInfo(shifts, session) {
  const period = studioQuincenaRange(studioDateStr(Date.now()));
  const inPeriod = (shifts || []).filter((s) => s.shift_date >= period.start && s.shift_date <= period.end);
  const noShowsByUser = {};
  for (const s of inPeriod) {
    if (s.claimed_by && s.attendance_status === 'no_cumplio') {
      noShowsByUser[s.claimed_by] = (noShowsByUser[s.claimed_by] || 0) + 1;
    }
  }
  const overrides = await sbListShiftOverrides(period.start);
  const overrideSet = new Set(overrides.map((o) => o.username));

  if (session.role === 'modelo') {
    const noShowCount = noShowsByUser[session.username] || 0;
    const hasOverride = overrideSet.has(session.username);
    return { my_block: { no_show_count: noShowCount, blocked: isShiftClaimBlocked(noShowCount, hasOverride) } };
  }

  // Para admin/CEO: solo modelos con al menos un incumplimiento en la
  // quincena actual, para no listar a todo el estudio con "0" sin motivo.
  const blocks = Object.keys(noShowsByUser).map((username) => {
    const noShowCount = noShowsByUser[username];
    const hasOverride = overrideSet.has(username);
    return {
      username,
      no_show_count: noShowCount,
      has_override: hasOverride,
      blocked: isShiftClaimBlocked(noShowCount, hasOverride),
    };
  });
  return { shift_blocks: blocks, shift_no_show_limit: SHIFT_NO_SHOW_LIMIT };
}

function shiftKindLabel(kind) {
  return kind === 'recuperacion' ? 'recuperación' : 'extra';
}

async function sendShiftConfirmationRequest(shift) {
  const horario = shift.start_time + (shift.end_time ? '–' + shift.end_time : '');
  await sendPushToUser(
    shift.claimed_by,
    'Tu ' + shiftKindLabel(shift.kind) + ' del ' + shift.shift_date + ' a las ' + horario + ' es en unas horas — confirma en la app si la vas a tomar.',
    { tag: 'placer-shift-confirm-' + shift.id }
  );
}

// Corre cada rato (ver startShiftConfirmationChecking): a las extras/
// recuperaciones reclamadas que empiezan dentro de las proximas 6h y todavia
// no recibieron el aviso, les manda la pregunta "la vas a tomar?" a la
// modelo. No repregunta si ya se mando (confirmation_sent_at), ni le
// pregunta por un turno que ya empezo o ya paso.
let shiftConfirmRunning = false;
async function checkShiftConfirmations() {
  if (shiftConfirmRunning) return;
  shiftConfirmRunning = true;
  try {
    const shifts = await sbListShifts();
    const now = Date.now();
    for (const s of shifts) {
      if (!s.claimed_by || s.confirmation_sent_at) continue;
      const startMs = studioScheduledMs(s.shift_date, normalizeClock(s.start_time));
      if (startMs == null) continue;
      const msUntil = startMs - now;
      if (msUntil <= 0 || msUntil > 6 * 3600000) continue;
      const claimed = await sbMarkShiftConfirmationSent(s.id);
      if (claimed) await sendShiftConfirmationRequest(s);
    }
  } catch (e) {
    console.error('Error chequeando confirmaciones de extras: ' + e.message);
  } finally {
    shiftConfirmRunning = false;
  }
}

function startShiftConfirmationChecking() {
  checkShiftConfirmations();
  setInterval(checkShiftConfirmations, 10 * 60 * 1000);
}

// ---- Asistencia (entradas, salidas, justificaciones, excusas) ----

async function sbListAttendanceSchedule() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_schedule?select=*', { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbFetchScheduleForUser(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_schedule?username=eq.' + encodeURIComponent(username) + '&select=*', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows[0] || null;
}

async function sbUpsertAttendanceSchedule(username, entryTime, exitTime, shift) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_schedule', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      username,
      entry_time: entryTime,
      exit_time: exitTime || null,
      shift: shift || null,
      updated_at: new Date().toISOString(),
    }),
  });
  return r.ok;
}

// Tipo de domingo elegido en Configuración (tabla cb_sunday_kind). Se carga en
// cada armado de asistencia para que la regla de domingo siempre esté al día.
async function sbFetchSundayKinds() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_sunday_kind?select=work_date,kind,set_by,updated_at&order=work_date.desc', { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function refreshSundayKinds() {
  const rows = await sbFetchSundayKinds().catch(() => []);
  setSundayKindOverrides(rows);
  return rows;
}

async function sbUpsertSundayKind(workDate, kind, setBy) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_sunday_kind?on_conflict=work_date', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ work_date: workDate, kind, set_by: setBy, updated_at: new Date().toISOString() }),
  });
  return r.ok;
}

async function sbListAttendanceDays(fromDate, toDate, username) {
  let qs = '?select=*&work_date=gte.' + encodeURIComponent(fromDate) + '&work_date=lte.' + encodeURIComponent(toDate);
  if (username) qs += '&username=eq.' + encodeURIComponent(username);
  qs += '&order=work_date.desc';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbFetchAttendanceDay(username, workDate) {
  const qs = '?select=*&username=eq.' + encodeURIComponent(username) + '&work_date=eq.' + encodeURIComponent(workDate);
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days' + qs, { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbFetchAttendanceDayById(id) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days?id=eq.' + encodeURIComponent(id) + '&select=*', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbInsertAttendanceDay(row) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify(row),
  });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbUpdateAttendanceDay(id, patch) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

// ---- Correcciones de hora pedidas por la modelo (2026-11-09) ----
// La modelo pide cambiar su hora de entrada o de salida; el administrador la
// aprueba o la rechaza. Si no responde en 30 min se aprueba sola (pedido
// explícito: no tener que corregir horas a cada rato).
const AUTO_APPROVE_CORRECTION_AFTER_MS = 30 * 60 * 1000;

async function sbListAttendanceCorrections(fromDate, username) {
  let qs = '?select=*&work_date=gte.' + encodeURIComponent(fromDate);
  if (username) qs += '&username=eq.' + encodeURIComponent(username);
  qs += '&order=created_at.desc&limit=100';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbListPendingCorrections() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections?select=*&status=eq.pendiente&order=created_at.asc', { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbFetchCorrection(id) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections?select=*&id=eq.' + encodeURIComponent(id), { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbInsertCorrection(row) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections', {
    method: 'POST', headers: { ...SB_HEADERS, Prefer: 'return=representation' }, body: JSON.stringify(row),
  });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

// PATCH condicionado a que siga pendiente: si el admin y el poller automático
// coinciden en la misma corrección, solo uno la toma.
async function sbClaimCorrection(id, status, resolvedBy) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections?id=eq.' + encodeURIComponent(id) + '&status=eq.pendiente', {
    method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify({ status, resolved_by: resolvedBy, resolved_at: new Date().toISOString() }),
  });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbReopenCorrection(id) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH', headers: SB_HEADERS, body: JSON.stringify({ status: 'pendiente', resolved_by: null, resolved_at: null }),
  }).catch(() => {});
}

// Aplica la hora corregida a la jornada con las mismas reglas que
// /api/attendance/day/edit (la fila queda como una entrada/salida normal, sin
// rastro de que fue corregida): recalcula el retraso o la salida temprano
// contra el horario de la modelo.
async function applyAttendanceCorrection(corr, resolvedBy) {
  const workDate = String(corr.work_date).slice(0, 10);
  const hers = await sbFetchScheduleForUser(corr.username);
  const requestedMs = Date.parse(corr.requested_at);
  const iso = new Date(requestedMs).toISOString();
  const now = Date.now();
  const day = await sbFetchAttendanceDay(corr.username, workDate);
  if (corr.field === 'entrada') {
    const scheduledMs = hers && hers.entry_time ? studioScheduledMs(workDate, hers.entry_time) : null;
    const patch = {
      status: 'validada', validated_at: new Date(now).toISOString(), validated_by: resolvedBy, reject_reason: null,
      official_at: iso, official_source: 'reportada', reported_at: iso,
      late_minutes: scheduledMs != null ? computeLateMinutes(requestedMs, scheduledMs) : null,
    };
    if (scheduledMs != null) patch.scheduled_at = new Date(scheduledMs).toISOString();
    return day
      ? sbUpdateAttendanceDay(day.id, patch)
      : sbInsertAttendanceDay({ username: corr.username, work_date: workDate, ...patch });
  }
  if (!day) return null;
  const scheduledExitMs = hers && hers.exit_time && hers.entry_time
    ? studioInstantAfter(workDate, normalizeClock(hers.exit_time), normalizeClock(hers.entry_time))
    : null;
  return sbUpdateAttendanceDay(day.id, {
    exit_at: iso, exit_source: null,
    early_exit_minutes: computeEarlyExitMinutes(requestedMs, scheduledExitMs) || null,
    early_exit_excused: false, early_exit_reviewed_at: null,
  });
}

// Resuelve UNA corrección pendiente (admin o poller). Devuelve
// { ok, corr } o { ok:false, reason } sin dejar nada a medias: si no se puede
// aplicar la hora, la corrección vuelve a quedar pendiente.
async function resolveAttendanceCorrection(id, approve, resolvedBy) {
  const claimed = await sbClaimCorrection(id, approve ? 'aprobada' : 'rechazada', resolvedBy);
  if (!claimed) return { ok: false, reason: 'ya_resuelta' };
  if (approve) {
    const applied = await applyAttendanceCorrection(claimed, resolvedBy);
    if (!applied) {
      await sbReopenCorrection(id);
      return { ok: false, reason: 'no_aplicada' };
    }
  }
  return { ok: true, corr: claimed };
}

// Patch de una jornada con hora de entrada/salida escrita a mano. Lo usan
// /api/attendance/day/edit (admin) y /api/attendance/mine/day/edit (cuenta
// demo 'prueba') para no duplicar reglas: turno, cruce de medianoche
// (studioInstantAfter), late_minutes y salida temprano.
function buildManualDayPatch({ workDate, entryTime, exitTime, hers, scheduledMs, now, validatedBy }) {
  const patch = {
    status: 'validada',
    validated_at: new Date(now).toISOString(),
    validated_by: validatedBy,
    reject_reason: null,
  };
  if (scheduledMs != null) patch.scheduled_at = new Date(scheduledMs).toISOString();
  if (entryTime) {
    const officialMs = studioScheduledMs(workDate, entryTime);
    patch.official_at = new Date(officialMs).toISOString();
    patch.official_source = 'reportada';
    patch.reported_at = new Date(officialMs).toISOString();
    patch.late_minutes = scheduledMs != null ? computeLateMinutes(officialMs, scheduledMs) : null;
  }
  if (exitTime) {
    const refEntry = entryTime || (hers ? hers.entry_time : null);
    const exitMs = studioInstantAfter(workDate, exitTime, refEntry);
    if (exitMs != null) {
      patch.exit_at = new Date(exitMs).toISOString();
      patch.exit_source = null;
      // Si se corrige la salida, la salida antes de tiempo se recalcula
      // contra su horario (antes quedaba el valor viejo y se seguía cobrando).
      const scheduledExitMs = hers && hers.exit_time && hers.entry_time
        ? studioInstantAfter(workDate, normalizeClock(hers.exit_time), normalizeClock(hers.entry_time))
        : null;
      patch.early_exit_minutes = computeEarlyExitMinutes(exitMs, scheduledExitMs) || null;
    }
  }
  return patch;
}

// La ultima jornada abierta (sin hora de salida) de las ultimas 36h. Se busca
// asi y no por "el dia de hoy" porque una jornada que arranca 8 p.m. termina
// de madrugada, ya en otra fecha: pedirle la salida al dia de hoy dejaria la
// jornada anterior abierta para siempre.
async function sbFetchOpenAttendanceDay(username, nowMs) {
  const from = studioDateStr(nowMs - 36 * 3600000);
  const to = studioDateStr(nowMs);
  const qs = '?select=*&username=eq.' + encodeURIComponent(username)
    + '&work_date=gte.' + encodeURIComponent(from) + '&work_date=lte.' + encodeURIComponent(to)
    + '&exit_at=is.null&order=work_date.desc&limit=1';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days' + qs, { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

// El archivo adjunto (excuse_content_base64) NO se pide aca a proposito:
// esta lista se carga cada vez que se refresca Asistencia (cada 4s), y
// arrastrar los adjuntos completos en cada refresco haria la respuesta
// enorme. `excuse_filename`/`excuse_mime_type`/`excuse_size_bytes` alcanzan
// para que el frontend muestre el link de descarga; el contenido se pide
// aparte, solo cuando alguien abre un adjunto puntual (mismo patron que ya
// usaba la vieja cb_attendance_excuses antes de fusionarse aca).
async function sbListAttendanceJustifications(fromDate, toDate, username) {
  let qs = '?select=id,username,work_date,kind,body,created_at,excuse_filename,excuse_mime_type,excuse_size_bytes'
    + '&work_date=gte.' + encodeURIComponent(fromDate) + '&work_date=lte.' + encodeURIComponent(toDate);
  if (username) qs += '&username=eq.' + encodeURIComponent(username);
  qs += '&order=created_at.desc';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_justifications' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

// Por defecto NO trae el adjunto (base64 de hasta 5 MB) -- editar/borrar solo
// necesitan los datos de texto. Solo la descarga del archivo pide withContent.
async function sbFetchAttendanceJustification(id, withContent) {
  const sel = withContent ? '*' : 'id,username,work_date,kind,body,created_at,excuse_filename,excuse_mime_type,excuse_size_bytes';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_justifications?id=eq.' + encodeURIComponent(id) + '&select=' + sel, { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

async function sbDeleteAttendanceJustification(id) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_justifications?id=eq.' + encodeURIComponent(id), {
    method: 'DELETE', headers: SB_HEADERS,
  });
  return r.ok;
}

async function sbUpdateAttendanceJustificationBody(id, text) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_justifications?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ body: text }),
  });
  return r.ok;
}

async function sbDeleteAttendanceDay(id) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_days?id=eq.' + encodeURIComponent(id), {
    method: 'DELETE', headers: SB_HEADERS,
  });
  return r.ok;
}

async function sbInsertAttendanceJustification(row) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_justifications', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify(row),
  });
  return r.ok;
}

const ATTENDANCE_DEFAULTS = { late_threshold_minutes: 360, late_hour_fee_cop: 10000, social_security_enabled: true };

async function sbFetchAttendanceSettings() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_settings?id=eq.1&select=*', { headers: SB_HEADERS });
  if (!r.ok) return { ...ATTENDANCE_DEFAULTS };
  const rows = await r.json();
  return rows.length ? { ...ATTENDANCE_DEFAULTS, ...rows[0] } : { ...ATTENDANCE_DEFAULTS };
}

// Mensaje de seguridad social de una modelo: el propio si lo tiene; si no, el
// general (cb_attendance_settings.owes_default_message); si tampoco, el predeterminado.
function resolveOwesMessageFor(settings, schedRow, username, periodo) {
  const own = schedRow && schedRow.owes_message && String(schedRow.owes_message).trim();
  const general = settings && settings.owes_default_message && String(settings.owes_default_message).trim();
  if (own) return resolveOwesAlertMessage(own, username, periodo);
  return resolveOwesAlertMessage(general || null, username, periodo, !!general);
}

async function sbSetOwesDefaultMessage(message) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_settings', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id: 1, owes_default_message: message }),
  });
  return r.ok;
}

async function sbUpdateAttendanceSettings(thresholdMinutes, feeCop, socialSecurityEnabled) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_settings', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      id: 1,
      late_threshold_minutes: thresholdMinutes,
      late_hour_fee_cop: feeCop,
      social_security_enabled: socialSecurityEnabled,
      updated_at: new Date().toISOString(),
    }),
  });
  return r.ok;
}

// Marca que el aviso de "todas entraron a tiempo" ya salio hoy. Devuelve true
// solo la primera vez del dia: la fila tiene work_date como primary key, asi
// que el segundo intento choca y no se manda el aviso repetido.
async function sbClaimDailyAttendanceNotice(workDate) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_daily_notice', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ work_date: workDate }),
  });
  return r.ok;
}

// Mensaje personalizado POR MODELO del aviso de seguridad social (ver la
// nota junto a DEFAULT_OWES_ALERT_MESSAGE en chaturbate-lib.js) -- vive en
// su fila de cb_attendance_schedule, no en un ajuste global. Requiere que
// esa modelo ya tenga horario asignado (si no, no hay fila que actualizar).
async function sbUpdateScheduleOwesMessage(username, message) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_schedule?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify({ owes_message: message }),
  });
  if (!r.ok) return false;
  const rows = await r.json();
  return rows.length > 0;
}

// Quita el mensaje personalizado (lo deja en null = vuelve al predeterminado).
// username omitido -> todas las modelos que tengan uno. Devuelve cuantas filas
// cambio, o null si fallo. Solo se llama desde el boton del panel.
async function sbClearScheduleOwesMessages(username) {
  const filter = username ? 'username=eq.' + encodeURIComponent(username) + '&' : '';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_schedule?' + filter + 'owes_message=not.is.null', {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify({ owes_message: null }),
  });
  if (!r.ok) return null;
  return (await r.json()).length;
}

// Arma todo lo que la pestaña de Asistencia necesita, ya filtrado por rol: una
// modelo solo ve lo suyo (la lista es privada), administrador y CEO ven todo.
// El filtrado se hace ACA, en el servidor — nunca mandando todo y escondiendo
// en el navegador.
// Domingo = día de extras (pedido 2026-10-20): la fila se pinta según lo que
// reclamó en el calendario ese día (extra o recuperación); si no reclamó nada
// igual queda como extra, porque pudo ser algo hablado. Sin conteo de horas
// transmitidas ni retraso (ver isStudioSunday en chaturbate-lib.js).
//
// Extras/recuperaciones en cualquier día (mismo pedido, segunda parte): si la
// modelo reclamó una en el calendario y admin/CEO la marcó como cumplida
// (attendance_status 'cumplio'), la fila de ese día lleva `extra_shifts` con
// cuánto transmitió DENTRO de la ventana de esa extra. Su turno normal se sigue
// juzgando igual: la extra va aparte, al lado de las horas normales.
async function annotateSpecialShifts(days, period, eventsByUser, now) {
  if (!days.length) return;
  const allShifts = await sbListShiftsCached();
  const inPeriod = allShifts.filter((sh) => sh.claimed_by && sh.shift_date >= period.start && sh.shift_date <= period.end);
  const kindByKey = {};
  const doneByKey = {};
  for (const sh of inPeriod) {
    const k = sh.claimed_by + '|' + sh.shift_date;
    const kind = sh.kind === 'recuperacion' ? 'recuperacion' : 'extra';
    if (!kindByKey[k] || kind === 'recuperacion') kindByKey[k] = kind;
    if (sh.attendance_status === 'cumplio') (doneByKey[k] = doneByKey[k] || []).push(sh);
  }
  const needEvents = Object.keys(doneByKey).length > 0;
  if (needEvents && !eventsByUser) {
    const users = Array.from(new Set(Object.keys(doneByKey).map((k) => k.split('|')[0])));
    const fromMs = Date.parse(period.start + 'T00:00:00Z') - 24 * 3600000;
    const toMs = Math.min(now, Date.parse(period.end + 'T00:00:00Z') + 2 * 24 * 3600000);
    eventsByUser = {};
    for (const e of await sbListBroadcastEventsRange(users, fromMs, toMs)) (eventsByUser[e.username] = eventsByUser[e.username] || []).push(e);
  }
  for (const d of days) {
    const k = d.username + '|' + d.work_date;
    if (isStudioSunday(d.work_date)) d.special_day = kindByKey[k] || (d.arrival_kind === 'recuperacion' ? 'recuperacion' : 'extra');
    const done = doneByKey[k];
    if (!done) continue;
    d.extra_shifts = done.map((sh) => {
      const kind = sh.kind === 'recuperacion' ? 'recuperacion' : 'extra';
      if (!sh.start_time || !sh.end_time) return { kind, minutes: null };
      const startMs = studioScheduledMs(sh.shift_date, normalizeClock(sh.start_time));
      const endMs = Math.min(studioInstantAfter(sh.shift_date, normalizeClock(sh.end_time), normalizeClock(sh.start_time)), now);
      if (endMs <= startMs) return { kind, minutes: 0, entry_ms: null, exit_ms: null };
      const sum = computeBroadcastSummary((eventsByUser && eventsByUser[d.username]) || [], startMs, endMs);
      return { kind, minutes: sum.onlineMinutes, entry_ms: sum.firstMs, exit_ms: sum.lastMs };
    });
  }
}

async function buildAttendancePayload(session) {
  await refreshSundayKinds();
  const now = Date.now();
  const today = studioDateStr(now);
  const period = studioQuincenaRange(today);
  const isStaff = session.role === 'administrador' || session.role === 'ceo';
  const onlyMine = isStaff ? null : session.username;

  const [settings, schedule, days, justifications, models] = await Promise.all([
    sbFetchAttendanceSettings(),
    sbListAttendanceSchedule(),
    sbListAttendanceDays(period.start, period.end, onlyMine),
    sbListAttendanceJustifications(period.start, period.end, onlyMine),
    isStaff ? sbFetchAllModels() : Promise.resolve([]),
  ]);

  const threshold = settings.late_threshold_minutes || ATTENDANCE_DEFAULTS.late_threshold_minutes;
  const feeCop = settings.late_hour_fee_cop != null ? settings.late_hour_fee_cop : ATTENDANCE_DEFAULTS.late_hour_fee_cop;
  // Configurable por cliente: el aviso de "asume su propia seguridad social"
  // es un concepto laboral colombiano especifico de Placer Studios, no algo
  // que aplique por defecto a cualquier estudio que compre el sistema. La
  // multa por hora (debt_hours/debt_cop, mas abajo) nunca depende de esto y
  // siempre sigue activa y sin techo.
  const socialSecurityEnabled = settings.social_security_enabled !== false;
  const scheduleByUser = {};
  for (const s of schedule) scheduleByUser[s.username] = s;

  // "Horas transmitidas" por dia (pedido 2026-09-09): cuanto transmitio cada
  // modelo DENTRO de la ventana de su turno ese dia, con codigo de color
  // (ver classifyBroadcastColor en chaturbate-lib.js). Un solo fetch de
  // eventos para toda la quincena, no uno por dia por modelo. Solo se calcula
  // para dias con scheduled_at Y un horario con hora de salida asignada —
  // sin eso no hay ventana que recortar. Las extras/recuperaciones NO entran
  // en este calculo (sacado 2026-09-10 a pedido del usuario, ver nota en
  // classifyBroadcastColor) — ese tiempo se lleva aparte, a mano.
  const relevantUsernames = Array.from(new Set(days.map((d) => d.username)));
  const periodStartMs = Date.parse(period.start + 'T00:00:00Z') - 24 * 3600000;
  const broadcastEvents = await sbListBroadcastEventsRange(relevantUsernames, periodStartMs, now);
  const eventsByUser = {};
  for (const e of broadcastEvents) (eventsByUser[e.username] = eventsByUser[e.username] || []).push(e);
  // Domingo = día de extras (pedido 2026-10-20): la fila se pinta según lo
  // que reclamó en el calendario ese día (extra o recuperación); si no
  // reclamó nada igual queda como extra, porque pudo ser algo hablado. No
  // lleva conteo de horas transmitidas ni retraso.
  await annotateSpecialShifts(days, period, eventsByUser, now);
  for (const d of days) { const sk = sundayKindOverride(d.work_date); if (sk) d.sunday_kind = sk; }
  for (const d of days) {
    if (d.special_day) continue;
    const hers = scheduleByUser[d.username];
    if (!d.scheduled_at || !hers || !hers.exit_time) continue;
    const durationMin = shiftDurationMinutes(hers.entry_time, hers.exit_time);
    if (durationMin == null) continue;
    // Con cambio de horario la jornada se mide desde que entró, no desde su turno.
    const windowStart = Date.parse(d.arrival_kind === 'cambio_horario' && d.official_at ? d.official_at : d.scheduled_at);
    const windowEnd = Math.min(windowStart + durationMin * 60000, now);
    if (windowEnd <= windowStart) continue;
    const summary = computeBroadcastSummary(eventsByUser[d.username] || [], windowStart, windowEnd);
    d.broadcast_minutes = summary.onlineMinutes;
    d.broadcast_color = classifyBroadcastColor({
      onlineMinutes: summary.onlineMinutes, maxGapMinutes: summary.maxGapMinutes,
      shiftDurationMinutes: durationMin,
    });
  }

  // Acumulado de retraso de la quincena, por modelo, y quien debe asumir su
  // seguridad social por pasarse del umbral.
  const usernames = isStaff
    ? models.filter((m) => m.role === 'modelo').map((m) => m.username)
    : [session.username];
  const totals = usernames.map((username) => {
    const mine = days.filter((d) => d.username === username);
    const lateMinutes = sumLateMinutes(mine);
    return {
      username,
      late_minutes: lateMinutes,
      early_exit_minutes: sumEarlyExitMinutes(mine),
      entry_time: (scheduleByUser[username] && scheduleByUser[username].entry_time) || null,
      exit_time: (scheduleByUser[username] && scheduleByUser[username].exit_time) || null,
      shift: scheduleByUser[username]
        ? (scheduleByUser[username].shift
            || shiftFromTimes(scheduleByUser[username].entry_time, scheduleByUser[username].exit_time))
        : null,
      shift_label: scheduleByUser[username]
        ? shiftLabel(
            scheduleByUser[username].shift
              || shiftFromTimes(scheduleByUser[username].entry_time, scheduleByUser[username].exit_time),
            scheduleByUser[username].entry_time,
            scheduleByUser[username].exit_time)
        : 'sin asignar',
      owes_social_security: socialSecurityEnabled && lateMinutes >= threshold,
      owes_message: (socialSecurityEnabled && lateMinutes >= threshold)
        ? resolveOwesMessageFor(settings, scheduleByUser[username], username, 'esta quincena')
        : null,
      // La deuda en plata se cobra por hora alcanzada, no proporcional (ver
      // lateDebtCop). Con socialSecurityEnabled=true (Placer Studios) tiene
      // tope: pasado el umbral (`threshold`, 6h por defecto) la deuda pasa a
      // CERO en vez de seguir subiendo — ahí la modelo ya asume su propia
      // seguridad social esa quincena, no una multa en pesos (regla
      // confirmada 2026-09-05). Con el flag en false (código de venta a un
      // cliente nuevo, sin ese concepto laboral) NO hay tope: la multa sigue
      // creciendo normal como cualquier otro estudio esperaría — ver la
      // sección "Aviso de seguridad social" en CLAUDE.md. `debt_hours` NUNCA
      // tiene tope en ninguno de los dos casos: las horas reales de retraso
      // se siguen contando siempre, solo el cobro en COP cambia.
      debt_hours: lateDebtHours(lateMinutes),
      debt_cop: socialSecurityEnabled
        ? lateDebtCopCapped(lateMinutes, feeCop, threshold)
        : lateDebtCop(lateMinutes, feeCop),
      days_validated: mine.filter((d) => d.status === 'validada').length,
    };
  });

  // Ventana de gracia del aviso de seguridad social (pedido 2026-09-16): la
  // quincena corta el 15/fin de mes pero se paga 5 dias despues (20 o 5) --
  // la modelo que cruzo el umbral sigue debiendolo hasta ese pago real, asi
  // que el aviso de la quincena que ACABA DE TERMINAR se mantiene visible
  // ademas del resumen normal de la quincena en curso (que sigue su propio
  // conteo desde cero, sin mezclarse). Solo hace la consulta extra dentro de
  // esa ventana de 5 dias -- el resto del mes no cuesta nada de mas.
  let carryover = null;
  const prevPeriod = previousAttendancePeriod(today);
  if (socialSecurityEnabled && prevPeriod && today <= prevPeriod.payoutDate) {
    const prevDays = await sbListAttendanceDays(prevPeriod.start, prevPeriod.end, onlyMine);
    const prevTotals = usernames.map((username) => {
      const mine = prevDays.filter((d) => d.username === username);
      const lateMinutes = sumLateMinutes(mine);
      if (lateMinutes < threshold) return null;
      return {
        username,
        late_minutes: lateMinutes,
        owes_message: resolveOwesMessageFor(settings, scheduleByUser[username], username, 'la quincena pasada'),
      };
    }).filter(Boolean);
    if (prevTotals.length) {
      carryover = {
        period: { start: prevPeriod.start, end: prevPeriod.end, label: prevPeriod.label, payout_date: prevPeriod.payoutDate, payout_label: prevPeriod.payoutLabel },
        totals: prevTotals,
      };
    }
  }

  const payload = {
    role: session.role,
    username: session.username,
    today,
    now: new Date(now).toISOString(),
    now_time: studioTimeStr(now),
    period,
    threshold_minutes: threshold,
    late_hour_fee_cop: feeCop,
    social_security_enabled: socialSecurityEnabled,
    early_exit_charge: EARLY_EXIT_CHARGE_ENABLED,
    shifts: ATTENDANCE_SHIFTS,
    schedule,
    days,
    justifications,
    totals,
    carryover,
  };

  if (isStaff) {
    payload.models = usernames;
    payload.pending = days.filter((d) => d.status === 'pendiente');
    // Pedido 2026-10-17: que esto no obligue a abrir la hoja completa --
    // visible de una vez en Modelos → Asistencia, igual que "Llegadas por
    // validar". Un día entra aquí si tiene retraso, nadie lo revisó todavía,
    // y hay un justificante (cualquier kind salvo 'salida_temprano') subido
    // para esa misma fecha -- el mismo criterio que checkAutoExcuseLateJustifications
    // usa para decidir a quién se le acepta sola a los 20 min.
    payload.pendingCorrections = (await sbListPendingCorrections()).map((c) => ({
      ...c,
      deadline_at: new Date(Date.parse(c.created_at) + AUTO_APPROVE_CORRECTION_AFTER_MS).toISOString(),
    }));
    // Historial de excusas con su decision (aprobada / rechazada / pendiente).
    // Solo staff: administrador y CEO.
    payload.excuseLog = buildExcuseLog(days, justifications);
    payload.pendingLateExcuses = findPendingExcuses(days, justifications).map((p) => ({
      id: p.day.id,
      username: p.day.username,
      work_date: p.day.work_date,
      which: p.which,
      late_minutes: p.minutes,
      justification_kind: p.just.kind,
      justification_body: p.just.body,
      justification_created_at: p.just.created_at,
      deadline_at: new Date(Date.parse(p.just.created_at) + AUTO_EXCUSE_LATE_AFTER_MS).toISOString(),
    }));
  } else {
    payload.my_day = days.find((d) => d.work_date === today) || null;
    payload.my_open_day = days.find((d) => !d.exit_at && d.status !== 'rechazada') || null;
    payload.my_total = totals[0] || null;
    payload.my_excuses = buildExcuseLog(days, justifications);
    payload.my_corrections = (await sbListAttendanceCorrections(studioDateStr(now - 5 * 24 * 3600000), session.username)).slice(0, 10);
  }
  return payload;
}

// Hoja de una quincena YA CERRADA (pedido 2026-09-16: "donde queda el
// registro de las hojas de horas quincenales? debe haberlo" -- no habia
// ningun lugar para volver a ver una quincena pasada, a diferencia de
// Desprendibles que ya tenia historial). Reusa exactamente las mismas
// consultas y formulas que buildAttendancePayload (sumLateMinutes,
// lateDebtHours, lateDebtCopCapped/lateDebtCop) pero contra el rango de
// `refDateStr` en vez de hoy, y sin nada que solo tenga sentido para el dia
// en curso (pending, my_day, my_open_day, horas transmitidas). Es de solo
// lectura -- nada de esto se puede validar/corregir desde aca, para eso esta
// la vista del dia en curso.
async function buildAttendanceHistoryPayload(session, refDateStr) {
  await refreshSundayKinds();
  const period = studioQuincenaRange(refDateStr);
  if (!period) return null;
  const isStaff = session.role === 'administrador' || session.role === 'ceo';
  const onlyMine = isStaff ? null : session.username;

  const [settings, schedule, days, justifications, models] = await Promise.all([
    sbFetchAttendanceSettings(),
    sbListAttendanceSchedule(),
    sbListAttendanceDays(period.start, period.end, onlyMine),
    sbListAttendanceJustifications(period.start, period.end, onlyMine),
    isStaff ? sbFetchAllModels() : Promise.resolve([]),
  ]);

  const threshold = settings.late_threshold_minutes || ATTENDANCE_DEFAULTS.late_threshold_minutes;
  const feeCop = settings.late_hour_fee_cop != null ? settings.late_hour_fee_cop : ATTENDANCE_DEFAULTS.late_hour_fee_cop;
  const socialSecurityEnabled = settings.social_security_enabled !== false;
  const scheduleByUser = {};
  for (const s of schedule) scheduleByUser[s.username] = s;
  await annotateSpecialShifts(days, period, null, Date.now());

  const usernames = isStaff
    ? models.filter((m) => m.role === 'modelo').map((m) => m.username)
    : [session.username];
  const totals = usernames.map((username) => {
    const mine = days.filter((d) => d.username === username);
    const lateMinutes = sumLateMinutes(mine);
    const hers = scheduleByUser[username];
    return {
      username,
      late_minutes: lateMinutes,
      shift_label: hers
        ? shiftLabel(hers.shift || shiftFromTimes(hers.entry_time, hers.exit_time), hers.entry_time, hers.exit_time)
        : 'sin asignar',
      owes_social_security: socialSecurityEnabled && lateMinutes >= threshold,
      debt_hours: lateDebtHours(lateMinutes),
      debt_cop: socialSecurityEnabled
        ? lateDebtCopCapped(lateMinutes, feeCop, threshold)
        : lateDebtCop(lateMinutes, feeCop),
      days_validated: mine.filter((d) => d.status === 'validada').length,
    };
  });

  return {
    role: session.role,
    period,
    threshold_minutes: threshold,
    late_hour_fee_cop: feeCop,
    social_security_enabled: socialSecurityEnabled,
    early_exit_charge: EARLY_EXIT_CHARGE_ENABLED,
    days,
    justifications,
    totals,
    models: isStaff ? usernames : undefined,
  };
}

// Avisos de llegada para administrador y CEO. Ademas del aviso por modelo, si
// con esta validacion ya entraron TODAS y ninguna llego tarde, sale el aviso
// unico del dia. Ese se protege con una fila por fecha en la base
// (cb_attendance_daily_notice) para que no salga repetido si el admin valida,
// corrige y vuelve a validar.
async function notifyAttendanceValidated(username, officialMs, lateMinutes, workDate) {
  const hora = studioTimeStr(officialMs);
  let msg;
  // Domingo: día de extras, no hay retraso que reportar ni aviso de "todas
  // entraron a tiempo" (cada una tiene un horario distinto ese día).
  if (isStudioSunday(workDate)) {
    await sendPushToRole(['administrador', 'ceo'], username + ' entró a las ' + hora + ' (domingo).', { tag: 'placer-asistencia-' + username });
    return;
  }
  if (lateMinutes == null) {
    msg = username + ' entró a las ' + hora + '.';
  } else if (lateMinutes > 0) {
    msg = username + ' llegó a las ' + hora + ' — ' + lateMinutes + ' min de retraso.';
  } else if (lateMinutes <= -60) {
    // Llegada muy antes de su turno y sin extra/recuperación reclamada: no
    // se cuentan minutos (no tiene sentido decir "1000 min antes"). Sigue
    // registrada con su hora real en la hoja.
    msg = username + ' entró fuera de su turno: ' + hora + '.';
  } else if (lateMinutes < 0) {
    msg = username + ' llegó temprano: ' + hora + ' (' + Math.abs(lateMinutes) + ' min antes).';
  } else {
    msg = username + ' llegó justo a la hora: ' + hora + '.';
  }
  await sendPushToRole(['administrador', 'ceo'], msg, { tag: 'placer-asistencia-' + username });

  const schedule = await sbListAttendanceSchedule();
  if (!schedule.length) return;
  const dayRows = await sbListAttendanceDays(workDate, workDate, null);
  const validated = dayRows.filter((d) => d.status === 'validada');
  const allIn = schedule.every((s) => validated.some((d) => d.username === s.username));
  if (!allIn) return;
  const anyLate = validated.some((d) => typeof d.late_minutes === 'number' && d.late_minutes > 0);
  if (anyLate) return;
  const firstTimeToday = await sbClaimDailyAttendanceNotice(workDate);
  if (!firstTimeToday) return;
  await sendPushToRole(['administrador', 'ceo'], 'TODAS TUS MODELOS ENTRARON A TIEMPO', { tag: 'placer-asistencia-todas' });
}

// Si una jornada VALIDADA se queda sin salida marcada 1h despues de que su
// turno debia terminar, se marca sola (exit_source: 'auto') en vez de
// quedar abierta para siempre — pedido explicito del usuario 2026-09-09. El
// fin de turno se calcula desde la ENTRADA OFICIAL de ese dia (no la
// programada): si llego tarde, su turno real tambien se corrio, y marcarle
// la salida antes de que termine su turno real seria injusto. Se avisa
// solo a administrador/ceo, con la modelo y la hora que quedo marcada.
let autoExitRunning = false;
const BROADCAST_EARLY_EXIT_CONFIRM_MS = 3 * 60 * 60 * 1000;
async function checkAutoExits() {
  if (autoExitRunning) return;
  autoExitRunning = true;
  try {
    const now = Date.now();
    const from = studioDateStr(now - 3 * 24 * 3600000);
    const to = studioDateStr(now);
    const [days, schedule] = await Promise.all([sbListAttendanceDays(from, to, null), sbListAttendanceSchedule()]);
    const scheduleByUser = {};
    for (const s of schedule) scheduleByUser[s.username] = s;
    const open = days.filter((d) => !d.exit_at && d.status === 'validada' && d.official_at);
    const openUsers = Array.from(new Set(open.map((d) => d.username)));
    const events = openUsers.length ? await sbListBroadcastEventsRange(openUsers, now - 5 * 24 * 3600000, now) : [];
    const eventsByUser = {};
    for (const e of events) (eventsByUser[e.username] = eventsByUser[e.username] || []).push(e);
    for (const d of open) {
      const hers = scheduleByUser[d.username];
      if (!hers || !hers.exit_time) continue;
      const durationMin = shiftDurationMinutes(hers.entry_time, hers.exit_time);
      if (durationMin == null) continue;
      let shiftEndMs = Date.parse(d.official_at) + durationMin * 60000;
      // Vino a una extra/recuperación: puede seguir con su turno normal, así que
      // no se cierra sola antes de la salida de ese turno.
      const vinoAExtra = d.arrival_kind === 'extra' || d.arrival_kind === 'recuperacion';
      if (vinoAExtra) shiftEndMs = Math.max(shiftEndMs, expectedExitMs(d, hers.entry_time, hers.exit_time) || 0);

      // Pedido 2026-10-20: si nunca tocó "Salir" pero dejó de transmitir y no
      // volvió en 3 h, la salida es la hora en que dejó de transmitir, y si
      // fue antes de su hora de salida ese tiempo se cobra (sin justificante,
      // mismo flujo que una salida antes de tiempo marcada por ella). Domingo
      // no aplica: es día de extras.
      if (!isStudioSunday(d.work_date) && hers.entry_time) {
        const scheduledExitMs = expectedExitMs(d, hers.entry_time, hers.exit_time);
        const det = findBroadcastEarlyExit(eventsByUser[d.username] || [], Date.parse(d.official_at), scheduledExitMs, now, BROADCAST_EARLY_EXIT_CONFIRM_MS);
        if (det.state === 'wait') continue;
        if (det.state === 'early' && vinoAExtra) {
          // Solo hizo la extra/recuperación: sale a la hora real, sin salida antes de tiempo.
          await sbUpdateAttendanceDay(d.id, { exit_at: new Date(det.stopMs).toISOString(), exit_source: 'auto' });
          continue;
        }
        if (det.state === 'early') {
          const early = computeEarlyExitMinutes(det.stopMs, scheduledExitMs);
          if (early != null && early > 0) {
            const upd = await sbUpdateAttendanceDay(d.id, {
              exit_at: new Date(det.stopMs).toISOString(), exit_source: 'temprano',
              early_exit_minutes: early, early_exit_excused: false, early_exit_reviewed_at: null,
            });
            if (upd) {
              sbLogAudit({ username: 'sistema', role: 'sistema' }, 'attendance_auto_exit_broadcast', d.username,
                { work_date: d.work_date, stop_at: new Date(det.stopMs).toISOString(), early_exit_minutes: early }).catch(() => {});
              sendPushToRole(['administrador', 'ceo'],
                d.username + ' dejó de transmitir a las ' + studioTimeStr(det.stopMs) + ' y no volvió en 3 h — quedó como salida ' + early + ' min antes de su hora.',
                { tag: 'placer-asistencia-autoexit-' + d.username + '-' + d.work_date }
              ).catch(() => {});
            }
            continue;
          }
        }
      }

      if (now - shiftEndMs < 60 * 60000) continue;
      const updated = await sbUpdateAttendanceDay(d.id, { exit_at: new Date(shiftEndMs).toISOString(), exit_source: 'auto' });
      if (updated) {
        sendPushToRole(['administrador', 'ceo'],
          'Se marcó sola la salida de ' + d.username + ' (pasó 1h sin marcarla) — quedó a las ' + studioTimeStr(shiftEndMs) + '.',
          { tag: 'placer-asistencia-autoexit-' + d.username + '-' + d.work_date }
        ).catch(() => {});
      }
    }
  } catch (e) {
    console.error('Error chequeando salidas automáticas: ' + e.message);
  } finally {
    autoExitRunning = false;
  }
}

function startAutoExitChecking() {
  checkAutoExits();
  setInterval(checkAutoExits, 5 * 60 * 1000);
}

// Si el administrador no valida una llegada REPORTADA en 15 min, se asume
// que llegó a la hora que puso y se valida sola — mismo resultado que el
// admin eligiendo "Sí llegó a esa hora" (pedido explícito del usuario
// 2026-09-26). No es una cuarta opción nueva de validación: reusa
// exactamente esa misma rama (official_at = reported_at, official_source:
// 'reportada'), así que en la tabla/CSV queda indistinguible de una
// validación manual con "Sí llegó a esa hora" — ningún lugar del frontend
// necesitó tocarse. `validated_by` guarda un texto fijo (no es un username
// real) solo para trazabilidad interna en cb_audit_log; nunca se muestra en
// la UI (confirmado — `validated_by` no se lee en ningún lado del
// frontend). Si el admin valida ANTES de los 15 min, la fila ya no está
// `pendiente` y esta rutina la ignora sin hacer nada.
const AUTO_VALIDATE_ARRIVAL_AFTER_MS = 15 * 60 * 1000;
let autoValidateArrivalsRunning = false;
// Ventana {startMs, endMs} de la extra o recuperacion reclamada para ese dia
// (null si no tiene ninguna). Ignora las que quedaron "no cumplio".
function claimedExtraWindow(shifts, username, workDate) {
  const sh = (shifts || []).find((x) => x.claimed_by === username
    && String(x.shift_date).slice(0, 10) === workDate
    && x.attendance_status !== 'no_cumplio'
    && x.start_time);
  if (!sh) return null;
  const d = String(sh.shift_date).slice(0, 10);
  const startMs = studioScheduledMs(d, normalizeClock(sh.start_time));
  const endMs = sh.end_time ? studioInstantAfter(d, normalizeClock(sh.end_time), normalizeClock(sh.start_time)) : null;
  return startMs == null ? null : { startMs, endMs };
}

// Dias (id de jornada) ya avisados al admin porque no estaba transmitiendo a la hora de su extra.
const extraSinTransmisionAvisada = new Set();

async function checkAutoValidateArrivals() {
  if (autoValidateArrivalsRunning) return;
  autoValidateArrivalsRunning = true;
  try {
    const now = Date.now();
    const from = studioDateStr(now - 3 * 24 * 3600000);
    const to = studioDateStr(now);
    const [days, schedule, shifts] = await Promise.all([sbListAttendanceDays(from, to, null), sbListAttendanceSchedule(), sbListShifts()]);
    const scheduleByUser = {};
    for (const s of schedule) scheduleByUser[s.username] = s;
    for (const d of days) {
      if (d.status !== 'pendiente') continue;
      const reportedMs = Date.parse(d.reported_at);
      if (now - reportedMs < AUTO_VALIDATE_ARRIVAL_AFTER_MS) continue;

      // Misma relectura de horario que /api/attendance/validate: si al
      // reportar todavía no tenía horario asignado, se vuelve a mirar acá.
      let scheduledMs = d.scheduled_at ? Date.parse(d.scheduled_at) : null;
      if (scheduledMs == null) {
        const hers = scheduleByUser[d.username];
        if (hers) scheduledMs = studioScheduledMs(d.work_date, hers.entry_time);
      }
      // Si tiene extra reclamada ese dia, la referencia es la hora de la extra
      // y llegar antes de ella no cuenta como temprano.
      const win = claimedExtraWindow(shifts, d.username, d.work_date);
      // Extra que cubre su hora normal de entrada. A la hora en punto se mira si
      // esta transmitiendo: si si, se valida sola en esa hora. Si no, NO se valida:
      // se avisa solo al administrador para que mire si entro a esa hora.
      const cubre = win && scheduledMs != null && win.startMs <= scheduledMs && (win.endMs == null || win.endMs >= scheduledMs);
      if (cubre) {
        if (now < scheduledMs) continue;
        const tr = trackers.get(d.username);
        if (!(tr && tr.online)) {
          if (!extraSinTransmisionAvisada.has(d.id)) {
            extraSinTransmisionAvisada.add(d.id);
            sendPushToRole('administrador',
              d.username + ' no está transmitiendo a las ' + studioTimeStr(scheduledMs) + ' (su extra cubre ese horario). Revisa si entró a esa hora y valídala.',
              { tag: 'placer-extra-sin-transmision-' + d.id }).catch(() => {});
          }
          continue;
        }
      }
      const ref = applyExtraReference(scheduledMs, reportedMs, win);
      scheduledMs = ref.scheduledMs;
      const officialMs = ref.officialMs;
      const lateMinutes = scheduledMs != null ? computeLateMinutes(officialMs, scheduledMs) : null;
      const updated = await sbUpdateAttendanceDay(d.id, {
        status: 'validada',
        scheduled_at: scheduledMs != null ? new Date(scheduledMs).toISOString() : null,
        official_at: new Date(officialMs).toISOString(),
        official_source: 'reportada',
        validated_at: new Date(now).toISOString(),
        validated_by: 'sistema (15 min sin validar)',
        late_minutes: lateMinutes,
        reject_reason: null,
      });
      if (updated) {
        await sbLogAudit({ username: 'sistema', role: 'sistema' }, 'attendance_auto_validate', d.username, {
          id: d.id, work_date: d.work_date, late_minutes: lateMinutes, reported_at: d.reported_at,
        });
        notifyAttendanceValidated(d.username, reportedMs, lateMinutes, d.work_date).catch(() => {});
      }
    }
  } catch (e) {
    console.error('Error auto-validando llegadas: ' + e.message);
  } finally {
    autoValidateArrivalsRunning = false;
  }
}

function startAutoValidateArrivalsChecking() {
  checkAutoValidateArrivals();
  setInterval(checkAutoValidateArrivals, 5 * 60 * 1000);
}

// Si el administrador no responde una corrección de hora en 30 min, se da
// por buena (pedido explícito 2026-11-09). Mismo patrón que
// checkAutoValidateArrivals; el claim condicional evita que el poller y el
// admin la resuelvan dos veces.
let autoApproveCorrectionsRunning = false;
async function checkAutoApproveCorrections() {
  if (autoApproveCorrectionsRunning) return;
  autoApproveCorrectionsRunning = true;
  try {
    const now = Date.now();
    for (const c of await sbListPendingCorrections()) {
      if (now - Date.parse(c.created_at) < AUTO_APPROVE_CORRECTION_AFTER_MS) continue;
      const result = await resolveAttendanceCorrection(c.id, true, 'sistema (30 min sin responder)');
      if (!result.ok) continue;
      await sbLogAudit({ username: 'sistema', role: 'sistema' }, 'attendance_correction_auto_approve', c.username, {
        id: c.id, work_date: c.work_date, field: c.field, requested_at: c.requested_at,
      });
      sendPushToUser(c.username, 'Tu corrección de ' + c.field + ' fue aprobada.', { tag: 'placer-correccion-resuelta-' + c.username }).catch(() => {});
    }
  } catch (e) {
    console.error('Error auto-aprobando correcciones: ' + e.message);
  } finally {
    autoApproveCorrectionsRunning = false;
  }
}

function startAutoApproveCorrectionsChecking() {
  checkAutoApproveCorrections();
  setInterval(checkAutoApproveCorrections, 2 * 60 * 1000);
}

// Pedido real 2026-10-17: "si no se valida un retraso... por más de 20
// minutos se tipificará como válida la justificación" -- mismo mecanismo que
// checkAutoValidateArrivals (el admin puede olvidarse de revisar, y el
// default es aceptar en vez de dejarlo en limbo), pero para la OTRA mitad del
// flujo: cuando una modelo sube un justificante para un día que YA llegó
// tarde, el admin tiene 20 min para aceptarlo o rechazarlo a mano
// (`/api/attendance/day/excuse-late`, que ahora también guarda
// `late_excuse_reviewed_at`) antes de que se acepte sola. `late_excuse_reviewed_at`
// es lo que distingue "nunca se revisó" de "el admin ya dijo que no" --
// sin esa columna, un rechazo explícito (`late_excused: false`) sería
// indistinguible del estado inicial y este poller lo terminaría aceptando
// igual pasados los 20 min. Cualquier tipo de justificante sirve EXCEPTO
// 'salida_temprano' (eso es sobre la hora de SALIDA, no tiene nada que ver
// con haber llegado tarde).
const AUTO_EXCUSE_LATE_AFTER_MS = 20 * 60 * 1000;
let autoExcuseLateRunning = false;

// Retrasos y salidas antes de tiempo SIN revisar que tienen un justificante
// del mismo día. 2026-10-20: se sumó la salida antes de tiempo. Qué
// justificante cubre qué: 'salida_temprano' solo la salida, 'retraso' solo la
// entrada, cualquier otro (salud, internet, otro...) cubre las dos. Por cada
// día+tipo decide el justificante más viejo (el que arranca los 20 min).
// Decision de cada justificante de la quincena, leida de la jornada que le
// corresponde (mismo dia y modelo). Las banderas que deciden son las que ya
// usan las reglas de cobro: late_excused / late_excuse_reviewed_at para
// retraso, early_exit_excused / early_exit_reviewed_at para salida temprana.
// Un rechazo de retraso ademas convierte el dia en falta (official_source 'falta').
function buildExcuseLog(days, justifications) {
  const out = [];
  for (const j of justifications) {
    const d = days.find((x) => x.username === j.username && x.work_date === j.work_date) || null;
    let status = 'sin jornada';
    let reviewedAt = null;
    if (d) {
      if (j.kind === 'salida_temprano') {
        reviewedAt = d.early_exit_reviewed_at || null;
        if (reviewedAt) status = d.early_exit_excused ? 'aprobada' : 'rechazada';
        else status = d.early_exit_minutes > 0 ? 'pendiente' : 'sin efecto';
      } else if (j.kind === 'falta') {
        status = d.official_source === 'falta_justificada' ? 'aprobada' : 'sin efecto';
      } else {
        reviewedAt = d.late_excuse_reviewed_at || null;
        if (reviewedAt) status = d.late_excused ? 'aprobada' : 'rechazada';
        else status = d.late_minutes > 0 ? 'pendiente' : 'sin efecto';
      }
    }
    out.push({
      id: j.id, day_id: d ? d.id : null, username: j.username, work_date: j.work_date, kind: j.kind, body: j.body,
      created_at: j.created_at, has_file: !!j.excuse_filename, status, reviewed_at: reviewedAt,
      reject_reason: d ? (j.kind === 'salida_temprano' ? d.early_exit_reject_reason : (j.kind === 'falta' ? null : d.late_reject_reason)) || null : null,
      late_minutes: d ? d.late_minutes : null,
    });
  }
  return out;
}

// Motivo de rechazo escrito por admin/CEO: obligatorio, 3 a 300 caracteres.
function readRejectReason(body) {
  const t = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (t.length < 3 || t.length > 300) return null;
  return t;
}

// Aviso SOLO a la modelo dueña de la jornada, con el motivo. No dice quien
// rechazo. Fire-and-forget: nunca bloquea ni rompe la respuesta al admin/CEO.
function notifyExcuseRejected(day, tipo, motivo, convertidaEnFalta) {
  const fecha = day.work_date;
  const extra = convertidaEnFalta ? ' El día quedó como falta.' : '';
  const body = 'Tu justificante de ' + tipo + ' del ' + fecha + ' no fue aceptado. Motivo: ' + motivo + '.' + extra;
  sendPushToUser(day.username, body, { tag: 'placer-excusa-rechazada-' + day.id }).catch(() => {});
}

function findPendingExcuses(days, justifications) {
  const oldest = (list) => list.slice().sort((a, b) => (a.created_at < b.created_at ? -1 : 1))[0];
  const out = [];
  for (const d of days) {
    if (isStudioSunday(d.work_date)) continue;
    const mine = justifications.filter((j) => j.username === d.username && j.work_date === d.work_date);
    if (d.late_minutes > 0 && !d.late_excused && !d.late_excuse_reviewed_at) {
      const just = oldest(mine.filter((j) => j.kind !== 'salida_temprano'));
      if (just) out.push({ day: d, which: 'late', minutes: d.late_minutes, just });
    }
    if (EARLY_EXIT_CHARGE_ENABLED && d.early_exit_minutes > 0 && !d.early_exit_excused && !d.early_exit_reviewed_at) {
      const just = oldest(mine.filter((j) => j.kind !== 'retraso'));
      if (just) out.push({ day: d, which: 'early', minutes: d.early_exit_minutes, just });
    }
  }
  return out;
}

async function checkAutoExcuseLateJustifications() {
  if (autoExcuseLateRunning) return;
  autoExcuseLateRunning = true;
  try {
    const now = Date.now();
    const from = studioDateStr(now - 3 * 24 * 3600000);
    const to = studioDateStr(now);
    const [days, justifications] = await Promise.all([
      sbListAttendanceDays(from, to, null),
      sbListAttendanceJustifications(from, to, null),
    ]);
    for (const p of findPendingExcuses(days, justifications)) {
      if (now - Date.parse(p.just.created_at) < AUTO_EXCUSE_LATE_AFTER_MS) continue;
      const nowIso = new Date(now).toISOString();
      const patch = p.which === 'late'
        ? { late_excused: true, late_excuse_reviewed_at: nowIso }
        : { early_exit_excused: true, early_exit_reviewed_at: nowIso };
      const updated = await sbUpdateAttendanceDay(p.day.id, patch);
      if (updated) {
        await sbLogAudit({ username: 'sistema', role: 'sistema' },
          p.which === 'late' ? 'attendance_auto_excuse_late' : 'attendance_auto_excuse_early', p.day.username, {
            id: p.day.id, work_date: p.day.work_date, minutes: p.minutes, justification_id: p.just.id,
          });
      }
    }
  } catch (e) {
    console.error('Error auto-aceptando justificantes de retraso: ' + e.message);
  } finally {
    autoExcuseLateRunning = false;
  }
}

function startAutoExcuseLateChecking() {
  checkAutoExcuseLateJustifications();
  setInterval(checkAutoExcuseLateJustifications, 5 * 60 * 1000);
}

// Escritura critica (mueve dinero): reintenta antes de rendirse, y si aun asi
// falla, lo deja bien visible en los logs en vez de tragarselo en silencio.
async function sbWriteCritical(label, url, body) {
  const attempts = 3;
  for (let i = 1; i <= attempts; i++) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { ...SB_HEADERS, Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify(body),
      });
      if (resp.ok) return true;
      // 409 = choca con un UNIQUE (username,event_id): la fila YA esta guardada
      // (Chaturbate reenvio un evento tras retomar un cursor algo viejo). Eso
      // es exito para quien llama -- si no, el cursor nunca avanzaria.
      if (resp.status === 409) return true;
      if (i === attempts) console.error('FALLO GUARDANDO ' + label + ' tras ' + attempts + ' intentos: HTTP ' + resp.status + ' ' + JSON.stringify(body));
    } catch (e) {
      if (i === attempts) console.error('FALLO GUARDANDO ' + label + ' tras ' + attempts + ' intentos: ' + e.message + ' ' + JSON.stringify(body));
    }
    if (i < attempts) await sleep(1000 * i);
  }
  return false;
}

// Igual que sbWriteCritical pero para PATCH (actualizar una fila existente en
// vez de insertar una nueva) — mismo criterio de reintentos, para updates que
// tambien representan dinero (ej. last_balance: si un PATCH falla y se traga
// el error en silencio, el proximo sondeo de balance vuelve a leer el valor
// viejo y contaria de nuevo la misma subida como si fuera plata nueva).
async function sbPatchCritical(label, url, body) {
  const attempts = 3;
  for (let i = 1; i <= attempts; i++) {
    try {
      const resp = await fetch(url, {
        method: 'PATCH',
        headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
        body: JSON.stringify(body),
      });
      if (resp.ok) return true;
      if (i === attempts) console.error('FALLO ACTUALIZANDO ' + label + ' tras ' + attempts + ' intentos: HTTP ' + resp.status + ' ' + JSON.stringify(body));
    } catch (e) {
      if (i === attempts) console.error('FALLO ACTUALIZANDO ' + label + ' tras ' + attempts + ' intentos: ' + e.message + ' ' + JSON.stringify(body));
    }
    if (i < attempts) await sleep(1000 * i);
  }
  return false;
}

// Devuelven true solo si la fila quedo guardada (o ya existia): pollLoop no
// avanza el cursor si alguna falla, para que Chaturbate la vuelva a entregar.
async function sbInsertTip(username, tokens, eventId) {
  return sbWriteCritical('tip', SUPABASE_URL + '/rest/v1/cb_tips', { username, tokens, event_id: eventId });
}

async function sbInsertBroadcastEvent(username, eventType, eventId) {
  return sbWriteCritical('broadcast_event', SUPABASE_URL + '/rest/v1/cb_broadcast_events', { username, event_type: eventType, event_id: eventId });
}

// Cualquier evento de la Events API que no sea tip/broadcastStart/broadcastStop
// (privados, spy shows, fan club, compras de contenido, etc.) se guarda crudo
// aqui en vez de descartarse en silencio, para poder revisar despues si trae
// tokens que hoy no estamos contando en el pago.
// A diferencia de tips/broadcast events, esto es puro diagnostico (no
// dinero) — un solo intento, sin reintentos, y SIN await en el llamador para
// no frenar el procesamiento del resto de eventos del mismo poll si una sala
// con mucho trafico (chatMessage, userEnter/userLeave, follow) genera varios
// de estos seguidos.
async function sbInsertUnhandledEvent(username, method, payload) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_unhandled_events', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ username, method, payload }),
  }).catch(() => {});
}

// Un HTTP 4xx/5xx aislado contra una sola modelo (ej. "HTTP 403 para
// pinky_f00x") es la firma del blip horario ya diagnosticado y documentado en
// CLAUDE.md (cada ~62 min, se recupera solo en la siguiente consulta, nunca
// afecta el dinero) — llevaba 5 dias mandando push+correo cada vez, sin
// aportar nada nuevo despues del primer par de dias. Este filtro NO cambia
// que TODO error siga quedando en cb_api_errors (el chequeo diario del vigia
// sigue viendo el conteo completo); solo decide si amerita despertar al
// administrador ahora mismo. isHttpStatusApiError/evaluateApiErrorBurst viven
// en chaturbate-lib.js (son puras, con tests) — server.js solo guarda el
// estado (la lista de timestamps recientes) entre llamadas.
let recentHttpStatusApiErrors = [];

// Registro liviano de fallos de APIs externas (Chaturbate Stats, Stripchat)
// para poder detectar un cambio de API sin acceso a los logs de Render — un
// chequeo automatico programado revisa esta tabla y avisa si hay un salto de
// errores. Puro diagnostico, sin reintentos. Ademas empuja un push+correo
// inmediato al administrador, pero SOLO cuando de verdad amerita: un mensaje
// que no sea "HTTP <codigo> para <modelo>" (ej. la forma de la respuesta
// cambio) siempre avisa al toque, porque eso es justo lo que este registro
// existe para agarrar; un HTTP 4xx/5xx aislado se guarda pero no despierta a
// nadie a menos que se junten API_ERROR_BURST_THRESHOLD o mas en
// API_ERROR_BURST_WINDOW_MS — eso ya no es el blip conocido, es una racha
// real (mismo criterio que distingue el incidente del 2026-09-04 del patron
// horario benigno documentado despues).
async function sbLogApiError(source, message) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_api_errors', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ source, message }),
  }).catch(() => {});

  // 5xx = el servidor de Chaturbate/Stripchat esta caido o saturado (502/503/504),
  // no es culpa de nuestro token ni de la cuenta. Se guarda en cb_api_errors pero
  // nunca despierta a nadie: el siguiente sondeo que funciona trae el balance
  // acumulado, asi que no se pierde plata (pedido explicito 2026-10-28).
  // Lo que si avisa: 401/403/429 en racha (token revocado o bloqueo real) y
  // cualquier mensaje que no sea "HTTP <codigo> para <modelo>".
  const statusMatch = /^HTTP (\d{3}) /.exec(message || '');
  if (statusMatch && Number(statusMatch[1]) >= 500) return;

  let shouldAlert = true;
  let alertMessage = message;
  if (isHttpStatusApiError(message)) {
    const evalResult = evaluateApiErrorBurst(recentHttpStatusApiErrors, Date.now(), API_ERROR_BURST_WINDOW_MS, API_ERROR_BURST_THRESHOLD);
    recentHttpStatusApiErrors = evalResult.timestamps;
    shouldAlert = evalResult.isBurst;
    if (shouldAlert) {
      alertMessage = message + ' (van ' + evalResult.count + ' HTTP 4xx/5xx en los últimos 15 min — ya no es un blip aislado)';
    }
  }
  if (!shouldAlert) return;
  if (isAlertMuted(message)) return;

  sendPushToRole('administrador', 'Error en ' + source + ': ' + alertMessage, { tag: 'placer-api-error' }).catch(() => {});
  sendAlertEmail('Error en ' + source, alertMessage).catch(() => {});
}

async function sbFetchLastBroadcastEvent(username) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_broadcast_events?username=eq.' + encodeURIComponent(username) + '&select=event_type,created_at&order=created_at.desc&limit=1', { headers: SB_HEADERS });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0] : null;
}

// Trae de una vez el historial start/stop de varias modelos en un rango de
// fechas (para la hoja de asistencia: "horas transmitidas" por dia). Un solo
// fetch para toda la quincena en vez de uno por modelo por dia.
async function sbListBroadcastEventsRange(usernames, fromMs, toMs) {
  if (!usernames || !usernames.length) return [];
  const qs = '?select=username,event_type,created_at'
    + '&username=in.(' + usernames.map(encodeURIComponent).join(',') + ')'
    + '&created_at=gte.' + encodeURIComponent(new Date(fromMs).toISOString())
    + '&created_at=lte.' + encodeURIComponent(new Date(toMs).toISOString())
    + '&order=created_at.asc,id.asc';
  return sbFetchAllRows('cb_broadcast_events', qs);
}

async function sbFetchAllModels() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_models?select=username,role,created_at,stats_api_token&order=username.asc', { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbFetchTipsInRange(startIso, endIso) {
  const qs = '?select=username,tokens,created_at&created_at=gte.' + encodeURIComponent(startIso) + '&created_at=lte.' + encodeURIComponent(endIso) + '&order=id.asc';
  return sbFetchAllRows('cb_tips', qs);
}

async function sbFetchUserTipsSince(username, sinceIso) {
  const qs = '?select=tokens,created_at&username=eq.' + encodeURIComponent(username) + '&created_at=gte.' + encodeURIComponent(sinceIso) + '&order=id.asc';
  return sbFetchAllRows('cb_tips', qs);
}

// ---- Stripchat: la fuente es la Studio API oficial (ver pollStripchatEarnings). ----

async function sbUpsertStripchatEarningsBatch(rows, enteredBy) {
  if (!rows.length) return true;
  const body = rows.map((r) => ({
    username: r.username,
    period_start: r.period_start,
    period_end: r.period_end,
    tokens: r.tokens,
    entered_by: enteredBy,
    updated_at: new Date().toISOString(),
  }));
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_stripchat_earnings?on_conflict=username,period_start,period_end', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(body),
  });
  return resp.ok;
}

async function sbFetchStripchatEarningsForPeriod(periodStartStr, periodEndStr) {
  const qs = '?select=username,tokens&period_start=eq.' + encodeURIComponent(periodStartStr) + '&period_end=eq.' + encodeURIComponent(periodEndStr);
  return sbFetchMoneyRows('cb_stripchat_earnings', qs);
}

// Filas creadas por la reconciliación anterior de la frontera de 2 a.m. no
// son una fuente oficial de Stripchat. Se consultan una sola vez contra la
// API y, al quedar marcadas como stripchat-api, no se vuelven a tocar.
async function sbListStripchatPeriodsPendingApiReconcile() {
  const qs = '?select=period_start,period_end&entered_by=eq.admin-reconcile-2am-boundary';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_stripchat_earnings' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbFetchStripchatEarningsForUserSince(username, sincePeriodStartStr) {
  const qs = '?select=period_start,period_end,tokens&username=eq.' + encodeURIComponent(username) + '&period_start=gte.' + encodeURIComponent(sincePeriodStartStr);
  return sbFetchMoneyRows('cb_stripchat_earnings', qs);
}

async function sbFetchChaturbateExtraEarningsForPeriod(periodStartStr, periodEndStr) {
  const qs = '?select=username,tokens,note&period_start=eq.' + encodeURIComponent(periodStartStr) + '&period_end=eq.' + encodeURIComponent(periodEndStr);
  return sbFetchMoneyRows('cb_chaturbate_extra_earnings', qs);
}

async function sbFetchChaturbateExtraEarningsForUserSince(username, sincePeriodStartStr) {
  const qs = '?select=period_start,period_end,tokens&username=eq.' + encodeURIComponent(username) + '&period_start=gte.' + encodeURIComponent(sincePeriodStartStr);
  return sbFetchMoneyRows('cb_chaturbate_extra_earnings', qs);
}

// ---- Chaturbate: seguimiento automatico del balance (Stats API oficial) ----

async function sbFetchModelsWithStatsToken() {
  const qs = '?select=username,stats_api_token,last_balance,last_balance_at&stats_api_token=not.is.null';
  const r = await fetch(SUPABASE_URL + '/rest/v1/cb_models' + qs, { headers: SB_HEADERS });
  return r.ok ? r.json() : [];
}

async function sbSetStatsApiToken(username, statsToken) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ stats_api_token: statsToken, last_balance: null, last_balance_at: null }),
  });
  return resp.ok;
}

async function sbUpdateLastBalance(username, balance, sampledAtIso) {
  await sbPatchCritical('last_balance', SUPABASE_URL + '/rest/v1/cb_models?username=eq.' + encodeURIComponent(username), {
    last_balance: balance, last_balance_at: sampledAtIso,
  });
}

// true solo si el tick quedo guardado. Si no, quien llama NO debe avanzar
// last_balance: el proximo sondeo vuelve a ver la misma subida y la reintenta.
async function sbInsertBalanceTick(username, tokens, sampledAtIso) {
  return sbWriteCritical('balance_tick', SUPABASE_URL + '/rest/v1/cb_balance_ticks', { username, tokens, sampled_at: sampledAtIso });
}

// Cada vez que el balance baja (el retiro automatico diario de Chaturbate) se
// registra aca. No es dinero — es el rastro para poder verificar con datos a
// que hora UTC ocurre realmente el vaciado, y ajustar la ventana de sondeo
// denso si hiciera falta.
async function sbInsertBalanceReset(username, fromBalance, toBalance, detectedAtIso) {
  await fetch(SUPABASE_URL + '/rest/v1/cb_balance_resets', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'return=minimal' },
    body: JSON.stringify({ username, from_balance: fromBalance, to_balance: toBalance, detected_at: detectedAtIso }),
  }).catch(() => {});
}

async function sbFetchBalanceTicksInRange(startIso, endIso) {
  const qs = '?select=username,tokens,sampled_at&sampled_at=gte.' + encodeURIComponent(startIso) + '&sampled_at=lte.' + encodeURIComponent(endIso) + '&order=id.asc';
  return sbFetchAllRows('cb_balance_ticks', qs);
}

async function sbFetchUserBalanceTicksSince(username, sinceIso) {
  const qs = '?select=tokens,sampled_at&username=eq.' + encodeURIComponent(username) + '&sampled_at=gte.' + encodeURIComponent(sinceIso) + '&order=id.asc';
  return sbFetchAllRows('cb_balance_ticks', qs);
}

// ---- Base congelada de la quincena (CSV) ----
// Cuando se sube el historial de transacciones de una modelo que ya tiene el
// seguimiento de balance activo, ese CSV dice exactamente cuanto gano en la
// quincena HASTA su fecha de corte (todo incluido: privados, spy, fan club,
// contenido). Ese numero se congela como "base" junto con hasta cuando cubre,
// y de ahi en adelante solo se le suman los ticks de balance posteriores.
// Asi no se duplica (los ticks nuevos no re-cuentan lo que ya trae la base) ni
// se pierde lo viejo (la base no se descarta cuando los ticks crecen).
async function sbUpsertPeriodBase(row) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_chaturbate_period_base?on_conflict=username,period_start,period_end', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ ...row, updated_at: new Date().toISOString() }]),
  });
  return resp.ok;
}

async function sbFetchPeriodBaseForPeriod(periodStartStr, periodEndStr) {
  const qs = '?select=username,base_tokens,covers_until&period_start=eq.' + encodeURIComponent(periodStartStr) + '&period_end=eq.' + encodeURIComponent(periodEndStr);
  return sbFetchMoneyRows('cb_chaturbate_period_base', qs);
}

async function sbFetchPeriodBaseForUserSince(username, sincePeriodStartStr) {
  const qs = '?select=period_start,period_end,base_tokens,covers_until&username=eq.' + encodeURIComponent(username) + '&period_start=gte.' + encodeURIComponent(sincePeriodStartStr);
  return sbFetchMoneyRows('cb_chaturbate_period_base', qs);
}

async function sbReadOfficialCloses({ username, start, end }) {
  if (!OFFICIAL_CLOSES_ENABLED) return [];
  const qs = new URLSearchParams({
    select: 'username,period_start,period_end,official_tokens',
    period_start: (end ? 'eq.' : 'gte.') + start,
    order: 'period_start.asc,username.asc',
  });
  if (username) qs.set('username', 'eq.' + username);
  if (end) qs.set('period_end', 'eq.' + end);
  return sbFetchAllRows('cb_chaturbate_official_closes', '?' + qs);
}

async function sbInsertOfficialClose(record) {
  const resp = await fetch(SUPABASE_URL + '/rest/v1/cb_chaturbate_official_closes?on_conflict=username,period_start,period_end', {
    method: 'POST',
    headers: { ...SB_HEADERS, Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify(record),
  });
  if (!resp.ok) throw new Error('No se pudo escribir el cierre oficial (' + resp.status + ')');
  return (await resp.json()).length === 1;
}

async function trackedChaturbateForClose(username, period) {
  const start = new Date(period.start).toISOString();
  const filterRows = (rows, field) => rows.filter(r => {
    const at = Date.parse(r[field]);
    return at >= period.start && at <= period.end;
  });
  const samePeriod = r => r.period_start === period.startDate && r.period_end === period.endDate;
  const [tips, ticks, bases, extras] = await Promise.all([
    sbFetchUserTipsSince(username, start), sbFetchUserBalanceTicksSince(username, start),
    sbFetchPeriodBaseForUserSince(username, period.startDate),
    sbFetchChaturbateExtraEarningsForUserSince(username, period.startDate),
  ]);
  return resolveChaturbateTokens({
    base: bases.find(samePeriod) || null,
    ticks: filterRows(ticks, 'sampled_at'),
    tips: filterRows(tips, 'created_at'),
    extraTokens: extras.filter(samePeriod).reduce((sum, r) => sum + r.tokens, 0),
  });
}

// resolveChaturbateTokens ahora vive en chaturbate-lib.js (testeada ahi con
// node --test) — ver el require de arriba.

// Consulta la Stats API oficial de Chaturbate por el balance actual de
// tokens de una modelo. null si algo falla (token invalido, API caida, etc.)
// para que una modelo con problemas no tumbe el sondeo de las demas.
// Marca hasta cuando no vale la pena volver a consultar la Stats API porque
// nos esta limitando (403/429). Ver BALANCE_RATE_LIMIT_COOLDOWN_MS.
let chaturbateRateLimitedUntil = 0;

async function fetchChaturbateBalance(username, statsToken) {
  const url = CHATURBATE_STATS_BASE + '?username=' + encodeURIComponent(username) + '&token=' + encodeURIComponent(statsToken);
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS) });
    if (!resp.ok) {
      if (resp.status === 403 || resp.status === 429) {
        chaturbateRateLimitedUntil = Date.now() + BALANCE_RATE_LIMIT_COOLDOWN_MS;
      }
      console.error('Chaturbate Stats API respondio ' + resp.status + ' para ' + username);
      sbLogApiError('chaturbate_stats', 'HTTP ' + resp.status + ' para ' + username);
      return null;
    }
    const data = await resp.json();
    if (!data || typeof data.token_balance !== 'number') {
      sbLogApiError('chaturbate_stats', 'respuesta sin token_balance para ' + username + ': ' + JSON.stringify(data));
      return null;
    }
    return data.token_balance;
  } catch (e) {
    console.error('Error consultando Chaturbate Stats API para ' + username + ': ' + e.message);
    sbLogApiError('chaturbate_stats', 'excepcion para ' + username + ': ' + e.message);
    return null;
  }
}

// Corre al iniciar el servidor y despues cada CHATURBATE_BALANCE_POLL_INTERVAL_MS
// para cada modelo que tenga un stats_api_token guardado. La primera vez que se
// sondea una modelo (last_balance null) solo se guarda el balance como punto de
// partida, sin registrar tick — no hay forma de saber cuanto de ese balance ya
// se conto antes por otro medio (tips/CSV), asi que se arranca en limpio desde
// ahi en vez de acreditar de golpe todo lo que tuviera acumulado.
// Evita corridas superpuestas: en la ventana densa pre-retiro (cada 20s) una
// corrida para varias modelos puede tardar mas que el propio intervalo si
// Chaturbate responde lento — sin esta guarda, dos corridas en paralelo leen
// el mismo last_balance viejo antes de que ninguna lo actualice y registran
// el mismo ingreso como dos ticks distintos (plata duplicada).
let balancePollRunning = false;
async function pollChaturbateBalances() {
  if (balancePollRunning) return;
  if (Date.now() < chaturbateRateLimitedUntil) return;
  balancePollRunning = true;
  try {
    const models = await sbFetchModelsWithStatsToken();
    for (const m of models) {
      // Si a mitad de la vuelta empezo a limitarnos, cortar aca en vez de
      // pedir el resto de las modelos para nada.
      if (Date.now() < chaturbateRateLimitedUntil) break;
      const balance = await fetchChaturbateBalance(m.username, m.stats_api_token);
      if (balance == null) continue;
      const nowIso = new Date().toISOString();
      if (m.last_balance != null && balance > m.last_balance) {
        // Si el tick no se guardo, no tocar last_balance: avanzarlo igual
        // perdia esa subida para siempre (el siguiente sondeo solo cuenta lo
        // que suba POR ENCIMA del nuevo last_balance).
        if (!(await sbInsertBalanceTick(m.username, balance - m.last_balance, nowIso))) continue;
      } else if (m.last_balance != null && balance < m.last_balance) {
        // Bajo: es el retiro automatico, no un gasto. No se resta nada del
        // acumulado (lo ya sumado sigue siendo plata que gano), solo se deja
        // rastro y el nuevo balance pasa a ser la base.
        await sbInsertBalanceReset(m.username, m.last_balance, balance, nowIso);
        // BUG REAL encontrado 2026-10-15 investigando un reclamo real de
        // pinky_f00x ("mis tokens no cuadran"): si entre un sondeo y el
        // siguiente el retiro automatico YA paso Y la modelo ya gano algo
        // nuevo desde entonces (balance aca no es 0, es un numero parcial),
        // ese numero parcial se perdia para siempre -- quedaba como la nueva
        // base silenciosa sin sumarse nunca a ningun tick, ni ahora ni
        // despues (los ticks futuros solo suman el crecimiento POR ENCIMA de
        // esta base, nunca la base en si). Confirmado con pinky_f00x: 5
        // retiros de su quincena actual cayeron en este caso exacto (ej.
        // 719->245, 955->218), perdiendo 638 tokens reales en total. Fix:
        // ese balance parcial YA es plata ganada desde el retiro real, asi
        // que se acredita como un tick mas, ademas de registrarse como reset.
        if (balance > 0) {
          // Mismo criterio: sin el tick guardado no se avanza la base, asi el
          // proximo sondeo vuelve a detectar el retiro y lo reintenta.
          if (!(await sbInsertBalanceTick(m.username, balance, nowIso))) continue;
        }
      }
      await sbUpdateLastBalance(m.username, balance, nowIso);
    }
  } catch (e) {
    console.error('Error en el sondeo de balance de Chaturbate: ' + e.message);
  } finally {
    balancePollRunning = false;
  }
}

// isNearChaturbateCashout ahora vive en chaturbate-lib.js — ver el require de arriba.

let balanceTickCount = 0;
function startChaturbateBalancePolling() {
  pollChaturbateBalances();
  setInterval(() => {
    balanceTickCount++;
    const everyTicks = isNearChaturbateCashout(Date.now())
      ? BALANCE_DENSE_EVERY_TICKS
      : BALANCE_NORMAL_EVERY_TICKS;
    if (balanceTickCount % everyTicks === 0) {
      pollChaturbateBalances();
    }
  }, BALANCE_TICK_MS);
}

// parseCsvLine, parseChaturbateTransactionsCsv y
// sumChaturbateCsvEarningsForPeriod ahora viven en chaturbate-lib.js — ver
// el require de arriba.

// "YYYY-MM-DD HH:MM:SS" del instante `ms` en UTC (SIN desplazar a Colombia),
// que es lo que hay que mandarle a periodStart/periodEnd de la Studio API de
// Stripchat.
//
// BUG REAL corregido 2026-09-17 -- mas viejo que el cambio de ayer (frontera
// de quincena a las 2 a.m.), pero recien expuesto por el. La version
// anterior mandaba la hora de PARED DE COLOMBIA como si fuera un timestamp
// sin zona horaria (ej. "2026-09-16 02:00:00" para las 2 a.m. Colombia).
// Pero Stripchat interpreta cualquier "YYYY-MM-DD HH:MM:SS" que le llega
// COMO SI FUERA UTC -- lo confirma su propia respuesta, que devuelve el
// mismo string etiquetado con "Z". Resultado: cada ventana pedida quedaba
// corrida 5 HORAS ANTES de lo real (Colombia = UTC-5): "2026-09-16 02:00:00"
// interpretado como UTC es, en Colombia, las 9 de la noche del dia 15 --
// tragandose hasta 5h de actividad de la quincena ANTERIOR en cada sondeo.
// Pasaba desapercibido en el uso normal porque en una quincena que dura dos
// semanas esas 5h "de mas" al principio quedan compensadas por las 5h
// "de menos" que faltan al final (el total completo no se nota tanto) --
// hasta que la frontera de quincena se estiro a las 2 a.m. el 2026-09-16,
// lo que hizo que esas 5h de corrimiento alcanzaran a tragarse actividad
// real de la noche del 15 hacia la quincena 16-30, mostrando tokens en un
// dia sin ninguna actividad real (confirmado por el usuario 2026-09-17:
// "hoy no trabajo nadie"). El arreglo es formatear `ms` DIRECTO en UTC, sin
// ningun desplazamiento -- asi lo que Stripchat interpreta como UTC
// coincide exactamente con el instante real que se le queria pedir.
function fmtStripchatDateTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
    + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
}

// Consulta la Studio API oficial de Stripchat (docs.stripchat.com) por los
// tokens de una modelo en un periodo exacto. Devuelve null si algo falla (API
// caida, modelo no existe en Stripchat, etc.) para que el resto del sondeo no
// se caiga por una sola modelo.
async function fetchStripchatModelEarnings(modelUsername, periodStartMs, periodEndMs) {
  const qs = '?periodStart=' + encodeURIComponent(fmtStripchatDateTime(periodStartMs)) + '&periodEnd=' + encodeURIComponent(fmtStripchatDateTime(periodEndMs));
  const url = STRIPCHAT_BASE + '/api/stats/v2/studios/username/' + encodeURIComponent(STRIPCHAT_STUDIO_USERNAME) + '/models/username/' + encodeURIComponent(modelUsername) + qs;
  try {
    const resp = await fetch(url, { headers: { 'API-Key': STRIPCHAT_API_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS) });
    if (!resp.ok) {
      console.error('Stripchat API respondio ' + resp.status + ' para ' + modelUsername);
      sbLogApiError('stripchat', 'HTTP ' + resp.status + ' para ' + modelUsername);
      return null;
    }
    const data = await resp.json();
    if (!data || typeof data.totalEarnings !== 'number') {
      sbLogApiError('stripchat', 'respuesta sin totalEarnings para ' + modelUsername + ': ' + JSON.stringify(data));
      return null;
    }
    return Math.round(data.totalEarnings);
  } catch (e) {
    console.error('Error consultando Stripchat API para ' + modelUsername + ': ' + e.message);
    sbLogApiError('stripchat', 'excepcion para ' + modelUsername + ': ' + e.message);
    return null;
  }
}

// Trae y guarda los tokens de Stripchat de la quincena actual para todas las
// modelos, de forma automatica. Se corre al iniciar el servidor y despues
// cada STRIPCHAT_POLL_INTERVAL_MS. El formulario manual de pegar/procesar
// sigue disponible como respaldo (por ejemplo si esta API llegara a fallar).
// Recibe cualquier objeto con {start, end, startDate, endDate} -- tanto
// getQuincena como stripchatQuincenaWindow cumplen esa forma. Separada de
// pollStripchatEarnings para que la reconciliacion de abajo (una quincena
// YA CERRADA) pueda reusar la misma logica sin duplicarla.
async function syncStripchatEarningsForPeriod(period) {
  const models = await sbFetchAllModels();
  const rows = [];
  // La cuenta de demostración 'prueba' no existe en Stripchat: no se consulta (evita errores 400 en cada ciclo).
  for (const m of models.filter((x) => x.role === 'modelo' && x.username !== ATTENDANCE_DEMO_USERNAME)) {
    const tokens = await fetchStripchatModelEarnings(m.username, period.start, period.end);
    if (tokens != null) rows.push({ username: m.username, period_start: period.startDate, period_end: period.endDate, tokens });
  }
  if (rows.length) await sbUpsertStripchatEarningsBatch(rows, 'stripchat-api');
  return rows.length;
}

// Re-sincroniza contra la API oficial cualquier fila de cb_stripchat_earnings
// que haya quedado marcada `entered_by: 'admin-reconcile-2am-boundary'` (una
// reconciliacion manual hecha a mano mientras la frontera de quincena vivio
// en las 2 a.m., ver CLAUDE.md) -- una sola vez por periodo, corre al
// iniciar el servidor. Usa stripchatQuincenaWindow (no getQuincena) para
// reconstruir el periodo: es data de Stripchat, asi que tiene que
// clasificarse con el reloj de medianoche de Stripchat, no con el de nomina.
async function reconcileStripchatPeriodsPendingApiReconcile() {
  if (!STRIPCHAT_ENABLED) return;
  try {
    const rows = await sbListStripchatPeriodsPendingApiReconcile();
    const keys = [...new Set(rows.map((r) => r.period_start + '|' + r.period_end))];
    for (const key of keys) {
      const [startDate, endDate] = key.split('|');
      const [year, month, day] = startDate.split('-').map(Number);
      const period = stripchatQuincenaWindow(studioWallToMs(year, month - 1, day, 12, 0, 0, 0));
      if (period.startDate !== startDate || period.endDate !== endDate) continue;
      const count = await syncStripchatEarningsForPeriod(period);
      console.log('Stripchat: reconciliadas ' + count + ' modelos para ' + period.startDate + ' al ' + period.endDate + ' desde la API oficial.');
    }
  } catch (e) {
    console.error('Error reconciliando quincena cerrada de Stripchat: ' + e.message);
  }
}

// Trae y guarda los tokens de Stripchat de la quincena actual para todas las
// modelos, de forma automatica. Se corre al iniciar el servidor y despues
// cada STRIPCHAT_POLL_INTERVAL_MS. El formulario manual de pegar/procesar
// sigue disponible como respaldo (por ejemplo si esta API llegara a fallar).
// Usa stripchatQuincenaWindow (corte de MEDIANOCHE Colombia), NUNCA
// getQuincena (corte de nomina, 23:30) -- Stripchat cierra su propio dia a
// medianoche, no a las 23:30 como Chaturbate. Ver el comentario de
// stripchatQuincenaWindow en chaturbate-lib.js (cuarta vuelta, 2026-09-22)
// para por que hace falta clasificar "que quincena es ahora" aparte y no
// solo cambiarle el corte al rango de getQuincena.
async function pollStripchatEarnings() {
  if (!STRIPCHAT_ENABLED) return;
  try {
    await syncStripchatEarningsForPeriod(stripchatQuincenaWindow(Date.now()));
  } catch (e) {
    console.error('Error en el sondeo de Stripchat: ' + e.message);
  }
  await resyncClosedStripchatPeriodIfDue();
}

// Segunda pasada de cierre de quincena (añadida 2026-10-05, tras encontrar
// que jax_f00x quedó con 47 tokens de más en 16-30 sept pese a que el sync
// automático corre siempre): el poll normal de arriba solo guarda la última
// foto que alcanza a tomar justo antes de que la quincena cambie — si
// Stripchat sigue ajustando sus números un rato después del cierre (ej. un
// show que termina de liquidarse), esa foto queda vieja para siempre, nada
// la vuelve a pedir. Esta función, llamada desde el mismo poll de 10 min,
// re-sincroniza la quincena que ACABA de cerrar una sola vez,
// STRIPCHAT_CLOSED_PERIOD_RESYNC_DELAY_MS después de su cierre -- tiempo
// suficiente para que Stripchat ya haya terminado de asentar cualquier
// ajuste tardío. `lastClosedPeriodResyncKey` es en memoria (no en DB): si el
// servidor se reinicia y vuelve a correr para el mismo período, el upsert es
// idempotente, solo reescribe el mismo número o lo corrige si cambió — no
// hay riesgo de duplicar nada.
const STRIPCHAT_CLOSED_PERIOD_RESYNC_DELAY_MS = 6 * 60 * 60 * 1000; // 6 horas
let lastClosedPeriodResyncKey = null;

async function resyncClosedStripchatPeriodIfDue() {
  try {
    const now = Date.now();
    const current = stripchatQuincenaWindow(now);
    const closedPeriod = stripchatQuincenaWindow(current.start - 1);
    const key = closedPeriod.startDate + '|' + closedPeriod.endDate;
    if (lastClosedPeriodResyncKey === key) return;
    if (now - closedPeriod.end < STRIPCHAT_CLOSED_PERIOD_RESYNC_DELAY_MS) return;
    lastClosedPeriodResyncKey = key;
    // BUG REAL visto en vivo el mismo 2026-10-05, primera corrida de esto:
    // sin pausa, este segundo barrido de 8 modelos caía pegado al barrido
    // normal de arriba (unos segundos de diferencia) y Stripchat devolvió
    // HTTP 429 (demasiadas solicitudes) para 2 modelos -- no se perdio nada
    // porque el proximo poll de 10 min las reintenta igual, pero no hace
    // falta arriesgarse: separar los dos barridos evita la ráfaga.
    await sleep(60 * 1000);
    const count = await syncStripchatEarningsForPeriod(closedPeriod);
    console.log('Stripchat: segunda pasada de cierre (' + closedPeriod.startDate + ' al ' + closedPeriod.endDate + '), ' + count + ' modelo(s) re-sincronizadas.');
  } catch (e) {
    console.error('Error en la segunda pasada de cierre de Stripchat: ' + e.message);
  }
}

// buildModelReports() vuelve a traer TODAS las propinas/balances de TODAS
// las modelos de la quincena completa cada vez que se llama -- sin este
// cache, cada sesion conectada (hasta 9: 7 modelos + admin + ceo) dispara
// ese trabajo completo en cada poll de /api/models, re-transfiriendo el
// historico entero de la quincena una y otra vez aunque no haya cambiado
// nada. 20s de cache es invisible para el usuario (nadie necesita ver un
// token nuevo con menos de 20s de diferencia) y corta la mayoria de esas
// llamadas redundantes cuando hay varias sesiones sondeando casi al mismo
// tiempo. Unico call site de buildModelReports() es /api/models -- si algun
// dia se llama desde otro lado, revisar si ese otro lado necesita el dato
// mas fresco que esto.
let modelReportsCache = null;
let modelReportsCacheAt = 0;
// Subido de 20s a 60s el 2026-10-01: revisando el historial completo de
// pg_stat_statements (31 dias desde el ultimo reset), las SELECT a
// cb_tips/cb_balance_ticks/cb_shifts/cb_stripchat_earnings/
// cb_chaturbate_extra_earnings/cb_chaturbate_period_base -- las 6 tablas
// que buildModelReports() lee en cada corrida -- sumaban cientos de miles
// de llamadas y cb_tips sola acumulaba mas tiempo de ejecucion que
// cualquier otra consulta del sistema. El poll del frontend ya esta en
// 180s (ver pollTimer en index.html) -- un cache de 20s dejaba mucho
// margen sin usar. 60s sigue siendo invisible para un dashboard de
// tokens/pago y corta de mas el numero de rebuilds reales por dia.
const MODEL_REPORTS_CACHE_MS = 60000;

async function buildModelReportsCached() {
  const now = Date.now();
  if (modelReportsCache && (now - modelReportsCacheAt) < MODEL_REPORTS_CACHE_MS) return modelReportsCache;
  modelReportsCache = await buildModelReports();
  modelReportsCacheAt = Date.now();
  return modelReportsCache;
}

async function buildModelReports() {
  const now = Date.now();
  const period = getQuincena(now);
  const startIso = new Date(period.start).toISOString();
  const endIso = new Date(period.end).toISOString();

  const [models, tips, stripchat, chaturbateExtra, balanceTicks, periodBases] = await Promise.all([
    sbFetchAllModels(),
    sbFetchTipsInRange(startIso, endIso),
    sbFetchStripchatEarningsForPeriod(period.startDate, period.endDate),
    sbFetchChaturbateExtraEarningsForPeriod(period.startDate, period.endDate),
    sbFetchBalanceTicksInRange(startIso, endIso),
    sbFetchPeriodBaseForPeriod(period.startDate, period.endDate),
  ]);

  const tipsByUser = {};
  const tipRowsByUser = {};
  for (const t of tips) {
    tipsByUser[t.username] = (tipsByUser[t.username] || 0) + t.tokens;
    (tipRowsByUser[t.username] = tipRowsByUser[t.username] || []).push(t);
  }
  const stripchatByUser = {};
  for (const s of stripchat) stripchatByUser[s.username] = (stripchatByUser[s.username] || 0) + s.tokens;
  const chaturbateExtraByUser = {};
  for (const c of chaturbateExtra) chaturbateExtraByUser[c.username] = (chaturbateExtraByUser[c.username] || 0) + c.tokens;
  const ticksByUser = {};
  for (const b of balanceTicks) (ticksByUser[b.username] = ticksByUser[b.username] || []).push(b);
  const baseByUser = {};
  for (const b of periodBases) baseByUser[b.username] = b;

  return models.map((m) => {
    const tr = trackers.get(m.username);
    const trackingSince = new Date(m.created_at).getTime();
    const trackedFrom = Math.max(trackingSince, period.start);
    const trackedTo = Math.min(now, period.end);
    const periodLenMs = period.end - period.start;
    const periodCoveragePct = Math.max(0, Math.min(100, ((trackedTo - trackedFrom) / periodLenMs) * 100));

    // El estado en linea se toma SOLO del evento recibido en esta conexion en vivo (tr.online),
    // nunca del historico en la base: si el servidor estuvo dormido (spin-down de Render) y se
    // perdio un broadcastStop, el ultimo evento guardado queda como "start" para siempre y la
    // modelo aparece en linea sin estarlo. Por eso cada reconexion arranca en "desconocida" hasta
    // que llega un evento real durante esa sesion.
    const online = tr && tr.online
      ? { state: 'online', since: tr.onlineSince || now }
      : { state: 'offline', since: null };

    const chaturbateTipsTokensPeriod = tipsByUser[m.username] || 0;
    const chaturbateExtraTokensPeriod = chaturbateExtraByUser[m.username] || 0;
    const userTicks = ticksByUser[m.username] || [];
    const userTips = tipRowsByUser[m.username] || [];
    const userBase = baseByUser[m.username] || null;
    const chaturbateBalanceTokensPeriod = userTicks.reduce((sum, t) => sum + t.tokens, 0);
    const chaturbateTokensPeriod = resolveChaturbateTokens({
      base: userBase,
      ticks: userTicks,
      tips: userTips,
      extraTokens: chaturbateExtraTokensPeriod,
    });
    const stripchatTokensPeriod = stripchatByUser[m.username] || 0;

    return {
      account: m.username,
      role: m.role || 'modelo',
      period: { label: period.label, payoutLabel: period.payoutLabel },
      totalTokensPeriod: chaturbateTokensPeriod + stripchatTokensPeriod,
      chaturbateTokensPeriod,
      chaturbateTipsTokensPeriod,
      chaturbateExtraTokensPeriod,
      chaturbateBalanceTokensPeriod,
      chaturbateAutoTracked: !!m.stats_api_token,
      chaturbateHasBase: !!userBase,
      stripchatTokensPeriod,
      reportGeneratedAt: now,
      trackingSince,
      periodCoveragePct,
      online,
      connection: {
        running: !!(tr && tr.running),
        status: tr ? tr.status : 'idle',
        lastError: tr ? tr.lastError : null,
      },
    };
  });
}

// Desprendible del ESTUDIO por quincena, historico (pedido 2026-09-16, para
// la pestaña Desprendibles) -- mismo calculo que buildModelReports ya hace
// para la quincena ACTUAL (suma de tokens de TODAS las modelos x
// STUDIO_PAYOUT_RATE_USD_PER_TOKEN, la tarifa del estudio, no la de cada
// modelo), pero para las ultimas `count` quincenas. NUNCA se llama para una
// sesion modelo (ver el call site en /api/payslips) -- revela el margen
// real del estudio por token, mismo criterio que studio_rate_usd_per_token
// en /api/models. Las 6 quincenas se resuelven en paralelo, no en serie.
async function buildStudioPayoutHistory(count) {
  const periods = getQuincenaHistory(count, Date.now());
  const [models, dollar] = await Promise.all([sbFetchAllModels(), getDollarRate()]);
  const modeloUsernames = models.filter((m) => m.role === 'modelo').map((m) => m.username);

  return Promise.all(periods.map(async (p, idx) => {
    const [tips, stripchat, chaturbateExtra, balanceTicks, periodBases, officialCloses] = await Promise.all([
      sbFetchTipsInRange(new Date(p.start).toISOString(), new Date(p.end).toISOString()),
      sbFetchStripchatEarningsForPeriod(p.startDate, p.endDate),
      sbFetchChaturbateExtraEarningsForPeriod(p.startDate, p.endDate),
      sbFetchBalanceTicksInRange(new Date(p.start).toISOString(), new Date(p.end).toISOString()),
      sbFetchPeriodBaseForPeriod(p.startDate, p.endDate),
      idx === 0 ? [] : sbReadOfficialCloses({ start: p.startDate, end: p.endDate }),
    ]);
    const tipsByUser = {}, tipRowsByUser = {};
    for (const t of tips) {
      tipsByUser[t.username] = (tipsByUser[t.username] || 0) + t.tokens;
      (tipRowsByUser[t.username] = tipRowsByUser[t.username] || []).push(t);
    }
    const stripchatByUser = {};
    for (const s of stripchat) stripchatByUser[s.username] = (stripchatByUser[s.username] || 0) + s.tokens;
    const chaturbateExtraByUser = {};
    for (const c of chaturbateExtra) chaturbateExtraByUser[c.username] = (chaturbateExtraByUser[c.username] || 0) + c.tokens;
    const ticksByUser = {};
    for (const b of balanceTicks) (ticksByUser[b.username] = ticksByUser[b.username] || []).push(b);
    const baseByUser = {};
    for (const b of periodBases) baseByUser[b.username] = b;

    const officialByUser = new Map(officialCloses.map(o => [o.username, o.official_tokens]));
    let totalTokens = 0;
    for (const username of modeloUsernames) {
      const chaturbateTokens = resolveChaturbateTokens({
        base: baseByUser[username] || null,
        ticks: ticksByUser[username] || [],
        tips: tipRowsByUser[username] || [],
        extraTokens: chaturbateExtraByUser[username] || 0,
      });
      totalTokens += officialOrTracked(officialByUser.get(username), chaturbateTokens) + (stripchatByUser[username] || 0);
    }
    const payoutUSD = totalTokens * STUDIO_PAYOUT_RATE_USD_PER_TOKEN;
    const payoutCOP = dollar.rate ? payoutUSD * dollar.rate : null;
    return {
      label: p.label,
      payoutLabel: p.payoutLabel,
      totalTokens,
      payoutUSD,
      payoutCOP,
      copIsApproximate: idx !== 0,
      closed: idx !== 0,
    };
  }));
}

function startTracker(username, token, savedCursor) {
  const existing = trackers.get(username);
  if (existing) {
    existing.running = false; // sin esto, el poll loop viejo queda "zombie" reintentando para siempre
    if (existing.abortCtl) existing.abortCtl.abort();
  }
  const tracker = { username, token, running: true, status: 'connecting', lastError: null, abortCtl: null, online: false, onlineSince: null, consecutiveErrors: 0, authErrorStreak: 0, errorNotified: false, savedCursor: savedCursor || null, lastCursorSaveAt: 0 };
  trackers.set(username, tracker);
  pollLoop(tracker);
}

// Al arrancar: si Supabase no responde, reintenta en 30 s en vez de quedarse
// sin trackers (y sin un unhandledRejection).
function reconnectAllModelsWithRetry() {
  reconnectAllModels().catch((e) => {
    console.error('No se pudieron reconectar las modelos al arrancar (' + e.message + '); reintento en 30 s.');
    setTimeout(reconnectAllModelsWithRetry, 30000);
  });
}

async function reconnectAllModels() {
  const models = await sbFetchModelsWithTokens();
  for (const m of models) {
    startTracker(m.username, m.token, m.last_cursor);
  }
  if (models.length) console.log('Reconectadas ' + models.length + ' modelo(s) automáticamente.');
}

function noteTrackerError(tracker) {
  tracker.consecutiveErrors++;
  if (tracker.consecutiveErrors === ERROR_ALERT_THRESHOLD && !tracker.errorNotified) {
    tracker.errorNotified = true;
    sendConnectionAlert(tracker.username, 'lleva varios intentos seguidos sin poder conectar (' + tracker.lastError + ').').catch(() => {});
  }
}

async function pollLoop(tracker) {
  const username = tracker.username;
  const freshUrl = EVENTS_BASE + encodeURIComponent(username) + '/' + encodeURIComponent(tracker.token) + '/?timeout=10';
  let nextUrl = tracker.savedCursor || freshUrl;
  let triedSavedCursor = !!tracker.savedCursor;

  // Si retomamos desde un cursor guardado no hay hueco de eventos perdidos
  // (Chaturbate los sigue entregando al reconectar con ese cursor), asi que
  // podemos adelantar el estado "en linea" con el ultimo evento conocido en
  // vez de esperar a ciegas un evento nuevo que podria tardar horas si la
  // modelo ya estaba transmitiendo desde antes del reinicio. Si el cursor
  // guardado resulta rechazado mas abajo, esto se revierte: ahi si hay un
  // hueco real y toca volver a "desconocida" como antes.
  if (triedSavedCursor) {
    const lastEvent = await sbFetchLastBroadcastEvent(username).catch(() => null);
    if (lastEvent && lastEvent.event_type === 'start' && tracker.running) {
      const eventAgeMs = Date.now() - new Date(lastEvent.created_at).getTime();
      // Un "start" viejo casi seguro es un "stop" que se perdio en el pasado
      // (antes de los arreglos del cursor/zombie-poller), no una transmision
      // real de tantas horas seguidas. Solo lo confiamos si es reciente.
      if (eventAgeMs <= ONLINE_SEED_MAX_AGE_MS) {
        tracker.online = true;
        tracker.onlineSince = new Date(lastEvent.created_at).getTime();
      }
      console.log('[online] ' + username + ': seed desde ultimo evento ' + lastEvent.event_type + ' (' + lastEvent.created_at + '), online=' + tracker.online);
    } else {
      console.log('[online] ' + username + ': sin seed (ultimo evento=' + (lastEvent ? lastEvent.event_type : 'ninguno') + ', running=' + tracker.running + ')');
    }
  }

  while (tracker.running) {
    tracker.abortCtl = new AbortController();
    const pollTimeoutId = setTimeout(() => tracker.abortCtl.abort(), EVENTS_POLL_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(nextUrl, { signal: tracker.abortCtl.signal });
    } catch (e) {
      clearTimeout(pollTimeoutId);
      if (!tracker.running) break;
      tracker.status = 'error';
      tracker.lastError = 'Error de red: ' + e.message;
      noteTrackerError(tracker);
      // Tras varios fallos seguidos con la misma url, no seguir insistiendo con
      // ella para siempre: se descarta y se vuelve a intentar desde cero.
      if (tracker.consecutiveErrors % 3 === 0) nextUrl = freshUrl;
      await sleep(Math.min(5000 * tracker.consecutiveErrors, 60000));
      continue;
    }

    // OJO: el timeout NO se limpia aca todavia. `fetch()` resuelve apenas
    // llegan las cabeceras -- si el cuerpo de la respuesta se queda a medias
    // (cabeceras si, body nunca termina de llegar), `resp.text()`/`resp.json()`
    // de mas abajo pueden colgarse exactamente igual que el fetch sin
    // timeout que se arreglo el 2026-10-05, porque ya no hay nada vigilando.
    // BUG REAL encontrado 2026-10-08 investigando kitty_f00x: seguia
    // "inactiva" 3 dias despues de ese fix (con el token de siempre, que
    // resulto seguir siendo valido -- lo confirmo un reinicio manual, que
    // resucito el tracker usandolo sin problema). El mismo AbortController
    // sigue vivo y sigue abortando la lectura del body si no limpiamos el
    // timeout antes de leerlo -- por eso ahora se limpia solo DESPUES de
    // terminar de leer el body, en cada rama.
    if (!resp.ok) {
      // Si el cursor guardado ya no sirve (expiro, o Chaturbate lo rechaza),
      // no lo tratamos como token invalido: reintentamos desde cero una vez.
      if (triedSavedCursor && nextUrl === tracker.savedCursor) {
        console.log('[online] ' + username + ': cursor guardado rechazado (HTTP ' + resp.status + '), se pierde el estado en linea previo');
        clearTimeout(pollTimeoutId);
        triedSavedCursor = false;
        nextUrl = freshUrl;
        // Antes aqui se ponia online=false: eso dejaba a TODAS las modelos
        // desconectadas en cada reinicio (2026-11-26) aunque transmitieran. El
        // estado en linea es solo de monitoreo (no mueve plata), asi que se
        // conserva el adelanto de arriba y lo corrige el proximo broadcastStart /
        // broadcastStop real del stream.
        continue;
      }
      const body = await resp.text().catch(() => '');
      clearTimeout(pollTimeoutId);
      tracker.status = 'error';
      if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
        tracker.authErrorStreak++;
        if (tracker.authErrorStreak >= EVENTS_AUTH_ERROR_DEATH_THRESHOLD) {
          tracker.lastError = 'Token o username inválido (HTTP ' + resp.status + ')';
          tracker.running = false;
          // Sin tracker no hay forma de saber si sigue transmitiendo. Antes el
          // estado "en linea" sembrado al reiniciar quedaba pegado y la UI
          // mostraba "EN LÍNEA — 64H" (conni_f00x, jax_f00x, 2026-12-02).
          tracker.online = false;
          tracker.onlineSince = null;
          // Esto mata el tracker para siempre (no se reintenta solo, ni con un
          // reconectar que reuse el mismo token guardado) y antes no quedaba
          // ningun rastro en cb_api_errors -- solo el push/email de
          // sendConnectionAlert, que no aparece en ningun log revisable desde
          // este lado. BUG REAL encontrado 2026-10-08: kitty_f00x (y
          // conni_f00x) quedaron "inactivas" varios dias seguidos sin que
          // ningun chequeo (vigia, Salud del sistema) lo viera. Una sola
          // insercion por muerte real (no por reintento) -- no reintroduce el
          // problema de volumen de Log Ingestion que este proyecto ya resolvio.
          sbLogApiError('chaturbate_events', 'HTTP ' + resp.status + ' para ' + username).catch(() => {});
          sendConnectionAlert(username, 'el token quedó inválido, hay que agregarla de nuevo.').catch(() => {});
          break;
        }
        // Todavia no llega al umbral de muerte real: se trata como un error
        // pasajero mas (ver EVENTS_AUTH_ERROR_DEATH_THRESHOLD arriba).
        tracker.lastError = 'HTTP ' + resp.status + ' (reintentando, ' + tracker.authErrorStreak + '/' + EVENTS_AUTH_ERROR_DEATH_THRESHOLD + ')';
        noteTrackerError(tracker);
        if (tracker.consecutiveErrors % 3 === 0) nextUrl = freshUrl;
        await sleep(Math.min(5000 * tracker.consecutiveErrors, 60000));
        continue;
      }
      tracker.lastError = 'HTTP ' + resp.status + ' — ' + body.slice(0, 200);
      noteTrackerError(tracker);
      // Igual que arriba: no insistir para siempre con la misma url si sigue fallando.
      if (tracker.consecutiveErrors % 3 === 0) nextUrl = freshUrl;
      await sleep(Math.min(5000 * tracker.consecutiveErrors, 60000));
      continue;
    }

    let data;
    try {
      data = await resp.json();
    } catch (e) {
      clearTimeout(pollTimeoutId);
      tracker.status = 'error';
      if (!tracker.running) break;
      tracker.lastError = 'Respuesta no-JSON de la API';
      noteTrackerError(tracker);
      // Misma regla que los otros errores: backoff y, cada 3 fallos, soltar
      // la url (puede ser un cursor que Chaturbate ya no acepta).
      if (tracker.consecutiveErrors % 3 === 0) nextUrl = freshUrl;
      await sleep(Math.min(5000 * tracker.consecutiveErrors, 60000));
      continue;
    }
    clearTimeout(pollTimeoutId);

    tracker.status = 'connected';
    tracker.lastError = null;
    tracker.consecutiveErrors = 0;
    tracker.authErrorStreak = 0;
    tracker.errorNotified = false;

    const events = data.events || [];
    // Si una propina o un start/stop no se pudo guardar (tras los reintentos de
    // sbWriteCritical), NO se avanza el cursor: se vuelve a pedir la misma url
    // y Chaturbate reentrega el lote. Los que si se guardaron chocan con el
    // UNIQUE(username,event_id) -> 409, que sbWriteCritical cuenta como exito.
    let writeFailed = false;
    for (const ev of events) {
      if (ev.method === 'tip' && ev.object && ev.object.tip) {
        if (!(await sbInsertTip(username, ev.object.tip.tokens || 0, ev.id))) { writeFailed = true; break; }
      } else if (ev.method === 'broadcastStart') {
        // Solo la transicion offline -> online se guarda. Chaturbate manda
        // broadcastStart repetidos mientras la modelo sigue transmitiendo
        // (madison_f00x: ~200 al dia, casi sin stops); cada uno era un INSERT
        // sin valor. El calculo de horas ya ignora un start repetido.
        const wasOffline = !tracker.online;
        if (wasOffline) {
          tracker.online = true;
          tracker.onlineSince = Date.now();
          if (!(await sbInsertBroadcastEvent(username, 'start', ev.id))) { writeFailed = true; break; }
          sendOnlineNotifications(username).catch(() => {});
        }
      } else if (ev.method === 'broadcastStop') {
        tracker.online = false;
        tracker.onlineSince = null;
        if (!(await sbInsertBroadcastEvent(username, 'stop', ev.id))) { writeFailed = true; break; }
      } else if (NO_STORE_EVENT_METHODS.has(ev.method)) {
        // Eventos que nunca llevan tokens y no tienen ningun uso: se descartan
        // sin guardar (cada uno era un INSERT + una linea de log en Supabase).
        // privateMessage, fanclubJoin y mediaPurchase SI se guardan, porque
        // pueden ser ingresos no contados.
      } else if (ev.method) {
        sbInsertUnhandledEvent(username, ev.method, ev);
      }
    }

    if (writeFailed) {
      tracker.writeErrorStreak = (tracker.writeErrorStreak || 0) + 1;
      tracker.status = 'error';
      tracker.lastError = 'No se pudo guardar en la base (reintentando sin perder eventos)';
      // Sin saltar a freshUrl: eso descartaria justo los eventos sin guardar.
      // Si la url llega a expirar, la rama !resp.ok ya maneja ese caso.
      await sleep(Math.min(5000 * tracker.writeErrorStreak, 60000));
      continue;
    }
    tracker.writeErrorStreak = 0;

    if (data.nextUrl) {
      nextUrl = data.nextUrl;
      // Antes se guardaba en cada evento (hasta userEnter/userLeave/follow, no
      // solo tips) -- en una sala activa eso eran ~59.000 PATCH/dia sumando
      // las 7 modelos (verificado con pg_stat_statements, 2026-09-26), el
      // mayor consumidor de Log Ingestion de Supabase por lejos. Guardar como
      // mucho 1 vez cada CURSOR_SAVE_MIN_INTERVAL_MS es seguro: si el
      // servidor muere sin guardar el ultimo tramo, al reconectar Chaturbate
      // reenvia esos pocos eventos ya vistos, y el UNIQUE(username, event_id)
      // de cb_tips/cb_broadcast_events los bloquea -- no se duplica plata,
      // como mucho se pierden unos segundos de avance del cursor guardado.
      const nowMs = Date.now();
      if (nowMs - tracker.lastCursorSaveAt >= CURSOR_SAVE_MIN_INTERVAL_MS) {
        tracker.lastCursorSaveAt = nowMs;
        await sbSaveCursor(username, nextUrl);
      }
    }
  }

  if (tracker.status !== 'error') tracker.status = 'idle';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getDollarRate() {
  const now = Date.now();
  if (rateCache.rate && now - rateCache.updatedAt < RATE_CACHE_MS) return rateCache;
  try {
    const resp = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS) });
    const data = await resp.json();
    const marketRate = data && data.rates ? data.rates[CURRENCY] : null;
    if (marketRate) {
      rateCache = { rate: marketRate - PAXUM_SPREAD_COP, marketRate, updatedAt: now, error: null };
    } else {
      rateCache = { rate: rateCache.rate, marketRate: rateCache.marketRate, updatedAt: rateCache.updatedAt, error: 'Moneda ' + CURRENCY + ' no encontrada' };
    }
  } catch (e) {
    rateCache = { rate: rateCache.rate, marketRate: rateCache.marketRate, updatedAt: rateCache.updatedAt, error: e.message };
  }
  return rateCache;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, maxBytes) {
  const limit = maxBytes || 1024 * 1024;
  return new Promise((resolve, reject) => {
    let chunks = '';
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      chunks += c;
      if (chunks.length > limit) { tooBig = true; chunks = ''; req.destroy(); reject(new Error('Cuerpo demasiado grande')); }
    });
    req.on('close', () => { if (tooBig) reject(new Error('Cuerpo demasiado grande')); });
    req.on('end', () => {
      if (tooBig) return;
      try { resolve(chunks ? JSON.parse(chunks) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(filePath, (err, content) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(content);
  });
}

// ---- Limite de intentos de login (por IP) ----

const loginAttempts = new Map(); // ip -> { count, firstAttemptAt, lockedUntil }
const LOGIN_MAX_ATTEMPTS = 6;
const LOGIN_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;

// El PRIMER valor de X-Forwarded-For lo pone quien hace la request -- un
// atacante puede mandar su propio "X-Forwarded-For: 1.2.3.4" y, si el proxy
// de Render AGREGA la IP real al final de la cadena en vez de reemplazarla
// (comportamiento estándar de la mayoría de proxies, incluido Render), ese
// valor inventado queda primero y el freno de intentos de login
// (isLoginLocked/registerLoginFailure) lo lee como si cada intento viniera
// de "otra persona" distinta, esquivando el límite. El ÚLTIMO valor es el
// que agregó el proxy de Render mismo (el único salto en el que confiamos),
// así que es el único que un atacante no puede falsificar. Si Render nunca
// agrega nada (reemplaza el header entero), la cadena tiene un solo valor y
// esto se comporta exactamente igual que antes -- sin regresión posible.
function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) { const parts = fwd.split(','); return parts[parts.length - 1].trim(); }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function isLoginLocked(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  const now = Date.now();
  if (entry.lockedUntil) {
    if (entry.lockedUntil > now) return true;
    loginAttempts.delete(ip);
    return false;
  }
  if (now - entry.firstAttemptAt > LOGIN_ATTEMPT_WINDOW_MS) {
    loginAttempts.delete(ip);
    return false;
  }
  return false;
}

function registerLoginFailure(ip) {
  const now = Date.now();
  let entry = loginAttempts.get(ip);
  if (!entry || now - entry.firstAttemptAt > LOGIN_ATTEMPT_WINDOW_MS) {
    entry = { count: 0, firstAttemptAt: now, lockedUntil: null };
  }
  entry.count++;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) entry.lockedUntil = now + LOGIN_LOCKOUT_MS;
  loginAttempts.set(ip, entry);
}

function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

// Rutas que una cuenta con must_change_password=true puede seguir usando —
// sin esto quedaría totalmente atrapada sin poder ni cambiar su contraseña
// ni cerrar sesión. Todo lo demás (incluido /api/models, /api/attendance,
// etc.) queda bloqueado con 403 hasta que cambie la contraseña.
const PASSWORD_CHANGE_ALLOWED_PATHS = ['/api/me/change-password'];

async function requireSession(req, res) {
  const session = await getSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'No autenticado' });
    return null;
  }
  if (session.must_change_password && PASSWORD_CHANGE_ALLOWED_PATHS.indexOf(req.url.split('?')[0]) === -1) {
    sendJson(res, 403, { error: 'Debes cambiar tu contraseña antes de continuar', must_change_password: true });
    return null;
  }
  return session;
}

async function requireAdmin(req, res) {
  const session = await requireSession(req, res);
  if (!session) return null;
  if ((session.real_role || session.role) !== 'administrador') {
    sendJson(res, 403, { error: 'No autorizado' });
    return null;
  }
  return session;
}

async function requireAdminOrCeo(req, res) {
  const session = await requireSession(req, res);
  if (!session) return null;
  if ((session.real_role || session.role) !== 'administrador' && (session.real_role || session.role) !== 'ceo') {
    sendJson(res, 403, { error: 'No autorizado' });
    return null;
  }
  return session;
}

// Cabeceras de seguridad basicas, en toda respuesta (API y estaticos). No
// incluye Content-Security-Policy: index.html/asistencia.html dependen de un
// <script> inline grande, y una CSP sin 'unsafe-inline' los rompería enteros
// -- requeriria una migracion aparte (mover el JS a un archivo .js propio),
// no un ajuste de una linea.
function setSecurityHeaders(req, res) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
}

async function handleRequest(req, res) {
  setSecurityHeaders(req, res);
  const parsed = url.parse(req.url, true);

  // Control remoto (remote/relay.js): endpoints admin de equipos.
  if (parsed.pathname.startsWith('/api/remote/') && await remoteRelay.handleApi(req, res, parsed.pathname, requireAdmin)) return;

  // ---- Auth ----

  if (parsed.pathname === '/api/login' && req.method === 'POST') {
    const clientIp = getClientIp(req);
    if (isLoginLocked(clientIp)) {
      return sendJson(res, 429, { error: 'Demasiados intentos fallidos. Espera unos minutos e intenta de nuevo.' });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const usernameRaw = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!usernameRaw || !password) return sendJson(res, 400, { error: 'Completa usuario y contraseña' });

    const admin = await sbFindAdmin(usernameRaw);
    if (admin && verifyPassword(password, admin.password_hash)) {
      clearLoginFailures(clientIp);
      const token = signSession({ type: 'admin', username: admin.username, role: admin.role, gender: admin.gender || null, v: admin.session_version || 1 });
      setSessionCookie(res, token);
      return sendJson(res, 200, { ok: true, role: admin.role, username: admin.username, gender: admin.gender || null, must_change_password: !!admin.must_change_password });
    }

    const modelUsername = sanitizeUsername(usernameRaw);
    if (modelUsername) {
      const modelAuth = await sbFindModelAuth(modelUsername);
      if (modelAuth && verifyPassword(password, modelAuth.password_hash)) {
        clearLoginFailures(clientIp);
        const token = signSession({ type: 'model', username: modelUsername, role: 'modelo', v: modelAuth.session_version || 1 });
        setSessionCookie(res, token);
        return sendJson(res, 200, { ok: true, role: 'modelo', username: modelUsername, must_change_password: !!modelAuth.must_change_password });
      }
    }

    registerLoginFailure(clientIp);
    return sendJson(res, 401, { error: 'Usuario o contraseña incorrectos' });
  }

  if (parsed.pathname === '/api/logout' && req.method === 'POST') {
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/me' && req.method === 'GET') {
    const session = await getSession(req);
    if (!session) return sendJson(res, 401, { error: 'No autenticado' });
    return sendJson(res, 200, {
      username: session.username, role: session.role, real_role: session.real_role || null, gender: session.gender || null,
      must_change_password: !!session.must_change_password,
      impersonating: session.admin_return ? { username: session.admin_return.username } : null,
    });
  }

  // Admin: cambiar entre su vista de administrador y la vista de modelo (solo
  // cambia lo que se pinta; los permisos de administrador siguen en el servidor).
  if (parsed.pathname === '/api/me/view' && req.method === 'POST') {
    const session = await getSession(req);
    if (!session) return sendJson(res, 401, { error: 'No autenticado' });
    if ((session.real_role || session.role) !== 'administrador') return sendJson(res, 403, { error: 'No autorizado' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const base = { type: session.type, username: session.username, role: 'administrador', gender: session.gender || null, v: session.v || 1 };
    if (session.admin_return) base.admin_return = session.admin_return;
    if (body.view === 'modelo') base.view = 'modelo';
    setSessionCookie(res, signSession(base));
    return sendJson(res, 200, { ok: true, view: base.view || 'admin' });
  }

  // Invalida todas las sesiones abiertas de esta cuenta (este dispositivo incluido).
  if (parsed.pathname === '/api/me/logout-everywhere' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    await sbBumpSessionVersion(session.type, session.username);
    await sbLogAudit(session, 'logout_everywhere', session.username);
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  // Cambio de contraseña por la propia cuenta (a diferencia de /api/admins/set-password
  // y /api/models/set-password, que son un ADMIN reseteando la de otra cuenta). Es la
  // unica ruta que sigue funcionando cuando must_change_password esta en true (ver
  // requireSession) -- si no, una cuenta marcada quedaria bloqueada sin salida.
  if (parsed.pathname === '/api/me/change-password' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (newPassword.length < MIN_PASSWORD_LENGTH) return sendJson(res, 400, { error: 'La nueva contraseña debe tener al menos ' + MIN_PASSWORD_LENGTH + ' caracteres' });
    const row = session.type === 'model' ? await sbFindModelAuth(session.username) : await sbFindAdmin(session.username);
    if (!row || !verifyPassword(currentPassword, row.password_hash)) return sendJson(res, 400, { error: 'Tu contraseña actual no es correcta' });
    const ok = session.type === 'model'
      ? await sbSetModelPassword(session.username, hashPassword(newPassword))
      : await sbSetAdminPassword(session.username, hashPassword(newPassword));
    if (!ok) return sendJson(res, 500, { error: 'No se pudo cambiar la contraseña' });
    sessionVersionCache.delete(session.type + ':' + session.username);
    await sbLogAudit(session, 'self_change_password', session.username);
    return sendJson(res, 200, { ok: true });
  }

  // Solo el administrador real de TKS puede restablecer claves de Tienda, reautenticándose.
  if (parsed.pathname === '/api/me/tienda/change-password' && req.method === 'POST') {
    res.setHeader('Cache-Control', 'no-store');
    const session = await requireAdmin(req, res);
    if (!session) return;
    if (session.role !== 'administrador' || session.type !== 'admin' || session.impersonating || session.admin_return) {
      return sendJson(res, 403, { error: 'Vuelve a tu perfil de administrador.' });
    }
    if (!tiendaService) return sendJson(res, 503, { error: 'La tienda no está disponible en este entorno.' });
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      return sendJson(res, 415, { error: 'Formato no válido.' });
    }
    let body;
    try { body = await readBody(req, 4096); } catch { return sendJson(res, 400, { error: 'Solicitud inválida.' }); }
    const actor = await sbFindAdmin(session.username);
    if (!actor || actor.role !== 'administrador' || actor.must_change_password || (session.v || 1) !== (actor.session_version || 1)) {
      return sendJson(res, 403, { error: 'Vuelve a iniciar sesión como administrador.' });
    }
    const result = await tiendaService.changeAdminPassword(session.username, body,
      (password) => verifyPassword(password, actor.password_hash));
    if (result.status !== 200) return sendJson(res, result.status, { error: result.error });
    await sbLogAudit(session, 'change_tienda_admin_password', result.username);
    return sendJson(res, 200, { ok: true });
  }

  // Oculta/muestra el nombre del administrador ante otros administradores (funcion exclusiva de rol administrador).
  if (parsed.pathname === '/api/me/toggle-name' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const hide = !!body.hide;
    const ok = await sbSetAdminHideName(session.username, hide);
    if (!ok) return sendJson(res, 400, { error: 'No se pudo actualizar' });
    return sendJson(res, 200, { ok: true, hide });
  }

  // Nombre para mostrar en Noticias (solo administrador) — distinto del username
  // de login, se puede cambiar cuando quiera. Se aplica el que este activo en el
  // momento exacto de publicar, no retroactivamente.
  if (parsed.pathname === '/api/me/set-display-name' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const displayName = typeof body.display_name === 'string' ? body.display_name.trim().slice(0, 60) : '';
    const ok = await sbSetAdminDisplayName(session.username, displayName || null);
    if (!ok) return sendJson(res, 400, { error: 'No se pudo actualizar' });
    await sbLogAudit(session, 'set_display_name', null, { display_name: displayName || null });
    return sendJson(res, 200, { ok: true, display_name: displayName || null });
  }

  // ---- Notificaciones push (administrador y CEO) ----

  if (parsed.pathname === '/api/push/public-key' && req.method === 'GET') {
    if (!(await requireSession(req, res))) return;
    return sendJson(res, 200, { enabled: PUSH_ENABLED, publicKey: PUSH_ENABLED ? VAPID_PUBLIC_KEY : null });
  }

  if (parsed.pathname === '/api/push/subscribe' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (!PUSH_ENABLED) return sendJson(res, 400, { error: 'Las notificaciones no estan configuradas en el servidor' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const sub = body.subscription;
    if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      return sendJson(res, 400, { error: 'Suscripcion invalida' });
    }
    const ok = await sbSaveSubscription(session.username, sub, session.role);
    if (!ok) return sendJson(res, 400, { error: 'No se pudo guardar la suscripcion' });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    if (body.endpoint) await sbDeleteSubscriptionByEndpoint(body.endpoint);
    return sendJson(res, 200, { ok: true });
  }

  // ---- Gestion de cuentas (solo administrador) ----

  if (parsed.pathname === '/api/admins' && req.method === 'GET') {
    if (!(await requireAdmin(req, res))) return;
    const admins = await sbListAdmins();
    return sendJson(res, 200, { admins });
  }

  if (parsed.pathname === '/api/audit-log' && req.method === 'GET') {
    if (!(await requireAdmin(req, res))) return;
    const entries = await sbListAuditLog(100);
    return sendJson(res, 200, { entries });
  }

  if (parsed.pathname === '/api/system-health' && req.method === 'GET') {
    if (!(await requireAdmin(req, res))) return;
    try {
      const [unhandledEvents, apiErrors, staleBalances, stripchatSync, partialResets, flakyStatsTokens] = await Promise.all([
        sbCheckUnhandledEvents(),
        sbCheckApiErrorBursts(),
        sbCheckStaleBalances(),
        sbCheckStripchatSync(),
        sbCheckPartialResets(),
        sbCheckFlakyStatsTokens(),
      ]);
      return sendJson(res, 200, { checked_at: Date.now(), unhandledEvents, apiErrors, staleBalances, stripchatSync, partialResets, flakyStatsTokens });
    } catch (e) {
      console.error('Error en /api/system-health: ' + e.message);
      return sendJson(res, 500, { error: 'Error consultando la base de datos' });
    }
  }

  if (parsed.pathname === '/api/admins/create' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const gender = body.gender === 'f' ? 'f' : body.gender === 'm' ? 'm' : null;
    if (!username || password.length < MIN_PASSWORD_LENGTH) return sendJson(res, 400, { error: 'Usuario y contraseña (mínimo ' + MIN_PASSWORD_LENGTH + ' caracteres) son requeridos' });
    const ok = await sbCreateAdmin(username, hashPassword(password), 'ceo', gender);
    if (!ok) return sendJson(res, 400, { error: 'No se pudo crear (¿el usuario ya existe?)' });
    await sbLogAudit(session, 'create_account', username, { role: 'ceo' });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/admins/delete' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!username) return sendJson(res, 400, { error: 'username inválido' });
    if (username.toLowerCase() === String(session.username).toLowerCase()) return sendJson(res, 400, { error: 'No puedes eliminar tu propia cuenta' });
    const allAdmins = await sbListAdmins();
    const target = allAdmins.find((a) => a.username === username);
    if (!target) return sendJson(res, 404, { error: 'Cuenta no encontrada' });
    if (target.role === 'administrador' && allAdmins.filter((a) => a.role === 'administrador').length <= 1) {
      return sendJson(res, 400, { error: 'No se puede eliminar al último administrador' });
    }
    if (!(await sbDeleteAdmin(username))) return sendJson(res, 500, { error: 'No se pudo eliminar la cuenta' });
    await sbLogAudit(session, 'delete_account', username);
    return sendJson(res, 200, { ok: true });
  }

  // Permite recuperar el acceso de otra cuenta admin/CEO sin tocar la base de datos a mano.
  if (parsed.pathname === '/api/admins/set-password' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || password.length < MIN_PASSWORD_LENGTH) return sendJson(res, 400, { error: 'Contraseña de al menos ' + MIN_PASSWORD_LENGTH + ' caracteres requerida' });
    const ok = await sbSetAdminPassword(username, hashPassword(password));
    if (!ok) return sendJson(res, 400, { error: 'No se pudo cambiar la contraseña' });
    await sbBumpSessionVersion('admin', username);
    await sbLogAudit(session, 'reset_admin_password', username);
    return sendJson(res, 200, { ok: true });
  }

  // Contraseñas y sesiones de modelos son admin+ceo (pedido 2026-09-09,
  // Cuentas ahora se le abre a CEO con estas dos funciones puntuales).
  if (parsed.pathname === '/api/models/set-password' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || password.length < MIN_PASSWORD_LENGTH) return sendJson(res, 400, { error: 'Contraseña de al menos ' + MIN_PASSWORD_LENGTH + ' caracteres requerida' });
    if (!(await sbSetModelPassword(username, hashPassword(password)))) return sendJson(res, 500, { error: 'No se pudo cambiar la contraseña' });
    await sbBumpSessionVersion('model', username);
    await sbLogAudit(session, 'reset_model_password', username);
    return sendJson(res, 200, { ok: true });
  }

  // Cierra las sesiones abiertas de CUALQUIER cuenta (admin, CEO o modelo),
  // sin tener que resetear su contraseña de paso. Distinto de
  // /api/me/logout-everywhere, que solo afecta a la propia cuenta.
  // CEO puede usar esto SOLO para type='model' (pedido 2026-09-09, Cuentas
  // ahora se le abre con las cards de modelos puntualmente) — nunca para
  // forzar logout de otra cuenta admin/CEO, eso sigue admin-only.
  if (parsed.pathname === '/api/accounts/logout-everywhere' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const type = body.type === 'model' ? 'model' : body.type === 'admin' ? 'admin' : null;
    const session = type === 'model' ? await requireAdminOrCeo(req, res) : await requireAdmin(req, res);
    if (!session) return;
    const username = type === 'model' ? sanitizeUsername(body.username) : (typeof body.username === 'string' ? body.username.trim() : '');
    if (!type || !username) return sendJson(res, 400, { error: 'type/username inválido' });
    await sbBumpSessionVersion(type, username);
    await sbLogAudit(session, 'force_logout', username, { type });
    return sendJson(res, 200, { ok: true });
  }

  // "Entrar como ella" (pedido 2026-10-03): el administrador entra a la
  // cuenta de una modelo SIN su contraseña, para ver exactamente lo que ella
  // ve, y puede volver a su propia cuenta admin despues sin volver a
  // loguearse. Administrador Y ceo (pedido del dueno 2026-11-26; antes solo
  // administrador). Solo se puede entrar a cuentas de MODELO, nunca a otra
  // cuenta admin/ceo, y una modelo no puede usar esto (requireAdminOrCeo).
  //
  // Mecanismo: las sesiones de esta app son un cookie firmado SIN estado en
  // el servidor (ver signSession/verifySession arriba) -- no hay una tabla
  // de sesiones activas donde "guardar" la sesion admin mientras se presta
  // la de la modelo. En vez de eso, la identidad del admin que inicio el
  // prestamo viaja DENTRO del mismo cookie firmado, bajo `admin_return` --
  // como el cookie entero esta firmado con SESSION_SECRET, nadie puede
  // alterar ese campo desde el navegador sin invalidar la firma completa.
  // Mientras dura el prestamo, la sesion actua 100% como esa modelo (mismo
  // `type`/`role`/`v` que si ella hubiera iniciado sesion con su propia
  // contraseña) -- requireAdmin/requireAdminOrCeo la tratan igual que a
  // cualquier modelo, asi que el admin ve exactamente su panel, ni mas ni
  // menos. `/api/accounts/stop-impersonation` es la unica ruta que no exige
  // rol admin -- exige que el cookie ACTUAL traiga `admin_return`.
  if (parsed.pathname === '/api/accounts/impersonate' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    // type 'admin' = entrar a una cuenta administrador o CEO: solo el administrador
    // (no el CEO) puede hacerlo. type 'model' (por defecto) = cuenta de modelo.
    if (body.type === 'admin') {
      const session = await requireAdmin(req, res);
      if (!session) return;
      // Los nombres de cuentas admin/CEO vienen tal cual se guardaron (hay
      // mayusculas y espacios, p. ej. "CAMILO", "LUZ ADRIANA"), asi que no se
      // pasan por sanitizeUsername: se busca el valor exacto de la lista.
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      if (!username || username.length > 50 || /[\x00-\x1f]/.test(username)) return sendJson(res, 400, { error: 'Cuenta inválida' });
      if (username === session.username) return sendJson(res, 400, { error: 'Ya estás en esa cuenta' });
      const target = await sbFindAdmin(username);
      if (!target) return sendJson(res, 400, { error: 'Esa cuenta no existe' });
      const token = signSession({
        type: 'admin',
        username,
        role: target.role,
        gender: target.gender || null,
        v: target.session_version || 1,
        admin_return: { type: session.type, username: session.username, role: session.role, gender: session.gender || null },
      });
      setSessionCookie(res, token);
      await sbLogAudit(session, 'admin_impersonate_start', username, { cuenta: target.role });
      return sendJson(res, 200, { ok: true, username, role: target.role });
    }
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Modelo inválida' });
    const modelAuth = await sbFindModelAuth(username);
    if (!modelAuth) return sendJson(res, 400, { error: 'Esa modelo no existe' });
    const token = signSession({
      type: 'model',
      username,
      role: 'modelo',
      v: modelAuth.session_version || 1,
      admin_return: { type: session.type, username: session.username, role: session.role, gender: session.gender || null },
    });
    setSessionCookie(res, token);
    await sbLogAudit(session, 'admin_impersonate_start', username, {});
    return sendJson(res, 200, { ok: true, username, role: 'modelo' });
  }

  if (parsed.pathname === '/api/accounts/stop-impersonation' && req.method === 'POST') {
    const session = await getSession(req);
    if (!session || !session.admin_return) return sendJson(res, 403, { error: 'No estás en una sesión prestada' });
    const back = session.admin_return;
    // Se vuelve a traer la version/estado ACTUAL de la cuenta admin (no la
    // que viajaba guardada en el cookie desde que empezo el prestamo) --
    // si justo en el medio alguien le reseteo la contraseña o forzo su
    // logout, "volver" respeta eso en vez de reabrirle una sesion vieja.
    const adminInfo = await getSessionAccountInfo(back.type, back.username);
    if (!adminInfo) return sendJson(res, 400, { error: 'Esa cuenta admin ya no existe' });
    const token = signSession({
      type: back.type,
      username: back.username,
      role: back.role,
      gender: back.gender || null,
      v: adminInfo.version,
    });
    setSessionCookie(res, token);
    await sbLogAudit({ username: back.username, role: back.role }, 'admin_impersonate_end', session.username, {});
    return sendJson(res, 200, { ok: true, username: back.username, role: back.role, must_change_password: adminInfo.mustChangePassword });
  }

  // ---- Tracking (solo administrador) ----

  if (parsed.pathname === '/api/start' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!username || !token) return sendJson(res, 400, { error: 'username o token inválido' });

    const existing = await sbFetchSavedToken(username);
    const resumeCursor = existing && existing.token === token ? existing.last_cursor : null;
    if (!(await sbUpsertModel(username, token))) return sendJson(res, 500, { error: 'No se pudo guardar la modelo' });
    startTracker(username, token, resumeCursor);
    await sbLogAudit(session, 'add_model', username);
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/reconnect' && req.method === 'POST') {
    if (!(await requireAdmin(req, res))) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'username inválido' });
    const saved = await sbFetchSavedToken(username);
    if (!saved || !saved.token) return sendJson(res, 400, { error: 'Esta modelo no tiene un token guardado. Agrégala de nuevo con su token.' });
    startTracker(username, saved.token, saved.last_cursor);
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/stop' && req.method === 'POST') {
    if (!(await requireAdmin(req, res))) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'username inválido' });
    const tracker = trackers.get(username);
    if (tracker) {
      tracker.running = false;
      if (tracker.abortCtl) tracker.abortCtl.abort();
      tracker.status = 'idle';
    }
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/delete' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'username inválido' });
    const tracker = trackers.get(username);
    if (tracker) {
      tracker.running = false;
      if (tracker.abortCtl) tracker.abortCtl.abort();
      trackers.delete(username);
      // Deja que un poll en vuelo termine de escribir antes de borrar, para
      // que no reinserte una propina despues del DELETE (FK a cb_models).
      await new Promise((r) => setTimeout(r, 1500));
    }
    const err = await sbDeleteModel(username);
    if (err) {
      console.error('Borrado de modelo ' + username + ' incompleto: ' + err);
      return sendJson(res, 500, { error: 'No se pudo borrar del todo: ' + err });
    }
    // Sin snapshot ni montos: solo quien borro a quien.
    await sbLogAudit(session, 'delete_model', username);
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/models' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    try {
      const [rawModels, dollar] = await Promise.all([buildModelReportsCached(), getDollarRate()]);
      let allModels = rawModels.map((m) => {
        const payoutUSD = m.totalTokensPeriod * PAYOUT_RATE_USD_PER_TOKEN;
        const payoutCOP = dollar.rate ? payoutUSD * dollar.rate : null;
        return { ...m, payoutUSD, payoutCOP };
      });
      let models = allModels;
      if (session.role === 'modelo') {
        models = allModels.filter((m) => m.account === session.username);
      } else if (session.role === 'ceo') {
        models = allModels.map((m) => ({ ...m, connection: { running: m.connection.running, status: m.connection.status, lastError: null } }));
      }
      return sendJson(res, 200, {
        models,
        dollar: { ...dollar, currency: CURRENCY },
        // Nunca mandarle esto a una modelo: revela el margen real del estudio
        // por token (ver la nota junto a STUDIO_PAYOUT_RATE_USD_PER_TOKEN) --
        // antes viajaba igual para los 3 roles y solo se escondía en pantalla,
        // lo cual no protege nada si alguien mira la respuesta de la red.
        ...(session.role === 'modelo' ? {} : { studio_rate_usd_per_token: STUDIO_PAYOUT_RATE_USD_PER_TOKEN }),
        session: { username: session.username, role: session.role, gender: session.gender || null },
      });
    } catch (e) {
      console.error('Error en /api/models: ' + e.message);
      return sendJson(res, 500, { error: 'Error consultando la base de datos' });
    }
  }

  // ---- Desprendibles (historial por quincena) ----

  if (parsed.pathname === '/api/payslips' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    let username = sanitizeUsername(parsed.query.username);
    if (session.role === 'modelo') username = session.username;
    if (!username) return sendJson(res, 400, { error: 'username requerido' });

    // Cache de 60s por (tipo de sesion, modelo): el payload de staff incluye
    // el desprendible del estudio y el de modelo no, asi que no se comparten.
    const payslipKey = (session.role === 'modelo' ? 'm:' : 's:') + username;
    const payslipHit = payslipsCache.get(payslipKey);
    if (payslipHit && Date.now() - payslipHit.at < PAYSLIPS_CACHE_MS) return sendJson(res, 200, payslipHit.payload);

    try {
      const now = Date.now();
      const periods = getQuincenaHistory(6, now);
      const oldestStart = periods[periods.length - 1].start;
      const oldestStartDate = periods[periods.length - 1].startDate;
      const [tips, stripchatRows, chaturbateExtraRows, balanceTicks, periodBases, dollar, officialCloses] = await Promise.all([
        sbFetchUserTipsSince(username, new Date(oldestStart).toISOString()),
        sbFetchStripchatEarningsForUserSince(username, oldestStartDate),
        sbFetchChaturbateExtraEarningsForUserSince(username, oldestStartDate),
        sbFetchUserBalanceTicksSince(username, new Date(oldestStart).toISOString()),
        sbFetchPeriodBaseForUserSince(username, oldestStartDate),
        getDollarRate(),
        sbReadOfficialCloses({ username, start: oldestStartDate }),
      ]);

      const officialByPeriod = new Map(officialCloses.map(o => [o.period_start + '/' + o.period_end, o.official_tokens]));
      const rows = periods.map((p, idx) => {
        const periodTips = tips
          .filter((t) => { const ts = new Date(t.created_at).getTime(); return ts >= p.start && ts <= p.end; });
        const chaturbateTipsTokens = periodTips.reduce((sum, t) => sum + t.tokens, 0);
        const periodStartStr = p.startDate;
        const periodEndStr = p.endDate;
        const chaturbateExtraTokens = chaturbateExtraRows
          .filter((r) => r.period_start === periodStartStr && r.period_end === periodEndStr)
          .reduce((sum, r) => sum + r.tokens, 0);
        const periodTicks = balanceTicks
          .filter((t) => { const ts = new Date(t.sampled_at).getTime(); return ts >= p.start && ts <= p.end; });
        const periodBase = periodBases.find((b) => b.period_start === periodStartStr && b.period_end === periodEndStr) || null;
        const chaturbateTrackedTokens = resolveChaturbateTokens({
          base: periodBase,
          ticks: periodTicks,
          tips: periodTips,
          extraTokens: chaturbateExtraTokens,
        });
        const stripchatTokens = stripchatRows
          .filter((r) => r.period_start === periodStartStr && r.period_end === periodEndStr)
          .reduce((sum, r) => sum + r.tokens, 0);
        const official = idx === 0 ? undefined : officialByPeriod.get(periodStartStr + '/' + periodEndStr);
        const chaturbateTokens = officialOrTracked(official, chaturbateTrackedTokens);
        const total = chaturbateTokens + stripchatTokens;
        const payoutUSD = total * PAYOUT_RATE_USD_PER_TOKEN;
        const payoutCOP = dollar.rate ? payoutUSD * dollar.rate : null;
        return {
          label: p.label,
          payoutLabel: p.payoutLabel,
          totalTokens: total,
          chaturbateTokens,
          chaturbateTrackedTokens,
          chaturbateOfficial: official !== undefined,
          periodStart: p.startDate,
          stripchatTokens,
          payoutUSD,
          payoutCOP,
          copIsApproximate: idx !== 0,
          closed: idx !== 0,
        };
      });

      // Desprendible del ESTUDIO por quincena (pedido 2026-09-16) -- NUNCA
      // para una sesion modelo: ni se calcula (evita el trabajo de más) ni
      // se manda, mismo criterio que studio_rate_usd_per_token en
      // /api/models ("no lo enseñes públicamente... para que alguien
      // curioso pueda ver"). No depende de qué modelo esté elegida en el
      // selector de arriba.
      const studio = session.role === 'modelo' ? null : await buildStudioPayoutHistory(6);

      const payslipPayload = { username, periods: rows, currency: CURRENCY, officialClosesEnabled: OFFICIAL_CLOSES_ENABLED, ...(studio ? { studio } : {}) };
      if (payslipsCache.size > 100) payslipsCache.clear();
      payslipsCache.set(payslipKey, { at: Date.now(), payload: payslipPayload });
      return sendJson(res, 200, payslipPayload);
    } catch (e) {
      console.error('Error en /api/payslips para ' + username + ': ' + e.message);
      return sendJson(res, 500, { error: 'Error consultando la base de datos' });
    }
  }

  // ---- Stripchat: verificación y sync puntual (el sync principal usa la Studio API) ----

  // Verificacion de solo lectura: confirma si un username existe en el estudio
  // en Stripchat (usa la misma Studio API que el sync). No escribe nada, no
  // crea modelos y no registra errores en cb_api_errors.
  if (parsed.pathname === '/api/stripchat/verify-model' && req.method === 'GET') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    const model = String(parsed.query.username || '').trim();
    if (!/^[A-Za-z0-9_]{1,40}$/.test(model)) return sendJson(res, 400, { error: 'username inválido' });
    if (!STRIPCHAT_ENABLED) return sendJson(res, 503, { error: 'Stripchat no está configurado en el servidor' });
    const win = stripchatQuincenaWindow(Date.now());
    const url = STRIPCHAT_BASE + '/api/stats/v2/studios/username/' + encodeURIComponent(STRIPCHAT_STUDIO_USERNAME) + '/models/username/' + encodeURIComponent(model)
      + '?periodStart=' + encodeURIComponent(fmtStripchatDateTime(win.start)) + '&periodEnd=' + encodeURIComponent(fmtStripchatDateTime(win.end));
    try {
      const resp = await fetch(url, { headers: { 'API-Key': STRIPCHAT_API_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS) });
      if (resp.status === 404) return sendJson(res, 200, { username: model, exists_in_studio: false, detalle: 'Stripchat no la reconoce como modelo de este estudio' });
      if (!resp.ok) return sendJson(res, 200, { username: model, exists_in_studio: null, detalle: 'Stripchat respondió HTTP ' + resp.status });
      const data = await resp.json();
      return sendJson(res, 200, { username: model, exists_in_studio: true, tokens_quincena_actual: typeof data.totalEarnings === 'number' ? Math.round(data.totalEarnings) : null });
    } catch (e) {
      return sendJson(res, 200, { username: model, exists_in_studio: null, detalle: 'No se pudo consultar Stripchat: ' + e.message });
    }
  }

  // Sync puntual contra la API en vivo de Stripchat para UNA modelo y UNA
  // quincena (por defecto la anterior, periodIndex=1) -- a diferencia de
  // pollStripchatEarnings (todas las modelos, solo la quincena actual, cada
  // 10 min), esto es para el caso de una modelo recien agregada que ya
  // trabajaba antes de que el tracker existiera para ella.
  if (parsed.pathname === '/api/stripchat/sync-live' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    if (!STRIPCHAT_ENABLED) return sendJson(res, 400, { error: 'Stripchat no está configurado (faltan las credenciales de la API)' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Elegí una modelo' });
    const models = await sbFetchAllModels();
    if (!models.some((m) => m.username === username)) return sendJson(res, 400, { error: 'Esa modelo no existe' });
    // BUG REAL encontrado 2026-10-05: "parseInt(...) || 1" trataba periodIndex:0
    // (la quincena ACTUAL) como si no se hubiera mandado nada, porque 0 es falsy
    // en JS -- siempre caia en 1 (la anterior), sin forma de pedir la actual.
    const parsedIdx = parseInt(body.periodIndex, 10);
    const idx = Math.min(2, Math.max(0, Number.isNaN(parsedIdx) ? 1 : parsedIdx));
    const period = getQuincenaHistory(3, Date.now())[idx];
    const tokens = await fetchStripchatModelEarnings(username, period.start, period.end);
    if (tokens == null) return sendJson(res, 400, { error: 'Stripchat no respondió válido para esa modelo/período' });
    const ok = await sbUpsertStripchatEarningsBatch([{ username, period_start: period.startDate, period_end: period.endDate, tokens }], 'stripchat-api');
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar en la base de datos' });
    await sbLogAudit(session, 'stripchat_sync_live', username, { period: period.label, tokens });
    return sendJson(res, 200, { ok: true, username, period: period.label, tokens });
  }

  if (parsed.pathname === '/api/chaturbate-official-close' && req.method === 'GET') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    if (!OFFICIAL_CLOSES_ENABLED) return sendJson(res, 503, { error: 'La conciliación oficial aún no está configurada.' });
    const period = getQuincenaHistory(6, Date.now()).slice(1).find(p => p.startDate === parsed.query.periodStart);
    if (!period) return sendJson(res, 400, { error: 'Selecciona una quincena cerrada.' });
    try {
      const [models, schedule, official] = await Promise.all([
        sbFetchAllModels(),
        sbFetchMoneyRows('cb_attendance_schedule', '?select=username&shift=eq.tarde'),
        sbReadOfficialCloses({ start: period.startDate, end: period.endDate }),
      ]);
      const roster = new Set(schedule.map(m => m.username));
      const officialByUser = new Map(official.map(m => [m.username, m.official_tokens]));
      const report = [];
      for (const m of models) {
        if (m.role !== 'modelo' || !roster.has(m.username)) continue;
        const trackedTokens = await trackedChaturbateForClose(m.username, period);
        const officialTokens = officialByUser.get(m.username) ?? null;
        report.push({ username: m.username, trackedTokens, officialTokens,
          difference: officialTokens === null ? null : officialTokens - trackedTokens });
      }
      return sendJson(res, 200, { period: period.label, models: report });
    } catch (e) {
      console.error('No se pudo leer la conciliación del turno: ' + e.message);
      return sendJson(res, 502, { error: 'No se pudo cargar el corte. No se muestran totales parciales.' });
    }
  }

  if (parsed.pathname === '/api/chaturbate-official-close' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    if (!OFFICIAL_CLOSES_ENABLED) return sendJson(res, 503, { error: 'La conciliación oficial aún no está configurada.' });
    let body;
    try { body = await readBody(req, 4096); } catch (_) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const request = validateOfficialClose(body);
    if (request.error) return sendJson(res, 400, { error: request.error });
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Selecciona una modelo.' });
    try {
      const models = await sbFetchAllModels();
      if (!models.some(m => m.username === username && m.role === 'modelo')) {
        return sendJson(res, 404, { error: 'La modelo no existe.' });
      }
      const period = request.period;
      const result = await reconcileOfficialClose({
        record: {
          username, period_start: period.startDate, period_end: period.endDate,
          official_tokens: request.officialTokens, evidence: request.evidence,
          entered_by: session.username,
        },
        expectedTracked: request.expectedTracked,
        readOfficial: async () => (await sbReadOfficialCloses({ username, start: period.startDate, end: period.endDate }))[0],
        readTracked: () => trackedChaturbateForClose(username, period),
        insertOfficial: sbInsertOfficialClose,
      });
      if (result.error) return sendJson(res, result.status, { error: result.error });
      payslipsCache.clear();
      if (!result.already) await sbLogAudit(session, 'chaturbate_official_close', username, {
        period: period.label, tracked: request.expectedTracked, official: request.officialTokens,
      });
      return sendJson(res, 200, { ok: true, already: result.already });
    } catch (e) {
      console.error('Error en conciliación oficial: ' + e.message);
      return sendJson(res, 502, { error: 'No se pudo confirmar el guardado. Revisa el desprendible antes de reintentar.' });
    }
  }

  if (parsed.pathname === '/api/chaturbate-csv/upload' && req.method === 'POST') {
    // Admin puede subir el historial de cualquier modelo; una modelo solo el
    // suyo — esto es lo que hace que escale con muchas modelos: cada una sube
    // el propio cuando lo tiene a mano, sin que el admin tenga que entrar
    // cuenta por cuenta.
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'administrador' && session.role !== 'modelo') {
      return sendJson(res, 403, { error: 'No autorizado' });
    }
    let body;
    try { body = await readBody(req, 10 * 1024 * 1024); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = session.role === 'modelo' ? session.username : sanitizeUsername(body.username);
    const csvText = typeof body.csvText === 'string' ? body.csvText : '';
    if (!username) return sendJson(res, 400, { error: 'Elegí una modelo' });
    if (!csvText.trim()) return sendJson(res, 400, { error: 'El archivo llegó vacío' });
    const models = await sbFetchAllModels();
    if (!models.some((m) => m.username === username)) return sendJson(res, 400, { error: 'Esa modelo no existe' });
    const rows = parseChaturbateTransactionsCsv(csvText);
    if (!rows || !rows.length) {
      return sendJson(res, 400, { error: 'No reconozco el formato de este archivo — ¿es el CSV de "Descargar el historial de transacciones" de Chaturbate?' });
    }

    // Chaturbate no guarda el detalle linea-por-linea para siempre — este
    // archivo suele traer solo los ultimos ~30 dias. Una quincena que arranca
    // ANTES de la fecha mas vieja del archivo esta incompleta ahi (se
    // verifico con datos reales: el archivo daba 4549 para una quincena
    // donde "Ganancias del periodo" en la propia web de Chaturbate marcaba
    // 6829 — el archivo no llegaba al dia 1 completo). Guardar ese numero
    // parcial seria peor que no guardar nada: se veria "ya corregido" sin
    // estarlo. Por eso solo se guardan las quincenas totalmente cubiertas
    // por el rango de fechas del archivo.
    const oldestDateStr = rows.reduce((min, r) => (r.dateStr < min ? r.dateStr : min), rows[0].dateStr);
    // El momento del upload (no la fecha del ultimo renglon del CSV) es el
    // corte seguro: cualquier tick de balance con sampled_at posterior a esto
    // es DEFINITIVAMENTE plata que el archivo no pudo haber visto todavia
    // (el archivo se genero antes), asi que sumarla encima nunca duplica.
    // Puede dejar un huequito de unos minutos entre "ultima fila del CSV" y
    // "se subio el archivo" sin contar — se prefiere ese huequito chico a
    // arriesgar duplicar, mismo criterio de "mejor quedarse corto" del resto
    // de esta funcionalidad.
    const coversUntilIso = new Date().toISOString();
    const periods = getQuincenaHistory(6, Date.now());
    const rowsToSave = [];
    const results = [];
    for (const period of periods) {
      const periodStartStr = period.startDate;
      const periodEndStr = period.endDate;
      const covered = periodStartStr >= oldestDateStr;
      const csvTotal = sumChaturbateCsvEarningsForPeriod(rows, periodStartStr, periodEndStr);
      results.push({ label: period.label, csvTotal, saved: covered });
      if (covered) {
        rowsToSave.push({
          username, period_start: periodStartStr, period_end: periodEndStr,
          base_tokens: csvTotal, covers_until: coversUntilIso,
          source: 'csv-upload', entered_by: session.username,
        });
      }
    }
    if (!rowsToSave.length) {
      return sendJson(res, 400, { error: 'El archivo no cubre completa ninguna de las últimas quincenas (llega solo hasta ' + oldestDateStr + ') — no se guardó nada para no dejar un número a medias.' });
    }
    for (const row of rowsToSave) {
      const ok = await sbUpsertPeriodBase(row);
      if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar en la base de datos' });
    }
    await sbLogAudit(session, 'chaturbate_csv_upload', username, { periods: rowsToSave.length });
    return sendJson(res, 200, { ok: true, username, results });
  }

  if (parsed.pathname === '/api/chaturbate-stats-token/set' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    const statsToken = typeof body.statsToken === 'string' ? body.statsToken.trim() : '';
    if (!username) return sendJson(res, 400, { error: 'Elegí una modelo' });
    if (!statsToken) return sendJson(res, 400, { error: 'Pegá el token de Stats API' });
    const models = await sbFetchAllModels();
    if (!models.some((m) => m.username === username)) return sendJson(res, 400, { error: 'Esa modelo no existe' });
    const balance = await fetchChaturbateBalance(username, statsToken);
    if (balance == null) {
      return sendJson(res, 400, { error: 'Chaturbate no respondió válido con ese usuario/token — revisá que sea el de Stats API (chaturbate.com/statsapi/authtoken/), no el de Events API.' });
    }
    const ok = await sbSetStatsApiToken(username, statsToken);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar en la base de datos' });
    await sbUpdateLastBalance(username, balance, new Date().toISOString());
    await sbLogAudit(session, 'chaturbate_stats_token_set', username);
    return sendJson(res, 200, { ok: true, username, currentBalance: balance });
  }

  // ---- Noticias ----

  if (parsed.pathname === '/api/news' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    let posts = await sbListNewsPosts(50);
    // Modelos con fecha de inicio de Noticias (cb_models.news_visible_from): solo
    // ven publicaciones desde esa fecha en adelante. Si no se puede leer la
    // fecha, no se muestra nada a esa modelo (falla cerrado, no abierto).
    if (session.role === 'modelo') {
      const cutoff = await sbFetchModelNewsVisibleFrom(session.username);
      if (cutoff === undefined) posts = [];
      else if (cutoff !== null) posts = posts.filter((p) => Date.parse(p.created_at) >= cutoff);
    }
    const postIds = posts.map((p) => p.id);
    const comments = await sbListNewsCommentsForPosts(postIds);
    const commentsByPost = {};
    for (const c of comments) (commentsByPost[c.post_id] = commentsByPost[c.post_id] || []).push(c);
    // Solo marca las que esta sesion todavia no marco (memoria del proceso):
    // antes cada GET hacia un upsert de TODAS las publicaciones aunque ya
    // estuvieran leidas. Si el proceso reinicia, se vuelve a marcar una vez
    // (el upsert es idempotente).
    const readKey = session.role + ':' + session.username;
    let readSet = newsReadMarked.get(readKey);
    if (!readSet) { readSet = new Set(); newsReadMarked.set(readKey, readSet); }
    const unmarked = postIds.filter((id) => !readSet.has(id));
    if (unmarked.length) {
      await sbMarkNewsRead(unmarked, session.username, session.role);
      for (const id of unmarked) readSet.add(id);
    }
    let viewersByPost = {};
    if (session.role === 'administrador' || session.role === 'ceo') {
      const reads = await sbListNewsModeloReadsForPosts(postIds);
      for (const r of reads) (viewersByPost[r.post_id] = viewersByPost[r.post_id] || []).push(r.username);
    }
    const withComments = posts.map((p) => ({ ...p, comments: commentsByPost[p.id] || [], viewers: viewersByPost[p.id] || [] }));
    return sendJson(res, 200, { posts: withComments });
  }

  if (parsed.pathname === '/api/news/create' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 5000) : '';
    const postType = body.type === 'aviso' ? 'aviso' : 'hilo';
    if (!title || !text) return sendJson(res, 400, { error: 'Completa título y contenido' });
    const authorAdmin = session.role === 'administrador' ? await sbFindAdmin(session.username) : null;
    const post = await sbCreateNewsPost(session.username, session.role, session.gender, authorAdmin && authorAdmin.hide_name, authorAdmin && authorAdmin.display_name, postType, title, text);
    if (!post) return sendJson(res, 500, { error: 'No se pudo publicar' });
    await sbLogAudit(session, 'news_post_create', null, { title, type: postType });
    sendNewsNotification(session.username, title).catch(() => {});
    return sendJson(res, 200, { ok: true, post: { ...post, comments: [], viewers: [] } });
  }

  // Cambiar el tipo de una publicacion YA publicada (pedido 2026-09-09):
  // solo administrador, el CEO puede publicar pero no cambiarla despues.
  if (parsed.pathname === '/api/news/set-type' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    const postType = body.type === 'aviso' ? 'aviso' : (body.type === 'hilo' ? 'hilo' : null);
    if (!id || !postType) return sendJson(res, 400, { error: 'Datos inválidos' });
    const ok = await sbSetNewsPostType(id, postType);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo cambiar el tipo' });
    await sbLogAudit(session, 'news_set_type', null, { id, type: postType });
    return sendJson(res, 200, { ok: true });
  }

  // Reenviar el push de una noticia YA publicada (pedido 2026-10-06): la
  // notificacion normal solo sale una vez, al publicar -- esto es para el
  // caso de un aviso importante (ej. una reunion) que no todos vieron a
  // tiempo. Mismo permiso que crear (administrador o CEO), no solo el autor
  // original -- cualquiera que pueda publicar un aviso puede reforzarlo.
  if (parsed.pathname === '/api/news/resend-notification' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const title = await sbFetchNewsPostTitle(id);
    if (!title) return sendJson(res, 400, { error: 'Esa noticia ya no existe' });
    // "Recordatorio", no "Nueva noticia" (eso ya salio al publicar) -- y tag
    // distinto para que no se confunda con el push original si todavia
    // sigue mostrandose en el dispositivo de alguien.
    await sendPushToRole(null, 'Recordatorio: ' + title, { tag: 'placer-news-resend' });
    await sbLogAudit(session, 'news_resend_notification', null, { id, title });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/news/delete' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    if (!(await sbDeleteNewsPost(id))) return sendJson(res, 500, { error: 'No se pudo eliminar la noticia' });
    await sbLogAudit(session, 'news_post_delete', null, { id });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/news/comment' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const postId = Number(body.post_id);
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 2000) : '';
    if (!postId || !text) return sendJson(res, 400, { error: 'Escribe un mensaje' });
    const postType = await sbFetchNewsPostType(postId);
    if (postType === 'aviso') return sendJson(res, 400, { error: 'Este aviso no admite comentarios' });
    const commentAdmin = session.role === 'administrador' ? await sbFindAdmin(session.username) : null;
    const ok = await sbCreateNewsComment(postId, session.username, session.role, session.gender, commentAdmin && commentAdmin.hide_name, commentAdmin && commentAdmin.display_name, text);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo comentar' });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/news/comment/delete' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    await sbDeleteNewsComment(id);
    return sendJson(res, 200, { ok: true });
  }

  // ---- Turnos / horas extra ----

  if (parsed.pathname === '/api/shifts' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    const shifts = await sbListShiftsCached();
    const blockInfo = await computeShiftBlockInfo(shifts, session);
    return sendJson(res, 200, { shifts, ...blockInfo });
  }

  if (parsed.pathname === '/api/shifts/create' && req.method === 'POST') {
    if (!(await requireAdminOrCeo(req, res))) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const shiftDate = typeof body.shift_date === 'string' ? body.shift_date.trim() : '';
    const startTime = typeof body.start_time === 'string' ? body.start_time.trim() : '';
    const endTime = typeof body.end_time === 'string' ? body.end_time.trim() : '';
    const kind = body.kind === 'recuperacion' ? 'recuperacion' : 'extra';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) return sendJson(res, 400, { error: 'Fecha inválida' });
    const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!HHMM.test(startTime)) return sendJson(res, 400, { error: 'Hora de entrada inválida' });
    if (endTime && !HHMM.test(endTime)) return sendJson(res, 400, { error: 'Hora de salida inválida' });
    const ok = await sbCreateShift(shiftDate, startTime, endTime, kind);
    if (!ok) return sendJson(res, 400, { error: 'No se pudo crear el horario' });
    return sendJson(res, 200, { ok: true });
  }

  // Admin/CEO marca si la modelo cumplió o no la extra/recuperación a la que
  // se apuntó. No mueve plata (ver isShiftClaimBlocked): solo alimenta el
  // conteo de incumplimientos que bloquea agendar nuevas a la 3ra vez.
  if (parsed.pathname === '/api/shifts/mark-attendance' && req.method === 'POST') {
    if (!(await requireAdminOrCeo(req, res))) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    const status = body.status;
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    if (!['pendiente', 'cumplio', 'no_cumplio'].includes(status)) return sendJson(res, 400, { error: 'Estado inválido' });
    const ok = await sbSetShiftAttendance(id, status);
    if (!ok) return sendJson(res, 400, { error: 'Ese horario no existe o nadie se apuntó' });
    return sendJson(res, 200, { ok: true });
  }

  // Admin/CEO levanta el bloqueo de 3 incumplimientos antes de que termine la
  // quincena actual, para esa modelo puntual.
  if (parsed.pathname === '/api/shifts/override' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!username) return sendJson(res, 400, { error: 'Falta la modelo' });
    const period = studioQuincenaRange(studioDateStr(Date.now()));
    const ok = await sbGrantShiftOverride(username, period.start, session.username);
    if (!ok) return sendJson(res, 400, { error: 'No se pudo otorgar el permiso' });
    await sbLogAudit(session, 'shift_override_grant', username, { period_start: period.start });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/shifts/delete' && req.method === 'POST') {
    if (!(await requireAdminOrCeo(req, res))) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    if (!(await sbDeleteShift(id))) return sendJson(res, 500, { error: 'No se pudo eliminar el horario' });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/shifts/claim' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'modelo') return sendJson(res, 403, { error: 'Solo las modelos pueden apuntarse a un horario' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    // No mueve plata: es un bloqueo de disciplina por 3 incumplimientos de
    // extras/recuperaciones en la quincena actual (ver isShiftClaimBlocked).
    // Cache de 30s aceptable aca (sbListShiftsCached) -- en el peor caso el
    // bloqueo tarda hasta 30s en reflejarse, no es dinero ni algo que un
    // reclamo aislado no pueda corregir despues a mano.
    const allShifts = await sbListShiftsCached();
    const blockInfo = await computeShiftBlockInfo(allShifts, session);
    if (blockInfo.my_block && blockInfo.my_block.blocked) {
      return sendJson(res, 403, {
        error: 'No puedes agendar extras ni recuperaciones esta quincena: te faltó a 3 o más a las que te apuntaste. Habla con administración si necesitas una excepción.',
      });
    }
    const claimed = await sbClaimShift(id, session.username);
    if (!claimed) return sendJson(res, 400, { error: 'Ese horario ya no está disponible' });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/shifts/unclaim' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    if (session.role === 'modelo') {
      const shift = await sbFetchShift(id);
      if (!shift || shift.claimed_by !== session.username) return sendJson(res, 403, { error: 'No es tu horario' });
    } else if (session.role !== 'administrador' && session.role !== 'ceo') {
      return sendJson(res, 403, { error: 'No autorizado' });
    }
    if (!(await sbUnclaimShift(id))) return sendJson(res, 500, { error: 'No se pudo liberar el horario' });
    return sendJson(res, 200, { ok: true });
  }

  // La modelo responde al aviso de "¿la vas a tomar?" (automatico 6h antes,
  // o el que un admin mande a mano). Si dice que si, solo queda registrado.
  // Si dice que no, se libera el cupo para que otra se apunte (pedido
  // explicito del usuario 2026-09-09) y se avisa a administrador/ceo.
  if (parsed.pathname === '/api/shifts/confirm' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'modelo') return sendJson(res, 403, { error: 'Solo las modelos confirman su horario' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const shift = await sbFetchShift(id);
    if (!shift || shift.claimed_by !== session.username) return sendJson(res, 403, { error: 'No es tu horario' });
    if (body.confirm) {
      await sbSetShiftConfirmed(id, true);
      await sbLogAudit(session, 'shift_confirm_yes', session.username, { id, shift_date: shift.shift_date });
      return sendJson(res, 200, { ok: true });
    }
    if (!(await sbUnclaimShift(id))) return sendJson(res, 500, { error: 'No se pudo liberar el horario' });
    await sbLogAudit(session, 'shift_confirm_no', session.username, { id, shift_date: shift.shift_date });
    sendPushToRole(['administrador', 'ceo'],
      session.username + ' avisó que NO tomará su ' + shiftKindLabel(shift.kind) + ' del ' + shift.shift_date + ' — el cupo quedó libre.',
      { tag: 'placer-shift-confirm-no-' + shift.id }
    ).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }

  // Admin/CEO manda el aviso de confirmacion a mano, sin esperar a que
  // falten 6h (boton en Cuentas). A diferencia del chequeo automatico, esto
  // vuelve a preguntar aunque ya se hubiera mandado antes.
  if (parsed.pathname === '/api/shifts/send-confirmation' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const shift = await sbFetchShift(id);
    if (!shift || !shift.claimed_by) return sendJson(res, 404, { error: 'Ese horario no existe o nadie se apuntó' });
    await sbForceShiftConfirmationSent(id);
    await sendShiftConfirmationRequest(shift);
    await sbLogAudit(session, 'shift_confirmation_manual', shift.claimed_by, { id, shift_date: shift.shift_date });
    return sendJson(res, 200, { ok: true });
  }

  // ---- Asistencia ----

  if (parsed.pathname === '/api/attendance' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    const payload = await buildAttendancePayload(session);
    return sendJson(res, 200, payload);
  }

  // Hoja de una quincena pasada -- ver buildAttendanceHistoryPayload. `start`
  // es cualquier fecha YYYY-MM-DD dentro de esa quincena (el propio servidor
  // calcula el rango real con studioQuincenaRange, el cliente no necesita
  // acertarle al primer/ultimo dia exacto).
  if (parsed.pathname === '/api/attendance/history' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    const start = parsed.query.start;
    if (typeof start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return sendJson(res, 400, { error: 'Fecha inválida' });
    }
    const payload = await buildAttendanceHistoryPayload(session, start);
    if (!payload) return sendJson(res, 400, { error: 'Fecha inválida' });
    return sendJson(res, 200, payload);
  }

  // La modelo reporta que llego. Esto NO fija todavia la hora que cuenta: crea
  // una entrada 'pendiente' que el administrador tiene que validar.
  if (parsed.pathname === '/api/attendance/report' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'modelo') return sendJson(res, 403, { error: 'Solo las modelos reportan su llegada' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 400) : '';
    const now = Date.now();
    const schedule = await sbListAttendanceSchedule();
    const mine = schedule.find((s) => s.username === session.username);
    // Se miran los dos ultimos dias para saber cuales ya tiene fichados, y con
    // eso pickWorkDate decide si esta llegada pertenece al turno de hoy o al de
    // anoche (caso de llegar pasada la medianoche).
    const recent = await sbListAttendanceDays(studioDateStr(now - 24 * 3600000), studioDateStr(now), session.username);
    const workDate = pickWorkDate(now, mine ? mine.entry_time : null, recent.map((d) => d.work_date));
    if (recent.some((d) => d.work_date === workDate)) {
      return sendJson(res, 400, { error: 'Ya reportaste tu llegada para este turno' });
    }
    const scheduledMs = mine ? studioScheduledMs(workDate, mine.entry_time) : null;
    // Fuera de su horario (2026-12-29): tiene que decir si es extra,
    // recuperación o cambio de horario. 'tarde' = solo llegó tarde a su turno.
    let arrivalKind = null;
    if (scheduledMs != null) {
      const win = claimedExtraWindow(await sbListShifts(), session.username, workDate);
      const refs = [scheduledMs, win ? win.startMs : null];
      if (isArrivalOffSchedule(now, refs)) {
        const puedeSerTarde = refs.some((r) => r != null && now > r);
        const elegido = typeof body.arrival_kind === 'string' ? body.arrival_kind : '';
        if (Object.prototype.hasOwnProperty.call(ARRIVAL_KINDS, elegido)) arrivalKind = elegido;
        else if (!(elegido === 'tarde' && puedeSerTarde)) {
          return sendJson(res, 400, {
            error: 'Estás entrando fuera de tu horario. Recarga la página para indicar si es una extra, una recuperación o un cambio de horario.',
            needs_arrival_kind: true, can_be_late: puedeSerTarde,
            scheduled_time: studioTimeStr(scheduledMs), now_time: studioTimeStr(now),
          });
        }
      }
    }
    const row = await sbInsertAttendanceDay({
      username: session.username,
      work_date: workDate,
      scheduled_at: scheduledMs ? new Date(scheduledMs).toISOString() : null,
      reported_at: new Date(now).toISOString(),
      status: 'pendiente',
      note: note || null,
      arrival_kind: arrivalKind,
    });
    if (!row) return sendJson(res, 500, { error: 'No se pudo registrar tu llegada' });
    await sbLogAudit(session, 'attendance_report', session.username, { work_date: workDate, arrival_kind: arrivalKind });
    // Queda como justificante: si ese día sale con retraso, se aprueba o se
    // rechaza con el mismo flujo de siempre (20 min sin respuesta = aprobado).
    if (arrivalKind) {
      await sbInsertAttendanceJustification({
        username: session.username, work_date: workDate, kind: arrivalKind,
        body: ARRIVAL_KINDS[arrivalKind] + ': entró a las ' + studioTimeStr(now) + ' (su turno es a las ' + studioTimeStr(scheduledMs) + ')',
      });
    }
    sendPushToRole(['administrador', 'ceo'], session.username + ' reportó su llegada' + (arrivalKind ? ' (' + ARRIVAL_KINDS[arrivalKind].toLowerCase() + ')' : '') + ' — falta validarla.', { tag: 'placer-asistencia-pendiente' }).catch(() => {});
    return sendJson(res, 200, { ok: true, day: row });
  }

  // El administrador valida. Aca esta el punto fino del sistema: puede aceptar
  // la hora que reporto la modelo (caso normal: si llego y el admin confirma
  // 20 minutos despues, no seria justo cobrarle esos 20 minutos), o marcar que
  // recien llega AHORA (el caso de "reporto a las 4 pero no estaba"). Las dos
  // horas quedan guardadas, asi que siempre se puede ver que reporto ella y
  // que valido el.
  if (parsed.pathname === '/api/attendance/validate' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const day = await sbFetchAttendanceDayById(id);
    if (!day) return sendJson(res, 404, { error: 'No existe ese registro' });

    const now = Date.now();
    if (body.action === 'rechazar') {
      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
      const updated = await sbUpdateAttendanceDay(id, {
        status: 'rechazada', reject_reason: reason || null,
        validated_at: new Date(now).toISOString(), validated_by: session.username,
        official_at: null, official_source: null, late_minutes: null,
      });
      await sbLogAudit(session, 'attendance_reject', day.username, { id, reason });
      return sendJson(res, 200, { ok: true, day: updated });
    }

    // 'reportada' = vale la hora que ella puso; 'ahora' = vale este instante;
    // 'manual' = el admin escribe la hora real a mano (HH:MM del estudio).
    const source = body.source === 'ahora' ? 'ahora' : (body.source === 'manual' ? 'manual' : 'reportada');
    let officialMs;
    if (source === 'ahora') {
      officialMs = now;
    } else if (source === 'manual') {
      const hhmm = typeof body.time === 'string' ? body.time.trim() : '';
      if (!VALID_HHMM.test(hhmm)) return sendJson(res, 400, { error: 'Hora inválida (usa HH:MM, entre 00:00 y 23:59)' });
      officialMs = studioScheduledMs(day.work_date, hhmm);
      if (officialMs == null) return sendJson(res, 400, { error: 'Hora inválida' });
    } else {
      officialMs = Date.parse(day.reported_at);
    }

    // La hora que le tocaba se congela cuando ella reporta. Pero si en ese
    // momento todavia no tenia horario asignado, se vuelve a mirar aca: asi,
    // asignarle el horario despues de que reporto igual cuenta, en vez de
    // dejar ese dia sin retraso para siempre.
    let scheduledMs = day.scheduled_at ? Date.parse(day.scheduled_at) : null;
    if (scheduledMs == null) {
      const schedule = await sbListAttendanceSchedule();
      const hers = schedule.find((s) => s.username === day.username);
      if (hers) scheduledMs = studioScheduledMs(day.work_date, hers.entry_time);
    }
    // Extra o recuperacion reclamada ese dia: su hora de inicio es la referencia,
    // y llegar antes de ella (con la hora reportada) cuenta como puntual.
    const extraRef = applyExtraReference(scheduledMs, officialMs, claimedExtraWindow(await sbListShifts(), day.username, day.work_date));
    scheduledMs = extraRef.scheduledMs;
    if (source === 'reportada') officialMs = extraRef.officialMs;
    // Hora normal, sin ningun margen interno (eliminado 2026-09-10).
    const lateMinutes = scheduledMs != null ? computeLateMinutes(officialMs, scheduledMs) : null;
    const updated = await sbUpdateAttendanceDay(id, {
      status: 'validada',
      scheduled_at: scheduledMs != null ? new Date(scheduledMs).toISOString() : null,
      official_at: new Date(officialMs).toISOString(),
      official_source: source,
      validated_at: new Date(now).toISOString(),
      validated_by: session.username,
      late_minutes: lateMinutes,
      reject_reason: null,
    });
    if (!updated) return sendJson(res, 500, { error: 'No se pudo validar' });
    await sbLogAudit(session, 'attendance_validate', day.username, { id, source, late_minutes: lateMinutes });
    notifyAttendanceValidated(day.username, officialMs, lateMinutes, day.work_date).catch(() => {});
    return sendJson(res, 200, { ok: true, day: updated });
  }

  // La salida la anota ella y no necesita validacion (asi lo pidio el usuario).
  // Salida temprano: si su horario dice que sale a las X y marca antes de esa
  // hora, NO se cuenta como retardo (eso sigue siendo solo de la entrada, ver
  // computeLateMinutes) -- se marca aparte como exit_source: 'temprano' y
  // exige un motivo, que se guarda como una justificacion mas (kind
  // 'salida_temprano'), visible en la misma lista de justificantes de
  // siempre. Sin horario asignado (o sin exit_time) no hay nada contra que
  // comparar, asi que se acepta como siempre.
  if (parsed.pathname === '/api/attendance/exit' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'modelo') return sendJson(res, 403, { error: 'Solo las modelos anotan su salida' });
    let body = {};
    try { body = await readBody(req); } catch (e) { body = {}; }
    const now = Date.now();
    const open = await sbFetchOpenAttendanceDay(session.username, now);
    if (!open) return sendJson(res, 400, { error: 'No tienes una jornada abierta para cerrar' });
    if (open.status === 'pendiente') return sendJson(res, 400, { error: 'Tu llegada todavía está pendiente de validar; no puedes marcar salida aún' });
    const hers = await sbFetchScheduleForUser(session.username);
    let exitSource = null;
    let earlyMinutes = null;
    let reason = '';
    if (hers && hers.exit_time && hers.entry_time && !isStudioSunday(open.work_date)
      && open.arrival_kind !== 'extra' && open.arrival_kind !== 'recuperacion') {
      const scheduledExitMs = expectedExitMs(open, hers.entry_time, hers.exit_time);
      const early = computeEarlyExitMinutes(now, scheduledExitMs);
      if (early != null && early > 0) {
        // Pedido 2026-10-20: el motivo ya NO es obligatorio — si sale sin
        // justificar, ese tiempo se cobra (early_exit_minutes entra en
        // sumLateMinutes). Primer llamado avisa cuánto le falta; el segundo
        // (confirm_early, o un `reason` de clientes viejos) cierra igual.
        reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 1000) : '';
        if (body.confirm_early !== true && !reason) {
          return sendJson(res, 400, { error: 'Sales antes de tu hora de salida', early_exit: true, early_minutes: early });
        }
        exitSource = 'temprano';
        earlyMinutes = early;
      }
    }
    const patch = { exit_at: new Date(now).toISOString(), early_exit_minutes: earlyMinutes, early_exit_excused: false, early_exit_reviewed_at: null };
    if (exitSource) patch.exit_source = exitSource;
    const updated = await sbUpdateAttendanceDay(open.id, patch);
    if (!updated) return sendJson(res, 500, { error: 'No se pudo registrar la salida' });
    if (reason) {
      await sbInsertAttendanceJustification({ username: session.username, work_date: open.work_date, kind: 'salida_temprano', body: reason });
    }
    await sbLogAudit(session, 'attendance_exit', session.username, { work_date: open.work_date, exit_source: exitSource, early_exit_minutes: earlyMinutes });
    return sendJson(res, 200, { ok: true, day: updated });
  }

  // El archivo adjunto es opcional (fusionado con lo que antes era "Excusa
  // médica" aparte, ver CLAUDE.md 2026-09-22) -- por eso siempre se usa el
  // limite de cuerpo mas grande (ATTENDANCE_EXCUSE_BODY_LIMIT), haya o no
  // archivo esta vez.
  if (parsed.pathname === '/api/attendance/justification' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'modelo' && session.role !== 'administrador') {
      return sendJson(res, 403, { error: 'No autorizado' });
    }
    let body;
    try { body = await readBody(req, ATTENDANCE_EXCUSE_BODY_LIMIT); } catch (e) { return sendJson(res, 400, { error: 'Archivo demasiado grande o inválido' }); }
    let targetUsername = session.username;
    if (session.role === 'administrador') {
      const modelUsername = sanitizeUsername(typeof body.username === 'string' ? body.username : '');
      if (!modelUsername) return sendJson(res, 400, { error: 'Elegí una modelo' });
      const models = await sbFetchAllModels();
      if (!models.some((m) => m.username === modelUsername)) return sendJson(res, 400, { error: 'Esa modelo no existe' });
      targetUsername = modelUsername;
    }
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 1000) : '';
    if (!text) return sendJson(res, 400, { error: 'Escribe la justificación' });
    const kinds = ['retraso', 'internet', 'conexion', 'room', 'salud', 'salida_temprano', 'otro'];
    const kind = kinds.includes(body.kind) ? body.kind : 'otro';
    const workDate = /^\d{4}-\d{2}-\d{2}$/.test(body.work_date) ? body.work_date : studioDateStr(Date.now());
    const row = { username: targetUsername, work_date: workDate, kind, body: text };
    const hasFile = typeof body.excuse_content_base64 === 'string' && body.excuse_content_base64.length > 0;
    if (hasFile) {
      const filename = typeof body.excuse_filename === 'string' ? body.excuse_filename.trim().slice(0, 200) : '';
      const mime = typeof body.excuse_mime_type === 'string' ? body.excuse_mime_type.trim().slice(0, 100) : '';
      if (!filename) return sendJson(res, 400, { error: 'Falta el nombre del archivo' });
      if (!ATTENDANCE_EXCUSE_MIMES.includes(mime)) return sendJson(res, 400, { error: 'Solo se aceptan imágenes (JPG, PNG, WEBP) o PDF' });
      const sizeBytes = Math.floor(body.excuse_content_base64.length * 3 / 4);
      if (sizeBytes > ATTENDANCE_EXCUSE_MAX_BYTES) return sendJson(res, 400, { error: 'El archivo no puede pesar más de 5 MB' });
      row.excuse_filename = filename;
      row.excuse_mime_type = mime;
      row.excuse_size_bytes = sizeBytes;
      row.excuse_content_base64 = body.excuse_content_base64;
    }
    const ok = await sbInsertAttendanceJustification(row);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar la justificación' });
    if (session.role === 'administrador') {
      await sbLogAudit(session, 'attendance_justification_admin_create', targetUsername, { kind, work_date: workDate, has_file: hasFile });
    } else if (hasFile) {
      await sbLogAudit(session, 'attendance_justification_excuse_upload', session.username, { filename: row.excuse_filename, size_bytes: row.excuse_size_bytes });
      sendPushToRole(['administrador', 'ceo'], session.username + ' subió una excusa médica.', { tag: 'placer-asistencia-excusa' }).catch(() => {});
    }
    return sendJson(res, 200, { ok: true });
  }

  // Bajar el archivo adjunto de una justificación (antes /api/attendance/excuse,
  // fusionado 2026-09-22 -- ver CLAUDE.md).
  if (parsed.pathname === '/api/attendance/justification/excuse' && req.method === 'GET') {
    const session = await requireSession(req, res);
    if (!session) return;
    const id = Number(parsed.query.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const row = await sbFetchAttendanceJustification(id, true);
    if (!row || !row.excuse_content_base64) return sendJson(res, 404, { error: 'No existe' });
    // Una modelo solo puede abrir sus propios adjuntos.
    if (session.role === 'modelo' && row.username !== session.username) {
      return sendJson(res, 403, { error: 'No autorizado' });
    }
    const buf = Buffer.from(row.excuse_content_base64, 'base64');
    res.writeHead(200, {
      'Content-Type': row.excuse_mime_type || 'application/octet-stream',
      'Content-Length': buf.length,
      'Content-Disposition': 'inline; filename="' + encodeURIComponent(row.excuse_filename || 'archivo') + '"',
      'Cache-Control': 'private, no-store',
    });
    return res.end(buf);
  }

  // Bajar un justificante. Solo administrador: el CEO ve la hoja pero no la
  // corrige, y una modelo no puede borrar lo que ya escribió.
  if (parsed.pathname === '/api/attendance/justification/delete' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const row = await sbFetchAttendanceJustification(id);
    if (!row) return sendJson(res, 404, { error: 'Ese justificante ya no existe' });
    const ok = await sbDeleteAttendanceJustification(id);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo borrar' });
    await sbLogAudit(session, 'attendance_justification_delete', row.username, { id, kind: row.kind, work_date: row.work_date, body: row.body });
    return sendJson(res, 200, { ok: true });
  }

  // Corregir el texto de un justificante ya escrito. A diferencia de borrar
  // (solo administrador), esto lo puede hacer administrador O ceo — pedido
  // explícito del usuario, distinto del resto de correcciones de Asistencia.
  if (parsed.pathname === '/api/attendance/justification/edit' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 1000) : '';
    if (!text) return sendJson(res, 400, { error: 'Escribe la justificación' });
    const row = await sbFetchAttendanceJustification(id);
    if (!row) return sendJson(res, 404, { error: 'Ese justificante ya no existe' });
    const ok = await sbUpdateAttendanceJustificationBody(id, text);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar' });
    await sbLogAudit(session, 'attendance_justification_edit', row.username, { id, before: row.body, after: text });
    return sendJson(res, 200, { ok: true });
  }

  // Corregir una jornada ya registrada. Dos modos:
  //  - 'revalidar': la deja pendiente otra vez y vuelve a leer el horario
  //    vigente de la modelo, que es lo que hace falta cuando el turno estaba
  //    mal cuando ella fichó.
  //  - 'borrar': la elimina, y la modelo puede volver a reportar ese día
  //    desde cero.
  // El audit log guarda lo que había antes en los dos casos.
  if (parsed.pathname === '/api/attendance/day/reset' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const day = await sbFetchAttendanceDayById(id);
    if (!day) return sendJson(res, 404, { error: 'Esa jornada ya no existe' });

    if (body.mode === 'borrar') {
      const ok = await sbDeleteAttendanceDay(id);
      if (!ok) return sendJson(res, 500, { error: 'No se pudo borrar la jornada' });
      await sbLogAudit(session, 'attendance_day_delete', day.username, {
        id, work_date: day.work_date, status: day.status, late_minutes: day.late_minutes,
      });
      return sendJson(res, 200, { ok: true, deleted: true });
    }

    const schedule = await sbListAttendanceSchedule();
    const hers = schedule.find((s) => s.username === day.username);
    const scheduledMs = hers ? studioScheduledMs(day.work_date, hers.entry_time) : null;
    const updated = await sbUpdateAttendanceDay(id, {
      status: 'pendiente',
      scheduled_at: scheduledMs != null ? new Date(scheduledMs).toISOString() : null,
      official_at: null, official_source: null,
      validated_at: null, validated_by: null,
      reject_reason: null, late_minutes: null, exit_at: null,
      early_exit_minutes: null, early_exit_excused: false, early_exit_reviewed_at: null,
    });
    if (!updated) return sendJson(res, 500, { error: 'No se pudo reiniciar la jornada' });
    await sbLogAudit(session, 'attendance_day_reset', day.username, {
      id, work_date: day.work_date, antes: { status: day.status, late_minutes: day.late_minutes, official_at: day.official_at },
    });
    return sendJson(res, 200, { ok: true, day: updated });
  }

  // Admin agrega o corrige a mano la entrada y/o salida de CUALQUIER dia de
  // una modelo (pedido explicito del usuario 2026-09-09) — a diferencia de
  // /api/attendance/day/reset (que reabre una fila EXISTENTE para que ella
  // vuelva a pasar por el flujo normal de validacion), esta CREA la fila si
  // hace falta: cubre el caso de una modelo que nunca reporto ese dia.
  // **Correccion del mismo dia, pedido explicito del usuario:** esto tiene
  // que quedar INDISTINGUIBLE de una entrada/salida normal — official_source
  // se guarda como 'reportada' (no 'manual') y `reported_at` se PISA con la
  // misma hora que se puso, sin importar lo que ella hubiera reportado antes
  // ("no importa a la hora que se reporte, se borra y queda la nueva
  // entrada"). exit_source se deja en null por la misma razon (nunca
  // 'manual'). Tampoco dispara notificacion — el usuario fue explicito: sin
  // avisos cuando el admin edita horas, y menos todavia en dias pasados. Se
  // puede mandar solo entrada, solo salida, o las dos.
  // La modelo pide corregir su hora de entrada o de salida de los últimos 3
  // días. Queda pendiente: el administrador la aprueba o rechaza, y si no
  // responde en 30 min se aprueba sola (checkAutoApproveCorrections). Una
  // sola solicitud pendiente por día+campo: pedir otra vez reemplaza la
  // anterior y reinicia los 30 min.
  if (parsed.pathname === '/api/attendance/correction' && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (session.role !== 'modelo') return sendJson(res, 403, { error: 'Solo las modelos piden corregir su hora' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const now = Date.now();
    const workDate = /^\d{4}-\d{2}-\d{2}$/.test(body.work_date) ? body.work_date : '';
    if (!workDate) return sendJson(res, 400, { error: 'Elige el día' });
    if (workDate > studioDateStr(now) || workDate < studioDateStr(now - 3 * 24 * 3600000)) {
      return sendJson(res, 400, { error: 'Solo puedes corregir los últimos 3 días' });
    }
    const field = body.field === 'salida' ? 'salida' : body.field === 'entrada' ? 'entrada' : '';
    if (!field) return sendJson(res, 400, { error: 'Elige si es la entrada o la salida' });
    const time = typeof body.time === 'string' ? body.time.trim() : '';
    if (!VALID_HHMM.test(time)) return sendJson(res, 400, { error: 'Hora inválida (usa HH:MM)' });
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    const hers = await sbFetchScheduleForUser(session.username);
    const day = await sbFetchAttendanceDay(session.username, workDate);
    let requestedMs;
    if (field === 'entrada') {
      const scheduledMs = hers && hers.entry_time ? studioScheduledMs(workDate, hers.entry_time) : null;
      requestedMs = resolveCorrectionEntryMs(workDate, time, scheduledMs);
    } else {
      if (!day) return sendJson(res, 400, { error: 'No tienes jornada ese día para corregir la salida' });
      requestedMs = studioInstantAfter(workDate, time, hers && hers.entry_time ? hers.entry_time : '00:00');
      if (day.official_at && requestedMs != null && requestedMs <= Date.parse(day.official_at)) {
        return sendJson(res, 400, { error: 'La salida no puede ser antes de tu entrada' });
      }
    }
    if (requestedMs == null) return sendJson(res, 400, { error: 'Hora inválida' });
    if (requestedMs > now + 5 * 60000) return sendJson(res, 400, { error: 'Esa hora todavía no llega' });
    const iso = new Date(requestedMs).toISOString();
    const pending = (await sbListAttendanceCorrections(workDate, session.username))
      .find((c) => c.status === 'pendiente' && String(c.work_date).slice(0, 10) === workDate && c.field === field);
    let row;
    if (pending) {
      const r = await fetch(SUPABASE_URL + '/rest/v1/cb_attendance_corrections?id=eq.' + encodeURIComponent(pending.id) + '&status=eq.pendiente', {
        method: 'PATCH', headers: { ...SB_HEADERS, Prefer: 'return=representation' },
        body: JSON.stringify({ requested_at: iso, reason: reason || null, created_at: new Date(now).toISOString() }),
      });
      const rows = r.ok ? await r.json() : [];
      row = rows.length ? rows[0] : null;
    } else {
      row = await sbInsertCorrection({ username: session.username, work_date: workDate, field, requested_at: iso, reason: reason || null });
    }
    if (!row) return sendJson(res, 500, { error: 'No se pudo guardar' });
    await sbLogAudit(session, 'attendance_correction_request', session.username, { work_date: workDate, field, requested_at: iso, reason: reason || null });
    sendPushToRole(['administrador', 'ceo'],
      session.username + ' pide corregir su ' + field + ' a las ' + studioTimeStr(requestedMs) + '. Se aprueba sola en 30 min si no respondes.',
      { tag: 'placer-correccion-' + session.username }).catch(() => {});
    return sendJson(res, 200, { ok: true, correction: row });
  }

  // El administrador aprueba o rechaza una corrección pendiente.
  if (parsed.pathname === '/api/attendance/correction/resolve' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const approve = body.approve !== false;
    const result = await resolveAttendanceCorrection(id, approve, session.username);
    if (!result.ok) {
      return sendJson(res, result.reason === 'ya_resuelta' ? 409 : 500, {
        error: result.reason === 'ya_resuelta' ? 'Esa corrección ya fue resuelta' : 'No se pudo aplicar la hora',
      });
    }
    const c = result.corr;
    await sbLogAudit(session, approve ? 'attendance_correction_approve' : 'attendance_correction_reject', c.username, {
      id, work_date: c.work_date, field: c.field, requested_at: c.requested_at,
    });
    sendPushToUser(c.username, approve
      ? 'Tu corrección de ' + c.field + ' fue aprobada.'
      : 'Tu corrección de ' + c.field + ' fue rechazada.',
      { tag: 'placer-correccion-resuelta-' + c.username }).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }

  // ---- Cuenta de demostración 'prueba' (solo ella; ver isAttendanceDemoSession) ----
  // Puede limpiar lo que anota. Cualquier otra modelo recibe 403. Solo toca
  // filas de su propio username.
  if (parsed.pathname.startsWith('/api/attendance/mine/') && req.method === 'POST') {
    const session = await requireSession(req, res);
    if (!session) return;
    if (!isAttendanceDemoSession(session)) return sendJson(res, 403, { error: 'No autorizado' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const me = session.username;

    if (parsed.pathname === '/api/attendance/mine/justification/delete') {
      const id = Number(body.id);
      if (!id) return sendJson(res, 400, { error: 'id inválido' });
      const row = await sbFetchAttendanceJustification(id);
      if (!row || row.username !== me) return sendJson(res, 404, { error: 'Ese justificante no existe' });
      const ok = await sbDeleteAttendanceJustification(id);
      if (!ok) return sendJson(res, 500, { error: 'No se pudo borrar' });
      await sbLogAudit(session, 'prueba_self_edit', me, { op: 'justification_delete', id });
      return sendJson(res, 200, { ok: true });
    }

    const workDate = /^\d{4}-\d{2}-\d{2}$/.test(body.work_date) ? body.work_date : '';
    if (!workDate) return sendJson(res, 400, { error: 'Fecha inválida' });
    const day = await sbFetchAttendanceDay(me, workDate);

    if (parsed.pathname === '/api/attendance/mine/day/edit') {
      const entryTime = typeof body.entry_time === 'string' ? body.entry_time.trim() : '';
      const exitTime = typeof body.exit_time === 'string' ? body.exit_time.trim() : '';
      if (entryTime && !VALID_HHMM.test(entryTime)) return sendJson(res, 400, { error: 'Hora de entrada inválida (usa HH:MM)' });
      if (exitTime && !VALID_HHMM.test(exitTime)) return sendJson(res, 400, { error: 'Hora de salida inválida (usa HH:MM)' });

      // Quitar la llegada deja la jornada sin nada (la salida depende de ella):
      // se borra la fila entera.
      if (body.clear_entry === true) {
        if (!day) return sendJson(res, 200, { ok: true, deleted: false });
        const ok = await sbDeleteAttendanceDay(day.id);
        if (!ok) return sendJson(res, 500, { error: 'No se pudo quitar' });
        await sbLogAudit(session, 'prueba_self_edit', me, { op: 'clear_entry', work_date: workDate });
        return sendJson(res, 200, { ok: true, deleted: true });
      }
      if (body.clear_exit === true && !exitTime) {
        if (!day) return sendJson(res, 400, { error: 'No hay jornada ese día' });
        const updated = await sbUpdateAttendanceDay(day.id, {
          exit_at: null, exit_source: null,
          early_exit_minutes: null, early_exit_excused: false, early_exit_reviewed_at: null,
        });
        if (!updated) return sendJson(res, 500, { error: 'No se pudo quitar la salida' });
        await sbLogAudit(session, 'prueba_self_edit', me, { op: 'clear_exit', work_date: workDate });
        return sendJson(res, 200, { ok: true, day: updated });
      }
      if (!entryTime && !exitTime) return sendJson(res, 400, { error: 'Escribe al menos una hora' });

      const hers = await sbFetchScheduleForUser(me);
      const scheduledMs = hers && hers.entry_time ? studioScheduledMs(workDate, hers.entry_time) : null;
      const patch = buildManualDayPatch({ workDate, entryTime, exitTime, hers, scheduledMs, now: Date.now(), validatedBy: me });
      const result = day
        ? await sbUpdateAttendanceDay(day.id, patch)
        : await sbInsertAttendanceDay({ username: me, work_date: workDate, reported_at: new Date().toISOString(), ...patch });
      if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
      await sbLogAudit(session, 'prueba_self_edit', me, { op: 'edit', work_date: workDate, entry_time: entryTime || null, exit_time: exitTime || null });
      return sendJson(res, 200, { ok: true, day: result });
    }
    return sendJson(res, 404, { error: 'No existe' });
  }

  if (parsed.pathname === '/api/attendance/day/edit' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Modelo inválida' });
    const workDate = /^\d{4}-\d{2}-\d{2}$/.test(body.work_date) ? body.work_date : '';
    if (!workDate) return sendJson(res, 400, { error: 'Fecha inválida' });
    const entryTime = typeof body.entry_time === 'string' ? body.entry_time.trim() : '';
    const exitTime = typeof body.exit_time === 'string' ? body.exit_time.trim() : '';
    if (entryTime && !VALID_HHMM.test(entryTime)) return sendJson(res, 400, { error: 'Hora de entrada inválida (usa HH:MM)' });
    if (exitTime && !VALID_HHMM.test(exitTime)) return sendJson(res, 400, { error: 'Hora de salida inválida (usa HH:MM)' });
    if (!entryTime && !exitTime) return sendJson(res, 400, { error: 'Escribe al menos una hora' });

    const schedule = await sbListAttendanceSchedule();
    const hers = schedule.find((s) => s.username === username);
    const scheduledMs = hers ? studioScheduledMs(workDate, hers.entry_time) : null;
    const day = await sbFetchAttendanceDay(username, workDate);
    const now = Date.now();

    const patch = buildManualDayPatch({ workDate, entryTime, exitTime, hers, scheduledMs, now, validatedBy: session.username });

    const antes = day ? { status: day.status, official_at: day.official_at, exit_at: day.exit_at, late_minutes: day.late_minutes } : null;
    const result = day
      ? await sbUpdateAttendanceDay(day.id, patch)
      : await sbInsertAttendanceDay({ username, work_date: workDate, reported_at: new Date(now).toISOString(), ...patch });
    if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
    await sbLogAudit(session, 'attendance_day_manual_edit', username, {
      work_date: workDate, entry_time: entryTime || null, exit_time: exitTime || null, antes,
    });
    return sendJson(res, 200, { ok: true, day: result });
  }

  // Excusar un retraso puntual (2026-09-23, pedido explícito: kitty_f00x
  // llegó tarde pero con excusa médica de por medio, y le seguía apareciendo
  // el retraso completo hacia la deuda/seguridad social). Solo administrador
  // — mismo criterio que day/edit y day/reset: es una corrección que cancela
  // una penalización, el CEO ve pero no corrige. NO borra ni recalcula
  // `late_minutes` (la fila sigue mostrando la hora real de llegada y cuánto
  // tardó, para que la tabla no mienta) — `late_excused` solo saca ese día de
  // la suma que alimenta debt_cop/debt_hours/owes_social_security (ver
  // sumLateMinutes en chaturbate-lib.js). Reversible: mandar excused:false
  // vuelve a contarlo, por si se marcó por error.
  // Configuración de domingos (pedido 2026-12-23): CEO y admin marcan cada
  // domingo como normal, extra, recuperación u obligatorio.
  if (parsed.pathname === '/api/attendance/sunday-kinds' && req.method === 'GET') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    const rows = await refreshSundayKinds();
    // Últimos 8 domingos y los 2 próximos, para que se vean también los de la quincena.
    const out = [];
    const today = new Date();
    const start = new Date(today.getTime() - 8 * 7 * 24 * 3600 * 1000);
    for (let t = start; t.getTime() <= today.getTime() + 14 * 24 * 3600 * 1000; t = new Date(t.getTime() + 24 * 3600 * 1000)) {
      const ds = studioDateStr(t.getTime());
      if (new Date(ds + 'T12:00:00Z').getUTCDay() !== 0) continue;
      const row = rows.find((r) => r.work_date === ds);
      out.push({ work_date: ds, kind: row ? row.kind : null, set_by: row ? row.set_by : null });
    }
    return sendJson(res, 200, { sundays: out });
  }
  if (parsed.pathname === '/api/attendance/sunday-kind' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const workDate = typeof body.work_date === 'string' ? body.work_date : '';
    const kind = typeof body.kind === 'string' ? body.kind : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate) || new Date(workDate + 'T12:00:00Z').getUTCDay() !== 0) {
      return sendJson(res, 400, { error: 'Elige un domingo válido' });
    }
    if (!['normal', 'extra', 'recuperacion', 'obligatorio'].includes(kind)) {
      return sendJson(res, 400, { error: 'Tipo de domingo inválido' });
    }
    if (!(await sbUpsertSundayKind(workDate, kind, session.username))) {
      return sendJson(res, 500, { error: 'No se pudo guardar el domingo' });
    }
    await refreshSundayKinds();
    await sbLogAudit(session, 'sunday_kind_set', workDate, kind);
    return sendJson(res, 200, { ok: true });
  }

  // Reenvía el aviso de excusa rechazada a las modelos rechazadas en los últimos
  // 3 días (pedido 2026-12-23: para que quien no lo vio lo vuelva a ver). Mismo
  // tag por día, así que reemplaza el aviso anterior en vez de duplicarlo.
  if (parsed.pathname === '/api/attendance/resend-rejections' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    const now = new Date();
    const from = new Date(now.getTime() - 3 * 24 * 3600 * 1000);
    const fromStr = studioDateStr(from.getTime());
    const toStr = studioDateStr(now.getTime());
    const days = await sbListAttendanceDays(fromStr, toStr, null);
    let sent = 0;
    for (const d of days) {
      const lateRejected = d.late_reject_reason && d.late_excuse_reviewed_at && new Date(d.late_excuse_reviewed_at).getTime() >= from.getTime();
      const earlyRejected = d.early_exit_reject_reason && d.early_exit_reviewed_at && new Date(d.early_exit_reviewed_at).getTime() >= from.getTime();
      if (lateRejected) { notifyExcuseRejected(d, 'retraso', d.late_reject_reason, true); sent++; }
      if (earlyRejected) { notifyExcuseRejected(d, 'salida antes de tiempo', d.early_exit_reject_reason, false); sent++; }
    }
    await sbLogAudit(session, 'attendance_resend_rejections', String(sent));
    return sendJson(res, 200, { ok: true, sent });
  }

  if (parsed.pathname === '/api/attendance/day/excuse-late' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const excused = body.excused !== false;
    const day = await sbFetchAttendanceDayById(id);
    if (!day) return sendJson(res, 404, { error: 'Esa jornada ya no existe' });
    const nowIso = new Date().toISOString();
    const antes = { late_minutes: day.late_minutes, late_excused: day.late_excused || false, official_source: day.official_source || null };

    // La decision se puede cambiar en cualquier momento (pedido 2026-11-26):
    // aprobada <-> rechazada. Rechazar = FALTA con turno completo (suma a
    // deuda y umbral de seguridad social). Aprobar algo que estaba rechazado
    // devuelve la hora real (official_at se conserva para eso).
    if (!excused) {
      if (day.official_source === 'falta_justificada') return sendJson(res, 400, { error: 'Es una falta justificada: no hay retraso que rechazar' });
      const motivo = readRejectReason(body);
      if (!motivo) return sendJson(res, 400, { error: 'Escribe el motivo del rechazo' });
      const schedule = await sbListAttendanceSchedule();
      const hers = schedule.find((s) => s.username === day.username);
      const durationMin = hers && hers.exit_time ? shiftDurationMinutes(hers.entry_time, hers.exit_time) : null;
      if (durationMin == null) return sendJson(res, 400, { error: 'Esa modelo no tiene horario asignado: no se puede convertir en falta' });
      const result = await sbUpdateAttendanceDay(id, {
        late_excused: false, late_excuse_reviewed_at: nowIso,
        status: 'validada', official_source: 'falta', exit_at: null, exit_source: null,
        early_exit_minutes: null, late_minutes: durationMin,
        note: 'Justificante rechazado: falta', late_reject_reason: motivo,
      });
      if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
      await sbLogAudit(session, 'attendance_day_excuse_late_rejected_to_falta', day.username, { id, work_date: day.work_date, antes, late_minutes: durationMin, motivo });
      notifyExcuseRejected(day, 'retraso', motivo, true);
      return sendJson(res, 200, { ok: true, day: result });
    }

    // Aprobar. Si la jornada estaba convertida en falta por un rechazo, se
    // recalcula el retraso real desde la hora validada.
    const wasFaltaPorRechazo = day.official_source === 'falta' && day.late_excuse_reviewed_at && day.late_excused === false;
    if (wasFaltaPorRechazo) {
      if (!day.official_at || !day.scheduled_at) return sendJson(res, 400, { error: 'Esta falta no tiene hora real guardada: no se puede revertir desde aquí' });
      const real = computeLateMinutes(Date.parse(day.official_at), Date.parse(day.scheduled_at));
      const result = await sbUpdateAttendanceDay(id, {
        late_excused: true, late_excuse_reviewed_at: nowIso,
        official_source: 'reportada', late_minutes: real, note: null, late_reject_reason: null,
      });
      if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
      await sbLogAudit(session, 'attendance_day_excuse_late_approved_from_falta', day.username, { id, work_date: day.work_date, antes, late_minutes: real });
      return sendJson(res, 200, { ok: true, day: result });
    }
    const result = await sbUpdateAttendanceDay(id, { late_excused: true, late_excuse_reviewed_at: nowIso, late_reject_reason: null });
    if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
    await sbLogAudit(session, 'attendance_day_excuse_late', day.username, { id, work_date: day.work_date, late_minutes: day.late_minutes, excused: true, antes });
    return sendJson(res, 200, { ok: true, day: result });
  }

  // Igual que excuse-late pero para la salida antes de tiempo (2026-10-20).
  if (parsed.pathname === '/api/attendance/day/excuse-early' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const id = Number(body.id);
    if (!id) return sendJson(res, 400, { error: 'id inválido' });
    const excused = body.excused !== false;
    const day = await sbFetchAttendanceDayById(id);
    if (!day) return sendJson(res, 404, { error: 'Esa jornada ya no existe' });
    let motivo = null;
    if (!excused) {
      motivo = readRejectReason(body);
      if (!motivo) return sendJson(res, 400, { error: 'Escribe el motivo del rechazo' });
    }
    const result = await sbUpdateAttendanceDay(id, {
      early_exit_excused: excused, early_exit_reviewed_at: new Date().toISOString(),
      early_exit_reject_reason: excused ? null : motivo,
    });
    if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
    await sbLogAudit(session, 'attendance_day_excuse_early', day.username, {
      id, work_date: day.work_date, early_exit_minutes: day.early_exit_minutes, excused, motivo, antes: { early_exit_excused: day.early_exit_excused || false },
    });
    if (!excused) notifyExcuseRejected(day, 'salida antes de tiempo', motivo, false);
    return sendJson(res, 200, { ok: true, day: result });
  }

  // Marcar que una modelo NO vino ese día (2026-09-15, pedido explícito):
  // cuenta como falta de jornada completa (el turno entero se suma a su
  // retraso acumulado de la quincena, con lo que empuja el umbral de
  // seguridad social igual que llegar tarde) — invalida cualquier hora de
  // entrada/salida que hubiera. admin Y ceo pueden marcarla (a diferencia de
  // day/edit, que sigue siendo solo admin).
  if (parsed.pathname === '/api/attendance/day/no-show' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Modelo inválida' });
    const workDate = /^\d{4}-\d{2}-\d{2}$/.test(body.work_date) ? body.work_date : '';
    if (!workDate) return sendJson(res, 400, { error: 'Fecha inválida' });
    if (workDate > studioDateStr(Date.now())) return sendJson(res, 400, { error: 'No puedes marcar una falta en un día futuro' });
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
    // Pedido explicito del usuario 2026-09-17: al marcar falta, si la modelo
    // SI mando justificante (ej. una excusa medica), el dia queda tipificado
    // como falta pero NO debe sumar hacia el umbral de seguridad social --
    // separado de la falta SIN justificar, que si paga como esta estipulado
    // (late_minutes = turno completo, cuenta normal en sumLateMinutes). Sin
    // justificante es el comportamiento de siempre, sin cambios.
    const justified = body.justified === true;
    const justificationBody = typeof body.justification_body === 'string' ? body.justification_body.trim().slice(0, 400) : '';
    if (justified && !justificationBody) return sendJson(res, 400, { error: 'Escribe el justificante antes de guardar' });

    const schedule = await sbListAttendanceSchedule();
    const hers = schedule.find((s) => s.username === username);
    if (!hers || !hers.exit_time) return sendJson(res, 400, { error: 'Esa modelo no tiene horario asignado (con hora de salida)' });
    const durationMin = shiftDurationMinutes(hers.entry_time, hers.exit_time);
    if (durationMin == null) return sendJson(res, 400, { error: 'No se pudo calcular la duración de su turno' });
    const scheduledMs = studioScheduledMs(workDate, hers.entry_time);

    const day = await sbFetchAttendanceDay(username, workDate);
    const now = Date.now();
    const patch = {
      status: 'validada',
      official_at: null,
      official_source: justified ? 'falta_justificada' : 'falta',
      exit_at: null,
      exit_source: null,
      early_exit_minutes: null,
      // Justificada: no penaliza -- 0 no suma nada en sumLateMinutes (solo
      // suma late_minutes > 0), así que no afecta ni el umbral de seguridad
      // social ni la deuda por retrasos. Sin justificar: el turno completo,
      // como ya funcionaba.
      late_minutes: justified ? 0 : durationMin,
      note: note || 'No se presentó',
      scheduled_at: scheduledMs != null ? new Date(scheduledMs).toISOString() : null,
      validated_at: new Date(now).toISOString(),
      validated_by: session.username,
      reject_reason: null,
    };
    const antes = day ? { status: day.status, official_at: day.official_at, exit_at: day.exit_at, late_minutes: day.late_minutes, note: day.note } : null;
    const result = day
      ? await sbUpdateAttendanceDay(day.id, patch)
      : await sbInsertAttendanceDay({ username, work_date: workDate, reported_at: new Date(now).toISOString(), ...patch });
    if (!result) return sendJson(res, 500, { error: 'No se pudo guardar' });
    if (justified) {
      await sbInsertAttendanceJustification({ username, work_date: workDate, kind: 'falta', body: justificationBody });
    }
    await sbLogAudit(session, 'attendance_no_show', username, { work_date: workDate, note: patch.note, justified, late_minutes: patch.late_minutes, antes });
    return sendJson(res, 200, { ok: true, day: result });
  }

  // Mensaje del aviso de seguridad social PERSONALIZADO POR MODELO (2026-09-16,
  // reemplaza la plantilla global que existía antes) — admin O ceo, vive en
  // cb_attendance_schedule.owes_message. Requiere que esa modelo ya tenga
  // horario asignado. message vacío o ausente restablece el default
  // compartido (DEFAULT_OWES_ALERT_MESSAGE).
  if (parsed.pathname === '/api/attendance/owes-alert-message' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Modelo inválida' });
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : '';
    const ok = await sbUpdateScheduleOwesMessage(username, message || null);
    if (!ok) return sendJson(res, 400, { error: 'Esa modelo todavía no tiene horario asignado — asígnale uno primero' });
    await sbLogAudit(session, 'attendance_owes_message_set', username, { message: message || null });
    return sendJson(res, 200, { ok: true, username, message: message || null });
  }

  // Auditoria de los mensajes de seguridad social (admin O ceo, nunca modelo):
  // lista TODAS las modelos con su mensaje personalizado (o null).
  if (parsed.pathname === '/api/attendance/owes-messages' && req.method === 'GET') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    const [models, schedule, settings] = await Promise.all([sbFetchAllModels(), sbListAttendanceSchedule(), sbFetchAttendanceSettings()]);
    const byUser = {};
    for (const r of schedule) byUser[r.username] = r;
    const general = (settings.owes_default_message && String(settings.owes_default_message).trim()) || null;
    const list = models.filter((m) => m.role === 'modelo').map((m) => {
      const own = (byUser[m.username] && byUser[m.username].owes_message && String(byUser[m.username].owes_message).trim()) || null;
      return { username: m.username, has_schedule: !!byUser[m.username], custom: !!own, message: own || general, message_own: own };
    });
    return sendJson(res, 200, { models: list, general_message: general, default_message: DEFAULT_OWES_ALERT_MESSAGE });
  }

  // Mensaje GENERAL de seguridad social (todas las modelos sin mensaje propio).
  // admin O ceo. Vacio = vuelve al predeterminado del sistema.
  if (parsed.pathname === '/api/attendance/owes-default-message' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : '';
    const ok = await sbSetOwesDefaultMessage(message || null);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar el mensaje general' });
    await sbLogAudit(session, 'attendance_owes_default_message_set', '(general)', { message: message || null });
    return sendJson(res, 200, { ok: true, message: message || null });
  }

  // Quitar el personalizado de una modelo ({username}) o de todas ({all:true}).
  // Solo ocurre cuando el usuario pulsa el boton; nada automatico.
  if (parsed.pathname === '/api/attendance/owes-messages/clear' && req.method === 'POST') {
    const session = await requireAdminOrCeo(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const all = body.all === true;
    const username = all ? null : sanitizeUsername(body.username);
    if (!all && !username) return sendJson(res, 400, { error: 'Modelo inválida' });
    const n = await sbClearScheduleOwesMessages(username);
    if (n === null) return sendJson(res, 500, { error: 'No se pudo quitar el mensaje personalizado' });
    await sbLogAudit(session, 'attendance_owes_message_clear', all ? '(todas)' : username, { cleared: n });
    return sendJson(res, 200, { ok: true, cleared: n });
  }

  if (parsed.pathname === '/api/attendance/schedule' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const username = sanitizeUsername(body.username);
    if (!username) return sendJson(res, 400, { error: 'Modelo inválida' });

    // Dos formas de asignar: por turno con nombre (un botón) o escribiendo las
    // horas a mano. El turno gana si viene, para que el botón no dependa de
    // que el cliente mande también las horas correctas.
    let entryTime;
    let exitTime = null;
    let shift = null;
    const named = shiftById(body.shift);
    if (named) {
      entryTime = named.entry;
      exitTime = named.exit;
      shift = named.id;
    } else {
      entryTime = typeof body.entry_time === 'string' ? body.entry_time.trim() : '';
      const rawExit = typeof body.exit_time === 'string' ? body.exit_time.trim() : '';
      if (!VALID_HHMM.test(entryTime)) return sendJson(res, 400, { error: 'Hora inválida (usa HH:MM, entre 00:00 y 23:59)' });
      if (rawExit && !VALID_HHMM.test(rawExit)) return sendJson(res, 400, { error: 'Hora de salida inválida (usa HH:MM)' });
      exitTime = rawExit || null;
      // Si las horas escritas a mano coinciden con un turno, se guarda como
      // ese turno en vez de como "personalizado".
      const detected = shiftFromTimes(entryTime, exitTime);
      shift = detected === 'personalizado' ? null : detected;
    }

    const ok = await sbUpsertAttendanceSchedule(username, entryTime, exitTime, shift);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar el horario' });
    await sbLogAudit(session, 'attendance_schedule_set', username, { entry_time: entryTime, exit_time: exitTime, shift });
    return sendJson(res, 200, { ok: true });
  }

  if (parsed.pathname === '/api/attendance/settings' && req.method === 'POST') {
    const session = await requireAdmin(req, res);
    if (!session) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'JSON inválido' }); }
    const hours = Number(body.threshold_hours);
    if (!isFinite(hours) || hours <= 0 || hours > 200) return sendJson(res, 400, { error: 'Umbral inválido' });
    const fee = Number(body.fee_cop);
    if (!isFinite(fee) || fee < 0 || fee > 10000000) return sendJson(res, 400, { error: 'Tarifa por hora inválida' });
    const minutes = Math.round(hours * 60);
    const feeCop = Math.round(fee);
    const socialSecurityEnabled = body.social_security_enabled !== false;
    const ok = await sbUpdateAttendanceSettings(minutes, feeCop, socialSecurityEnabled);
    if (!ok) return sendJson(res, 500, { error: 'No se pudo guardar' });
    await sbLogAudit(session, 'attendance_settings_set', null, { threshold_minutes: minutes, fee_cop: feeCop, social_security_enabled: socialSecurityEnabled });
    return sendJson(res, 200, { ok: true });
  }

  return serveStatic(req, res, parsed.pathname);
}

// Cualquier excepción que se escape de una ruta (ej. Supabase inalcanzable
// por un DNS/red intermitente) ya no tira abajo el proceso entero -- antes
// de esto, una falla así mataba el servidor completo y cortaba la conexión
// en vivo de TODAS las modelos a la vez, no solo la de quien hizo esa
// request. Reproducido de verdad probando el arreglo de getClientIp de
// arriba contra un Supabase inalcanzable: el proceso moría con
// "TypeError: fetch failed" sin nada que lo atajara.
// Tienda de autoservicio/fiado (carpeta tienda/): vive dentro de este mismo servicio
// y se atiende solo cuando la petición llega por TIENDA_HOST (ej. tienda.placerstudios.online).
// Sin TIENDA_HOST, o si la tienda falla al cargar, TKS queda exactamente igual que antes.
const TIENDA_HOST = (process.env.TIENDA_HOST || '').trim().toLowerCase();
let tiendaService = null;
if (TIENDA_HOST) {
  try {
    const tienda = require('./tienda/server');
    tienda.init();
    tiendaService = tienda;
  } catch (e) {
    console.error('La tienda no se cargó (TKS sigue normal): ' + e.message);
  }
}

const remoteRelay = require('./remote/relay').create({ SUPABASE_URL, SB_HEADERS, getSession, sbLogAudit, sendJson, readBody });

const server = http.createServer((req, res) => {
  if (tiendaService && String(req.headers.host || '').split(':')[0].toLowerCase() === TIENDA_HOST) {
    tiendaService.app(req, res);
    return;
  }
  handleRequest(req, res).catch((e) => {
    console.error('Error no manejado en ' + req.method + ' ' + req.url + ': ' + e.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Error interno del servidor' });
    else res.end();
  });
});

remoteRelay.attach(server);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('');
    console.log('===========================================================');
    console.log('El rastreador YA está corriendo en otra ventana.');
    console.log('No necesitas hacer nada más: abre tu navegador en');
    console.log('http://localhost:' + PORT);
    console.log('Puedes cerrar esta ventana, la otra sigue funcionando.');
    console.log('===========================================================');
  } else {
    console.log('Error inesperado al iniciar: ' + err.message);
  }
});

// SOLO_UI=1 levanta el servidor sin ninguno de los sondeos externos
// (Chaturbate Events, balances, Stripchat). Es para probar la interfaz contra
// la base real desde una instancia suelta en otro puerto sin duplicar el
// trafico que ya genera produccion: dos instancias sondeando las mismas
// cuentas fue exactamente lo que hizo que Chaturbate nos devolviera 403 a todo
// (ver el incidente del 2026-09-04 en CLAUDE.md). Nunca ponerlo en produccion:
// sin los sondeos no se registra ni una propina.
const UI_ONLY = process.env.SOLO_UI === '1';

// Ultima red: una promesa rechazada sin catch o una excepcion suelta (p. ej. en
// el relay WebSocket) no debe tumbar el proceso entero -- eso corta el sondeo de
// todas las modelos a la vez. Solo se registra; cada flujo sigue con su propio
// manejo de errores.
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err && err.stack ? err.stack : err);
});

server.listen(PORT, () => {
  console.log('Chaturbate token tracker corriendo en http://localhost:' + PORT);
  if (UI_ONLY) {
    console.log('SOLO_UI=1 — sondeos externos apagados (modo prueba de interfaz, no registra propinas).');
    return;
  }
  reconnectAllModelsWithRetry();
  if (STRIPCHAT_ENABLED) {
    console.log('Integración con Stripchat activada (estudio: ' + STRIPCHAT_STUDIO_USERNAME + ') — se sincroniza sola cada ' + (STRIPCHAT_POLL_INTERVAL_MS / 60000) + ' min.');
    pollStripchatEarnings().then(reconcileStripchatPeriodsPendingApiReconcile);
    setInterval(pollStripchatEarnings, STRIPCHAT_POLL_INTERVAL_MS);
  } else {
    console.log('Integración con Stripchat desactivada (faltan STRIPCHAT_API_KEY / STRIPCHAT_STUDIO_USERNAME) — usa el formulario manual en Desprendibles.');
  }
  startChaturbateBalancePolling();
  startAutoExitChecking();
  startAutoValidateArrivalsChecking();
  startAutoApproveCorrectionsChecking();
  startAutoExcuseLateChecking();
  startShiftConfirmationChecking();
});

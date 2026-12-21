const { createCipheriv, createDecipheriv, randomBytes } = require('crypto');

// Tope por llamada al banco: si no responde, el cobro falla (502) en vez de
// dejar el pedido colgado.
const TIMEOUT_MS = 20000;
const TOKEN_TTL_DEFECTO_MS = 25 * 60 * 1000;
const MARGEN_TOKEN_S = 60;

const MSG_GENERAR = 'No se pudo generar el QR, intenta de nuevo o cobra en efectivo';
const MSG_CONSULTAR = 'No se pudo consultar el estado del pago en el Banco Económico';
const MSG_ANULAR = 'No se pudo anular el QR en el banco. Intenta de nuevo en unos segundos.';

let _token = null;
let _tokenVenceEn = 0;

function _cfg() {
  return {
    apiUrl: (process.env.BANECO_API_URL || '').trim().replace(/\/+$/, ''),
    usuario: process.env.BANECO_USUARIO,
    password: process.env.BANECO_PASSWORD,
    aesKey: process.env.BANECO_AES_KEY,
    cuenta: process.env.BANECO_CUENTA,
  };
}

function estaConfigurado() {
  return Object.values(_cfg()).every(Boolean);
}

function _error(mensaje) {
  return Object.assign(new Error(mensaje), { status: 502 });
}

// AES-256-CBC, llave = 32 bytes ASCII, IV aleatorio antepuesto, PKCS7, base64.
function cifrar(texto) {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', Buffer.from(_cfg().aesKey), iv);
  return Buffer.concat([iv, cipher.update(String(texto), 'utf8'), cipher.final()]).toString('base64');
}

function descifrar(base64) {
  const raw = Buffer.from(base64, 'base64');
  const decipher = createDecipheriv('aes-256-cbc', Buffer.from(_cfg().aesKey), raw.subarray(0, 16));
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8');
}

function _reiniciarToken() {
  _token = null;
  _tokenVenceEn = 0;
}

function _venceEnDe(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number') return (payload.exp - MARGEN_TOKEN_S) * 1000;
  } catch { /* se usa el TTL por defecto */ }
  return Date.now() + TOKEN_TTL_DEFECTO_MS;
}

async function _obtenerToken(mensajeError) {
  if (_token && Date.now() < _tokenVenceEn) return _token;
  const { apiUrl, usuario, password } = _cfg();
  let data;
  try {
    const res = await fetch(`${apiUrl}/api/authentication/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userName: usuario, password: cifrar(password) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    console.error('[baneco] autenticación fallida:', err.message);
    throw _error(mensajeError);
  }
  if (!data || data.responseCode !== 0 || !data.token) {
    console.error('[baneco] autenticación rechazada:', data && data.message);
    throw _error(mensajeError);
  }
  _token = data.token;
  _tokenVenceEn = _venceEnDe(data.token);
  return _token;
}

// Llamada autenticada; ante HTTP 401 reautentica y reintenta UNA vez.
async function _llamar(metodo, ruta, body, mensajeError) {
  const { apiUrl } = _cfg();
  for (let intento = 0; intento < 2; intento += 1) {
    const token = await _obtenerToken(mensajeError);
    let res;
    try {
      res = await fetch(`${apiUrl}${ruta}`, {
        method: metodo,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      console.error(`[baneco] ${metodo} ${ruta} falló:`, err.message);
      throw _error(mensajeError);
    }
    if (res.status === 401 && intento === 0) {
      _reiniciarToken();
      continue;
    }
    if (!res.ok) {
      console.error(`[baneco] ${metodo} ${ruta} HTTP ${res.status}`);
      throw _error(mensajeError);
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw _error(mensajeError);
    }
    // Un body null, un texto o un número no es una respuesta válida del banco.
    if (!data || typeof data !== 'object') {
      console.error(`[baneco] ${metodo} ${ruta} respondió un body que no es objeto`);
      throw _error(mensajeError);
    }
    return data;
  }
  throw _error(mensajeError);
}

async function generarQr({ transactionId, amount, description, dueDate, branchCode }) {
  const { cuenta } = _cfg();
  const body = {
    transactionId,
    accountCredit: cifrar(cuenta),
    currency: 'BOB',
    amount: Math.round((Number(amount) + Number.EPSILON) * 100) / 100,
    description,
    dueDate,
    singleUse: true,
    modifyAmount: false,
  };
  if (branchCode) body.branchCode = branchCode;

  const data = await _llamar('POST', '/api/qrsimple/generateQR', body, MSG_GENERAR);
  if (data.responseCode !== 0 || !data.qrId) {
    console.error('[baneco] generateQR rechazado:', data.message);
    throw _error(MSG_GENERAR);
  }
  return { qrId: data.qrId, qrImage: data.qrImage };
}

async function consultarEstado(qrId) {
  const data = await _llamar('GET', `/api/qrsimple/v2/statusQR/${encodeURIComponent(qrId)}`, undefined, MSG_CONSULTAR);
  if (data.responseCode !== 0) {
    console.error('[baneco] statusQR rechazado:', data.message);
    throw _error(MSG_CONSULTAR);
  }
  const codigo = data.statusQRCode ?? data.statusQrCode ?? null;
  const pagos = Array.isArray(data.payment) ? data.payment : data.payment ? [data.payment] : [];
  return { codigo, pagos };
}

async function anularQr(qrId) {
  const data = await _llamar('DELETE', '/api/qrsimple/cancelQR', { qrId }, MSG_ANULAR);
  if (data.responseCode !== 0) return { ok: false, mensaje: data.message || '' };
  return { ok: true, mensaje: data.message || '' };
}

module.exports = {
  TIMEOUT_MS, cifrar, descifrar, estaConfigurado, generarQr, consultarEstado, anularQr, _reiniciarToken,
};

// Capa mínima de proveedores de QR dinámico: ventas.service habla con esta
// forma normalizada y no sabe si del otro lado está CodePay o el Banco
// Económico. Los clientes se llaman a través del objeto del módulo (no
// desestructurados) para que los jest.mock de los tests sigan funcionando.
const codepayClient = require('./codepay/codepay.client');
const banecoClient = require('./baneco/baneco.client');
const { Sucursal } = require('../models');

const FORMATO_FECHA_LA_PAZ = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit',
});

// Fecha calendario (yyyy-MM-dd) de un instante en America/La_Paz: el
// `dueDate` del banco es solo fecha.
function fechaLaPaz(d) {
  return FORMATO_FECHA_LA_PAZ.format(d);
}

const codepay = {
  async generar({ order_id, monto, descripcion, expires_at }) {
    const respuesta = await codepayClient.generarQr({
      order_id, amount: monto, description: descripcion, expires_at: expires_at.toISOString(),
    });
    return {
      tx_id: respuesta.tx_id,
      qr_code: respuesta.qr_code,
      comision: respuesta.commission_amount,
      monto_total: respuesta.amount,
    };
  },

  async consultar(pagoQr) {
    const respuesta = await codepayClient.consultarEstado(pagoQr.tx_id);
    if (respuesta.status === 'completed') return { estado: 'completado' };
    if (respuesta.status === 'failed') return { estado: 'fallido' };
    return { estado: 'pendiente' };
  },

  // Hoy no se anula nada en CodePay: el QR vence solo.
  async anular() {
    return { ok: true };
  },
};

const baneco = {
  async generar({ order_id, monto, descripcion, expires_at, sucursal_id }) {
    const sucursal = sucursal_id ? await Sucursal.findByPk(sucursal_id, { attributes: ['id', 'baneco_codigo'] }) : null;
    const { qrId, qrImage } = await banecoClient.generarQr({
      transactionId: order_id,
      amount: monto,
      description: descripcion,
      dueDate: fechaLaPaz(expires_at),
      branchCode: sucursal?.baneco_codigo || undefined,
    });
    return {
      tx_id: qrId,
      qr_code: `data:image/png;base64,${qrImage}`,
      comision: 0,
      monto_total: monto,
    };
  },

  async consultar(pagoQr) {
    const { codigo, pagos } = await banecoClient.consultarEstado(pagoQr.tx_id);
    const estadoBanco = codigo === null || codigo === undefined ? NaN : Number(codigo);
    if (estadoBanco === 9) return { estado: 'anulado' };
    if (estadoBanco === 1) {
      // Solo se confirma si el pago corresponde a ESTE QR, en bolivianos y
      // por el monto exacto que se cobró.
      const montoEsperado = parseFloat(pagoQr.monto_neto);
      const pago = (pagos || []).find((p) => p && String(p.qrId) === String(pagoQr.tx_id)
        && p.currency === 'BOB'
        && Math.abs(Number(p.amount) - montoEsperado) < 0.01);
      if (pago) return { estado: 'completado', pago };
      // Se loguea solo lo necesario para conciliar: nada de datos del
      // pagador (nombre, cuenta).
      const resumen = (pagos || []).map((p) => ({
        qrId: p?.qrId, amount: p?.amount, currency: p?.currency, transactionId: p?.transactionId,
      }));
      console.error(
        `[baneco] QR ${pagoQr.tx_id} figura pagado pero el pago no coincide (esperado ${montoEsperado} BOB):`,
        JSON.stringify(resumen),
      );
      // El banco SÍ cobró algo: no se confirma, pero tampoco se puede
      // revertir nunca (ni pasado el dueDate) sin que alguien lo revise.
      return { estado: 'pagado_no_coincide', pago: (pagos || [])[0] };
    }
    return { estado: 'pendiente' };
  },

  async anular(pagoQr) {
    return banecoClient.anularQr(pagoQr.tx_id);
  },
};

const PROVEEDORES = { codepay, baneco };

function obtener(nombre) {
  const proveedor = PROVEEDORES[nombre];
  if (!proveedor) throw new Error(`Proveedor de QR desconocido: ${nombre}`);
  return proveedor;
}

// CodePay no tiene chequeo propio (hoy nunca lo tuvo); el banco exige las 5
// variables BANECO_*.
function estaConfigurado(nombre) {
  return nombre === 'baneco' ? banecoClient.estaConfigurado() : true;
}

module.exports = { obtener, estaConfigurado, fechaLaPaz };

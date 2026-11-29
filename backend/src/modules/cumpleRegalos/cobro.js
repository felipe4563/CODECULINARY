// Regalo de cumpleaños al momento del cobro (spec §5.5).
//
// El nivel se recalcula con los puntos que el cliente tiene AL COBRAR, menos
// los que se canjean en Bs en ese mismo cobro. Las líneas de regalo que el
// nivel resultante ya no cubre pasan a precio normal. `previsualizarAjuste`
// (consulta, sin escribir) y `resolverRegaloAlCobrar` (dentro de la
// transacción del cobro) comparten el mismo cálculo: `_planificar`.
const {
  Cliente, Producto, DetallePedido, CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado,
} = require('../../models');
const { _hoyBolivia } = require('../../jobs/cumpleanos.job');
const { configRegalo } = require('./cumpleRegalos.service');
const { ventanaCumple, elegirNivelParaLineas, ajustarLineas } = require('./regla');

const NOTA_AJUSTE = '[regalo-ajuste]';

// Import diferido: ventas.service.js requiere este módulo (dependencia circular).
const _precioNormal = (producto) => require('../ventas/ventas.service')._precioConPromocion(producto);

const _redondear = (n) => Math.round(n * 100) / 100;
const _puntos = (v) => Math.max(0, Math.floor(Number(v) || 0));

function _notaAjuste(nota) {
  return nota ? `${nota} ${NOTA_AJUSTE}` : NOTA_AJUSTE;
}

// Decide qué nivel le toca al cliente hoy. Con `bloquear`, el cliente se lee
// con FOR UPDATE (lectura actual): así dos cobros simultáneos del mismo
// cliente se serializan y los puntos son los reales. El canje del año se lee
// SIN lock: un FOR UPDATE sobre una fila inexistente toma un gap lock que
// puede trabar los INSERT de cobros de OTROS clientes en el mismo hueco. Si
// esa lectura no ve un canje recién confirmado, el índice único lo frena en
// resolverRegaloAlCobrar y todo se cobra. El pedido ya debe estar bloqueado
// por quien llama (orden: pedido → cliente).
async function _nivelVigente(pedido, lineasRegalo, puntosCanjear, transaction, bloquear) {
  const lock = bloquear ? { transaction, lock: transaction.LOCK.UPDATE } : { transaction };
  const cfg = await configRegalo(transaction);
  if (!cfg.activo || !pedido.cliente_id) return { nivel: null, anio: null };

  const cliente = await Cliente.findByPk(pedido.cliente_id, lock);
  if (!cliente || !cliente.fecha_nacimiento) return { nivel: null, anio: null };

  const { dentro, anio } = ventanaCumple(cliente.fecha_nacimiento, _hoyBolivia(), cfg.diasAnticipacion, cfg.vigenciaDias);
  if (!dentro) return { nivel: null, anio: null };

  const canje = await CumpleRegaloCanjeado.findOne({ where: { cliente_id: cliente.id, anio_cumple: anio }, transaction });
  if (canje) return { nivel: null, anio };

  const niveles = await CumpleNivel.findAll({
    where: { sucursal_id: pedido.sucursal_id, activo: 1 },
    include: [{ model: CumpleNivelProducto, as: 'productos' }],
    order: [[{ model: CumpleNivelProducto, as: 'productos' }, 'producto_id', 'ASC']],
    transaction,
  });
  const elegido = elegirNivelParaLineas(niveles.map((n) => ({
    id: Number(n.id),
    nombre: n.nombre,
    puntos_meta: Number(n.puntos_meta),
    activo: n.activo,
    // regla.js: `productos` = fijos y `opciones` = grupo para elegir (una de ellas).
    productos: (n.productos || []).filter((p) => !p.es_opcion)
      .map((p) => ({ producto_id: Number(p.producto_id), cantidad: Number(p.cantidad) })),
    opciones: (n.productos || []).filter((p) => p.es_opcion)
      .map((p) => ({ producto_id: Number(p.producto_id), cantidad: Number(p.cantidad) })),
  })), (Number(cliente.puntos) || 0) - puntosCanjear, _lineasPuras(lineasRegalo));
  return { nivel: elegido, anio };
}

function _lineasPuras(lineasRegalo) {
  return lineasRegalo.map((l) => ({ id: Number(l.id), producto_id: Number(l.producto_id), cantidad: Number(l.cantidad) }));
}

// Arma el ajuste de las líneas de regalo para `nivel` (o null: todo se cobra).
async function _ajustePara(pedido, lineasRegalo, nivel, transaction) {
  const resultado = ajustarLineas(_lineasPuras(lineasRegalo), nivel);
  // Un nivel que no deja nada gratis no se canjea (no se cobran puntos por nada).
  if (nivel && !resultado.some((r) => r.cantidadGratis > 0)) return _ajustePara(pedido, lineasRegalo, null, transaction);

  const porId = new Map(lineasRegalo.map((l) => [Number(l.id), l]));
  const cambios = [];
  for (const r of resultado) {
    if (r.cantidadCobrar <= 0) continue;
    const linea = porId.get(r.id);
    const producto = await Producto.findByPk(linea.producto_id, { transaction });
    const precio = producto ? await _precioNormal(producto) : 0;
    cambios.push({
      linea, cantidadGratis: r.cantidadGratis, cantidadCobrar: r.cantidadCobrar, precio,
      nombre: producto ? producto.nombre : null,
    });
  }
  const extra = cambios.reduce((s, c) => s + c.cantidadCobrar * c.precio, 0);
  return {
    cambios,
    ajuste: cambios.map((c) => ({
      detalle_id: Number(c.linea.id), producto_id: Number(c.linea.producto_id), nombre: c.nombre, cantidad: c.cantidadCobrar, precio: c.precio,
    })),
    total: _redondear(parseFloat(pedido.total) + extra),
    nivel,
    puntosRegalo: nivel ? nivel.puntos_meta : 0,
  };
}

async function _planificar(pedido, puntos_canjear, transaction, bloquear) {
  const lineasRegalo = await DetallePedido.findAll({
    where: { pedido_id: pedido.id, es_regalo: 1 },
    order: [['id', 'ASC']],
    // Sin FOR UPDATE: el pedido ya está bloqueado (aplicar/quitar el regalo
    // también lo bloquean) y un lock por pedido_id tomaría gap locks que
    // chocan con las líneas nuevas de otro pedido cobrándose en paralelo.
    transaction,
  });
  if (!lineasRegalo.length) {
    return { lineasRegalo, cambios: [], ajuste: [], total: _redondear(parseFloat(pedido.total)), nivel: null, puntosRegalo: 0, anio: null };
  }
  const { nivel, anio } = await _nivelVigente(pedido, lineasRegalo, _puntos(puntos_canjear), transaction, bloquear);
  const plan = await _ajustePara(pedido, lineasRegalo, nivel, transaction);
  return { lineasRegalo, anio, ...plan };
}

function _nivelPublico(nivel) {
  return nivel ? { id: nivel.id, nombre: nivel.nombre, puntos_meta: nivel.puntos_meta } : null;
}

// Solo consulta: qué líneas pasarían a cobrarse y cuál sería el total.
async function previsualizarAjuste(pedido, puntos_canjear = 0, transaction) {
  const plan = await _planificar(pedido, puntos_canjear, transaction, false);
  return { ajuste: plan.ajuste, total: plan.total, nivel: _nivelPublico(plan.nivel), puntosRegalo: plan.puntosRegalo };
}

// Corre dentro de la transacción del cobro, con el pedido ya bloqueado.
// Escribe: líneas ajustadas, total del pedido y el canje del año. Los puntos
// del cliente los descuenta quien llama (_finalizarVenta), junto con el canje
// en Bs y los puntos ganados, en una sola actualización.
async function resolverRegaloAlCobrar({ pedido, puntos_canjear = 0, usuario_id, transaction }) {
  let plan = await _planificar(pedido, puntos_canjear, transaction, true);
  if (!plan.lineasRegalo.length) {
    return { puntosRegalo: 0, nivel_id: null, anio: null, lineasCobradas: [], ajuste: [], total: plan.total };
  }

  if (plan.nivel) {
    try {
      await CumpleRegaloCanjeado.create({
        cliente_id: pedido.cliente_id, anio_cumple: plan.anio, nivel_id: plan.nivel.id,
        pedido_id: pedido.id, puntos: plan.puntosRegalo, usuario_id: usuario_id || null,
      }, { transaction });
    } catch (e) {
      if (!e || e.name !== 'SequelizeUniqueConstraintError') throw e;
      // Otro cobro se quedó con el regalo del año: todo se cobra.
      plan = { ...plan, ...(await _ajustePara(pedido, plan.lineasRegalo, null, transaction)) };
    }
  }

  for (const c of plan.cambios) {
    const { linea } = c;
    if (c.cantidadGratis > 0) {
      await linea.update({ cantidad: c.cantidadGratis }, { transaction });
      await DetallePedido.create({
        pedido_id: pedido.id, producto_id: linea.producto_id, cantidad: c.cantidadCobrar, precio: c.precio,
        es_regalo: 0, nota: NOTA_AJUSTE, estado: linea.estado,
      }, { transaction });
    } else {
      await linea.update({ es_regalo: 0, precio: c.precio, nota: _notaAjuste(linea.nota) }, { transaction });
    }
  }
  if (plan.cambios.length) await pedido.update({ total: plan.total }, { transaction });

  return {
    puntosRegalo: plan.puntosRegalo,
    nivel_id: plan.nivel ? plan.nivel.id : null,
    anio: plan.nivel ? plan.anio : null,
    lineasCobradas: plan.ajuste.map((a) => ({ id: a.detalle_id, producto_id: a.producto_id, cantidad: a.cantidad, precio: a.precio })),
    ajuste: plan.ajuste,
    total: plan.total,
  };
}

function _sinNotaAjuste(nota) {
  const limpia = String(nota || '').replace(NOTA_AJUSTE, '').trim();
  return limpia || null;
}

// Deshace lo que resolverRegaloAlCobrar dejó reservado para un pago QR que no
// se concretó (cancelado, vencido, fallido o que ni llegó a generarse):
// devuelve pedido.puntos_regalo al cliente, borra el canje del año de este
// pedido y vuelve a regalo las líneas marcadas con NOTA_AJUSTE. Una línea
// marcada cuyo producto conserva su línea de regalo (ajuste parcial) se suma
// a esa línea y se borra; si no la tiene (se había cobrado entera), vuelve a
// ser regalo a precio 0. El total baja exactamente lo que el ajuste subió.
// Corre dentro de la transacción de quien llama, con el pedido ya bloqueado
// (orden: pedido → cliente).
async function revertirRegalo({ pedido, transaction }) {
  const lineas = await DetallePedido.findAll({ where: { pedido_id: pedido.id }, order: [['id', 'ASC']], transaction });
  const regaloPorProducto = new Map();
  for (const l of lineas) {
    if (l.es_regalo && !String(l.nota || '').includes(NOTA_AJUSTE)) regaloPorProducto.set(Number(l.producto_id), l);
  }

  let quitado = 0;
  for (const l of lineas) {
    if (l.es_regalo || !String(l.nota || '').includes(NOTA_AJUSTE)) continue;
    quitado += Number(l.cantidad) * parseFloat(l.precio);
    const regalo = regaloPorProducto.get(Number(l.producto_id));
    if (regalo) {
      await regalo.update({ cantidad: Number(regalo.cantidad) + Number(l.cantidad) }, { transaction });
      await l.destroy({ transaction });
    } else {
      await l.update({ es_regalo: 1, precio: 0, nota: _sinNotaAjuste(l.nota) }, { transaction });
    }
  }

  const puntosRegalo = Number(pedido.puntos_regalo) || 0;
  if (puntosRegalo > 0 && pedido.cliente_id) {
    const cliente = await Cliente.findByPk(pedido.cliente_id, { transaction, lock: transaction.LOCK.UPDATE });
    if (cliente) await cliente.update({ puntos: cliente.puntos + puntosRegalo }, { transaction });
  }
  // Se busca sin lock y se borra por id: un DELETE por pedido_id sobre una
  // fila inexistente tomaría un gap lock que traba los canjes de otros
  // pedidos (mismo motivo que en _nivelVigente).
  const canje = await CumpleRegaloCanjeado.findOne({ where: { pedido_id: pedido.id }, attributes: ['id'], transaction });
  if (canje) await CumpleRegaloCanjeado.destroy({ where: { id: canje.id }, transaction });

  const cambios = { puntos_regalo: 0 };
  if (quitado > 0) cambios.total = _redondear(parseFloat(pedido.total) - quitado);
  await pedido.update(cambios, { transaction });
}

module.exports = { previsualizarAjuste, resolverRegaloAlCobrar, revertirRegalo, NOTA_AJUSTE };

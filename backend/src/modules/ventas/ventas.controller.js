const svc = require('./ventas.service');

function _alcance(req) {
  return { sucursal_id: req.usuario.sucursal_id, acceso_todas: req.usuario.acceso_todas };
}

async function listar(req, res, next) {
  try { res.json({ ok: true, datos: await svc.listar({ ...req.query, ..._alcance(req) }) }); }
  catch (err) { next(err); }
}

async function obtener(req, res, next) {
  try { res.json({ ok: true, datos: await svc.obtener(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function reimprimir(req, res, next) {
  try { res.json({ ok: true, datos: await svc.reimprimir(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function crear(req, res, next) {
  try {
    const { mesa_id, tipo = 'mesa' } = req.body;
    if (tipo === 'mesa' && !mesa_id) return res.status(400).json({ ok: false, mensaje: 'mesa_id es requerido' });
    const datos = { ...req.body, usuario_id: req.usuario.id };
    res.status(201).json({ ok: true, datos: await svc.crear(datos) });
  } catch (err) { next(err); }
}

// 409 por ajuste del regalo de cumpleaños: además del mensaje, la caja
// necesita el ajuste y el total nuevo para mostrar el aviso.
function _respuestaAjusteRegalo(err, res) {
  if (!err || !Array.isArray(err.ajuste)) return false;
  res.status(err.status || 409).json({ ok: false, mensaje: err.message, ajuste: err.ajuste, total: err.total });
  return true;
}

async function crearCompleta(req, res, next) {
  try {
    const { tipo, items, metodo_pago } = req.body;
    if (!tipo) return res.status(400).json({ ok: false, mensaje: "tipo es requerido ('mesa' o 'llevar')" });
    if (!items || !items.length) return res.status(400).json({ ok: false, mensaje: 'items es requerido y no puede estar vacío' });
    if (!metodo_pago) return res.status(400).json({ ok: false, mensaje: 'metodo_pago es requerido (efectivo|qr)' });
    const datos = { ...req.body, usuario_id: req.usuario.id };
    res.status(201).json({ ok: true, datos: await svc.crearCompleta(datos) });
  } catch (err) { if (!_respuestaAjusteRegalo(err, res)) next(err); }
}

async function agregarItem(req, res, next) {
  try {
    const { producto_id, combo_id, cantidad, nota, peso, opcion_ids, opciones_por_producto } = req.body;
    if (!producto_id && !combo_id) return res.status(400).json({ ok: false, mensaje: 'producto_id o combo_id es requerido' });
    res.status(201).json({ ok: true, datos: await svc.agregarItem(req.params.id, { producto_id, combo_id, cantidad, nota, peso, opcion_ids, opciones_por_producto }, _alcance(req)) });
  } catch (err) { next(err); }
}

async function actualizarItem(req, res, next) {
  try { res.json({ ok: true, datos: await svc.actualizarItem(req.params.id, req.params.item_id, req.body, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function eliminarItem(req, res, next) {
  try { await svc.eliminarItem(req.params.id, req.params.item_id, _alcance(req)); res.json({ ok: true, datos: null }); }
  catch (err) { next(err); }
}

async function asignarCliente(req, res, next) {
  try {
    const { cliente_id } = req.body;
    if (!cliente_id) return res.status(400).json({ ok: false, mensaje: 'cliente_id es requerido' });
    res.json({ ok: true, datos: await svc.asignarCliente(req.params.id, cliente_id, _alcance(req)) });
  } catch (err) { next(err); }
}

async function aplicarRegaloCumple(req, res, next) {
  try { res.json({ ok: true, datos: await svc.aplicarRegaloCumple(req.params.id, { opcion_producto_id: (req.body || {}).opcion_producto_id }, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function quitarRegaloCumple(req, res, next) {
  try { res.json({ ok: true, datos: await svc.quitarRegaloCumple(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function cobrar(req, res, next) {
  try {
    const { metodo_pago } = req.body;
    if (!metodo_pago) return res.status(400).json({ ok: false, mensaje: 'metodo_pago es requerido (efectivo|qr)' });
    res.json({ ok: true, datos: await svc.cobrar(req.params.id, req.usuario.id, req.body, _alcance(req)) });
  } catch (err) { if (!_respuestaAjusteRegalo(err, res)) next(err); }
}

async function ajusteRegaloCumple(req, res, next) {
  try { res.json({ ok: true, datos: await svc.ajusteRegaloCumple(req.params.id, req.query.puntos_canjear, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function cancelar(req, res, next) {
  try { res.json({ ok: true, datos: await svc.cancelar(req.params.id, req.usuario.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function listarCocina(req, res, next) {
  try { res.json({ ok: true, datos: await svc.listarCocina(_alcance(req)) }); }
  catch (err) { next(err); }
}

async function marcarListo(req, res, next) {
  try { res.json({ ok: true, datos: await svc.marcarListo(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function marcarEntregado(req, res, next) {
  try { res.json({ ok: true, datos: await svc.marcarEntregado(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function estadoPagoQr(req, res, next) {
  try { res.json({ ok: true, datos: await svc.consultarEstadoPagoQr(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

async function cancelarPagoQr(req, res, next) {
  try { res.json({ ok: true, datos: await svc.cancelarPagoQr(req.params.id, _alcance(req)) }); }
  catch (err) { next(err); }
}

module.exports = { listar, obtener, reimprimir, crear, crearCompleta, agregarItem, actualizarItem, eliminarItem, asignarCliente, aplicarRegaloCumple, quitarRegaloCumple, ajusteRegaloCumple, cobrar, cancelar, listarCocina, marcarListo, marcarEntregado, estadoPagoQr, cancelarPagoQr };

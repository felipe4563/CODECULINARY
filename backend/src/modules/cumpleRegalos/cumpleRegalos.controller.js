const svc = require('./cumpleRegalos.service');

async function listarNiveles(req, res, next) {
  try { res.json({ ok: true, datos: await svc.listarNiveles(req.usuario.sucursal_id) }); }
  catch (e) { next(e); }
}

async function crearNivel(req, res, next) {
  try { res.status(201).json({ ok: true, datos: await svc.crearNivel(req.usuario.sucursal_id, req.body) }); }
  catch (e) { next(e); }
}

async function actualizarNivel(req, res, next) {
  try { res.json({ ok: true, datos: await svc.actualizarNivel(req.params.id, req.usuario.sucursal_id, req.body) }); }
  catch (e) { next(e); }
}

async function desactivarNivel(req, res, next) {
  try { res.json({ ok: true, datos: await svc.desactivarNivel(req.params.id, req.usuario.sucursal_id) }); }
  catch (e) { next(e); }
}

async function disponible(req, res, next) {
  try {
    const cliente_id = parseInt(req.query.cliente_id, 10);
    if (!Number.isInteger(cliente_id)) return res.status(400).json({ ok: false, mensaje: 'cliente_id es requerido' });
    const puntos_canjear = Math.max(0, parseInt(req.query.puntos_canjear, 10) || 0);
    res.json({ ok: true, datos: await svc.regaloDisponible({ cliente_id, sucursal_id: req.usuario.sucursal_id, puntos_canjear }) });
  } catch (e) { next(e); }
}

async function listarCanjes(req, res, next) {
  try {
    const { desde, hasta } = req.query;
    res.json({ ok: true, datos: await svc.listarCanjes({ sucursal_id: req.usuario.sucursal_id, desde, hasta }) });
  } catch (e) { next(e); }
}

module.exports = { listarCanjes, listarNiveles, crearNivel, actualizarNivel, desactivarNivel, disponible };

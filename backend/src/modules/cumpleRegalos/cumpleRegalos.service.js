const { Op } = require('sequelize');
const sequelize = require('../../config/database');
const {
  Cliente, Producto, Pedido, DetallePedido, Usuario, CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado,
} = require('../../models');
const { _configCumple, _hoyBolivia } = require('../../jobs/cumpleanos.job');
const { ventanaCumple, elegirNivel } = require('./regla');

const err = (msg, status) => Object.assign(new Error(msg), { status });

async function configRegalo(transaction) {
  const cfg = await _configCumple(transaction);
  return {
    activo: cfg.activo && cfg.regaloActivo && cfg.fidelidadActiva,
    diasAnticipacion: cfg.diasAnticipacion,
    vigenciaDias: cfg.vigenciaDias,
  };
}

const _incluirProductos = () => ({
  model: CumpleNivelProducto,
  as: 'productos',
  include: [{ model: Producto, as: 'producto', attributes: ['id', 'nombre', 'precio', 'activo', 'es_vendible', 'disponible_hoy'] }],
});

// Forma pública de un nivel: `productos` son solo los fijos (como antes del
// grupo para elegir) y `opciones` el grupo (vacío si el nivel no tiene).
function _formaNivel(n) {
  if (!n) return n;
  const j = n.toJSON();
  const todos = j.productos || [];
  j.productos = todos.filter((p) => !p.es_opcion);
  j.opciones = todos.filter((p) => p.es_opcion);
  return j;
}

async function _cargarNivel(id, sucursal_id, transaction) {
  const n = await CumpleNivel.findOne({
    where: { id, sucursal_id },
    include: [_incluirProductos()],
    order: [[{ model: CumpleNivelProducto, as: 'productos' }, 'producto_id', 'ASC']],
    transaction,
  });
  return _formaNivel(n);
}

async function regaloDisponible({ cliente_id, sucursal_id, puntos_canjear = 0, transaction } = {}) {
  const cfg = await configRegalo(transaction);
  if (!cfg.activo) return { disponible: false, motivo: 'inactivo' };

  const cliente = await Cliente.findByPk(cliente_id, { transaction });
  if (!cliente) throw err('Cliente no encontrado', 404);
  if (!cliente.fecha_nacimiento) return { disponible: false, motivo: 'sin_fecha_nacimiento' };

  const { dentro, anio } = ventanaCumple(cliente.fecha_nacimiento, _hoyBolivia(), cfg.diasAnticipacion, cfg.vigenciaDias);
  if (!dentro) return { disponible: false, motivo: 'fuera_de_ventana' };

  const canje = await CumpleRegaloCanjeado.findOne({ where: { cliente_id: cliente.id, anio_cumple: anio }, transaction });
  if (canje) return { disponible: false, motivo: 'ya_canjeado', anio };

  const puntosCliente = Number(cliente.puntos) || 0;
  const disponibles = puntosCliente - (Number(puntos_canjear) || 0);
  const niveles = await CumpleNivel.findAll({
    where: { sucursal_id, activo: 1 },
    include: [_incluirProductos()],
    transaction,
  });
  const elegido = elegirNivel(niveles.map((n) => ({
    id: Number(n.id), puntos_meta: Number(n.puntos_meta), activo: n.activo, _n: n,
  })), disponibles);
  if (!elegido) return { disponible: false, motivo: 'sin_nivel', anio, puntos_cliente: puntosCliente };

  const n = elegido._n;
  const todos = (n.productos || []).map((p) => ({
    producto_id: Number(p.producto_id),
    nombre: p.producto.nombre,
    cantidad: Number(p.cantidad),
    precio: Number(p.producto.precio),
    _vendible: !!p.producto.activo && !!p.producto.es_vendible && !!p.producto.disponible_hoy,
    _opcion: !!p.es_opcion,
  }));
  const productos = todos.filter((p) => !p._opcion);
  const opciones = todos.filter((p) => p._opcion);
  const nivel = {
    id: Number(n.id),
    nombre: n.nombre,
    puntos_meta: Number(n.puntos_meta),
    productos: productos.map(({ _vendible, _opcion, ...resto }) => resto),
    opciones: opciones.map(({ _vendible, _opcion, ...resto }) => ({ ...resto, disponible: _vendible })),
  };
  const faltantes = productos.filter((p) => !p._vendible).map((p) => p.nombre);
  // Con grupo, alcanza con que una opción se pueda vender hoy.
  if (opciones.length && !opciones.some((o) => o._vendible)) faltantes.push(...opciones.map((o) => o.nombre));
  if (faltantes.length) {
    return { disponible: false, motivo: 'producto_no_disponible', anio, nivel, puntos_cliente: puntosCliente, faltantes };
  }
  return { disponible: true, anio, nivel, puntos_cliente: puntosCliente };
}

async function listarNiveles(sucursal_id) {
  const niveles = await CumpleNivel.findAll({
    where: { sucursal_id },
    include: [_incluirProductos()],
    order: [['puntos_meta', 'ASC'], [{ model: CumpleNivelProducto, as: 'productos' }, 'producto_id', 'ASC']],
  });
  return niveles.map(_formaNivel);
}

function _entero(valor) {
  return typeof valor === 'number' || (typeof valor === 'string' && /^\d+$/.test(valor.trim())) ? Number(valor) : NaN;
}

// Valida los fijos y el grupo para elegir de un nivel. Devuelve las filas de
// cumple_nivel_productos (sin nivel_id), con `es_opcion` marcado.
async function _validarProductos(productos, opciones, sucursal_id, transaction) {
  const fijos = productos === undefined || productos === null ? [] : productos;
  const grupo = opciones === undefined || opciones === null ? [] : opciones;
  if (!Array.isArray(fijos) || !Array.isArray(grupo)) throw err('El nivel debe incluir al menos un producto', 400);
  if (grupo.length === 1) throw err('El grupo para elegir necesita al menos 2 opciones', 400);
  if (fijos.length + grupo.length === 0) throw err('El nivel debe incluir al menos un producto', 400);
  const _linea = (p, es_opcion) => ({ producto_id: _entero(p && p.producto_id), cantidad: _entero(p && p.cantidad), es_opcion });
  const lineas = [...fijos.map((p) => _linea(p, false)), ...grupo.map((p) => _linea(p, true))];
  for (const l of lineas) {
    if (!Number.isInteger(l.producto_id) || l.producto_id < 1) throw err('Producto inválido', 400);
    if (!Number.isInteger(l.cantidad) || l.cantidad < 1) throw err('La cantidad de cada producto debe ser un entero mayor o igual a 1', 400);
  }
  const ids = [...new Set(lineas.map((l) => l.producto_id))];
  if (ids.length !== lineas.length) throw err('Un producto no puede repetirse en el mismo nivel', 400);
  const encontrados = await Producto.count({ where: { id: ids, sucursal_id }, transaction });
  if (encontrados !== ids.length) throw err('Todos los productos deben pertenecer a la sucursal del nivel', 400);
  return lineas;
}

function _validarMeta(valor) {
  const n = _entero(valor);
  if (!Number.isInteger(n) || n < 1) throw err('Los puntos de la meta deben ser un entero mayor a 0', 400);
  return n;
}

function _traducirUnico(e) {
  if (e && e.name === 'SequelizeUniqueConstraintError') {
    throw err('Ya existe un nivel con esa cantidad de puntos en la sucursal', 409);
  }
  throw e;
}

async function crearNivel(sucursal_id, { nombre, puntos_meta, productos, opciones } = {}) {
  const meta = _validarMeta(puntos_meta);
  const lineas = await _validarProductos(productos, opciones, sucursal_id);
  try {
    const id = await sequelize.transaction(async (transaction) => {
      const nivel = await CumpleNivel.create({ sucursal_id, nombre: nombre || null, puntos_meta: meta, activo: 1 }, { transaction });
      await CumpleNivelProducto.bulkCreate(lineas.map((l) => ({ nivel_id: nivel.id, ...l })), { transaction });
      return nivel.id;
    });
    return await _cargarNivel(id, sucursal_id);
  } catch (e) { return _traducirUnico(e); }
}

async function actualizarNivel(id, sucursal_id, datos = {}) {
  const existente = await CumpleNivel.findOne({ where: { id, sucursal_id } });
  if (!existente) throw err('Nivel no encontrado', 404);
  const cambios = {};
  if (datos.nombre !== undefined) cambios.nombre = datos.nombre || null;
  if (datos.puntos_meta !== undefined) cambios.puntos_meta = _validarMeta(datos.puntos_meta);
  if (datos.activo !== undefined) cambios.activo = datos.activo ? 1 : 0;
  // Cada lista se reemplaza por separado: la que no viene se conserva. Se valida el conjunto resultante.
  let lineas = null;
  if (datos.productos !== undefined || datos.opciones !== undefined) {
    const actuales = await CumpleNivelProducto.findAll({
      where: { nivel_id: existente.id }, order: [['producto_id', 'ASC']],
    });
    const _previas = (esOpcion) => actuales.filter((p) => !!p.es_opcion === esOpcion)
      .map((p) => ({ producto_id: p.producto_id, cantidad: p.cantidad }));
    lineas = await _validarProductos(
      datos.productos === undefined ? _previas(false) : datos.productos,
      datos.opciones === undefined ? _previas(true) : datos.opciones,
      sucursal_id,
    );
  }
  try {
    await sequelize.transaction(async (transaction) => {
      await existente.update(cambios, { transaction });
      if (lineas) {
        await CumpleNivelProducto.destroy({ where: { nivel_id: existente.id }, transaction });
        await CumpleNivelProducto.bulkCreate(lineas.map((l) => ({ nivel_id: existente.id, ...l })), { transaction });
      }
    });
    return await _cargarNivel(existente.id, sucursal_id);
  } catch (e) { return _traducirUnico(e); }
}

async function desactivarNivel(id, sucursal_id) {
  const nivel = await CumpleNivel.findOne({ where: { id, sucursal_id } });
  if (!nivel) throw err('Nivel no encontrado', 404);
  await nivel.update({ activo: 0 });
  return _cargarNivel(nivel.id, sucursal_id);
}

const _FECHA = /^\d{4}-\d{2}-\d{2}$/;

async function listarCanjes({ sucursal_id, desde, hasta }) {
  if (!_FECHA.test(desde || '') || !_FECHA.test(hasta || '')
    || Number.isNaN(new Date(`${desde}T00:00:00-04:00`).getTime())
    || Number.isNaN(new Date(`${hasta}T00:00:00-04:00`).getTime())) {
    throw err('Las fechas desde y hasta son requeridas (formato AAAA-MM-DD)', 400);
  }
  const ini = new Date(`${desde}T00:00:00-04:00`);
  const fin = new Date(`${hasta}T23:59:59.999-04:00`);
  const canjes = await CumpleRegaloCanjeado.findAll({
    where: { creado_en: { [Op.between]: [ini, fin] } },
    include: [
      { model: Cliente, as: 'cliente', attributes: ['id', 'nombre'] },
      { model: CumpleNivel, as: 'nivel', attributes: ['puntos_meta', 'nombre'] },
      { model: Usuario, as: 'usuario', attributes: ['nombre'] },
      {
        model: Pedido, as: 'pedido', attributes: ['id'], required: true, where: { sucursal_id },
        include: [{
          model: DetallePedido, as: 'detalles', attributes: ['cantidad', 'es_regalo'], required: false, where: { es_regalo: true },
          include: [{ model: Producto, as: 'producto', attributes: ['nombre'] }],
        }],
      },
    ],
    order: [['creado_en', 'DESC'], ['id', 'DESC']],
  });
  return canjes.map((c) => ({
    id: c.id,
    creado_en: c.creado_en,
    cliente: c.cliente ? { id: c.cliente.id, nombre: c.cliente.nombre } : null,
    nivel: c.nivel ? { puntos_meta: c.nivel.puntos_meta, nombre: c.nivel.nombre } : null,
    puntos: c.puntos,
    pedido_id: c.pedido_id,
    usuario: c.usuario ? { nombre: c.usuario.nombre } : null,
    productos: (c.pedido.detalles || []).map((d) => ({ nombre: d.producto ? d.producto.nombre : null, cantidad: d.cantidad })),
  }));
}

module.exports = { listarCanjes, configRegalo, regaloDisponible, listarNiveles, crearNivel, actualizarNivel, desactivarNivel };

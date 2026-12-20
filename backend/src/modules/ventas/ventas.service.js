const { Op } = require('sequelize');
const {
  Pedido, DetallePedido, Mesa, Producto, Cliente, SesionCaja, Caja, LibroCaja, Configuracion, PagoQr, Opcion, GrupoOpciones, Combo, ComboProducto, Promocion, Cupon,
  RecetaInsumo, DetallePedidoOpcion, DetallePedidoComboOpcion, sequelize,
} = require('../../models');
const { emitir } = require('../../socket');
const { ajustarStockSucursal } = require('../inventario/stock.service');
const { ajustarStockInsumoSucursal } = require('../insumos/insumos.service');
const qrProveedores = require('../../integrations/qrProveedores');
const { calcularPrecioPesable, redondearAMedio } = require('../../utils/precio');
const { estaActivoHoy } = require('../../utils/disponibilidad');
const { resolver: _resolverCupon } = require('../cupones/cupones.service');
const mesasService = require('../mesas/mesas.service');
const { regaloDisponible } = require('../cumpleRegalos/cumpleRegalos.service');
const { previsualizarAjuste, resolverRegaloAlCobrar, revertirRegalo, NOTA_AJUSTE } = require('../cumpleRegalos/cobro');

// Rango del día calendario en hora de Bolivia (-04:00), sin depender de la
// zona horaria del proceso de Node/VPS. Por defecto usa el momento actual;
// se puede pasar una fecha de referencia para obtener el rango del día en
// que ocurrió esa fecha (p. ej. el día en que se creó un pedido).
function _rangoDiaBolivia(referencia = new Date()) {
  const fecha = new Date(referencia.getTime() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return {
    inicio: new Date(`${fecha}T00:00:00-04:00`),
    fin: new Date(`${fecha}T23:59:59.999-04:00`),
  };
}

// Suma el precio_adicional de las opciones elegidas (ej. "sabor: fresa +2 Bs").
// Se recalcula siempre desde la BD y nunca se confía en un precio que mande
// el cliente, para que nadie pueda inflar/desinflar el total del pedido.
// Si se pasa `sucursal_id` (al crear/agregar ítems), exige que cada opción
// exista y que su grupo sea de esa sucursal; sin él no valida nada, para no
// tocar pedidos históricos.
async function _extraPorOpciones(opcion_ids = [], sucursal_id = null) {
  if (!opcion_ids || opcion_ids.length === 0) return 0;
  const opciones = await Opcion.findAll({
    where: { id: opcion_ids },
    ...(sucursal_id ? { include: [{ model: GrupoOpciones, as: 'grupo', attributes: ['sucursal_id'] }] } : {}),
  });
  if (sucursal_id) {
    const distintas = new Set(opcion_ids.map(Number));
    if (opciones.length !== distintas.size || opciones.some((o) => o.grupo.sucursal_id !== sucursal_id)) {
      throw Object.assign(new Error('Opción no encontrada'), { status: 404 });
    }
  }
  return opciones.reduce((sum, o) => sum + parseFloat(o.precio_adicional || 0), 0);
}

// Valida que cada producto_id en opciones_por_producto realmente pertenezca
// al combo — evita que alguien mande opciones para un producto ajeno al
// combo. No valida "obligatorio": eso es solo del lado del frontend, igual
// que ya pasa hoy con productos sueltos.
async function _validarOpcionesCombo(combo_id, opcionesPorProducto = []) {
  if (!opcionesPorProducto || opcionesPorProducto.length === 0) return [];
  const comboProductos = await ComboProducto.findAll({ where: { combo_id }, attributes: ['producto_id'] });
  const idsValidos = new Set(comboProductos.map((cp) => cp.producto_id));
  for (const entrada of opcionesPorProducto) {
    if (!idsValidos.has(entrada.producto_id)) {
      throw Object.assign(new Error(`El producto ${entrada.producto_id} no pertenece a este combo`), { status: 400 });
    }
  }
  return opcionesPorProducto;
}

// Si el producto tiene una promoción vigente hoy, devuelve el precio ya
// descontado; si no, su precio normal. Se recalcula siempre desde la BD, no
// desde lo que muestre el catálogo que ya tenga el cliente en pantalla.
// Descuenta el stock de insumos según la receta del producto (líneas con
// opcion_id NULL, siempre) más la receta de las opciones que el cliente eligió
// (opcion_id IN opcion_ids). Un producto sin receta no mueve ningún insumo.
// No bloquea ni lanza error si el stock del insumo queda negativo — es una
// señal visual de alerta, no un freno a la venta (ver spec del 2026-08-08).
async function _descontarInsumosPorVenta({ producto_id, opcion_ids = [], cantidadVendida, sucursal_id, usuario_id, notaBase, transaction }) {
  const condiciones = [{ opcion_id: null }];
  if (opcion_ids.length) condiciones.push({ opcion_id: opcion_ids });
  const lineas = await RecetaInsumo.findAll({ where: { producto_id, [Op.or]: condiciones }, transaction });

  for (const linea of lineas) {
    await ajustarStockInsumoSucursal({
      insumo_id: linea.insumo_id, sucursal_id, tipo: 'consumo_venta',
      cantidad: parseFloat(linea.cantidad) * cantidadVendida,
      usuario_id, nota: notaBase, transaction,
    });
  }
}

async function _precioConPromocion(producto) {
  const base = parseFloat(producto.precio);
  // Si hay más de una promoción activa para el mismo producto, gana la más
  // reciente — mismo criterio que usa el frontend al armar su mapa de
  // promociones (la última que procesa pisa a las anteriores). Sin este
  // orden explícito, el resultado dependía del plan de ejecución de MySQL y
  // podía no coincidir con lo que el cliente vio en pantalla al cobrar.
  // Una promoción puede afectar a varios productos (belongsToMany) — se
  // filtra vía el `where` sobre la asociación, equivalente a un INNER JOIN.
  const promo = await Promocion.findOne({
    where: { activo: 1 },
    include: [{ model: Producto, as: 'productos', attributes: [], where: { id: producto.id }, through: { attributes: [] } }],
    order: [['id', 'DESC']],
  });
  if (!promo || !estaActivoHoy(promo)) return base;
  const descuento = promo.tipo === 'porcentaje' ? base * (parseFloat(promo.valor) / 100) : parseFloat(promo.valor);
  return redondearAMedio(Math.max(0, base - descuento));
}

// Lee la configuración del programa de fidelidad (puntos por Bs gastado y
// valor en Bs de cada punto al canjear). `transaction` es opcional: se pasa
// dentro de _finalizarVenta (fuente de verdad) y se omite en las
// validaciones tempranas antes de abrir la transacción.
async function _configFidelidad(transaction) {
  const rows = await Configuracion.findAll({
    where: { clave: ['fidelidad_activa', 'puntos_por_bs', 'valor_punto_bs', 'fidelidad_canje_efectivo', 'fidelidad_canje_qr'] },
    transaction,
  });
  const cfg = rows.reduce((o, r) => { o[r.clave] = r.valor; return o; }, {});
  return {
    activa: cfg.fidelidad_activa === 'true',
    puntosPorBs: parseFloat(cfg.puntos_por_bs || 0),
    valorPunto: parseFloat(cfg.valor_punto_bs || 0),
    // Default true por retrocompatibilidad (antes de esta config, el canje
    // en efectivo siempre estaba permitido). El de QR default false: recién
    // se puede sostener porque iniciarPagoQr reserva los puntos al generar
    // el QR (ver más abajo) — antes de eso, no había forma de hacerlo bien.
    canjeEfectivo: cfg.fidelidad_canje_efectivo !== 'false',
    canjeQr: cfg.fidelidad_canje_qr === 'true',
  };
}

// Valida y calcula el descuento en Bs de canjear `puntos_canjear` puntos del
// cliente. Se llama dos veces: sin transacción, como validación temprana
// (antes de abrir la transacción, para dar un error rápido), y de nuevo
// dentro de la transacción de _finalizarVenta con lock de fila, que es la
// que realmente descuenta los puntos — nunca se confía en el balance leído
// fuera de la transacción para el descuento real. `metodoPago` filtra por lo
// que el negocio permitió en Configuración (efectivo y QR se controlan por
// separado).
async function _resolverCanje(cliente_id, puntos_canjear, cfg, transaction, metodoPago = 'efectivo') {
  const permitido = metodoPago === 'qr' ? cfg.canjeQr : cfg.canjeEfectivo;
  if (!cfg.activa || !permitido || !cliente_id || !puntos_canjear) return { puntos: 0, descuento: 0, cliente: null };
  const cliente = await Cliente.findByPk(cliente_id, transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {});
  if (!cliente || puntos_canjear > cliente.puntos) {
    throw Object.assign(new Error('El cliente no tiene suficientes puntos'), { status: 400 });
  }
  return { puntos: puntos_canjear, descuento: puntos_canjear * cfg.valorPunto, cliente };
}

// El total del pedido cambió por el ajuste del regalo de cumpleaños (spec
// §5.5): el cajero tiene que ver el ajuste antes de cobrar. El controlador
// devuelve `ajuste` y `total` junto al mensaje.
function _errorAjusteRegalo(ajuste, total) {
  return Object.assign(
    new Error('El regalo de cumpleaños cambió. Revisá el ajuste y el nuevo total antes de cobrar.'),
    { status: 409, ajuste, total }
  );
}

// Un regalo reservado por iniciarPagoQr (pedido.puntos_regalo > 0) sin
// PagoQr 'pendiente' es un intento de QR todavía generándose... o uno que se
// cayó a mitad (proceso reiniciado) y nunca se deshizo. Pasado este tiempo
// sin cambios en el pedido se da por abandonado y se libera.
const MINUTOS_RESERVA_REGALO_ABANDONADA = 5;

// Corre con el pedido ya bloqueado (FOR UPDATE). Si el pedido tiene el regalo
// reservado por un cobro QR en curso, rechaza: cobrarlo por otro medio
// pisaría puntos_regalo y esos puntos se perderían (o el regalo saldría dos
// veces). Si la reserva quedó abandonada, la devuelve (revertirRegalo) en la
// misma transacción. Devuelve true si revirtió algo.
async function _liberarRegaloQrAbandonado(pedido, transaction) {
  if (!(Number(pedido.puntos_regalo) > 0)) return false;
  const qrPendiente = await PagoQr.count({ where: { pedido_id: pedido.id, estado: 'pendiente' }, transaction });
  const limite = Date.now() - MINUTOS_RESERVA_REGALO_ABANDONADA * 60 * 1000;
  const actualizado = pedido.actualizado_en ? new Date(pedido.actualizado_en).getTime() : 0;
  if (qrPendiente || actualizado > limite) {
    throw Object.assign(new Error('Hay un cobro QR en curso para este pedido'), { status: 409 });
  }
  await revertirRegalo({ pedido, transaction });
  return true;
}

async function _detallesActuales(pedido_id, transaction) {
  const filas = await DetallePedido.findAll({ where: { pedido_id }, order: [['id', 'ASC']], transaction });
  return filas.map((d) => ({ id: d.id, producto_id: d.producto_id, combo_id: d.combo_id, cantidad: d.cantidad, precio: parseFloat(d.precio) }));
}

// Traduce un ítem del pedido (cantidad o peso) a los valores que se guardan
// en detalle_pedidos, según si el producto se vende por peso o por unidad.
// `precioBase` ya viene con la promoción aplicada (ver _precioConPromocion) y
// `extra` es la suma de precio_adicional de las opciones elegidas (ej. sabor).
// `monto_recibido` en efectivo se autocompleta en el frontend a partir del
// total ya calculado ahí (el cajero no lo tipea), así que una diferencia de
// fracción de centavo entre ese cálculo y el recálculo del backend (p. ej.
// por redondeo de punto flotante en descuentos porcentuales) no debería
// bloquear la venta — solo importa la diferencia a nivel de centavo real.
function _montoInsuficiente(monto_recibido, monto_neto) {
  if (!monto_recibido) return true;
  return parseFloat(monto_recibido) < monto_neto - 0.005;
}

function _datosLinea(item, producto, precioBase, extra = 0) {
  if (producto.es_pesable) {
    const pesoCrudo = parseFloat(item.peso);
    if (!(pesoCrudo > 0)) {
      throw Object.assign(
        new Error(`El producto "${producto.nombre}" se vende por peso: el peso (kg) es requerido y debe ser mayor a 0`),
        { status: 400 }
      );
    }
    const peso = Math.round(pesoCrudo * 1000) / 1000;
    return { cantidad: 1, precio: calcularPrecioPesable(peso, precioBase) + extra, peso };
  }
  return { cantidad: item.cantidad ?? 1, precio: precioBase + extra, peso: null };
}

const INCLUDE_PEDIDO_COMPLETO = [
  { model: Mesa, as: 'mesa', attributes: ['id', 'nombre', 'estado'] },
  { model: Cliente, as: 'cliente', attributes: ['id', 'nombre', 'numero_documento', 'puntos'] },
  {
    model: DetallePedido, as: 'detalles',
    include: [
      { model: Producto, as: 'producto', attributes: ['id', 'nombre', 'precio', 'imagen'], required: false },
      {
        model: Combo, as: 'combo', attributes: ['id', 'nombre', 'descripcion'], required: false,
        include: [{ model: Producto, as: 'productos', attributes: ['id', 'nombre'], through: { attributes: ['cantidad'] } }],
      },
      {
        model: DetallePedidoComboOpcion, as: 'combo_opciones', required: false,
        include: [
          { model: Producto, as: 'producto', attributes: ['id', 'nombre'] },
          { model: Opcion, as: 'opcion', attributes: ['id', 'nombre', 'precio_adicional'] },
        ],
      },
      // Opciones elegidas de un producto SUELTO (no dentro de un combo) — ej.
      // "Punto de la carne: Bien cocida". Distinto de combo_opciones, que es
      // para las opciones de los productos DENTRO de un combo.
      { model: Opcion, as: 'opciones', attributes: ['id', 'nombre', 'precio_adicional'], through: { attributes: [] }, required: false },
    ],
  },
  { model: Cupon, as: 'cupon', attributes: ['id', 'codigo', 'tipo', 'valor'], required: false },
];

async function listar({ estado, mesa_id, sucursal_id, cliente_id, origen, acceso_todas } = {}) {
  const where = {};
  if (estado) {
    where.estado = estado.includes(',') ? { [Op.in]: estado.split(',') } : estado;
  }
  if (mesa_id) where.mesa_id = mesa_id;
  if (cliente_id) where.cliente_id = cliente_id;
  if (origen) where.origen = origen;
  if (!acceso_todas) where.sucursal_id = sucursal_id;
  return Pedido.findAll({ where, include: INCLUDE_PEDIDO_COMPLETO, order: [['creado_en', 'DESC']] });
}

// Arma la URL completa de la imagen del producto a partir de la ruta relativa
// guardada en BD (ej. "/uploads/xxx.jpg"), igual que productos.service.js —
// acá se repite en vez de importar porque solo Cocina necesita la imagen
// absolutizada de las demás rutas que reutilizan INCLUDE_PEDIDO_COMPLETO.
function _urlAbsolutaImagen(ruta) {
  if (!ruta) return ruta;
  const base = (process.env.PUBLIC_API_URL || '').replace(/\/+$/, '');
  return `${base}${ruta}`;
}

async function listarCocina({ sucursal_id, acceso_todas } = {}) {
  const where = { estado_cocina: { [Op.in]: ['pendiente', 'listo'] } };
  if (!acceso_todas) where.sucursal_id = sucursal_id;
  const pedidos = await Pedido.findAll({
    where,
    include: INCLUDE_PEDIDO_COMPLETO,
    order: [['creado_en', 'ASC']],
  });
  pedidos.forEach((pedido) => {
    pedido.detalles.forEach((detalle) => {
      if (detalle.producto) detalle.producto.imagen = _urlAbsolutaImagen(detalle.producto.imagen);
    });
  });
  return pedidos;
}

function _verificarAlcance(pedido, alcance) {
  if (alcance && !alcance.acceso_todas && pedido.sucursal_id !== alcance.sucursal_id) {
    throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  }
}

async function obtener(id, alcance) {
  const p = await Pedido.findByPk(id, { include: INCLUDE_PEDIDO_COMPLETO });
  if (!p) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(p, alcance);
  return p;
}

async function reimprimir(id, alcance) {
  const pedido = await obtener(id, alcance);
  if (pedido.estado !== 'completado') {
    throw Object.assign(new Error('Solo se puede reimprimir un pedido completado'), { status: 409 });
  }
  // El ticket reimpreso debe ser idéntico al original: no se puede dejar que
  // _emitirImpresion recalcule numero_orden_diario "en vivo" (eso daría el
  // conteo de HOY, no el que tenía el pedido al momento de venderse). Se
  // recalcula el número que tenía ese pedido en su propio día de creación y
  // se pasa como override.
  const numero_orden_diario = await _numeroOrdenDiarioOriginal(pedido);
  return _emitirImpresion(
    pedido, pedido.metodo_pago, parseFloat(pedido.cambio || 0), pedido.sucursal_id, numero_orden_diario,
    { esReimpresion: true }
  );
}

// Cuenta cuántos pedidos no cancelados se crearon el mismo día calendario
// (hora Bolivia) que `pedido`, hasta (e incluyendo) su propio `creado_en`.
// Es el mismo número que _emitirImpresion le asignó cuando se imprimió por
// primera vez, reutilizando el mismo rango de día y el mismo filtro de
// exclusión de cancelados.
//
// `creado_en` es un TIMESTAMP de MySQL con precisión de segundo (ver
// database/migrations/007_pedidos.sql), así que dos pedidos creados dentro
// del mismo segundo comparten el mismo valor. Para desempatar sin depender
// de sub-segundos se usa `id` (autoincremental, refleja el orden real de
// creación) como criterio secundario.
async function _numeroOrdenDiarioOriginal(pedido) {
  const { inicio } = _rangoDiaBolivia(pedido.creado_en);
  return Pedido.count({
    where: {
      estado: { [Op.ne]: 'cancelado' },
      creado_en: { [Op.gte]: inicio },
      [Op.or]: [
        { creado_en: { [Op.lt]: pedido.creado_en } },
        { creado_en: pedido.creado_en, id: { [Op.lte]: pedido.id } },
      ],
    },
  });
}

async function _siguienteNumeroLlevar() {
  const { inicio, fin } = _rangoDiaBolivia();
  const count = await Pedido.count({
    where: {
      tipo: 'llevar',
      creado_en: { [Op.between]: [inicio, fin] },
    },
  });
  return count + 1;
}

// El flujo de cocina digital necesita saber, en cuanto nace el pedido, si
// tiene que aparecer en la pantalla de Cocina — independientemente de si
// ya se cobró o no (ver spec: estado_cocina es un eje separado de estado).
// Ausencia de configuración se trata como 'digital' (mismo default que ya
// usa TabFlujo.jsx en el frontend).
// Cobro QR del POS: 'codepay' (QR dinámico, se confirma solo por webhook),
// 'manual' (QR propio del negocio; el cajero confirma viendo el comprobante,
// así que la venta se completa directo como en efectivo; migración 052) o
// 'baneco' (QR dinámico del Banco Económico; migración 056). Sin fila =
// 'codepay'.
async function _modoQr() {
  const cfg = await Configuracion.findOne({ where: { clave: 'qr_pos_modo' } });
  return ['manual', 'baneco'].includes(cfg?.valor) ? cfg.valor : 'codepay';
}

// Proveedor del QR dinámico según el modo: solo 'baneco' usa el banco; con
// 'manual' el autoservicio (que no tiene quién verifique) sigue con CodePay.
function _proveedorQr(modo) {
  return modo === 'baneco' ? 'baneco' : 'codepay';
}

// Se corta antes de crear o reservar nada si el servidor no tiene las
// credenciales del proveedor elegido.
function _verificarProveedorConfigurado(proveedor) {
  if (!qrProveedores.estaConfigurado(proveedor)) {
    throw Object.assign(
      new Error('El cobro QR del Banco Económico no está configurado en el servidor'),
      { status: 409 }
    );
  }
}

// Si el modo cambió a 'manual' mientras un POS tenía la config vieja en
// caché, el cajero mandaría el cobro sin haber visto el QR ni el comprobante.
// El frontend manda qr_confirmado solo desde el botón "Confirmar pago recibido".
function _errorQrSinConfirmar() {
  return Object.assign(
    new Error('El cobro QR ahora usa el QR del negocio. Volvé a tocar Cobrar para mostrarlo al cliente.'),
    { status: 409 }
  );
}

async function _estadoCocinaInicial() {
  const cfg = await Configuracion.findOne({ where: { clave: 'flujo_cocina' } });
  return (!cfg || cfg.valor === 'digital') ? 'pendiente' : null;
}

async function crear({ mesa_id, tipo = 'mesa', usuario_id, cliente_id, sesion_caja_id, notas, nombre_cliente, documento_cliente, tipo_documento }) {
  if (!sesion_caja_id) {
    throw Object.assign(new Error('No hay caja abierta. Abre la caja antes de crear una orden.'), { status: 409 });
  }
  const sesionActiva = await SesionCaja.findByPk(sesion_caja_id);
  if (!sesionActiva || sesionActiva.estado !== 'abierta') {
    throw Object.assign(new Error('La sesión de caja no está abierta.'), { status: 409 });
  }
  const sucursal_id = sesionActiva.sucursal_id;

  if (tipo === 'mesa') {
    // La apertura/cierre de la sesión de autoservicio es ahora 100% explícita
    // (ver mesasService.abrirSesion/cerrarSesion invocadas solo desde
    // POST/DELETE /mesas/:id/sesion) — crear() ya no la abre como efecto
    // secundario. Igual se avisa si el staff intenta crear un pedido manual
    // en una mesa que ya tiene autoservicio activo, en vez de mezclarlo en
    // silencio (Decisión 5 del diseño). El lock de fila sobre la mesa evita
    // que dos terminales tocando "nueva orden — Mesa 8" casi al mismo tiempo
    // pasen ambas el chequeo de mesa antes de que cualquiera escriba.
    const t = await sequelize.transaction();
    let pedidoId;
    try {
      const mesa = await Mesa.findByPk(mesa_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!mesa) throw Object.assign(new Error('Mesa no encontrada'), { status: 404 });

      const sesionExistente = await mesasService.obtenerSesionActiva(mesa_id);
      if (sesionExistente) {
        throw Object.assign(
          new Error(`Mesa ya tiene una sesión activa desde las ${sesionExistente.abierta_en.toLocaleTimeString('es-BO')}`),
          { status: 409, sesion_activa: sesionExistente }
        );
      }

      const estado_cocina = await _estadoCocinaInicial();
      const pedido = await Pedido.create({
        mesa_id, tipo: 'mesa', usuario_id, cliente_id, sesion_caja_id, sucursal_id, notas,
        estado_cocina,
        nombre_cliente: nombre_cliente || 'Público General',
        documento_cliente,
        tipo_documento: tipo_documento || 'Ticket',
      }, { transaction: t });
      await mesa.update({ estado: 'ocupada' }, { transaction: t });
      await t.commit();
      pedidoId = pedido.id;
    } catch (err) {
      if (!t.finished) await t.rollback();
      throw err;
    }

    const resultado = await obtener(pedidoId);
    emitir('restaurante:actualizar', { tipo: 'pedido_nuevo' }, sucursal_id);
    return resultado;
  }

  // tipo === 'llevar'
  const numero_llevar = await _siguienteNumeroLlevar();
  const estado_cocina = await _estadoCocinaInicial();
  const pedido = await Pedido.create({
    mesa_id: null, tipo: 'llevar', numero_llevar, usuario_id, cliente_id, sesion_caja_id, sucursal_id, notas,
    estado_cocina,
    nombre_cliente: nombre_cliente || 'Cliente',
    documento_cliente,
    tipo_documento: tipo_documento || 'Ticket',
  });
  const resultado = await obtener(pedido.id);
  emitir('restaurante:actualizar', { tipo: 'pedido_nuevo' }, sucursal_id);
  return resultado;
}

// Decide en qué sesión de caja se asienta el ingreso de una venta. El caso
// normal (venta en efectivo, o QR que confirma dentro del turno) devuelve
// pedido.sesion_caja_id sin cambios. Sólo cuando esa sesión ya se cerró —un
// pago QR que confirma tarde, hasta 30 min después de generarse— se busca la
// sesión abierta actual de la sucursal para no ensuciar un arqueo ya cerrado.
// Si no hay ninguna abierta, se cae de vuelta a la original (mejor que perder
// la venta de los libros) y se deja un aviso en el log.
async function _sesionCajaParaAsiento(pedido, transaction) {
  const original = await SesionCaja.findByPk(pedido.sesion_caja_id, { transaction });
  if (!original || original.estado === 'abierta') return pedido.sesion_caja_id;

  const abierta = await SesionCaja.findOne({
    where: { sucursal_id: pedido.sucursal_id, estado: 'abierta' },
    transaction,
  });
  if (abierta) return abierta.id;

  console.warn(
    `[ventas] Pago QR del pedido #${pedido.id} confirmó después de cerrarse su sesión de caja ` +
    `#${pedido.sesion_caja_id} y no hay ninguna caja abierta en la sucursal ${pedido.sucursal_id}: ` +
    'el asiento se registra igual en la sesión cerrada.'
  );
  return pedido.sesion_caja_id;
}

/**
 * Completa una venta ya decidida (efectivo, o confirmación de un pago QR):
 * marca el pedido completado, descuenta stock, registra el ingreso en el
 * libro de caja y libera la mesa si corresponde. Debe correr dentro de una
 * transacción activa.
 */
async function _finalizarVenta({ pedido, detalles, metodo_pago, monto_recibido, descuento = 0, propina = 0, usuario_id, puntos_canjear = 0, cupon_codigo, canjeYaReservado = false, qrManual = false, regaloTotalEsperado = null }, transaction) {
  const cfgFidelidad = await _configFidelidad(transaction);

  let puntosCanjeados, descuentoPuntos, clienteBloqueado;
  let puntosRegalo = 0;
  let regalo = null;
  let cupon, descuentoCupon;
  if (canjeYaReservado) {
    // Pago QR: los puntos y el cupón ya se reservaron al generar el QR (ver
    // iniciarPagoQr), porque el monto cobrado quedó fijo desde ese momento.
    // Acá solo se usa lo que ya quedó persistido en el pedido — no se vuelve
    // a tocar el saldo del cliente ni el contador de usos del cupón.
    puntosCanjeados = pedido.puntos_canjeados || 0;
    descuentoPuntos = puntosCanjeados * cfgFidelidad.valorPunto;
    clienteBloqueado = null;
    cupon = null;
    descuentoCupon = parseFloat(pedido.descuento_cupon || 0);
  } else {
    ({ puntos: puntosCanjeados, descuento: descuentoPuntos, cliente: clienteBloqueado } =
      await _resolverCanje(pedido.cliente_id, puntos_canjear, cfgFidelidad, transaction, metodo_pago));

    // Regalo de cumpleaños: el nivel se recalcula con los puntos de este
    // momento menos el canje en Bs; lo que el nivel ya no cubre se cobra a
    // precio normal (sube pedido.total). Va antes del cupón para que este se
    // calcule sobre el total ajustado. Con el QR de CodePay
    // (canjeYaReservado) no se toca acá.
    regalo = await resolverRegaloAlCobrar({ pedido, puntos_canjear: puntosCanjeados, usuario_id, transaction });
    if (regaloTotalEsperado !== null && Math.abs(regalo.total - regaloTotalEsperado) > 0.01) {
      throw _errorAjusteRegalo(regalo.ajuste, regalo.total);
    }
    puntosRegalo = regalo.puntosRegalo;
    if (regalo.lineasCobradas.length) detalles = await _detallesActuales(pedido.id, transaction);
    if (puntosRegalo > 0) {
      clienteBloqueado = clienteBloqueado ?? await Cliente.findByPk(pedido.cliente_id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!clienteBloqueado || puntosRegalo + (Number(puntosCanjeados) || 0) > Number(clienteBloqueado.puntos)) {
        throw Object.assign(new Error('El cliente no tiene suficientes puntos'), { status: 400 });
      }
    }

    ({ cupon, descuento: descuentoCupon } =
      await _resolverCupon(cupon_codigo, parseFloat(pedido.total) - parseFloat(descuento), pedido.cliente_id, transaction, detalles));
  }

  const monto_neto = Math.max(0, parseFloat(pedido.total) - parseFloat(descuento) - descuentoPuntos - descuentoCupon + parseFloat(propina));
  // Si otro cobro cambió el regalo entre la consulta previa y este momento
  // y el efectivo recibido ya no alcanza, se rechaza con el ajuste nuevo.
  if (regalo && regalo.ajuste.length && metodo_pago === 'efectivo' && _montoInsuficiente(monto_recibido, monto_neto)) {
    throw _errorAjusteRegalo(regalo.ajuste, regalo.total);
  }
  const cambio = metodo_pago === 'efectivo' ? parseFloat(monto_recibido) - monto_neto : 0;
  const puntosGanados = (pedido.cliente_id && cfgFidelidad.activa) ? Math.floor(monto_neto * cfgFidelidad.puntosPorBs) : 0;

  const datosPedido = {
    estado: 'completado', metodo_pago, monto_recibido: monto_recibido || monto_neto, cambio, descuento, propina,
    puntos_ganados: puntosGanados, puntos_canjeados: puntosCanjeados, descuento_cupon: descuentoCupon,
  };
  if (!canjeYaReservado) Object.assign(datosPedido, { cupon_id: cupon ? cupon.id : null, puntos_regalo: puntosRegalo });
  if (qrManual) Object.assign(datosPedido, { qr_tipo: 'manual', qr_confirmado_por: usuario_id });
  await pedido.update(datosPedido, { transaction });

  if (cupon) await cupon.update({ usos_actuales: cupon.usos_actuales + 1, usado_en: new Date() }, { transaction });

  // Si el canje ya se reservó (QR), el saldo solo se mueve para acreditar lo
  // ganado. Si no (efectivo), falta descontar el canje y el regalo además de
  // acreditar — todo en una sola actualización.
  const faltaDescontarCanje = !canjeYaReservado && puntosCanjeados > 0;
  if (pedido.cliente_id && (puntosGanados > 0 || faltaDescontarCanje || puntosRegalo > 0)) {
    const cliente = clienteBloqueado ?? await Cliente.findByPk(pedido.cliente_id, { transaction, lock: transaction.LOCK.UPDATE });
    if (cliente) {
      const delta = puntosGanados - (faltaDescontarCanje ? puntosCanjeados : 0) - puntosRegalo;
      await cliente.update({ puntos: cliente.puntos + delta }, { transaction });
    }
  }

  if (pedido.tipo !== 'llevar' && pedido.mesa_id) {
    // 'listo' también cuenta como pedido activo sin cobrar todavía, y
    // 'pendiente_pago' cubre un cobro QR en curso en otro pedido de la
    // misma mesa (autoservicio u otro) — si se ignora, la mesa se libera
    // de más mientras ese pago todavía puede confirmarse.
    //
    // Esto solo libera mesa.estado (el mapa visual de mesas) — la sesión de
    // autoservicio NO se cierra acá. Si se cerrara cada vez que la cocina
    // queda sin pedidos pendientes, la mesa 8 perdería el QR habilitado
    // apenas se cobra la primera ronda, aunque la familia siga sentada
    // pidiendo la ronda 2. La sesión solo la cierra el staff a mano
    // (POST/DELETE /mesas/:id/sesion) cuando la mesa realmente se desocupa.
    const activos = await Pedido.count({ where: { mesa_id: pedido.mesa_id, estado: ['pendiente', 'listo', 'pendiente_pago'] }, transaction });
    if (activos === 0) {
      await Mesa.update({ estado: 'disponible' }, { where: { id: pedido.mesa_id }, transaction });
    }
  }

  // Un pago QR tiene hasta 30 minutos para confirmarse. Si el cajero cierra
  // y arquea su turno dentro de esa ventana, escribir en pedido.sesion_caja_id
  // (la sesión abierta cuando se CREÓ el pedido) corrompe a posteriori un
  // turno ya conciliado. Se redirige el asiento a la sesión que esté abierta
  // ahora en la misma sucursal. No se toca pedido.sesion_caja_id: otras
  // lecturas (reportes, historial) siguen viendo el turno original.
  const sesionDestinoId = await _sesionCajaParaAsiento(pedido, transaction);

  await LibroCaja.create({
    sesion_caja_id: sesionDestinoId, usuario_id, tipo: 'ingreso', concepto: `Venta #${pedido.id}`, monto: monto_neto, metodo_pago, referencia_id: pedido.id,
  }, { transaction });

  await SesionCaja.increment('total_ventas', { by: monto_neto, where: { id: sesionDestinoId }, transaction });

  for (const detalle of detalles) {
    if (detalle.combo_id) {
      const combo = await Combo.findByPk(detalle.combo_id, {
        include: [{ model: Producto, as: 'productos', attributes: ['id', 'stock'], through: { attributes: ['cantidad'] } }],
        transaction,
      });
      if (!combo) continue;
      for (const p of combo.productos) {
        const cantidadComponente = detalle.cantidad * p.ComboProducto.cantidad;
        if (p.stock !== null) {
          await ajustarStockSucursal({
            producto_id: p.id, sucursal_id: pedido.sucursal_id, tipo: 'venta', cantidad: cantidadComponente,
            usuario_id, nota: `Venta #${pedido.id} (combo ${combo.nombre})`, transaction,
          });
        }
        // Opciones que el cliente eligió para ESTE producto dentro del combo
        // (ver docs/superpowers/specs/2026-09-07-opciones-en-combos-design.md).
        // Antes se ignoraban acá y solo se aplicaba la receta base.
        const opcionesElegidas = detalle.id
          ? (await DetallePedidoComboOpcion.findAll({
              where: { detalle_pedido_id: detalle.id, producto_id: p.id }, transaction,
            })).map(o => o.opcion_id)
          : [];
        await _descontarInsumosPorVenta({
          producto_id: p.id, opcion_ids: opcionesElegidas, cantidadVendida: cantidadComponente, sucursal_id: pedido.sucursal_id,
          usuario_id, notaBase: `Venta #${pedido.id} (combo ${combo.nombre})`, transaction,
        });
      }
      continue;
    }
    const producto = await Producto.findByPk(detalle.producto_id, { transaction });
    if (producto && producto.stock !== null) {
      await ajustarStockSucursal({
        producto_id: detalle.producto_id, sucursal_id: pedido.sucursal_id, tipo: 'venta', cantidad: detalle.cantidad,
        usuario_id, nota: `Venta #${pedido.id}`, transaction,
      });
    }
    if (producto) {
      const opcionesElegidas = detalle.id
        ? (await DetallePedidoOpcion.findAll({ where: { detalle_pedido_id: detalle.id }, transaction })).map(o => o.opcion_id)
        : [];
      await _descontarInsumosPorVenta({
        producto_id: detalle.producto_id, opcion_ids: opcionesElegidas, cantidadVendida: detalle.cantidad,
        sucursal_id: pedido.sucursal_id, usuario_id, notaBase: `Venta #${pedido.id}`, transaction,
      });
    }
  }

  return monto_neto;
}

// Copia JSON del pedido para imprimir: las líneas de regalo de cumpleaños
// llevan el sufijo " (REGALO)". Nunca toca la instancia de Sequelize.
function _jsonParaImpresion(pedido) {
  const json = pedido.toJSON();
  for (const d of json.detalles || []) {
    if (d.es_regalo && d.producto) d.producto.nombre = `${d.producto.nombre} (REGALO)`;
    // La marca interna de líneas de regalo pasadas a cobro no va al ticket.
    if (d.nota && d.nota.includes(NOTA_AJUSTE)) d.nota = d.nota.replace(NOTA_AJUSTE, '').trim() || null;
  }
  return json;
}

async function _emitirImpresion(pedido, metodo_pago, cambio, sucursal_id, numeroOrdenDiarioOverride, { esReimpresion = false, suprimirCocina = false } = {}) {
  const cfgRows = await Configuracion.findAll({ where: { clave: ['nombre_negocio', 'simbolo_moneda', 'direccion', 'telefono', 'flujo_cocina', 'cocina_destino', 'cocina_pantalla_dedicada', 'logo'] } });
  const cfg = cfgRows.reduce((o, r) => { o[r.clave] = r.valor; return o; }, {});

  // Los llamadores normales (crearCompleta, cobrar, _confirmarPagoQr) no
  // pasan override: se recalcula en vivo, como siempre. `reimprimir` sí pasa
  // un valor explícito (el número que tenía el pedido el día que se vendió)
  // para que el ticket reimpreso salga idéntico al original.
  let numero_orden_diario = numeroOrdenDiarioOverride;
  if (numero_orden_diario === undefined) {
    const { inicio: inicioDia, fin: finDia } = _rangoDiaBolivia();
    numero_orden_diario = await Pedido.count({
      where: { creado_en: { [Op.between]: [inicioDia, finDia] }, estado: { [Op.ne]: 'cancelado' } },
    });
  }

  // El ticket de caja va solo a la sala de la caja que hizo la venta (no a
  // toda la sucursal): si hay dos cajas en la misma sucursal, cada una tiene
  // su propio agente/impresora (o celular) y no deben imprimirse tickets
  // cruzados. `modo_impresion` viaja en el payload para que el navegador que
  // hizo la venta sepa, sin otra consulta, si tiene que mandarlo al agente
  // local (física) o armar el ESC/POS y disparar RawBT (bluetooth).
  let caja_id = null;
  let modo_impresion = 'fisica';
  let ancho_papel_bluetooth = '80mm';
  let imprimirTicketCliente = true;
  if (pedido.sesion_caja_id) {
    const sesion = await SesionCaja.findByPk(pedido.sesion_caja_id, {
      attributes: ['caja_id'],
      include: [{ model: Caja, as: 'caja', attributes: ['modo_impresion', 'ancho_papel_bluetooth', 'imprimir_ticket_cliente'] }],
    });
    caja_id = sesion ? sesion.caja_id : null;
    modo_impresion = sesion?.caja?.modo_impresion || 'fisica';
    ancho_papel_bluetooth = sesion?.caja?.ancho_papel_bluetooth || '80mm';
    imprimirTicketCliente = sesion?.caja?.imprimir_ticket_cliente !== 0;
  }

  // La reimpresión manual ("Imprimir de nuevo") ignora el flag a propósito:
  // el cajero puede necesitar dar el comprobante puntualmente aunque esa
  // caja no lo imprima sola en cada venta.
  // `caja_id` viaja también DENTRO del payload (no solo como parámetro de
  // enrutamiento del socket) porque el camino principal de impresión es HTTP
  // directo del navegador a http://127.0.0.1 (ver impresionLocal.js) — ese
  // POST no pasa por las salas de socket.io, así que el agente de impresión
  // necesita el dato en el propio cuerpo para poder rechazar un ticket que
  // no le corresponde (ver agent.js). `null` en cocina compartida es
  // intencional: significa "cualquier agente de la sucursal debe imprimirlo".
  const pedidoJson = _jsonParaImpresion(pedido);
  let datosCaja = null;
  if (imprimirTicketCliente || esReimpresion) {
    datosCaja = { pedido: pedidoJson, metodo_pago, cambio, config: cfg, numero_orden_diario, modo_impresion, ancho_papel_bluetooth, caja_id };
    emitir('print:caja', datosCaja, sucursal_id, caja_id);
  }

  let datosCocina = null;
  if (cfg.flujo_cocina === 'fisico' && !suprimirCocina) {
    const cocinaPorCaja = cfg.cocina_destino === 'por_caja';
    datosCocina = { pedido: pedidoJson, config: cfg, numero_orden_diario, modo_impresion, ancho_papel_bluetooth, caja_id: cocinaPorCaja ? caja_id : null };
    if (cocinaPorCaja) {
      // Cada caja imprime su propio ticket de cocina junto con el de venta
      // — para negocios chicos sin una estación de cocina fija compartida.
      emitir('print:cocina', datosCocina, sucursal_id, caja_id);
    } else {
      // Modo por defecto: un solo destino de cocina compartido por toda la
      // sucursal, sin importar qué caja vendió.
      emitir('print:cocina', datosCocina, sucursal_id);
    }
  }

  // Se devuelve además del emit por socket para que el navegador que hizo la
  // venta pueda mandarlo directo al agente local (ver print-agent/agent.js),
  // sin depender de que el socket del agente esté conectado al servidor.
  return { caja: datosCaja, cocina: datosCocina };
}

/**
 * Genera un QR de cobro (CodePay o Banco Económico, según el modo actual)
 * para un pedido ya persistido (con su total ya calculado) y deja el pedido
 * en 'pendiente_pago' hasta que se confirme (ver consultarEstadoPagoQr /
 * procesarWebhookPagoQr).
 */
async function iniciarPagoQr(pedido, { descuento = 0, propina = 0, puntos_canjear = 0, cupon_codigo, items, usuario_id } = {}) {
  const proveedor = _proveedorQr(await _modoQr());
  _verificarProveedorConfigurado(proveedor);
  const cfgFidelidad = await _configFidelidad();

  // Todo lo que se reserva antes de pedir el QR (regalo, puntos, cupón) se
  // anota acá; si algo falla antes de que el QR quede registrado, se deshace
  // en orden inverso con las mismas funciones que usa _revertirPagoQr.
  const reservas = { regalo: false, puntos: 0, cupon: null };
  // Cada paso va por separado: si uno falla, los demás igual se intentan
  // (un cupón que no se pudo devolver no debe dejar el regalo reservado).
  const deshacerReservas = async () => {
    const pasos = [];
    if (reservas.cupon) pasos.push(['cupón', () => _devolverCuponReservado(pedido, reservas.cupon.id)]);
    if (reservas.puntos > 0) pasos.push(['puntos', () => _devolverPuntosCanjeados(pedido, reservas.puntos)]);
    if (reservas.regalo) pasos.push(['regalo', () => _devolverRegaloReservado(pedido)]);
    for (const [nombre, deshacer] of pasos) {
      try {
        await deshacer();
      } catch (e) {
        console.error(`[pago-qr] No se pudo devolver la reserva (${nombre}) del pedido ${pedido.id}:`, e);
      }
    }
  };

  try {
    // Regalo de cumpleaños (spec §5.6): igual que en _finalizarVenta, pero
    // reservado ANTES de generar el QR, porque el monto queda fijo desde ese
    // momento. No depende de fidelidad_canje_qr. El nivel se calcula con los
    // puntos actuales menos el canje en Bs que se va a reservar abajo; lo que
    // el nivel ya no cubre pasa a cobrarse (sube pedido.total). Orden de
    // locks: pedido → cliente.
    if (await DetallePedido.count({ where: { pedido_id: pedido.id, es_regalo: 1 } })) {
      let lineasCambiadas = false;
      await sequelize.transaction(async (t) => {
        const bloqueado = await Pedido.findByPk(pedido.id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!bloqueado || !['pendiente', 'listo'].includes(bloqueado.estado)) {
          throw Object.assign(new Error('El pedido no puede cobrarse'), { status: 409 });
        }
        // Otro intento de QR ya reservó el regalo de este pedido y todavía no
        // generó el QR (o no se revirtió): no se reserva dos veces.
        const enCurso = bloqueado.puntos_regalo > 0
          || await DetallePedido.count({ where: { pedido_id: pedido.id, es_regalo: 0, nota: { [Op.like]: `%${NOTA_AJUSTE}%` } }, transaction: t });
        if (enCurso) throw Object.assign(new Error('El pedido ya tiene un cobro QR en curso'), { status: 409 });

        const { puntos: puntosCanje } = await _resolverCanje(bloqueado.cliente_id, puntos_canjear, cfgFidelidad, t, 'qr');
        const regalo = await resolverRegaloAlCobrar({
          pedido: bloqueado, puntos_canjear: puntosCanje, usuario_id: usuario_id || bloqueado.usuario_id, transaction: t,
        });
        if (regalo.puntosRegalo > 0) {
          const cliente = await Cliente.findByPk(bloqueado.cliente_id, { transaction: t, lock: t.LOCK.UPDATE });
          if (!cliente || regalo.puntosRegalo + (Number(puntosCanje) || 0) > Number(cliente.puntos)) {
            throw Object.assign(new Error('El cliente no tiene suficientes puntos'), { status: 400 });
          }
          await cliente.update({ puntos: cliente.puntos - regalo.puntosRegalo }, { transaction: t });
          await bloqueado.update({ puntos_regalo: regalo.puntosRegalo }, { transaction: t });
        }
        lineasCambiadas = regalo.lineasCobradas.length > 0;
      });
      reservas.regalo = true;
      // El total (y las líneas) pueden haber cambiado con el ajuste: el
      // cupón y el monto del QR se calculan sobre lo que quedó en la BD.
      await pedido.reload();
      if (lineasCambiadas) {
        items = (await _detallesActuales(pedido.id)).map((d) => ({ producto_id: d.producto_id, cantidad: d.cantidad, precio: d.precio }));
      }
    }

    // El monto que se le cobra al cliente por CodePay queda fijo desde que se
    // genera el QR, así que el canje de puntos (si el negocio lo permite para
    // QR) se reserva ANTES de pedir el QR: se descuentan del cliente de una
    // y se guardan en el pedido. Si el pago termina fallando/expirando,
    // _revertirPagoQr los devuelve.
    let descuentoPuntos = 0;
    if (cfgFidelidad.canjeQr && pedido.cliente_id && puntos_canjear) {
      await sequelize.transaction(async (t) => {
        const { puntos, descuento: desc, cliente } = await _resolverCanje(pedido.cliente_id, puntos_canjear, cfgFidelidad, t, 'qr');
        if (cliente && puntos > 0) {
          await cliente.update({ puntos: cliente.puntos - puntos }, { transaction: t });
          await pedido.update({ puntos_canjeados: puntos }, { transaction: t });
        }
        reservas.puntos = puntos;
        descuentoPuntos = desc;
      });
    }

    // Mismo motivo que los puntos: el cupón se resuelve y se marca como usado
    // (incrementa usos_actuales) ACÁ, antes de pedir el QR — si no, dos QR
    // generados en simultáneo para el mismo cupón de un solo uso podrían
    // pasar la validación los dos. `items` refleja las líneas ya ajustadas
    // por el regalo (un cupón por producto ve las que pasaron a cobrarse).
    let descuentoCupon = 0;
    if (cupon_codigo) {
      await sequelize.transaction(async (t) => {
        const { cupon, descuento: desc } = await _resolverCupon(cupon_codigo, parseFloat(pedido.total) - parseFloat(descuento), pedido.cliente_id, t, items);
        await cupon.update({ usos_actuales: cupon.usos_actuales + 1, usado_en: new Date() }, { transaction: t });
        await pedido.update({ cupon_id: cupon.id, descuento_cupon: desc }, { transaction: t });
        reservas.cupon = cupon;
        descuentoCupon = desc;
      });
    }

    const estadoPrevio = pedido.estado;
    const monto_neto = Math.max(0, parseFloat(pedido.total) - parseFloat(descuento) - descuentoPuntos - descuentoCupon + parseFloat(propina));
    const intentosPrevios = await PagoQr.count({ where: { pedido_id: pedido.id } });
    const order_id = `pedido_${pedido.id}_${intentosPrevios + 1}`;
    const expires_at = new Date(Date.now() + 30 * 60 * 1000);

    const cfg = await Configuracion.findOne({ where: { clave: 'nombre_negocio' } });
    const description = ((cfg && cfg.valor) || 'Venta').replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) || 'Venta';

    const respuesta = await qrProveedores.obtener(proveedor).generar({
      order_id, monto: monto_neto, descripcion: description, expires_at, sucursal_id: pedido.sucursal_id,
    });

    await sequelize.transaction(async (t) => {
      await PagoQr.create({
        pedido_id: pedido.id, sucursal_id: pedido.sucursal_id, order_id, proveedor,
        tx_id: respuesta.tx_id, estado: 'pendiente', estado_previo: estadoPrevio,
        monto_neto, comision: respuesta.comision, monto_total: respuesta.monto_total,
        qr_code: respuesta.qr_code, expires_at,
      }, { transaction: t });

      await pedido.update({ estado: 'pendiente_pago', metodo_pago: 'qr', qr_tipo: proveedor, descuento, propina }, { transaction: t });
    });

    return {
      qr_code: respuesta.qr_code, tx_id: respuesta.tx_id, expires_at,
      monto_neto, comision: respuesta.comision, monto_total: respuesta.monto_total,
    };
  } catch (err) {
    await deshacerReservas();
    throw err;
  }
}

// Devuelve el regalo reservado por iniciarPagoQr cuando el QR no llegó a
// generarse — misma lógica (revertirRegalo) que usa _revertirPagoQr.
async function _devolverRegaloReservado(pedido) {
  await sequelize.transaction(async (t) => {
    const bloqueado = await Pedido.findByPk(pedido.id, { transaction: t, lock: t.LOCK.UPDATE });
    // Si mientras tanto el pedido se cobró por otro medio, el regalo ya es de
    // esa venta: no se toca.
    if (bloqueado && ['pendiente', 'listo'].includes(bloqueado.estado)) await revertirRegalo({ pedido: bloqueado, transaction: t });
  });
}

// Devuelve al cliente los puntos reservados para un intento de pago QR que
// no llegó a generarse (o que falló/expiró/fue rechazado) — usado por
// iniciarPagoQr (si el propio generarQr falla) y por _revertirPagoQr.
async function _devolverPuntosCanjeados(pedido, puntos) {
  await sequelize.transaction(async (t) => {
    const cliente = await Cliente.findByPk(pedido.cliente_id, { transaction: t, lock: t.LOCK.UPDATE });
    if (cliente) await cliente.update({ puntos: cliente.puntos + puntos }, { transaction: t });
    await Pedido.update({ puntos_canjeados: 0 }, { where: { id: pedido.id }, transaction: t });
  });
}

// Devuelve el uso reservado de un cupón para un intento de pago QR que no
// llegó a generarse (o que falló/expiró/fue rechazado) — mismo rol que
// _devolverPuntosCanjeados pero para el contador usos_actuales del cupón.
async function _devolverCuponReservado(pedido, cupon_id) {
  await sequelize.transaction(async (t) => {
    const cupon = await Cupon.findByPk(cupon_id, { transaction: t, lock: t.LOCK.UPDATE });
    if (cupon) await cupon.update({ usos_actuales: Math.max(0, cupon.usos_actuales - 1) }, { transaction: t });
    await Pedido.update({ cupon_id: null, descuento_cupon: 0 }, { where: { id: pedido.id }, transaction: t });
  });
}

async function _revertirPagoQr(pagoQrInicial, nuevoEstado) {
  await sequelize.transaction(async (t) => {
    const pagoQr = await PagoQr.findByPk(pagoQrInicial.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!pagoQr || pagoQr.estado !== 'pendiente') return; // ya resuelto por otra llamada concurrente
    await pagoQr.update({ estado: nuevoEstado }, { transaction: t });

    // Orden de locks: pedido → cliente → cupón (el mismo que _finalizarVenta).
    const pedido = await Pedido.findByPk(pagoQr.pedido_id, { transaction: t, lock: t.LOCK.UPDATE });
    if (pedido && pedido.puntos_canjeados > 0) {
      const cliente = await Cliente.findByPk(pedido.cliente_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (cliente) await cliente.update({ puntos: cliente.puntos + pedido.puntos_canjeados }, { transaction: t });
    }
    // Regalo de cumpleaños reservado al generar el QR: vuelven los puntos, se
    // libera el canje del año y las líneas ajustadas vuelven a ser regalo.
    if (pedido) await revertirRegalo({ pedido, transaction: t });
    if (pedido && pedido.cupon_id) {
      const cupon = await Cupon.findByPk(pedido.cupon_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (cupon) await cupon.update({ usos_actuales: Math.max(0, cupon.usos_actuales - 1) }, { transaction: t });
    }
    // Un pedido de autoservicio NO puede volver a su estado_previo: ese
    // estado es 'pendiente', que es una cola de cocina real (ver
    // listarCocina). Un pago abandonado/vencido se convertiría en un ticket
    // fantasma de comida que nadie pagó, y además dejaría la sesión de mesa
    // abierta para siempre (la mesa queda "ocupada" y bloqueada para todo
    // pedido futuro, de staff o autoservicio). Se cancela y se libera la
    // mesa con el mismo criterio que cancelar(). El flujo de staff sí vuelve
    // a estado_previo: ahí el pedido ya existía en cocina antes del intento
    // de cobro y el mozo sigue atendiendo la mesa.
    const esAutoservicio = pedido && pedido.origen === 'autoservicio';
    const cambiosPedido = { estado: esAutoservicio ? 'cancelado' : pagoQr.estado_previo, puntos_canjeados: 0, cupon_id: null, descuento_cupon: 0 };
    if (esAutoservicio) cambiosPedido.estado_cocina = null;
    await Pedido.update(
      cambiosPedido,
      { where: { id: pagoQr.pedido_id }, transaction: t }
    );

    // Libera mesa.estado (mapa visual) si esta era la última orden pendiente,
    // pero NO cierra la sesión de autoservicio — que un pago se haya
    // abandonado no significa que la mesa se desocupó; el cliente puede
    // seguir sentado e intentar pedir de nuevo. La sesión solo la cierra el
    // staff a mano.
    if (esAutoservicio && pedido.tipo !== 'llevar' && pedido.mesa_id) {
      const activos = await Pedido.count({
        where: { mesa_id: pedido.mesa_id, estado: ['pendiente', 'listo', 'pendiente_pago'] },
        transaction: t,
      });
      if (activos === 0) {
        await Mesa.update({ estado: 'disponible' }, { where: { id: pedido.mesa_id }, transaction: t });
      }
    }
  });
}

// Cierra un QR que el sistema da por cancelado/vencido sin perder un pago
// que el cliente ya hizo. CodePay revierte directo (como siempre); con el
// Banco Económico primero se anula el QR en el banco y, si el banco no deja,
// se consulta su estado: si ya está pagado se confirma la venta. Si sigue
// pendiente se deja como está (el job reintenta), salvo que ya haya pasado
// el dueDate (fin del día en La Paz): ahí el banco ya no acepta pagos de
// ese QR y se revierte como 'expirado' para que nada quede colgado — salvo
// que el banco registre un pago que no coincide ('pagado_no_coincide'): eso
// nunca se revierte. Nunca lanza por errores de red con el banco.
async function _resolverQrNoPagado(pagoQr, nuevoEstado, { manual = false } = {}) {
  if (pagoQr.proveedor !== 'baneco') {
    await _revertirPagoQr(pagoQr, nuevoEstado);
    return 'revertido';
  }
  const proveedor = qrProveedores.obtener('baneco');

  let anulacion;
  try {
    anulacion = await proveedor.anular(pagoQr);
  } catch (err) {
    anulacion = { ok: false, mensaje: err.message };
  }
  if (anulacion && anulacion.ok) {
    await _revertirPagoQr(pagoQr, nuevoEstado);
    return 'revertido';
  }

  let estado;
  try {
    ({ estado } = await proveedor.consultar(pagoQr));
  } catch (err) {
    estado = 'pendiente';
  }
  if (estado === 'completado') {
    await _confirmarPagoQr(pagoQr);
    return 'confirmado';
  }
  if (estado === 'anulado') {
    await _revertirPagoQr(pagoQr, nuevoEstado);
    return 'revertido';
  }
  // El banco registra un pago que no coincide (monto/moneda/QR): la plata
  // puede estar en la cuenta, así que NUNCA se revierte, ni pasado el
  // dueDate. Queda pendiente para revisión manual (se loguea en cada pasada).
  if (estado === 'pagado_no_coincide') {
    console.error(
      `[baneco] QR ${pagoQr.tx_id} (pedido ${pagoQr.pedido_id}) tiene un pago que no coincide;`
      + ' no se revierte, queda pendiente para revisión.',
    );
    return 'pagado_no_coincide';
  }
  if (qrProveedores.fechaLaPaz(new Date()) > qrProveedores.fechaLaPaz(new Date(pagoQr.expires_at))) {
    console.warn(
      `[baneco] QR ${pagoQr.tx_id} (pedido ${pagoQr.pedido_id}) pasó su dueDate sin poder anularse`
      + ` (${manual ? 'cancelación manual' : 'vencimiento'}; anular: ${anulacion?.mensaje ?? 'sin respuesta'});`
      + ' se revierte como expirado.',
    );
    await _revertirPagoQr(pagoQr, 'expirado');
    return 'revertido';
  }
  return 'pendiente';
}

// Barre pagos QR vencidos sin depender de que alguien esté consultando su
// estado activamente (ver backend/src/jobs/expirarPagosQr.job.js) — mismo
// camino que usa consultarEstadoPagoQr cuando detecta un vencido al pollear.
// Un QR del banco que no se pudo anular y sigue pendiente no cuenta: se
// reintenta en la próxima pasada.
async function revertirPagosQrVencidos() {
  const vencidos = await PagoQr.findAll({ where: { estado: 'pendiente', expires_at: { [Op.lt]: new Date() } } });
  let revertidos = 0;
  for (const pagoQr of vencidos) {
    // Un pago que falla (p. ej. al confirmar una venta ya pagada en el
    // banco) no debe frenar la pasada: se registra y se sigue con el resto;
    // queda pendiente y se reintenta en la próxima pasada.
    try {
      const resultado = await _resolverQrNoPagado(pagoQr, 'expirado', { manual: false });
      if (resultado === 'revertido') revertidos++;
    } catch (err) {
      console.error(`[pagos-qr] No se pudo resolver el pago QR vencido ${pagoQr.id} (pedido ${pagoQr.pedido_id}):`, err);
    }
  }
  return { revertidos };
}

async function _confirmarPagoQr(pagoQrInicial) {
  const pedidoId = await sequelize.transaction(async (t) => {
    const pagoQr = await PagoQr.findByPk(pagoQrInicial.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!pagoQr || pagoQr.estado !== 'pendiente') return null; // ya resuelto por otra llamada concurrente

    const pedido = await Pedido.findByPk(pagoQr.pedido_id, { include: INCLUDE_PEDIDO_COMPLETO, transaction: t });
    const detalles = pedido.detalles.map((d) => ({ id: d.id, producto_id: d.producto_id, combo_id: d.combo_id, cantidad: d.cantidad }));

    await _finalizarVenta({
      pedido, detalles, metodo_pago: 'qr', monto_recibido: pagoQr.monto_neto,
      descuento: pedido.descuento, propina: pedido.propina, usuario_id: pedido.usuario_id,
      canjeYaReservado: true,
    }, t);
    await pagoQr.update({ estado: 'completado' }, { transaction: t });
    // Un pago QR de autoservicio se confirma ANTES de que la comida se
    // prepare (es el pago del pedido recién hecho, no el cierre de una
    // cuenta abierta) — limpiar estado_cocina acá lo ocultaría de Cocina
    // antes de que se cocine, reproduciendo el bug original para ese
    // flujo. Para staff (una mesa que ya estaba en curso y se cobra por
    // QR), este SÍ es el evento de "ya se pagó, sale de cocina".
    if (pedido.origen !== 'autoservicio') {
      await Pedido.update({ estado_cocina: null }, { where: { id: pedido.id }, transaction: t });
    }
    return pedido.id;
  });

  if (!pedidoId) return null;

  const completado = await obtener(pedidoId);
  emitir('restaurante:actualizar', { tipo: 'pedido_cobrado' }, completado.sucursal_id);
  if (completado.origen === 'autoservicio') {
    emitir('restaurante:autoservicio_confirmado', {
      pedido_id: completado.id,
      mesa: completado.mesa?.nombre ?? null,
      monto: parseFloat(completado.total),
    }, completado.sucursal_id);
  }
  await _emitirImpresion(completado, 'qr', 0, completado.sucursal_id);
  return completado;
}

async function consultarEstadoPagoQr(pedido_id, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);

  const pagoQr = await PagoQr.findOne({ where: { pedido_id }, order: [['id', 'DESC']] });
  if (!pagoQr) throw Object.assign(new Error('No hay un pago QR para este pedido'), { status: 404 });

  // El webhook de CodePay puede confirmar/revertir el pago entre un poll y
  // el siguiente — si ya se resolvió (por el webhook), se devuelve directo
  // en vez de volver a filtrar por estado 'pendiente' (que ya no matchea y
  // antes producía un 404 acá, dejando el modal de cobro esperando
  // indefinidamente aunque el pago ya estuviera confirmado).
  if (pagoQr.estado !== 'pendiente') {
    return { estado: pagoQr.estado, pedido: await obtener(pedido_id) };
  }

  const estado = await _resolverPagoQrPendiente(pagoQr);
  return { estado, pedido: await obtener(pedido_id) };
}

// Resolución de un PagoQr pendiente: vencimiento, o consulta al proveedor con
// el que se generó el QR (aunque el modo del negocio haya cambiado mientras
// estaba abierto) y confirmación/reversión según su respuesta. Devuelve el
// estado resultante. Compartida por el poll y por el aviso del banco.
async function _resolverPagoQrPendiente(pagoQr) {
  if (new Date() > pagoQr.expires_at) {
    // Se relee el estado: con el banco puede quedar pendiente (no se pudo
    // anular), completado (ya estaba pagado) o expirado.
    await _resolverQrNoPagado(pagoQr, 'expirado', { manual: false });
    await pagoQr.reload();
    return pagoQr.estado;
  }

  const { estado } = await qrProveedores.obtener(pagoQr.proveedor || 'codepay').consultar(pagoQr);

  if (estado === 'completado') {
    await _confirmarPagoQr(pagoQr);
    return 'completado';
  }
  if (estado === 'fallido') {
    await _revertirPagoQr(pagoQr, 'fallido');
    return 'fallido';
  }
  // QR anulado en el banco: ya no se puede pagar, se revierte como cancelado.
  if (estado === 'anulado') {
    await _revertirPagoQr(pagoQr, 'cancelado');
    return 'cancelado';
  }
  // 'pagado_no_coincide' no confirma ni revierte: al cliente le llega
  // 'pendiente' (no se expone un estado nuevo al frontend).
  return 'pendiente';
}

/**
 * Aviso de pago del Banco Económico. El banco no firma el aviso, así que el
 * body no es de fiar: solo identifica el QR y se guarda como rastro. El estado
 * real se le pregunta al banco (misma resolución que el poll). Idempotente.
 */
async function procesarAvisoPagoBaneco(body) {
  const qrId = body?.payment?.qrId;
  if (!qrId || typeof qrId !== 'string') return;

  const pagoQr = await PagoQr.findOne({ where: { tx_id: qrId, proveedor: 'baneco' } });
  if (!pagoQr || pagoQr.estado !== 'pendiente') return;

  await pagoQr.update({ datos_webhook: body });
  await _resolverPagoQrPendiente(pagoQr);
}

async function cancelarPagoQr(pedido_id, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);

  const pagoQr = await PagoQr.findOne({ where: { pedido_id, estado: 'pendiente' }, order: [['id', 'DESC']] });
  if (!pagoQr) throw Object.assign(new Error('No hay un pago QR pendiente para este pedido'), { status: 404 });

  const resultado = await _resolverQrNoPagado(pagoQr, 'cancelado', { manual: true });
  if (resultado === 'pagado_no_coincide') {
    throw Object.assign(
      new Error('El banco registra un pago que no coincide con el cobro. Verifica el comprobante antes de cancelar.'),
      { status: 409 },
    );
  }
  if (resultado === 'pendiente') {
    throw Object.assign(new Error('No se pudo anular el QR en el banco. Intenta de nuevo en unos segundos.'), { status: 502 });
  }
  return obtener(pedido_id);
}

/** Usado por el endpoint de webhook (Task 4). Idempotente. */
async function procesarWebhookPagoQr({ event, order_id }) {
  const pagoQr = await PagoQr.findOne({ where: { order_id } });
  if (!pagoQr || pagoQr.estado !== 'pendiente') return;

  if (event === 'payment.completed') {
    await _confirmarPagoQr(pagoQr);
  } else if (event === 'payment.failed') {
    await _revertirPagoQr(pagoQr, 'fallido');
  }
}

async function crearCompleta({ tipo, mesa_id, nombre_cliente, documento_cliente, tipo_documento, notas, items, metodo_pago, monto_recibido, descuento = 0, propina = 0, sesion_caja_id, usuario_id, cliente_id, puntos_canjear = 0, cupon_codigo, mesa_sesion_id = null, origen = 'staff', direccion_entrega = null, telefono_cliente = null, origen_app = null, qr_confirmado = false, aplicar_regalo_cumple = false, regalo_opcion_producto_id = null }) {
  if (!sesion_caja_id) {
    throw Object.assign(new Error('No hay caja abierta. Abre la caja antes de crear una orden.'), { status: 409 });
  }
  const sesionActiva = await SesionCaja.findByPk(sesion_caja_id);
  if (!sesionActiva || sesionActiva.estado !== 'abierta') {
    throw Object.assign(new Error('La sesión de caja no está abierta.'), { status: 409 });
  }
  const sucursal_id = sesionActiva.sucursal_id;

  if (!items || items.length === 0) {
    throw Object.assign(new Error('El pedido no tiene productos'), { status: 409 });
  }

  const productos = [];
  for (const item of items) {
    if (item.combo_id) {
      const combo = await Combo.findByPk(item.combo_id);
      if (!combo || combo.sucursal_id !== sucursal_id) throw Object.assign(new Error('Combo no encontrado'), { status: 404 });
      if (!combo.activo || !estaActivoHoy(combo)) {
        throw Object.assign(new Error(`El combo "${combo.nombre}" no está disponible`), { status: 409 });
      }
      const opcionesPorProducto = await _validarOpcionesCombo(item.combo_id, item.opciones_por_producto);
      const extraCombo = await _extraPorOpciones(opcionesPorProducto.flatMap((o) => o.opcion_ids || []), sucursal_id);
      const linea = { cantidad: item.cantidad ?? 1, precio: parseFloat(combo.precio) + extraCombo, peso: null };
      productos.push({ item, combo, linea, opcionesPorProducto });
      continue;
    }
    const producto = await Producto.findByPk(item.producto_id);
    if (!producto || producto.sucursal_id !== sucursal_id) throw Object.assign(new Error('Producto no encontrado'), { status: 404 });
    if (!producto.activo || !producto.es_vendible) throw Object.assign(new Error('Producto no disponible'), { status: 409 });
    if (!producto.disponible_hoy) throw Object.assign(new Error(`"${producto.nombre}" no está disponible hoy`), { status: 409 });
    const extra = await _extraPorOpciones(item.opcion_ids, sucursal_id);
    const precioBase = await _precioConPromocion(producto);
    const linea = _datosLinea(item, producto, precioBase, extra);
    productos.push({ item, producto, linea });
  }

  let mesa = null;
  if (tipo === 'mesa') {
    if (!mesa_id) throw Object.assign(new Error('mesa_id es requerido'), { status: 400 });
    mesa = await Mesa.findByPk(mesa_id);
    if (!mesa) throw Object.assign(new Error('Mesa no encontrada'), { status: 404 });
    if (!mesa_sesion_id && mesa.estado !== 'disponible') {
      throw Object.assign(new Error('Mesa ya ocupada'), { status: 409 });
    }
  } else if (tipo === 'delivery') {
    if (!direccion_entrega) throw Object.assign(new Error('direccion_entrega es requerida para pedidos de delivery'), { status: 400 });
  } else if (tipo !== 'llevar') {
    throw Object.assign(new Error("tipo debe ser 'mesa', 'llevar' o 'delivery'"), { status: 400 });
  }

  const cfgFidelidad = await _configFidelidad();
  const { puntos: puntosEfectivos, descuento: descuentoPuntos } = await _resolverCanje(cliente_id, puntos_canjear, cfgFidelidad, null, metodo_pago);

  // Venta rápida: el frontend manda el flag solo si mostró el aviso del
  // regalo. Si ya no está disponible se ignora (sin error). Las líneas van a
  // Bs 0 y el cobro las resuelve como cualquier pedido (_finalizarVenta).
  // Un nivel con grupo para elegir sin una opción válida también se ignora.
  let conRegalo = false;
  if (aplicar_regalo_cumple && cliente_id) {
    const r = await regaloDisponible({ cliente_id, sucursal_id, puntos_canjear: puntosEfectivos });
    const lineasRegalo = r.disponible ? _lineasDelRegalo(r.nivel, regalo_opcion_producto_id) : null;
    if (lineasRegalo) {
      conRegalo = true;
      for (const prod of lineasRegalo) {
        productos.push({ item: { producto_id: prod.producto_id }, linea: { cantidad: prod.cantidad, precio: 0, peso: null }, esRegalo: true });
      }
    }
  }

  const total = productos.reduce((sum, { linea }) => sum + linea.cantidad * linea.precio, 0);
  const itemsCupon = productos.map(({ item, combo, linea }) => ({ producto_id: combo ? null : item.producto_id, cantidad: linea.cantidad, precio: linea.precio }));
  const { descuento: descuentoCupon } = await _resolverCupon(cupon_codigo, total - parseFloat(descuento), cliente_id, undefined, itemsCupon);
  const monto_neto = Math.max(0, total - parseFloat(descuento) - descuentoPuntos - descuentoCupon + parseFloat(propina));

  if (metodo_pago === 'efectivo' && _montoInsuficiente(monto_recibido, monto_neto)) {
    throw Object.assign(new Error('Monto recibido insuficiente'), { status: 400 });
  }

  // QR propio (modo manual): el cajero ya vio el comprobante antes de enviar,
  // así que se completa directo como efectivo. Solo para ventas del staff —
  // el autoservicio no tiene quién verifique y sigue con QR dinámico
  // (CodePay, o el banco si el modo es 'baneco').
  const modoQr = metodo_pago === 'qr' ? await _modoQr() : null;
  const qrManual = metodo_pago === 'qr' && origen === 'staff' && modoQr === 'manual';
  const qrCodepay = metodo_pago === 'qr' && !qrManual;
  if (qrManual && !qr_confirmado) throw _errorQrSinConfirmar();
  // Sin credenciales del banco: se corta antes de crear el pedido.
  if (qrCodepay) _verificarProveedorConfigurado(_proveedorQr(modoQr));

  const numero_llevar = (tipo === 'llevar' || tipo === 'delivery') ? await _siguienteNumeroLlevar() : null;
  const estadoInicial = (qrCodepay || metodo_pago === 'diferido') ? 'pendiente' : 'completado';
  const estado_cocina = await _estadoCocinaInicial();

  const pedidoId = await sequelize.transaction(async (t) => {
    const pedido = await Pedido.create({
      mesa_id: tipo === 'mesa' ? mesa_id : null,
      mesa_sesion_id: tipo === 'mesa' ? mesa_sesion_id : null,
      tipo, origen, origen_app, numero_llevar, usuario_id, cliente_id: cliente_id || null, sesion_caja_id, sucursal_id, notas,
      estado: estadoInicial, estado_cocina, total, descuento, propina, metodo_pago: 'efectivo',
      nombre_cliente: nombre_cliente || (tipo === 'mesa' ? 'Público General' : 'Cliente'),
      documento_cliente,
      telefono_cliente,
      direccion_entrega: tipo === 'delivery' ? direccion_entrega : null,
      tipo_documento: tipo_documento || 'Ticket',
    }, { transaction: t });

    const detalles = [];
    for (const { item, combo, linea, opcionesPorProducto, esRegalo } of productos) {
      const detallePedido = await DetallePedido.create({
        pedido_id: pedido.id,
        producto_id: combo ? null : item.producto_id,
        combo_id: combo ? item.combo_id : null,
        cantidad: linea.cantidad, precio: linea.precio, peso: linea.peso, nota: item.nota,
        es_regalo: esRegalo ? 1 : 0,
      }, { transaction: t });
      if (!combo && item.opcion_ids?.length) {
        await DetallePedidoOpcion.bulkCreate(
          item.opcion_ids.map(opcion_id => ({ detalle_pedido_id: detallePedido.id, opcion_id })),
          { transaction: t },
        );
      }
      if (combo && opcionesPorProducto?.length) {
        const filas = opcionesPorProducto.flatMap((o) =>
          (o.opcion_ids || []).map((opcion_id) => ({ detalle_pedido_id: detallePedido.id, producto_id: o.producto_id, opcion_id }))
        );
        if (filas.length) await DetallePedidoComboOpcion.bulkCreate(filas, { transaction: t });
      }
      detalles.push({ id: detallePedido.id, producto_id: combo ? null : item.producto_id, combo_id: combo ? item.combo_id : null, cantidad: linea.cantidad, precio: linea.precio });
    }

    if (!qrCodepay && metodo_pago !== 'diferido') {
      await _finalizarVenta({
        pedido, detalles, metodo_pago, monto_recibido, descuento, propina, usuario_id, puntos_canjear, cupon_codigo, qrManual,
        // QR propio: el comprobante es por el total que vio el cajero.
        regaloTotalEsperado: conRegalo && qrManual ? total : null,
      }, t);
    }

    return pedido.id;
  });

  if (qrCodepay) {
    const pedidoPendiente = await Pedido.findByPk(pedidoId);
    const pago_qr = await iniciarPagoQr(pedidoPendiente, { descuento, propina, puntos_canjear, cupon_codigo, items: itemsCupon, usuario_id });
    emitir('restaurante:actualizar', { tipo: 'pedido_nuevo' }, sucursal_id);
    return { pedido: await obtener(pedidoId), pago_qr };
  }

  if (metodo_pago === 'diferido') {
    const creado = await obtener(pedidoId);
    emitir('restaurante:actualizar', { tipo: 'pedido_nuevo' }, sucursal_id);
    // A diferencia del QR pendiente (que espera confirmación de pago antes de
    // imprimir), acá la comida hay que empezar a prepararla ya — el cobro
    // llega después, al entregar — así que se imprime cocina (y el ticket de
    // cliente, si la caja no lo desactivó) de una.
    const datos_impresion = await _emitirImpresion(creado, metodo_pago, 0, sucursal_id);
    return { ...creado.toJSON(), datos_impresion };
  }

  const creado = await obtener(pedidoId);
  emitir('restaurante:actualizar', { tipo: 'pedido_cobrado' }, sucursal_id);
  const datos_impresion = await _emitirImpresion(creado, metodo_pago, parseFloat(monto_recibido || monto_neto) - monto_neto, sucursal_id);
  return { ...creado.toJSON(), datos_impresion };
}

async function agregarItem(pedido_id, { producto_id, combo_id, cantidad = 1, nota, peso, opcion_ids, opciones_por_producto }, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (pedido.estado !== 'pendiente') throw Object.assign(new Error('El pedido no está pendiente'), { status: 409 });

  if (combo_id) {
    const combo = await Combo.findByPk(combo_id);
    if (!combo || combo.sucursal_id !== pedido.sucursal_id) throw Object.assign(new Error('Combo no encontrado'), { status: 404 });
    if (!combo.activo || !estaActivoHoy(combo)) {
      throw Object.assign(new Error(`El combo "${combo.nombre}" no está disponible`), { status: 409 });
    }
    const opcionesPorProductoValidadas = await _validarOpcionesCombo(combo_id, opciones_por_producto);
    const extraCombo = await _extraPorOpciones(opcionesPorProductoValidadas.flatMap((o) => o.opcion_ids || []), pedido.sucursal_id);
    const item = await DetallePedido.create({
      pedido_id, combo_id, producto_id: null, cantidad, precio: parseFloat(combo.precio) + extraCombo, peso: null, nota,
    });
    if (opcionesPorProductoValidadas.length) {
      const filas = opcionesPorProductoValidadas.flatMap((o) =>
        (o.opcion_ids || []).map((opcion_id) => ({ detalle_pedido_id: item.id, producto_id: o.producto_id, opcion_id }))
      );
      if (filas.length) await DetallePedidoComboOpcion.bulkCreate(filas);
    }
    await _recalcularTotal(pedido_id);
    if (pedido.estado_cocina === 'listo') {
      await pedido.update({ estado_cocina: 'pendiente' });
    }
    emitir('restaurante:actualizar', { tipo: 'pedido_items' });
    return item;
  }

  const producto = await Producto.findByPk(producto_id);
  if (!producto || producto.sucursal_id !== pedido.sucursal_id) throw Object.assign(new Error('Producto no encontrado'), { status: 404 });
  if (!producto.activo || !producto.es_vendible) throw Object.assign(new Error('Producto no disponible'), { status: 409 });
  if (!producto.disponible_hoy) throw Object.assign(new Error(`"${producto.nombre}" no está disponible hoy`), { status: 409 });

  const extra = await _extraPorOpciones(opcion_ids, pedido.sucursal_id);
  const precioBase = await _precioConPromocion(producto);
  const linea = _datosLinea({ cantidad, peso }, producto, precioBase, extra);

  const item = await DetallePedido.create({
    pedido_id,
    producto_id,
    cantidad: linea.cantidad,
    precio: linea.precio,
    peso: linea.peso,
    nota,
  });

  if (opcion_ids?.length) {
    await DetallePedidoOpcion.bulkCreate(opcion_ids.map(opcion_id => ({ detalle_pedido_id: item.id, opcion_id })));
  }

  await _recalcularTotal(pedido_id);
  if (pedido.estado_cocina === 'listo') {
    await pedido.update({ estado_cocina: 'pendiente' });
  }
  emitir('restaurante:actualizar', { tipo: 'pedido_items' });
  return item;
}

const MSG_LINEA_REGALO = 'Las líneas de regalo solo se quitan con "Quitar regalo"';

async function asignarCliente(pedido_id, cliente_id, alcance) {
  const cliente = await Cliente.findByPk(cliente_id);
  if (!cliente) throw Object.assign(new Error('Cliente no encontrado'), { status: 404 });

  // Igual que aplicar/quitar el regalo: el estado se comprueba con el pedido
  // bloqueado, así un cobro en paralelo no ve las líneas de regalo a medias.
  const cambiado = await sequelize.transaction(async (transaction) => {
    const pedido = await _bloquearPedidoEditable(pedido_id, alcance, transaction);
    if (pedido.cliente_id === cliente.id) return false;
    await DetallePedido.destroy({ where: { pedido_id, es_regalo: 1 }, transaction });
    await pedido.update({ cliente_id: cliente.id }, { transaction });
    return true;
  });
  if (!cambiado) return obtener(pedido_id);
  await _recalcularTotal(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_items' });
  return obtener(pedido_id);
}

function _mensajeRegaloNoDisponible(r) {
  switch (r.motivo) {
    case 'inactivo': return 'El regalo de cumpleaños no está activo';
    case 'sin_fecha_nacimiento': return 'El cliente no tiene fecha de nacimiento registrada';
    case 'fuera_de_ventana': return 'El cliente no está en su ventana de cumpleaños';
    case 'ya_canjeado': return 'El cliente ya canjeó su regalo de cumpleaños este año';
    case 'sin_nivel': return 'Los puntos del cliente no alcanzan para ningún nivel de regalo';
    case 'producto_no_disponible':
      return `Productos del regalo no disponibles: ${(r.faltantes || []).join(', ')}`;
    default: return 'El regalo de cumpleaños no está disponible';
  }
}

async function _bloquearPedidoEditable(pedido_id, alcance, transaction) {
  const pedido = await Pedido.findByPk(pedido_id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (!['pendiente', 'listo'].includes(pedido.estado)) {
    throw Object.assign(new Error('El pedido no admite cambios'), { status: 409 });
  }
  return pedido;
}

// Opción del grupo para elegir que corresponde a `opcionId`. Sin grupo no hay
// nada que elegir ({ opcion: null }). Con grupo: `motivo: 'sin_opcion'` si no
// vino el id, `'opcion_invalida'` si no es una opción vendible hoy.
function _opcionElegida(nivel, opcionId) {
  const opciones = nivel.opciones || [];
  if (!opciones.length) return { opcion: null };
  if (opcionId === undefined || opcionId === null || opcionId === '') return { motivo: 'sin_opcion' };
  const id = Number(opcionId);
  const opcion = opciones.find((o) => o.disponible && o.producto_id === id);
  return opcion ? { opcion } : { motivo: 'opcion_invalida' };
}

// Productos a crear como regalo: los fijos más la opción elegida (si hay
// grupo). null si el nivel tiene grupo y no hay una opción válida.
function _lineasDelRegalo(nivel, opcionId) {
  const { opcion, motivo } = _opcionElegida(nivel, opcionId);
  if (motivo) return null;
  return opcion ? [...nivel.productos, opcion] : nivel.productos;
}

async function aplicarRegaloCumple(pedido_id, { opcion_producto_id } = {}, alcance) {
  const pedido = await sequelize.transaction(async (transaction) => {
    const p = await _bloquearPedidoEditable(pedido_id, alcance, transaction);
    if (!p.cliente_id) throw Object.assign(new Error('El pedido no tiene cliente'), { status: 400 });
    const existentes = await DetallePedido.count({ where: { pedido_id, es_regalo: 1 }, transaction });
    if (existentes) throw Object.assign(new Error('El pedido ya tiene un regalo aplicado'), { status: 409 });
    const r = await regaloDisponible({ cliente_id: p.cliente_id, sucursal_id: p.sucursal_id, puntos_canjear: 0, transaction });
    if (!r.disponible) throw Object.assign(new Error(_mensajeRegaloNoDisponible(r)), { status: 409 });
    const { motivo } = _opcionElegida(r.nivel, opcion_producto_id);
    if (motivo === 'sin_opcion') throw Object.assign(new Error('Elige una opción del regalo'), { status: 400 });
    if (motivo) throw Object.assign(new Error('Esa opción no está disponible en el regalo'), { status: 400 });
    for (const prod of _lineasDelRegalo(r.nivel, opcion_producto_id)) {
      await DetallePedido.create({
        pedido_id, producto_id: prod.producto_id, cantidad: prod.cantidad, precio: 0, es_regalo: 1,
      }, { transaction });
    }
    return p;
  });

  await _recalcularTotal(pedido_id);
  if (pedido.estado_cocina === 'listo') await pedido.update({ estado_cocina: 'pendiente' });
  emitir('restaurante:actualizar', { tipo: 'pedido_items' });
  return obtener(pedido_id);
}

async function quitarRegaloCumple(pedido_id, alcance) {
  await sequelize.transaction(async (transaction) => {
    await _bloquearPedidoEditable(pedido_id, alcance, transaction);
    const borradas = await DetallePedido.destroy({ where: { pedido_id, es_regalo: 1 }, transaction });
    if (!borradas) throw Object.assign(new Error('El pedido no tiene regalo'), { status: 409 });
  });
  await _recalcularTotal(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_items' });
  return obtener(pedido_id);
}

async function actualizarItem(pedido_id, item_id, { cantidad, nota, estado, peso }, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  const item = await DetallePedido.findOne({ where: { id: item_id, pedido_id } });
  if (!item) throw Object.assign(new Error('Item no encontrado'), { status: 404 });
  if (item.es_regalo) throw Object.assign(new Error(MSG_LINEA_REGALO), { status: 409 });

  if (item.peso !== null && peso !== undefined) {
    const producto = await Producto.findByPk(item.producto_id);
    const precioBase = await _precioConPromocion(producto);
    const linea = _datosLinea({ peso }, producto, precioBase);
    await item.update({ peso: linea.peso, precio: linea.precio, nota, estado });
  } else {
    await item.update({ cantidad, nota, estado });
  }

  await _recalcularTotal(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_items' });
  return item;
}

async function eliminarItem(pedido_id, item_id, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (pedido.estado !== 'pendiente') throw Object.assign(new Error('Pedido no modificable'), { status: 409 });
  const item = await DetallePedido.findOne({ where: { id: item_id, pedido_id } });
  if (!item) throw Object.assign(new Error('Item no encontrado'), { status: 404 });
  if (item.es_regalo) throw Object.assign(new Error(MSG_LINEA_REGALO), { status: 409 });
  await item.destroy();
  await _recalcularTotal(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_items' });
}

async function cobrar(pedido_id, usuario_id, { metodo_pago, monto_recibido, descuento = 0, propina = 0, cliente_id, puntos_canjear = 0, cupon_codigo, qr_confirmado = false, total_esperado }, alcance) {
  const pedido = await Pedido.findByPk(pedido_id, { include: INCLUDE_PEDIDO_COMPLETO });
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (!['pendiente', 'listo'].includes(pedido.estado)) throw Object.assign(new Error('El pedido no puede cobrarse'), { status: 409 });
  if (!pedido.sesion_caja_id) throw Object.assign(new Error('No hay sesión de caja activa en este pedido'), { status: 409 });

  const sesion = await SesionCaja.findByPk(pedido.sesion_caja_id);
  if (!sesion || sesion.estado !== 'abierta') throw Object.assign(new Error('La sesión de caja está cerrada'), { status: 409 });

  // El cliente se puede asignar recién al cobrar (el pedido pudo crearse sin
  // uno). Una vez asignado no se pisa, para no perder puntos ya calculados.
  if (cliente_id && !pedido.cliente_id) {
    await pedido.update({ cliente_id });
  }

  // Regalo reservado por un cobro QR: en curso → 409; abandonado → se libera
  // antes de calcular el ajuste, así la consulta previa ya ve el regalo libre.
  if (Number(pedido.puntos_regalo) > 0) {
    const liberado = await sequelize.transaction(async (t) => {
      const bloqueado = await Pedido.findByPk(pedido_id, { transaction: t, lock: t.LOCK.UPDATE });
      return bloqueado ? _liberarRegaloQrAbandonado(bloqueado, t) : false;
    });
    if (liberado) await pedido.reload({ include: INCLUDE_PEDIDO_COMPLETO });
  }

  // Mismo criterio que crearCompleta: con QR propio el cajero ya confirmó el
  // comprobante, así que se cobra directo; con CodePay o el banco se genera
  // el QR. Sin credenciales del banco se corta acá, antes de calcular nada.
  const modoQr = metodo_pago === 'qr' ? await _modoQr() : null;
  const qrManual = modoQr === 'manual';
  const qrCodepay = metodo_pago === 'qr' && !qrManual;
  if (qrCodepay) _verificarProveedorConfigurado(_proveedorQr(modoQr));

  const cfgFidelidad = await _configFidelidad();
  const { puntos: puntosEfectivos, descuento: descuentoPuntos } = await _resolverCanje(pedido.cliente_id, puntos_canjear, cfgFidelidad, null, metodo_pago);

  // Regalo de cumpleaños: el ajuste se calcula primero en modo consulta
  // (sin escribir). Si el cajero vio otro total, se rechaza con el ajuste.
  const previa = qrCodepay ? null : await previsualizarAjuste(pedido, puntosEfectivos);
  const totalCobro = previa ? previa.total : parseFloat(pedido.total);
  const totalEsperadoEnviado = total_esperado !== undefined && total_esperado !== null && total_esperado !== '';
  if (previa && totalEsperadoEnviado && Math.abs(parseFloat(total_esperado) - previa.total) > 0.01) {
    throw _errorAjusteRegalo(previa.ajuste, previa.total);
  }

  const itemsCupon = pedido.detalles.map((d) => ({ producto_id: d.producto_id, cantidad: d.cantidad, precio: parseFloat(d.precio) }));
  const { descuento: descuentoCupon } = await _resolverCupon(cupon_codigo, totalCobro - parseFloat(descuento), pedido.cliente_id, undefined, itemsCupon);
  const monto_neto = Math.max(0, totalCobro - parseFloat(descuento) - descuentoPuntos - descuentoCupon + parseFloat(propina));

  if (metodo_pago === 'efectivo' && _montoInsuficiente(monto_recibido, monto_neto)) {
    throw Object.assign(new Error('Monto recibido insuficiente'), { status: 400 });
  }

  if (qrManual && !qr_confirmado) throw _errorQrSinConfirmar();

  if (qrCodepay) {
    // El cupón (igual que los puntos) se reserva dentro de iniciarPagoQr,
    // porque el monto cobrado por QR queda fijo desde que se genera.
    const pago_qr = await iniciarPagoQr(pedido, { descuento, propina, puntos_canjear, cupon_codigo, items: itemsCupon, usuario_id });
    return { pedido: await obtener(pedido_id), pago_qr };
  }

  let detalles = pedido.detalles.map((d) => ({ id: d.id, producto_id: d.producto_id, combo_id: d.combo_id, cantidad: d.cantidad, precio: parseFloat(d.precio) }));
  // El pedido se bloquea antes que el cliente (mismo orden que la
  // confirmación del QR), así dos cobros del mismo pedido no se pisan.
  const montoNetoFinal = await sequelize.transaction(async (t) => {
    const bloqueado = await Pedido.findByPk(pedido_id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!bloqueado || !['pendiente', 'listo'].includes(bloqueado.estado)) {
      throw Object.assign(new Error('El pedido no puede cobrarse'), { status: 409 });
    }
    // Un cobro QR pudo reservar el regalo después de la comprobación de arriba.
    if (await _liberarRegaloQrAbandonado(bloqueado, t)) detalles = await _detallesActuales(pedido_id, t);
    return _finalizarVenta({
      pedido: bloqueado, detalles, metodo_pago, monto_recibido, descuento, propina, usuario_id, puntos_canjear, cupon_codigo, qrManual,
      // Con total_esperado (o QR propio, cuyo comprobante es por un monto
      // fijo) el total no puede cambiar dentro de la transacción. Sin él,
      // el efectivo solo se rechaza si ya no alcanza (ver _finalizarVenta).
      regaloTotalEsperado: previa && (totalEsperadoEnviado || qrManual) ? previa.total : null,
    }, t);
  });
  await Pedido.update({ estado_cocina: null }, { where: { id: pedido_id } });

  const cobrado = await obtener(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_cobrado' }, pedido.sucursal_id);
  // Un pedido creado por la app externa (origen: 'app_externa') pasó por la
  // rama `diferido` de crearCompleta, que ya imprimió la comanda de cocina
  // al crearse (para que empiecen a prepararla ya). Acá, al cobrar, solo
  // corresponde imprimir el comprobante de caja — reimprimir cocina sería
  // una comanda duplicada real (fuera de la ventana de dedup del agente de
  // impresión) que podría hacer que la cocina vuelva a cocinar un pedido ya
  // entregado.
  const cambio = metodo_pago === 'efectivo' ? parseFloat(monto_recibido) - montoNetoFinal : 0;
  const datos_impresion = await _emitirImpresion(cobrado, metodo_pago, cambio, pedido.sucursal_id, undefined, { suprimirCocina: pedido.origen === 'app_externa' });
  return { ...cobrado.toJSON(), datos_impresion };
}

async function ajusteRegaloCumple(pedido_id, puntos_canjear, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  return previsualizarAjuste(pedido, Math.max(0, Math.floor(Number(puntos_canjear) || 0)));
}

async function cancelar(pedido_id, usuario_id, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (pedido.estado !== 'pendiente') throw Object.assign(new Error('Solo se pueden cancelar pedidos pendientes'), { status: 409 });

  await pedido.update({ estado: 'cancelado', estado_cocina: null });

  if (pedido.tipo !== 'llevar' && pedido.mesa_id) {
    // Libera mesa.estado; la sesión de autoservicio se cierra solo a mano
    // (mismo motivo que en _finalizarVenta y _revertirPagoQr).
    const activos = await Pedido.count({ where: { mesa_id: pedido.mesa_id, estado: ['pendiente', 'listo', 'pendiente_pago'] } });
    if (activos === 0) {
      await Mesa.update({ estado: 'disponible' }, { where: { id: pedido.mesa_id } });
    }
  }

  const cancelado = await obtener(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_cancelado' });
  return cancelado;
}

async function _recalcularTotal(pedido_id) {
  const [result] = await sequelize.query(
    'SELECT COALESCE(SUM(cantidad * precio), 0) as total FROM detalle_pedidos WHERE pedido_id = ?',
    { replacements: [pedido_id], type: sequelize.QueryTypes.SELECT }
  );
  await Pedido.update({ total: result.total }, { where: { id: pedido_id } });
}

async function marcarListo(pedido_id, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (pedido.estado_cocina !== 'pendiente') throw Object.assign(new Error('Solo pedidos pendientes de cocina pueden marcarse como listos'), { status: 409 });
  await pedido.update({ estado_cocina: 'listo' });
  const listo = await obtener(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_listo' });
  return listo;
}

// Botón manual para los casos donde nada más limpia estado_cocina solo:
// una venta instantánea de mostrador (pagada al crearse, sin un evento de
// cobro posterior) y un pedido de Autoservicio pagado por QR (el pago se
// confirma antes de que la comida se prepare). Disponible sobre cualquier
// pedido con estado_cocina en 'pendiente' o 'listo' — para una mesa que
// de todas formas se limpia sola al cobrar, tocarlo antes no hace daño.
async function marcarEntregado(pedido_id, alcance) {
  const pedido = await Pedido.findByPk(pedido_id);
  if (!pedido) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  _verificarAlcance(pedido, alcance);
  if (pedido.estado_cocina === null) throw Object.assign(new Error('Este pedido ya no está en Cocina'), { status: 409 });
  await pedido.update({ estado_cocina: null });
  const entregado = await obtener(pedido_id);
  emitir('restaurante:actualizar', { tipo: 'pedido_entregado' });
  return entregado;
}

module.exports = {
  listar, listarCocina, obtener, reimprimir, crear, crearCompleta, agregarItem, actualizarItem, eliminarItem,
  asignarCliente, aplicarRegaloCumple, quitarRegaloCumple, ajusteRegaloCumple,
  cobrar, cancelar, marcarListo, marcarEntregado,
  consultarEstadoPagoQr, cancelarPagoQr, procesarWebhookPagoQr, procesarAvisoPagoBaneco, revertirPagosQrVencidos,
  _precioConPromocion,
};

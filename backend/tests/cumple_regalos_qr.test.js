jest.mock('../src/integrations/codepay/codepay.client', () => ({
  generarQr: jest.fn(),
  consultarEstado: jest.fn(),
  verificarFirmaWebhook: jest.fn(),
}));

const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const codepayClientMock = require('../src/integrations/codepay/codepay.client');
const {
  Sucursal, Categoria, Producto, Pedido, DetallePedido, Rol, Usuario, Cliente, Configuracion,
  CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado, Caja, SesionCaja, LibroCaja, PagoQr, Cupon, sequelize,
} = require('../src/models');
const { revertirPagosQrVencidos } = require('../src/modules/ventas/ventas.service');
const { regaloDisponible } = require('../src/modules/cumpleRegalos/cumpleRegalos.service');

const CLAVES = [
  'cumple_activo', 'cumple_regalo_activo', 'fidelidad_activa', 'cumple_dias_anticipacion', 'cumple_vigencia_dias',
  'puntos_por_bs', 'valor_punto_bs', 'fidelidad_canje_efectivo', 'fidelidad_canje_qr', 'qr_pos_modo',
];
const hoyBolivia = () => new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function setConfig(clave, valor) {
  const [fila] = await Configuracion.findOrCreate({ where: { clave }, defaults: { valor } });
  if (fila.valor !== valor) await fila.update({ valor });
}

// Precios: Plato 50, Torta 30, Carne 45. Niveles: 200 → Torta ×1; 1000 → Torta ×2 + Carne ×1.
// 1 punto por Bs gastado; cada punto canjeado vale Bs 0,10. Cobro QR por CodePay.
describe('Pago QR (CodePay) con regalo de cumpleaños', () => {
  let suc, cat, plato, torta, carne, usuario, token, n200, n1000, caja, sesion;
  const ts = Date.now();
  const previos = {};
  const clientes = [];
  let txSeq = 0;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const anio = Number(hoyBolivia().slice(0, 4));

  const nuevoCliente = async (puntos = 1000) => {
    const c = await Cliente.create({
      nombre: `Cumple QR ${ts}`, numero_documento: `cumple-qr-${ts}-${clientes.length}`,
      puntos, fecha_nacimiento: `1990${hoyBolivia().slice(4)}`,
    });
    clientes.push(c);
    return c;
  };
  const pedidoConRegalo = async (cliente, cuerpo = {}) => {
    const p = await Pedido.create({
      sucursal_id: suc.id, usuario_id: usuario.id, sesion_caja_id: sesion.id, tipo: 'llevar', estado: 'pendiente', cliente_id: cliente.id,
    });
    const item = await request(app).post(`/api/v1/ventas/${p.id}/items`).set(auth()).send({ producto_id: plato.id, cantidad: 1 });
    expect(item.status).toBe(201);
    const reg = await request(app).post(`/api/v1/ventas/${p.id}/regalo-cumple`).set(auth()).send(cuerpo);
    expect(reg.status).toBe(200);
    return p;
  };
  const mockQr = () => {
    txSeq += 1;
    codepayClientMock.generarQr.mockResolvedValueOnce({
      qr_code: 'data:image/png;base64,abc', tx_id: `tx_cumple_${ts}_${txSeq}`, amount: 0, net_amount: 0, commission_amount: 0,
    });
  };
  const cobrarQr = (p, body = {}) => request(app).post(`/api/v1/ventas/${p.id}/cobrar`).set(auth()).send({ metodo_pago: 'qr', ...body });
  const lineas = (id) => DetallePedido.findAll({ where: { pedido_id: id }, order: [['id', 'ASC']] });
  const puntosDe = async (c) => (await Cliente.findByPk(c.id)).puntos;
  const montoGenerado = () => codepayClientMock.generarQr.mock.calls[codepayClientMock.generarQr.mock.calls.length - 1][0].amount;

  // Estado del pedido tal como quedó al aplicar el regalo (nivel 1000).
  const esperarRestaurado = async (c, p, puntos) => {
    const ped = await Pedido.findByPk(p.id);
    expect(ped.puntos_regalo).toBe(0);
    expect(ped.puntos_canjeados).toBe(0);
    expect(Number(ped.total)).toBe(50);
    expect(await puntosDe(c)).toBe(puntos);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(0);
    const ls = await lineas(p.id);
    expect(ls).toHaveLength(3);
    expect(ls.some((l) => (l.nota || '').includes('[regalo-ajuste]'))).toBe(false);
    const regalo = ls.filter((l) => l.es_regalo);
    expect(regalo).toHaveLength(2);
    expect(regalo.every((l) => Number(l.precio) === 0)).toBe(true);
    const porProducto = Object.fromEntries(regalo.map((l) => [l.producto_id, l.cantidad]));
    expect(porProducto).toEqual({ [torta.id]: 2, [carne.id]: 1 });
    const disp = await regaloDisponible({ cliente_id: c.id, sucursal_id: suc.id, puntos_canjear: 0 });
    expect(disp.disponible).toBe(true);
  };

  beforeAll(async () => {
    for (const k of CLAVES) {
      const f = await Configuracion.findOne({ where: { clave: k } });
      previos[k] = f ? f.valor : null;
    }
    await setConfig('cumple_activo', 'true');
    await setConfig('cumple_regalo_activo', 'true');
    await setConfig('fidelidad_activa', 'true');
    await setConfig('cumple_dias_anticipacion', '5');
    await setConfig('cumple_vigencia_dias', '10');
    await setConfig('puntos_por_bs', '1');
    await setConfig('valor_punto_bs', '0.1');
    await setConfig('fidelidad_canje_efectivo', 'true');
    await setConfig('fidelidad_canje_qr', 'false');
    await setConfig('qr_pos_modo', 'codepay');

    suc = await Sucursal.create({ nombre: `Suc Cumple QR ${ts}` });
    cat = await Categoria.create({ sucursal_id: suc.id, nombre: 'Cat Cumple QR' });
    plato = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Plato', precio: 50, stock: null });
    torta = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Torta', precio: 30, stock: null });
    carne = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Carne especial', precio: 45, stock: null });
    n200 = await CumpleNivel.create({ sucursal_id: suc.id, nombre: 'Bronce', puntos_meta: 200 });
    await CumpleNivelProducto.create({ nivel_id: n200.id, producto_id: torta.id, cantidad: 1 });
    n1000 = await CumpleNivel.create({ sucursal_id: suc.id, nombre: 'Oro', puntos_meta: 1000 });
    await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: torta.id, cantidad: 2 });
    await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: carne.id, cantidad: 1 });

    const rol = await Rol.findOne({ where: { nombre: 'Administrador' } });
    const hash = await bcrypt.hash('clave123', 10);
    usuario = await Usuario.create({ rol_id: rol.id, nombre: `Cumple QR ${ts}`, email: `cumple-qr-${ts}@restaurante.com`, contrasena: hash });
    await usuario.addSucursal(suc);
    const login = await request(app).post('/api/v1/auth/login').send({ email: usuario.email, contrasena: 'clave123' });
    token = login.body.datos.token;

    caja = await Caja.create({ sucursal_id: suc.id, nombre: `Caja Cumple QR ${ts}` });
    sesion = await SesionCaja.create({ usuario_id: usuario.id, sucursal_id: suc.id, caja_id: caja.id, monto_apertura: 0 });
  });

  afterAll(async () => {
    const ids = (await Pedido.findAll({ where: { sucursal_id: suc.id }, attributes: ['id'] })).map((p) => p.id);
    await CumpleRegaloCanjeado.destroy({ where: { cliente_id: clientes.map((c) => c.id) } });
    await PagoQr.destroy({ where: { pedido_id: ids } });
    await DetallePedido.destroy({ where: { pedido_id: ids } });
    await LibroCaja.destroy({ where: { sesion_caja_id: sesion.id } });
    await Pedido.destroy({ where: { id: ids } });
    await SesionCaja.destroy({ where: { id: sesion.id } });
    await Caja.destroy({ where: { id: caja.id } });
    await CumpleNivelProducto.destroy({ where: { nivel_id: [n200.id, n1000.id] } });
    await CumpleNivel.destroy({ where: { id: [n200.id, n1000.id] } });
    await Cliente.destroy({ where: { id: clientes.map((c) => c.id) } });
    await Usuario.destroy({ where: { id: usuario.id } });
    await Producto.destroy({ where: { id: [plato.id, torta.id, carne.id] } });
    await Categoria.destroy({ where: { sucursal_id: suc.id } });
    await Sucursal.destroy({ where: { id: suc.id } });
    for (const k of CLAVES) {
      if (previos[k] === null) await Configuracion.destroy({ where: { clave: k } });
      else await setConfig(k, previos[k]);
    }
  });

  afterEach(async () => {
    await setConfig('fidelidad_canje_qr', 'false');
  });

  it('generar el QR descuenta los puntos del regalo y registra el canje (aunque fidelidad_canje_qr esté apagado)', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    mockQr();
    const res = await cobrarQr(p);
    expect(res.status).toBe(200);
    expect(res.body.datos.pago_qr.monto_neto).toBe(50);
    expect(montoGenerado()).toBe(50);

    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('pendiente_pago');
    expect(ped.puntos_regalo).toBe(1000);
    expect(await puntosDe(c)).toBe(0);
    const canje = await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } });
    expect(canje).not.toBeNull();
    expect(canje.pedido_id).toBe(p.id);
    expect(canje.nivel_id).toBe(n1000.id);
    expect(canje.puntos).toBe(1000);
  });

  it('QR cancelado: devuelve los puntos, borra el canje y el regalo vuelve a estar disponible', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    mockQr();
    expect((await cobrarQr(p)).status).toBe(200);
    expect(await puntosDe(c)).toBe(0);

    const res = await request(app).post(`/api/v1/ventas/${p.id}/pago-qr/cancelar`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.datos.estado).toBe('pendiente');
    await esperarRestaurado(c, p, 1000);
  });

  it('QR vencido (barrido del job): devuelve los puntos, borra el canje y el regalo vuelve a estar disponible', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    mockQr();
    expect((await cobrarQr(p)).status).toBe(200);
    await PagoQr.update({ expires_at: new Date(Date.now() - 60000) }, { where: { pedido_id: p.id, estado: 'pendiente' } });

    const { revertidos } = await revertirPagosQrVencidos();
    expect(revertidos).toBeGreaterThanOrEqual(1);
    expect((await PagoQr.findOne({ where: { pedido_id: p.id } })).estado).toBe('expirado');
    await esperarRestaurado(c, p, 1000);
  });

  it('QR confirmado: mantiene el descuento del regalo sin duplicarlo', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    mockQr();
    const gen = await cobrarQr(p);
    expect(gen.status).toBe(200);
    codepayClientMock.consultarEstado.mockResolvedValueOnce({ status: 'completed', tx_id: gen.body.datos.pago_qr.tx_id });

    const res = await request(app).get(`/api/v1/ventas/${p.id}/pago-qr/estado`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.datos.estado).toBe('completado');

    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('completado');
    expect(ped.puntos_regalo).toBe(1000);
    expect(ped.puntos_ganados).toBe(50);
    expect(await puntosDe(c)).toBe(1000 - 1000 + 50);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id, pedido_id: p.id } })).toBe(1);
  });

  it('baja de nivel (canje de 300 en Bs + regalo): el QR cobra el total ajustado y al cancelar se restaura todo', async () => {
    await setConfig('fidelidad_canje_qr', 'true');
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    mockQr();
    const res = await cobrarQr(p, { puntos_canjear: 300 });
    expect(res.status).toBe(200);
    // 50 + Torta 30 + Carne 45 = 125; − 300 pts × 0,10 = 95
    expect(res.body.datos.pago_qr.monto_neto).toBe(95);
    expect(montoGenerado()).toBe(95);

    let ped = await Pedido.findByPk(p.id);
    expect(Number(ped.total)).toBe(125);
    expect(ped.puntos_regalo).toBe(200);
    expect(ped.puntos_canjeados).toBe(300);
    expect(await puntosDe(c)).toBe(1000 - 300 - 200);
    const canje = await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } });
    expect(canje.nivel_id).toBe(n200.id);
    const ls = await lineas(p.id);
    expect(ls.filter((l) => l.es_regalo)).toHaveLength(1);
    expect(ls.filter((l) => (l.nota || '').includes('[regalo-ajuste]'))).toHaveLength(2);

    const cancel = await request(app).post(`/api/v1/ventas/${p.id}/pago-qr/cancelar`).set(auth());
    expect(cancel.status).toBe(200);
    await esperarRestaurado(c, p, 1000);
    ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('pendiente');
  });

  it('si falla la generación del QR, se revierte el regalo igual que al cancelar', async () => {
    await setConfig('fidelidad_canje_qr', 'true');
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    codepayClientMock.generarQr.mockRejectedValueOnce(Object.assign(new Error('CodePay caído'), { status: 502 }));
    const res = await cobrarQr(p, { puntos_canjear: 300 });
    expect(res.status).toBe(502);
    await esperarRestaurado(c, p, 1000);
    expect(await PagoQr.count({ where: { pedido_id: p.id } })).toBe(0);
  });
  it('cobro en efectivo mientras se genera el QR → 409 y el regalo reservado queda intacto', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    let soltarQr;
    let avisarLlamado;
    const llamado = new Promise((r) => { avisarLlamado = r; });
    txSeq += 1;
    const tx = `tx_cumple_${ts}_${txSeq}`;
    codepayClientMock.generarQr.mockImplementationOnce(() => new Promise((resolve) => {
      soltarQr = () => resolve({ qr_code: 'data:image/png;base64,abc', tx_id: tx, amount: 50, net_amount: 50, commission_amount: 0 });
      avisarLlamado();
    }));
    const qr = cobrarQr(p).then((r) => r);
    await llamado; // el regalo ya está reservado y CodePay "no responde"

    const efectivo = await request(app).post(`/api/v1/ventas/${p.id}/cobrar`).set(auth())
      .send({ metodo_pago: 'efectivo', monto_recibido: 200 });
    expect(efectivo.status).toBe(409);
    expect(efectivo.body.mensaje).toBe('Hay un cobro QR en curso para este pedido');

    soltarQr();
    expect((await qr).status).toBe(200);
    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('pendiente_pago');
    expect(ped.puntos_regalo).toBe(1000);
    expect(await puntosDe(c)).toBe(0);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id, pedido_id: p.id } })).toBe(1);
  });

  it('reserva de regalo abandonada (sin PagoQr pendiente y vieja): el cobro en efectivo la libera y cobra una sola vez', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    // Simula un intento de QR que reservó el regalo y se cayó sin deshacerlo:
    // la reserva queda (puntos, canje, puntos_regalo) pero no hay PagoQr pendiente.
    mockQr();
    expect((await cobrarQr(p)).status).toBe(200);
    await PagoQr.update({ estado: 'fallido' }, { where: { pedido_id: p.id } });
    await sequelize.query("UPDATE pedidos SET estado = 'pendiente', metodo_pago = 'efectivo', qr_tipo = NULL WHERE id = ?", { replacements: [p.id] });
    expect(await puntosDe(c)).toBe(0);
    expect((await Pedido.findByPk(p.id)).puntos_regalo).toBe(1000);
    // Reciente → todavía se considera en curso.
    const reciente = await request(app).post(`/api/v1/ventas/${p.id}/cobrar`).set(auth())
      .send({ metodo_pago: 'efectivo', monto_recibido: 50 });
    expect(reciente.status).toBe(409);

    await sequelize.query('UPDATE pedidos SET actualizado_en = DATE_SUB(NOW(), INTERVAL 10 MINUTE) WHERE id = ?', { replacements: [p.id] });
    const res = await request(app).post(`/api/v1/ventas/${p.id}/cobrar`).set(auth())
      .send({ metodo_pago: 'efectivo', monto_recibido: 50, total_esperado: 50 });
    expect(res.status).toBe(200);
    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('completado');
    expect(ped.puntos_regalo).toBe(1000);
    expect(Number(ped.total)).toBe(50);
    // 1000 − 1000 (regalo, una sola vez) + 50 ganados
    expect(await puntosDe(c)).toBe(50);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(1);
    expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(2);
  });

  it('si falla un paso al deshacer las reservas (cupón), los demás igual se deshacen', async () => {
    await setConfig('fidelidad_canje_qr', 'true');
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    const cupon = await Cupon.create({ codigo: `CUMPLEQR${ts}`, tipo: 'fijo', valor: 5, usos_maximos: 10 });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let findSpy;
    try {
      codepayClientMock.generarQr.mockImplementationOnce(async () => {
        // La próxima lectura del cupón es la de _devolverCuponReservado.
        findSpy = jest.spyOn(Cupon, 'findByPk').mockRejectedValueOnce(new Error('cupón caído'));
        throw Object.assign(new Error('CodePay caído'), { status: 502 });
      });
      const res = await cobrarQr(p, { puntos_canjear: 300, cupon_codigo: cupon.codigo });
      expect(res.status).toBe(502);
      expect(findSpy).toHaveBeenCalled();
      expect(errorSpy.mock.calls.some((args) => String(args[0]).includes('(cupón)'))).toBe(true);
      // El regalo y los puntos canjeados volvieron aunque el cupón falló.
      const ped = await Pedido.findByPk(p.id);
      expect(ped.puntos_regalo).toBe(0);
      expect(ped.puntos_canjeados).toBe(0);
      expect(await puntosDe(c)).toBe(1000);
      expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(0);
      expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(2);
    } finally {
      if (findSpy) findSpy.mockRestore();
      errorSpy.mockRestore();
      await Pedido.update({ cupon_id: null, descuento_cupon: 0 }, { where: { id: p.id } });
      await Cupon.destroy({ where: { id: cupon.id } });
    }
  });

  // El nivel 1000 suma un grupo para elegir: Vino 40 o Cerveza 15 (×1).
  describe('nivel con opciones a elegir', () => {
    let vino, cerveza;

    beforeAll(async () => {
      vino = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Vino', precio: 40, stock: null });
      cerveza = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Cerveza', precio: 15, stock: null });
      await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: vino.id, cantidad: 1, es_opcion: true });
      await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: cerveza.id, cantidad: 1, es_opcion: true });
    });

    afterAll(async () => {
      const ids = (await Pedido.findAll({ where: { sucursal_id: suc.id }, attributes: ['id'] })).map((p) => p.id);
      await DetallePedido.destroy({ where: { pedido_id: ids, producto_id: [vino.id, cerveza.id] } });
      await CumpleNivelProducto.destroy({ where: { nivel_id: n1000.id, producto_id: [vino.id, cerveza.id] } });
      await Producto.destroy({ where: { id: [vino.id, cerveza.id] } });
    });

    it('baja de nivel con opción elegida: el QR cobra el Vino y al cancelar vuelve gratis, sin etiqueta, con puntos y canje restaurados', async () => {
      await setConfig('fidelidad_canje_qr', 'true');
      const c = await nuevoCliente(1000);
      const p = await pedidoConRegalo(c, { opcion_producto_id: vino.id });
      mockQr();
      const res = await cobrarQr(p, { puntos_canjear: 300 });
      expect(res.status).toBe(200);
      // 50 + Torta 30 + Carne 45 + Vino 40 = 165; − 300 pts × 0,10 = 135
      expect(res.body.datos.pago_qr.monto_neto).toBe(135);
      expect(montoGenerado()).toBe(135);
      const cobrado = (await lineas(p.id)).find((l) => !l.es_regalo && l.producto_id === vino.id);
      expect(Number(cobrado.precio)).toBe(40);
      expect(cobrado.nota).toContain('[regalo-ajuste]');
      expect(await puntosDe(c)).toBe(1000 - 300 - 200);

      const cancel = await request(app).post(`/api/v1/ventas/${p.id}/pago-qr/cancelar`).set(auth());
      expect(cancel.status).toBe(200);
      const ped = await Pedido.findByPk(p.id);
      expect(ped.estado).toBe('pendiente');
      expect(ped.puntos_regalo).toBe(0);
      expect(ped.puntos_canjeados).toBe(0);
      expect(Number(ped.total)).toBe(50);
      expect(await puntosDe(c)).toBe(1000);
      expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(0);
      const ls = await lineas(p.id);
      expect(ls).toHaveLength(4);
      expect(ls.some((l) => (l.nota || '').includes('[regalo-ajuste]'))).toBe(false);
      const vinoLinea = ls.find((l) => l.producto_id === vino.id);
      expect(vinoLinea.es_regalo).toBeTruthy();
      expect(Number(vinoLinea.precio)).toBe(0);
      expect(vinoLinea.cantidad).toBe(1);
      expect(ls.filter((l) => l.es_regalo)).toHaveLength(3);
    });
  });
});

jest.mock('../src/integrations/codepay/codepay.client', () => ({
  generarQr: jest.fn(),
  consultarEstado: jest.fn(),
  verificarFirmaWebhook: jest.fn(),
}));
jest.mock('../src/integrations/baneco/baneco.client', () => ({
  estaConfigurado: jest.fn(() => true),
  generarQr: jest.fn(),
  consultarEstado: jest.fn(),
  anularQr: jest.fn(),
}));

const request = require('supertest');
const bcrypt = require('bcryptjs');
const { Op } = require('sequelize');
const app = require('../src/app');
const banecoClientMock = require('../src/integrations/baneco/baneco.client');
const qrProveedores = require('../src/integrations/qrProveedores');
const { revertirPagosQrVencidos } = require('../src/modules/ventas/ventas.service');
const {
  Sucursal, Categoria, Producto, ProductoStockSucursal, Usuario, Rol, SesionCaja,
  Pedido, DetallePedido, LibroCaja, Caja, PagoQr, Configuracion, Cupon,
} = require('../src/models');

const MSG_ANULACION = 'No se pudo anular el QR en el banco. Intenta de nuevo en unos segundos.';
const MSG_NO_COINCIDE = 'El banco registra un pago que no coincide con el cobro. Verifica el comprobante antes de cancelar.';

// Los tests que vencen el QR "hace 1 min" esperan que todavía NO haya pasado
// su dueDate (fecha en La Paz). Cerca de la medianoche "hace 1 min" ya es
// ayer: para que no dependan de la hora se fija la fecha de La Paz que usa
// ventas.service al comparar (se restaura en afterEach).
function mismoDiaLaPaz() {
  return jest.spyOn(qrProveedores, 'fechaLaPaz').mockReturnValue('2026-06-15');
}

function errorRed() {
  return Object.assign(new Error('Banco caído'), { status: 502 });
}

// Cancelar y vencer un QR del Banco Económico sin perder pagos ya hechos.
describe('Ventas — cancelar y vencer QR del Banco Económico', () => {
  let sucursalId, usuarioId, cajaId, sesionId, productoId, categoriaId, token;
  let configOriginal;
  let contadorQr = 0;
  const cuponIds = [];

  function mockQrBanco() {
    contadorQr += 1;
    const qrId = `QRBNCAN${Date.now()}${contadorQr}`;
    banecoClientMock.generarQr.mockResolvedValueOnce({ qrId, qrImage: 'iVBORw0KGgoCANCEL' });
    return qrId;
  }

  async function ventaBanco(extra = {}) {
    const qrId = mockQrBanco();
    const res = await request(app)
      .post('/api/v1/ventas/completa')
      .set('Authorization', `Bearer ${token}`)
      .send({ tipo: 'llevar', metodo_pago: 'qr', sesion_caja_id: sesionId, items: [{ producto_id: productoId, cantidad: 2 }], ...extra });
    expect(res.status).toBe(201);
    return { qrId, pedidoId: res.body.datos.pedido.id };
  }

  function cancelar(pedidoId) {
    return request(app)
      .post(`/api/v1/ventas/${pedidoId}/pago-qr/cancelar`)
      .set('Authorization', `Bearer ${token}`);
  }

  beforeAll(async () => {
    const filas = await Configuracion.findAll({ where: { clave: ['qr_pos_modo'] } });
    configOriginal = filas.map((f) => ({ clave: f.clave, valor: f.valor }));
    await Configuracion.upsert({ clave: 'qr_pos_modo', valor: 'baneco' });

    const ts = Date.now();
    const sucursal = await Sucursal.create({ nombre: `Sucursal QrBanecoCancelar Test ${ts}` });
    sucursalId = sucursal.id;
    const categoria = await Categoria.create({ sucursal_id: sucursalId, nombre: `Categoria QrBanecoCancelar Test ${ts}` });
    categoriaId = categoria.id;
    const producto = await Producto.create({ sucursal_id: sucursalId, categoria_id: categoriaId, nombre: `Producto QrBanecoCancelar Test ${ts}`, precio: 5, stock: 0 });
    productoId = producto.id;
    await ProductoStockSucursal.create({ producto_id: productoId, sucursal_id: sucursalId, stock: 50 });

    const rol = await Rol.findOne({ where: { nombre: 'Cajero' } });
    const hash = await bcrypt.hash('clave123', 10);
    const email = `qrbanecocancelar-test-${ts}@restaurante.com`;
    const usuario = await Usuario.create({ rol_id: rol.id, nombre: 'QrBanecoCancelar Test', email, contrasena: hash });
    usuarioId = usuario.id;
    await usuario.addSucursal(sucursal);
    const login = await request(app).post('/api/v1/auth/login').send({ email, contrasena: 'clave123' });
    token = login.body.datos.token;

    const caja = await Caja.create({ sucursal_id: sucursalId, nombre: `Caja QrBanecoCancelar Test ${ts}` });
    cajaId = caja.id;
    const sesion = await SesionCaja.create({ usuario_id: usuarioId, sucursal_id: sucursalId, caja_id: cajaId, monto_apertura: 0 });
    sesionId = sesion.id;
  });

  beforeEach(() => {
    banecoClientMock.estaConfigurado.mockReturnValue(true);
  });

  afterEach(() => { jest.resetAllMocks(); jest.restoreAllMocks(); });

  afterAll(async () => {
    await Configuracion.destroy({ where: { clave: 'qr_pos_modo' } });
    for (const { clave, valor } of configOriginal) await Configuracion.upsert({ clave, valor });
    const pedidos = await Pedido.findAll({ where: { sucursal_id: sucursalId }, attributes: ['id'] });
    const pedidoIds = pedidos.map((p) => p.id);
    await PagoQr.destroy({ where: { sucursal_id: sucursalId } });
    await LibroCaja.destroy({ where: { usuario_id: usuarioId } });
    await DetallePedido.destroy({ where: { pedido_id: { [Op.in]: pedidoIds } } });
    await Pedido.destroy({ where: { sucursal_id: sucursalId } });
    if (cuponIds.length) await Cupon.destroy({ where: { id: cuponIds } });
    await SesionCaja.destroy({ where: { id: sesionId } });
    await Caja.destroy({ where: { id: cajaId } });
    await ProductoStockSucursal.destroy({ where: { producto_id: productoId } });
    await Producto.destroy({ where: { id: productoId } });
    await Categoria.destroy({ where: { sucursal_id: sucursalId } });
    await Usuario.destroy({ where: { id: usuarioId } });
    await Sucursal.destroy({ where: { id: sucursalId } });
  });

  it('cancelar: el banco anula bien → 200, cancelado y el cupón vuelve', async () => {
    const cupon = await Cupon.create({ codigo: `BNCAN${Date.now()}`, tipo: 'fijo', valor: 2, usos_maximos: 1 });
    cuponIds.push(cupon.id);
    const { qrId, pedidoId } = await ventaBanco({ cupon_codigo: cupon.codigo });
    expect((await Cupon.findByPk(cupon.id)).usos_actuales).toBe(1);

    banecoClientMock.anularQr.mockResolvedValueOnce({ ok: true });
    const res = await cancelar(pedidoId);

    expect(res.status).toBe(200);
    expect(banecoClientMock.anularQr).toHaveBeenCalledWith(qrId);
    expect(banecoClientMock.consultarEstado).not.toHaveBeenCalled();
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('cancelado');
    expect((await Cupon.findByPk(cupon.id)).usos_actuales).toBe(0);
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).not.toBe('pendiente_pago');
    expect(pedido.cupon_id).toBeNull();
  });

  it('cancelar: el banco no anula y dice pagado con monto correcto → 200 y pedido completado', async () => {
    const { qrId, pedidoId } = await ventaBanco();

    banecoClientMock.anularQr.mockResolvedValueOnce({ ok: false, mensaje: 'QR pagado' });
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 10 }] });
    const res = await cancelar(pedidoId);

    expect(res.status).toBe(200);
    expect(res.body.datos.estado).toBe('completado');
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('completado');
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('completado');
    expect(await LibroCaja.count({ where: { referencia_id: pedidoId } })).toBe(1);
  });

  it('cancelar: el banco no anula y sigue pendiente → 502 con mensaje y todo queda pendiente', async () => {
    const { pedidoId } = await ventaBanco();

    banecoClientMock.anularQr.mockResolvedValueOnce({ ok: false, mensaje: 'no' });
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 0, pagos: [] });
    const res = await cancelar(pedidoId);

    expect(res.status).toBe(502);
    expect(res.body.mensaje).toBe(MSG_ANULACION);
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('pendiente');
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('pendiente_pago');
  });

  it('cancelar: el banco no anula y dice pagado con otro monto → 409 y todo queda pendiente', async () => {
    const { qrId, pedidoId } = await ventaBanco();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let res;
    try {
      banecoClientMock.anularQr.mockResolvedValueOnce({ ok: false, mensaje: 'QR pagado' });
      banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 11 }] });
      res = await cancelar(pedidoId);
    } finally {
      errorSpy.mockRestore();
    }

    expect(res.status).toBe(409);
    expect(res.body.mensaje).toBe(MSG_NO_COINCIDE);
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('pendiente');
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('pendiente_pago');
    expect(await LibroCaja.count({ where: { referencia_id: pedidoId } })).toBe(0);

    // Se deja resuelto para no ensuciar los demás tests.
    banecoClientMock.anularQr.mockResolvedValueOnce({ ok: true });
    expect((await cancelar(pedidoId)).status).toBe(200);
  });

  it('cancelar: anular y consultar con la red caída → 502 con mensaje, sigue pendiente', async () => {
    const { pedidoId } = await ventaBanco();

    banecoClientMock.anularQr.mockRejectedValueOnce(errorRed());
    banecoClientMock.consultarEstado.mockRejectedValueOnce(errorRed());
    const res = await cancelar(pedidoId);

    expect(res.status).toBe(502);
    expect(res.body.mensaje).toBe(MSG_ANULACION);
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('pendiente');
  });

  it('job: vencido hace 1 min, el banco no anula y sigue pendiente → no se revierte (se reintenta)', async () => {
    // Limpia vencidos que hayan quedado de otros tests para que el conteo sea exacto.
    banecoClientMock.anularQr.mockResolvedValue({ ok: true });
    await revertirPagosQrVencidos();
    banecoClientMock.anularQr.mockReset();

    const { pedidoId } = await ventaBanco();
    await PagoQr.update({ expires_at: new Date(Date.now() - 60000) }, { where: { pedido_id: pedidoId } });
    mismoDiaLaPaz();

    banecoClientMock.anularQr.mockResolvedValue({ ok: false });
    banecoClientMock.consultarEstado.mockResolvedValue({ codigo: 0, pagos: [] });
    const resultado = await revertirPagosQrVencidos();

    expect(resultado).toEqual({ revertidos: 0 });
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('pendiente');
    expect((await Pedido.findByPk(pedidoId)).estado).toBe('pendiente_pago');

    // Se deja resuelto para no ensuciar los demás tests.
    banecoClientMock.anularQr.mockResolvedValue({ ok: true });
    await revertirPagosQrVencidos();
  });

  it('job: pasó el dueDate y el banco no responde → se revierte como expirado', async () => {
    const { pedidoId } = await ventaBanco();
    await PagoQr.update({ expires_at: new Date(Date.now() - 24 * 60 * 60 * 1000) }, { where: { pedido_id: pedidoId } });

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    banecoClientMock.anularQr.mockRejectedValue(errorRed());
    banecoClientMock.consultarEstado.mockRejectedValue(errorRed());
    const { revertidos } = await revertirPagosQrVencidos();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();

    expect(revertidos).toBeGreaterThanOrEqual(1);
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('expirado');
    expect((await Pedido.findByPk(pedidoId)).estado).not.toBe('pendiente_pago');
  });

  it('job: pasó el dueDate, el banco no anula y dice pagado con otro monto → NO se revierte, sigue pendiente', async () => {
    const { qrId, pedidoId } = await ventaBanco();
    await PagoQr.update({ expires_at: new Date(Date.now() - 24 * 60 * 60 * 1000) }, { where: { pedido_id: pedidoId } });

    banecoClientMock.anularQr.mockResolvedValue({ ok: false, mensaje: 'QR pagado' });
    banecoClientMock.consultarEstado.mockImplementation(async (id) => (
      id === qrId ? { codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 11 }] } : { codigo: 0, pagos: [] }
    ));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await revertirPagosQrVencidos();
      // Una segunda pasada tampoco lo revierte.
      await revertirPagosQrVencidos();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }

    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('pendiente');
    expect((await Pedido.findByPk(pedidoId)).estado).toBe('pendiente_pago');
    expect(await LibroCaja.count({ where: { referencia_id: pedidoId } })).toBe(0);

    // El poll tampoco lo revierte y al cliente le llega 'pendiente'.
    const errorSpy2 = jest.spyOn(console, 'error').mockImplementation(() => {});
    let res;
    try {
      res = await request(app)
        .get(`/api/v1/ventas/${pedidoId}/pago-qr/estado`)
        .set('Authorization', `Bearer ${token}`);
    } finally {
      errorSpy2.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(res.body.datos.estado).toBe('pendiente');
    expect((await PagoQr.findOne({ where: { pedido_id: pedidoId } })).estado).toBe('pendiente');

    // Se deja resuelto para no ensuciar los demás tests.
    banecoClientMock.anularQr.mockResolvedValue({ ok: true });
    await revertirPagosQrVencidos();
  });

  it('job: vencido, el banco no anula pero dice pagado → se confirma', async () => {
    const { qrId, pedidoId } = await ventaBanco();
    await PagoQr.update({ expires_at: new Date(Date.now() - 60000) }, { where: { pedido_id: pedidoId } });
    mismoDiaLaPaz();

    banecoClientMock.anularQr.mockResolvedValue({ ok: false });
    banecoClientMock.consultarEstado.mockImplementation(async (id) => (
      id === qrId ? { codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 10 }] } : { codigo: 0, pagos: [] }
    ));
    const { revertidos } = await revertirPagosQrVencidos();

    expect(revertidos).toBe(0);
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('completado');
    expect((await Pedido.findByPk(pedidoId)).estado).toBe('completado');
  });

  it('job: si un pago falla al procesarse, los demás vencidos se siguen revirtiendo', async () => {
    const a = await ventaBanco();
    const b = await ventaBanco();
    const haceUnMin = new Date(Date.now() - 60000);
    await PagoQr.update({ expires_at: haceUnMin }, { where: { pedido_id: [a.pedidoId, b.pedidoId] } });
    mismoDiaLaPaz();
    const pagoA = await PagoQr.findOne({ where: { pedido_id: a.pedidoId } });

    // A: el banco no anula y dice pagado → se intenta confirmar, pero falla.
    // B: el banco anula bien → se revierte.
    banecoClientMock.anularQr.mockImplementation(async (id) => ({ ok: id !== a.qrId }));
    banecoClientMock.consultarEstado.mockImplementation(async (id) => (
      id === a.qrId ? { codigo: 1, pagos: [{ qrId: a.qrId, currency: 'BOB', amount: 10 }] } : { codigo: 0, pagos: [] }
    ));
    const findByPkOriginal = PagoQr.findByPk.bind(PagoQr);
    const findSpy = jest.spyOn(PagoQr, 'findByPk').mockImplementation(async (id, opts) => {
      if (Number(id) === pagoA.id) throw new Error('BD caída para A');
      return findByPkOriginal(id, opts);
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let resultado;
    try {
      resultado = await revertirPagosQrVencidos();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      findSpy.mockRestore();
      errorSpy.mockRestore();
    }

    expect(resultado.revertidos).toBeGreaterThanOrEqual(1);
    expect((await PagoQr.findOne({ where: { pedido_id: b.pedidoId } })).estado).toBe('expirado');
    expect((await PagoQr.findOne({ where: { pedido_id: a.pedidoId } })).estado).toBe('pendiente');

    // Se deja resuelto A para no ensuciar los demás tests.
    banecoClientMock.anularQr.mockResolvedValue({ ok: true });
    await revertirPagosQrVencidos();
  });

  it('consultar estado: vencido y el banco no deja anular pero está pendiente → sigue pendiente', async () => {
    const { pedidoId } = await ventaBanco();
    await PagoQr.update({ expires_at: new Date(Date.now() - 60000) }, { where: { pedido_id: pedidoId } });
    mismoDiaLaPaz();

    banecoClientMock.anularQr.mockResolvedValueOnce({ ok: false });
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 0, pagos: [] });
    const res = await request(app)
      .get(`/api/v1/ventas/${pedidoId}/pago-qr/estado`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.datos.estado).toBe('pendiente');
    expect((await PagoQr.findOne({ where: { pedido_id: pedidoId } })).estado).toBe('pendiente');

    // Ahora el banco sí anula → expirado.
    banecoClientMock.anularQr.mockResolvedValueOnce({ ok: true });
    const res2 = await request(app)
      .get(`/api/v1/ventas/${pedidoId}/pago-qr/estado`)
      .set('Authorization', `Bearer ${token}`);
    expect(res2.body.datos.estado).toBe('expirado');
  });
});

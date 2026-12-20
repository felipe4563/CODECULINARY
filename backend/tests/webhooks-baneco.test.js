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
const ventasService = require('../src/modules/ventas/ventas.service');
const {
  Sucursal, Categoria, Producto, ProductoStockSucursal, Usuario, Rol, SesionCaja,
  Pedido, DetallePedido, LibroCaja, Caja, PagoQr, Configuracion,
} = require('../src/models');

describe('Webhook — aviso de pago del Banco Económico', () => {
  let sucursalId, usuarioId, cajaId, sesionId, productoId, token;
  let configOriginal;
  let contadorQr = 0;

  async function ventaBanco() {
    contadorQr += 1;
    const qrId = `QRBNWH${Date.now()}${contadorQr}`;
    banecoClientMock.generarQr.mockResolvedValueOnce({ qrId, qrImage: 'iVBORw0KGgoWEBHOOK' });
    const res = await request(app)
      .post('/api/v1/ventas/completa')
      .set('Authorization', `Bearer ${token}`)
      .send({ tipo: 'llevar', metodo_pago: 'qr', sesion_caja_id: sesionId, items: [{ producto_id: productoId, cantidad: 2 }] });
    expect(res.status).toBe(201);
    return { qrId, pedidoId: res.body.datos.pedido.id };
  }

  function avisar(body) {
    return request(app).post('/webhooks/baneco/notifyPaymentQR').send(body);
  }

  beforeAll(async () => {
    const filas = await Configuracion.findAll({ where: { clave: ['qr_pos_modo'] } });
    configOriginal = filas.map((f) => ({ clave: f.clave, valor: f.valor }));
    await Configuracion.upsert({ clave: 'qr_pos_modo', valor: 'baneco' });

    const ts = Date.now();
    const sucursal = await Sucursal.create({ nombre: `Sucursal WebhookBaneco Test ${ts}` });
    sucursalId = sucursal.id;
    const categoria = await Categoria.create({ sucursal_id: sucursalId, nombre: `Categoria WebhookBaneco Test ${ts}` });
    const producto = await Producto.create({ sucursal_id: sucursalId, categoria_id: categoria.id, nombre: `Producto WebhookBaneco Test ${ts}`, precio: 5, stock: 0 });
    productoId = producto.id;
    await ProductoStockSucursal.create({ producto_id: productoId, sucursal_id: sucursalId, stock: 50 });

    const rol = await Rol.findOne({ where: { nombre: 'Cajero' } });
    const hash = await bcrypt.hash('clave123', 10);
    const email = `webhookbaneco-test-${ts}@restaurante.com`;
    const usuario = await Usuario.create({ rol_id: rol.id, nombre: 'WebhookBaneco Test', email, contrasena: hash });
    usuarioId = usuario.id;
    await usuario.addSucursal(sucursal);
    const login = await request(app).post('/api/v1/auth/login').send({ email, contrasena: 'clave123' });
    token = login.body.datos.token;

    const caja = await Caja.create({ sucursal_id: sucursalId, nombre: `Caja WebhookBaneco Test ${ts}` });
    cajaId = caja.id;
    const sesion = await SesionCaja.create({ usuario_id: usuarioId, sucursal_id: sucursalId, caja_id: cajaId, monto_apertura: 0 });
    sesionId = sesion.id;
  });

  beforeEach(() => {
    banecoClientMock.estaConfigurado.mockReturnValue(true);
  });

  afterEach(() => { jest.resetAllMocks(); });

  afterAll(async () => {
    await Configuracion.destroy({ where: { clave: 'qr_pos_modo' } });
    for (const { clave, valor } of configOriginal) await Configuracion.upsert({ clave, valor });
    const pedidos = await Pedido.findAll({ where: { sucursal_id: sucursalId }, attributes: ['id'] });
    const pedidoIds = pedidos.map((p) => p.id);
    await PagoQr.destroy({ where: { sucursal_id: sucursalId } });
    await LibroCaja.destroy({ where: { usuario_id: usuarioId } });
    await DetallePedido.destroy({ where: { pedido_id: { [Op.in]: pedidoIds } } });
    await Pedido.destroy({ where: { sucursal_id: sucursalId } });
    await SesionCaja.destroy({ where: { id: sesionId } });
    await Caja.destroy({ where: { id: cajaId } });
    await ProductoStockSucursal.destroy({ where: { producto_id: productoId } });
    await Producto.destroy({ where: { id: productoId } });
    await Categoria.destroy({ where: { sucursal_id: sucursalId } });
    await Usuario.destroy({ where: { id: usuarioId } });
    await Sucursal.destroy({ where: { id: sucursalId } });
  });

  it('aviso de un pago pendiente confirmado por el banco → 200, pedido completado y datos_webhook guardado', async () => {
    const { qrId, pedidoId } = await ventaBanco();
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 10 }] });
    const body = { payment: { qrId, amount: 10, currency: 'BOB' } };

    const res = await avisar(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ responseCode: 0, message: '' });
    expect(banecoClientMock.consultarEstado).toHaveBeenCalledWith(qrId);
    expect((await Pedido.findByPk(pedidoId)).estado).toBe('completado');
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('completado');
    // Según el driver, la columna JSON vuelve como objeto o como texto.
    const guardado = typeof pagoQr.datos_webhook === 'string' ? JSON.parse(pagoQr.datos_webhook) : pagoQr.datos_webhook;
    expect(guardado).toEqual(body);
  });

  it('el body dice pagado pero el banco dice que no → sigue pendiente_pago', async () => {
    const { qrId, pedidoId } = await ventaBanco();
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 0, pagos: [] });

    const res = await avisar({ payment: { qrId, amount: 10, currency: 'BOB', status: 'PAID' } });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ responseCode: 0, message: '' });
    expect((await Pedido.findByPk(pedidoId)).estado).toBe('pendiente_pago');
    expect((await PagoQr.findOne({ where: { pedido_id: pedidoId } })).estado).toBe('pendiente');
    expect(await LibroCaja.count({ where: { referencia_id: pedidoId } })).toBe(0);
  });

  it('qrId desconocido o body vacío → 200 sin consultar al banco', async () => {
    const r1 = await avisar({ payment: { qrId: 'NO-EXISTE-XYZ' } });
    const r2 = await avisar({});
    for (const r of [r1, r2]) {
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ responseCode: 0, message: '' });
    }
    expect(banecoClientMock.consultarEstado).not.toHaveBeenCalled();
  });

  it('aviso repetido sobre un pago ya completado → 200, no consulta ni duplica LibroCaja', async () => {
    const { qrId, pedidoId } = await ventaBanco();
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 10 }] });
    await avisar({ payment: { qrId } });
    expect(banecoClientMock.consultarEstado).toHaveBeenCalledTimes(1);

    const res = await avisar({ payment: { qrId } });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ responseCode: 0, message: '' });
    expect(banecoClientMock.consultarEstado).toHaveBeenCalledTimes(1);
    expect(await LibroCaja.count({ where: { referencia_id: pedidoId } })).toBe(1);
  });

  it('un PagoQr de CodePay con ese tx_id no se procesa', async () => {
    const { qrId, pedidoId } = await ventaBanco();
    await PagoQr.update({ proveedor: 'codepay' }, { where: { pedido_id: pedidoId } });

    const res = await avisar({ payment: { qrId } });

    expect(res.status).toBe(200);
    expect(banecoClientMock.consultarEstado).not.toHaveBeenCalled();
    expect((await PagoQr.findOne({ where: { pedido_id: pedidoId } })).estado).toBe('pendiente');
  });

  it('si el procesamiento lanza → 200 con responseCode 1 y console.error', async () => {
    const espia = jest.spyOn(ventasService, 'procesarAvisoPagoBaneco').mockRejectedValueOnce(new Error('boom'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await avisar({ payment: { qrId: 'X' } });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ responseCode: 1, message: 'Error interno' });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
    espia.mockRestore();
  });
});

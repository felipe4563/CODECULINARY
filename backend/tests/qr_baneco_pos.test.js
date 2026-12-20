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
const codepayClientMock = require('../src/integrations/codepay/codepay.client');
const banecoClientMock = require('../src/integrations/baneco/baneco.client');
const { fechaLaPaz } = require('../src/integrations/qrProveedores');
const {
  Sucursal, Area, Mesa, MesaSesion, Categoria, Producto, ProductoStockSucursal, Usuario, Rol, SesionCaja,
  Pedido, DetallePedido, LibroCaja, Caja, PagoQr, Configuracion,
} = require('../src/models');

const MSG_SIN_CREDENCIALES = 'El cobro QR del Banco Económico no está configurado en el servidor';

// Cobro QR con Banco Económico (modo 'baneco', migración 056).
describe('Ventas — cobro QR con Banco Económico', () => {
  let sucursalId, usuarioId, cajaId, sesionId, productoId, categoriaId, areaId, mesaCobroId, mesaAutoId, token;
  let configOriginal;
  let contadorQr = 0;

  async function setModo(modo) {
    await Configuracion.upsert({ clave: 'qr_pos_modo', valor: modo });
  }

  function mockQrBanco() {
    contadorQr += 1;
    const qrId = `QRBANECO${Date.now()}${contadorQr}`;
    banecoClientMock.generarQr.mockResolvedValueOnce({ qrId, qrImage: 'iVBORw0KGgoBANECO' });
    return qrId;
  }

  function venta(extra = {}) {
    return request(app)
      .post('/api/v1/ventas/completa')
      .set('Authorization', `Bearer ${token}`)
      .send({ tipo: 'llevar', metodo_pago: 'qr', sesion_caja_id: sesionId, items: [{ producto_id: productoId, cantidad: 2 }], ...extra });
  }

  function consultar(pedidoId) {
    return request(app)
      .get(`/api/v1/ventas/${pedidoId}/pago-qr/estado`)
      .set('Authorization', `Bearer ${token}`);
  }

  beforeAll(async () => {
    const filas = await Configuracion.findAll({ where: { clave: ['qr_pos_modo'] } });
    configOriginal = filas.map((f) => ({ clave: f.clave, valor: f.valor }));

    const sucursal = await Sucursal.create({ nombre: 'Sucursal QrBaneco Test', baneco_codigo: 'E0001' });
    sucursalId = sucursal.id;
    const categoria = await Categoria.create({ sucursal_id: sucursal.id, nombre: 'Categoria QrBaneco Test' });
    categoriaId = categoria.id;
    const producto = await Producto.create({ sucursal_id: sucursal.id, categoria_id: categoriaId, nombre: 'Producto QrBaneco Test', precio: 5, stock: 0 });
    productoId = producto.id;
    await ProductoStockSucursal.create({ producto_id: productoId, sucursal_id: sucursalId, stock: 50 });

    const area = await Area.create({ nombre: 'Area QrBaneco Test', sucursal_id: sucursalId });
    areaId = area.id;
    mesaCobroId = (await Mesa.create({ area_id: areaId, nombre: 'Mesa Cobro QrBaneco Test' })).id;
    const mesaAuto = await Mesa.create({ area_id: areaId, nombre: 'Mesa Auto QrBaneco Test', codigo_qr: `qr-baneco-${Date.now()}` });
    mesaAutoId = mesaAuto.id;
    await MesaSesion.create({ mesa_id: mesaAutoId, sucursal_id: sucursalId, abierta_por: 'staff' });

    const rol = await Rol.findOne({ where: { nombre: 'Cajero' } });
    const hash = await bcrypt.hash('clave123', 10);
    const usuario = await Usuario.create({ rol_id: rol.id, nombre: 'QrBaneco Test', email: 'qrbaneco-test@restaurante.com', contrasena: hash });
    usuarioId = usuario.id;
    await usuario.addSucursal(sucursal);

    const login = await request(app).post('/api/v1/auth/login').send({ email: 'qrbaneco-test@restaurante.com', contrasena: 'clave123' });
    token = login.body.datos.token;

    const caja = await Caja.create({ sucursal_id: sucursalId, nombre: 'Caja QrBaneco Test' });
    cajaId = caja.id;
    const sesion = await SesionCaja.create({ usuario_id: usuarioId, sucursal_id: sucursalId, caja_id: cajaId, monto_apertura: 0 });
    sesionId = sesion.id;
  });

  beforeEach(() => {
    banecoClientMock.estaConfigurado.mockReturnValue(true);
  });

  afterEach(() => { jest.clearAllMocks(); });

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
    await MesaSesion.destroy({ where: { mesa_id: [mesaCobroId, mesaAutoId] } });
    await Mesa.destroy({ where: { area_id: areaId } });
    await Area.destroy({ where: { id: areaId } });
    await ProductoStockSucursal.destroy({ where: { producto_id: productoId } });
    await Producto.destroy({ where: { id: productoId } });
    await Categoria.destroy({ where: { sucursal_id: sucursalId } });
    await Usuario.destroy({ where: { id: usuarioId } });
    await Sucursal.destroy({ where: { id: sucursalId } });
  });

  it('fechaLaPaz devuelve la fecha en America/La_Paz (UTC-4)', () => {
    expect(fechaLaPaz(new Date('2026-12-21T03:30:00Z'))).toBe('2026-12-20');
    expect(fechaLaPaz(new Date('2026-12-21T04:30:00Z'))).toBe('2026-12-21');
  });

  it('modo baneco: la venta QR genera el QR del banco, guarda proveedor y qr_tipo', async () => {
    await setModo('baneco');
    const qrId = mockQrBanco();
    const res = await venta();

    expect(res.status).toBe(201);
    expect(res.body.datos.pago_qr.qr_code).toBe('data:image/png;base64,iVBORw0KGgoBANECO');
    expect(res.body.datos.pago_qr.tx_id).toBe(qrId);
    expect(res.body.datos.pago_qr.monto_neto).toBe(10);
    expect(res.body.datos.pago_qr.comision).toBe(0);
    expect(res.body.datos.pago_qr.monto_total).toBe(10);
    expect(codepayClientMock.generarQr).not.toHaveBeenCalled();

    const pedido = await Pedido.findByPk(res.body.datos.pedido.id);
    expect(pedido.qr_tipo).toBe('baneco');
    expect(pedido.estado).toBe('pendiente_pago');

    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedido.id } });
    expect(pagoQr.proveedor).toBe('baneco');
    expect(pagoQr.tx_id).toBe(qrId);
    expect(parseFloat(pagoQr.comision)).toBe(0);
    expect(parseFloat(pagoQr.monto_total)).toBe(10);

    expect(banecoClientMock.generarQr).toHaveBeenCalledTimes(1);
    const args = banecoClientMock.generarQr.mock.calls[0][0];
    expect(args.transactionId).toBe(pagoQr.order_id);
    expect(args.amount).toBe(10);
    expect(args.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(args.dueDate).toBe(fechaLaPaz(new Date(pagoQr.expires_at)));
    expect(args.branchCode).toBe('E0001');
  });

  it('modo baneco sin credenciales: 409 con mensaje claro, sin PagoQr ni pedido', async () => {
    await setModo('baneco');
    banecoClientMock.estaConfigurado.mockReturnValue(false);
    const pedidosAntes = await Pedido.count({ where: { sucursal_id: sucursalId } });
    const pagosAntes = await PagoQr.count({ where: { sucursal_id: sucursalId } });
    const stockAntes = (await ProductoStockSucursal.findOne({ where: { producto_id: productoId, sucursal_id: sucursalId } })).stock;

    const res = await venta();

    expect(res.status).toBe(409);
    expect(res.body.mensaje).toBe(MSG_SIN_CREDENCIALES);
    expect(banecoClientMock.generarQr).not.toHaveBeenCalled();
    expect(codepayClientMock.generarQr).not.toHaveBeenCalled();
    expect(await PagoQr.count({ where: { sucursal_id: sucursalId } })).toBe(pagosAntes);
    expect(await Pedido.count({ where: { sucursal_id: sucursalId } })).toBe(pedidosAntes);
    const stockDespues = (await ProductoStockSucursal.findOne({ where: { producto_id: productoId, sucursal_id: sucursalId } })).stock;
    expect(stockDespues).toBe(stockAntes);
  });

  it('consultar: banco pagado con qrId, moneda y monto correctos → completado y asiento en caja', async () => {
    await setModo('baneco');
    const qrId = mockQrBanco();
    const res = await venta();
    expect(res.status).toBe(201);
    const pedidoId = res.body.datos.pedido.id;

    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 10 }] });
    const estado = await consultar(pedidoId);

    expect(estado.status).toBe(200);
    expect(estado.body.datos.estado).toBe('completado');
    expect(banecoClientMock.consultarEstado).toHaveBeenCalledWith(qrId);
    expect(codepayClientMock.consultarEstado).not.toHaveBeenCalled();
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('completado');
    const asiento = await LibroCaja.findOne({ where: { referencia_id: pedidoId } });
    expect(asiento).not.toBeNull();
    expect(asiento.metodo_pago).toBe('qr');
  });

  it('consultar: banco dice pagado pero con otro monto → sigue pendiente', async () => {
    await setModo('baneco');
    const qrId = mockQrBanco();
    const res = await venta();
    const pedidoId = res.body.datos.pedido.id;

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 1, pagos: [{ qrId, currency: 'BOB', amount: 11 }] });
    const estado = await consultar(pedidoId);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();

    expect(estado.status).toBe(200);
    expect(estado.body.datos.estado).toBe('pendiente');
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('pendiente_pago');
    expect(await LibroCaja.count({ where: { referencia_id: pedidoId } })).toBe(0);
  });

  it('consultar: QR anulado en el banco (9) → cancelado y el pedido vuelve a su estado previo', async () => {
    await setModo('baneco');
    mockQrBanco();
    const res = await venta();
    const pedidoId = res.body.datos.pedido.id;

    banecoClientMock.consultarEstado.mockResolvedValueOnce({ codigo: 9, pagos: [] });
    const estado = await consultar(pedidoId);

    expect(estado.status).toBe(200);
    expect(estado.body.datos.estado).toBe('cancelado');
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('pendiente');
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.estado).toBe('cancelado');
  });

  it('un QR generado con CodePay se sigue consultando en CodePay aunque el modo cambie a baneco', async () => {
    await setModo('codepay');
    codepayClientMock.generarQr.mockResolvedValueOnce({
      qr_code: 'data:image/png;base64,cp', tx_id: `tx_cp_baneco_${Date.now()}`, amount: 10.35, net_amount: 10, commission_amount: 0.35,
    });
    const res = await venta();
    expect(res.status).toBe(201);
    const pedidoId = res.body.datos.pedido.id;
    const pagoQr = await PagoQr.findOne({ where: { pedido_id: pedidoId } });
    expect(pagoQr.proveedor).toBe('codepay');

    await setModo('baneco');
    codepayClientMock.consultarEstado.mockResolvedValueOnce({ status: 'pending' });
    const estado = await consultar(pedidoId);

    expect(estado.status).toBe(200);
    expect(estado.body.datos.estado).toBe('pendiente');
    expect(codepayClientMock.consultarEstado).toHaveBeenCalledWith(pagoQr.tx_id);
    expect(banecoClientMock.consultarEstado).not.toHaveBeenCalled();
  });

  it('cobrar un pedido de mesa existente en modo baneco genera el QR del banco', async () => {
    await setModo('baneco');
    const creado = await request(app)
      .post('/api/v1/ventas')
      .set('Authorization', `Bearer ${token}`)
      .send({ tipo: 'mesa', mesa_id: mesaCobroId, sesion_caja_id: sesionId });
    expect(creado.status).toBe(201);
    const pedidoId = creado.body.datos.id;
    await request(app)
      .post(`/api/v1/ventas/${pedidoId}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ producto_id: productoId, cantidad: 3 });

    const qrId = mockQrBanco();
    const res = await request(app)
      .post(`/api/v1/ventas/${pedidoId}/cobrar`)
      .set('Authorization', `Bearer ${token}`)
      .send({ metodo_pago: 'qr' });

    expect(res.status).toBe(200);
    expect(res.body.datos.pago_qr.tx_id).toBe(qrId);
    expect(res.body.datos.pago_qr.qr_code).toMatch(/^data:image\/png;base64,/);
    expect(banecoClientMock.generarQr).toHaveBeenCalledTimes(1);
    expect(banecoClientMock.generarQr.mock.calls[0][0].amount).toBe(15);
    expect(codepayClientMock.generarQr).not.toHaveBeenCalled();
    const pedido = await Pedido.findByPk(pedidoId);
    expect(pedido.estado).toBe('pendiente_pago');
    expect(pedido.qr_tipo).toBe('baneco');
  });

  it('autoservicio: modo baneco usa el banco; modo manual sigue con CodePay', async () => {
    const mesa = await Mesa.findByPk(mesaAutoId);

    await setModo('baneco');
    mockQrBanco();
    const enBanco = await request(app)
      .post(`/api/v1/autoservicio/mesa/${mesa.codigo_qr}/pedido`)
      .send({ items: [{ producto_id: productoId, cantidad: 1 }] });
    expect(enBanco.status).toBe(201);
    expect(banecoClientMock.generarQr).toHaveBeenCalledTimes(1);
    expect(codepayClientMock.generarQr).not.toHaveBeenCalled();

    jest.clearAllMocks();
    await setModo('manual');
    codepayClientMock.generarQr.mockResolvedValueOnce({
      qr_code: 'data:image/png;base64,cp', tx_id: `tx_cp_auto_${Date.now()}`, amount: 5.2, net_amount: 5, commission_amount: 0.2,
    });
    const enCodepay = await request(app)
      .post(`/api/v1/autoservicio/mesa/${mesa.codigo_qr}/pedido`)
      .send({ items: [{ producto_id: productoId, cantidad: 1 }] });
    expect(enCodepay.status).toBe(201);
    expect(codepayClientMock.generarQr).toHaveBeenCalledTimes(1);
    expect(banecoClientMock.generarQr).not.toHaveBeenCalled();
  });
});

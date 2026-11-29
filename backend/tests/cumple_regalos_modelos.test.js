const {
  sequelize, Categoria, Producto, Cliente, Usuario, Pedido, DetallePedido,
  CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado,
} = require('../src/models');
const { idSucursalPrincipal } = require('./helpers/sucursalPrincipal');

describe('Modelos de regalo de cumpleaños por niveles', () => {
  let sucursalId, categoria, productoA, productoB, cliente, usuario, nivel, pedido;

  beforeAll(async () => {
    sucursalId = await idSucursalPrincipal();
    const t = Date.now();
    categoria = await Categoria.create({ sucursal_id: sucursalId, nombre: `Cat Cumple Test ${t}` });
    productoA = await Producto.create({ sucursal_id: sucursalId, categoria_id: categoria.id, nombre: `Prod A Cumple ${t}`, precio: 10, es_vendible: 1 });
    productoB = await Producto.create({ sucursal_id: sucursalId, categoria_id: categoria.id, nombre: `Prod B Cumple ${t}`, precio: 20, es_vendible: 1 });
    cliente = await Cliente.create({ nombre: `Cliente Cumple Test ${t}` });
    usuario = await Usuario.findOne();
    nivel = await CumpleNivel.create({ sucursal_id: sucursalId, nombre: 'Nivel test', puntos_meta: 987654 });
    pedido = await Pedido.create({ sucursal_id: sucursalId, usuario_id: usuario.id, tipo: 'llevar', total: 0 });
  });

  afterAll(async () => {
    await CumpleRegaloCanjeado.destroy({ where: { cliente_id: cliente.id } });
    await DetallePedido.destroy({ where: { pedido_id: pedido.id } });
    await Pedido.destroy({ where: { id: pedido.id } });
    await CumpleNivel.destroy({ where: { id: nivel.id } });
    await Cliente.destroy({ where: { id: cliente.id } });
    await Producto.destroy({ where: { id: [productoA.id, productoB.id] } });
    await Categoria.destroy({ where: { id: categoria.id } });
    await sequelize.close();
  });

  test('un nivel se lee con sus productos', async () => {
    await CumpleNivelProducto.create({ nivel_id: nivel.id, producto_id: productoA.id, cantidad: 2 });
    await CumpleNivelProducto.create({ nivel_id: nivel.id, producto_id: productoB.id });
    const leido = await CumpleNivel.findByPk(nivel.id, {
      include: [{ model: CumpleNivelProducto, as: 'productos', include: [{ model: Producto, as: 'producto' }] }],
    });
    expect(leido.productos).toHaveLength(2);
    const a = leido.productos.find((p) => p.producto_id === productoA.id);
    expect(a.cantidad).toBe(2);
    expect(a.producto.nombre).toBe(productoA.nombre);
    expect(leido.productos.find((p) => p.producto_id === productoB.id).cantidad).toBe(1);
  });

  test('DetallePedido acepta es_regalo y Pedido tiene puntos_regalo', async () => {
    const det = await DetallePedido.create({ pedido_id: pedido.id, producto_id: productoA.id, cantidad: 1, precio: 10, es_regalo: true });
    expect(Boolean((await DetallePedido.findByPk(det.id)).es_regalo)).toBe(true);
    expect((await Pedido.findByPk(pedido.id)).puntos_regalo).toBe(0);
  });

  test('un cliente solo puede canjear un regalo por año de cumpleaños', async () => {
    const datos = { cliente_id: cliente.id, anio_cumple: 2026, nivel_id: nivel.id, pedido_id: pedido.id, puntos: 100 };
    await CumpleRegaloCanjeado.create(datos);
    await expect(CumpleRegaloCanjeado.create(datos)).rejects.toMatchObject({ name: 'SequelizeUniqueConstraintError' });
    const otroAnio = await CumpleRegaloCanjeado.create({ ...datos, anio_cumple: 2027 });
    expect(otroAnio.creado_en).toBeTruthy();
  });
});

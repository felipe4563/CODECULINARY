const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const {
  Sucursal, Categoria, Producto, Pedido, DetallePedido, Rol, Usuario, Cliente, Configuracion,
  CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado, Caja, SesionCaja, LibroCaja,
} = require('../src/models');

const CLAVES = [
  'cumple_activo', 'cumple_regalo_activo', 'fidelidad_activa', 'cumple_dias_anticipacion', 'cumple_vigencia_dias',
  'puntos_por_bs', 'valor_punto_bs', 'fidelidad_canje_efectivo', 'qr_pos_modo', 'flujo_cocina',
];
const hoyBolivia = () => new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function setConfig(clave, valor) {
  const [fila] = await Configuracion.findOrCreate({ where: { clave }, defaults: { valor } });
  if (fila.valor !== valor) await fila.update({ valor });
}

describe('Ticket y reporte de regalos de cumpleaños', () => {
  let suc, suc2, cat, plato, torta, usuario, token, nivel, caja, sesion, cliente, pedido;
  const ts = Date.now();
  const previos = {};
  const auth = () => ({ Authorization: `Bearer ${token}` });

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
    await setConfig('qr_pos_modo', 'manual');

    suc = await Sucursal.create({ nombre: `Suc Cumple Rep ${ts}` });
    suc2 = await Sucursal.create({ nombre: `Suc Cumple Rep2 ${ts}` });
    cat = await Categoria.create({ sucursal_id: suc.id, nombre: 'Cat Cumple Rep' });
    plato = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Plato', precio: 50, stock: null });
    torta = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Torta', precio: 30, stock: null });
    nivel = await CumpleNivel.create({ sucursal_id: suc.id, nombre: 'Bronce', puntos_meta: 200 });
    await CumpleNivelProducto.create({ nivel_id: nivel.id, producto_id: torta.id, cantidad: 1 });

    const rol = await Rol.findOne({ where: { nombre: 'Administrador' } });
    const hash = await bcrypt.hash('clave123', 10);
    usuario = await Usuario.create({ rol_id: rol.id, nombre: `Cumple Rep ${ts}`, email: `cumple-rep-${ts}@restaurante.com`, contrasena: hash });
    await usuario.addSucursal(suc);
    const login = await request(app).post('/api/v1/auth/login').send({ email: usuario.email, contrasena: 'clave123' });
    token = login.body.datos.token;

    caja = await Caja.create({ sucursal_id: suc.id, nombre: `Caja Cumple Rep ${ts}` });
    sesion = await SesionCaja.create({ usuario_id: usuario.id, sucursal_id: suc.id, caja_id: caja.id, monto_apertura: 0 });

    cliente = await Cliente.create({
      nombre: `Cumple Rep ${ts}`, numero_documento: `cumple-rep-${ts}`, puntos: 200, fecha_nacimiento: `1990${hoyBolivia().slice(4)}`,
    });
    pedido = await Pedido.create({
      sucursal_id: suc.id, usuario_id: usuario.id, sesion_caja_id: sesion.id, tipo: 'llevar', estado: 'pendiente', cliente_id: cliente.id,
    });
    const item = await request(app).post(`/api/v1/ventas/${pedido.id}/items`).set(auth()).send({ producto_id: plato.id, cantidad: 1 });
    expect(item.status).toBe(201);
    const reg = await request(app).post(`/api/v1/ventas/${pedido.id}/regalo-cumple`).set(auth());
    expect(reg.status).toBe(200);
  });

  afterAll(async () => {
    const ids = (await Pedido.findAll({ where: { sucursal_id: suc.id }, attributes: ['id'] })).map((p) => p.id);
    await CumpleRegaloCanjeado.destroy({ where: { cliente_id: cliente.id } });
    await DetallePedido.destroy({ where: { pedido_id: ids } });
    await LibroCaja.destroy({ where: { sesion_caja_id: sesion.id } });
    await Pedido.destroy({ where: { id: ids } });
    await SesionCaja.destroy({ where: { id: sesion.id } });
    await Caja.destroy({ where: { id: caja.id } });
    await CumpleNivelProducto.destroy({ where: { nivel_id: nivel.id } });
    await CumpleNivel.destroy({ where: { id: nivel.id } });
    await Cliente.destroy({ where: { id: cliente.id } });
    await Usuario.destroy({ where: { id: usuario.id } });
    await Producto.destroy({ where: { id: [plato.id, torta.id] } });
    await Categoria.destroy({ where: { sucursal_id: suc.id } });
    await Sucursal.destroy({ where: { id: [suc.id, suc2.id] } });
    for (const k of CLAVES) {
      if (previos[k] === null) await Configuracion.destroy({ where: { clave: k } });
      else await setConfig(k, previos[k]);
    }
  });

  it('el payload de cobrar marca la línea de regalo con (REGALO) sin tocar la base', async () => {
    const res = await request(app).post(`/api/v1/ventas/${pedido.id}/cobrar`).set(auth())
      .send({ metodo_pago: 'efectivo', monto_recibido: 50, total_esperado: 50 });
    expect(res.status).toBe(200);
    const nombres = res.body.datos.datos_impresion.caja.pedido.detalles.map((d) => d.producto.nombre);
    expect(nombres).toEqual(expect.arrayContaining(['Plato', 'Torta (REGALO)']));
    expect(nombres).not.toContain('Torta');
    const t = await Producto.findByPk(torta.id);
    expect(t.nombre).toBe('Torta');
  });

  it('/canjes devuelve el canje dentro del rango y no los de fuera', async () => {
    const hoy = hoyBolivia();
    const res = await request(app).get(`/api/v1/cumple-regalos/canjes?desde=${hoy}&hasta=${hoy}`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.datos).toHaveLength(1);
    const c = res.body.datos[0];
    expect(c).toMatchObject({
      pedido_id: pedido.id, puntos: 200,
      cliente: { id: cliente.id, nombre: cliente.nombre },
      nivel: { puntos_meta: 200, nombre: 'Bronce' },
      usuario: { nombre: usuario.nombre },
      productos: [{ nombre: 'Torta', cantidad: 1 }],
    });

    const fuera = await request(app).get('/api/v1/cumple-regalos/canjes?desde=2000-01-01&hasta=2000-01-02').set(auth());
    expect(fuera.status).toBe(200);
    expect(fuera.body.datos).toHaveLength(0);
  });

  it('/canjes valida las fechas', async () => {
    const r1 = await request(app).get('/api/v1/cumple-regalos/canjes').set(auth());
    expect(r1.status).toBe(400);
    const r2 = await request(app).get('/api/v1/cumple-regalos/canjes?desde=hoy&hasta=2026-01-01').set(auth());
    expect(r2.status).toBe(400);
  });
});

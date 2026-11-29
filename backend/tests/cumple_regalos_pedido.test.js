const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const {
  Sucursal, Categoria, Producto, Pedido, DetallePedido, Rol, Usuario, Cliente, Configuracion,
  CumpleNivel, CumpleNivelProducto,
} = require('../src/models');

const CLAVES = ['cumple_activo', 'cumple_regalo_activo', 'fidelidad_activa', 'cumple_dias_anticipacion', 'cumple_vigencia_dias'];
const hoyBolivia = () => new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function setConfig(clave, valor) {
  const [fila] = await Configuracion.findOrCreate({ where: { clave }, defaults: { valor } });
  if (fila.valor !== valor) await fila.update({ valor });
}

describe('Pedido: asignar cliente y regalo de cumpleaños', () => {
  let suc, cat, prodRegalo, prodNormal, usuario, token, nivel;
  const ts = Date.now();
  const previos = {};
  const clientes = [];
  const pedidos = [];
  const nivelesExtra = [];
  const productosExtra = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const nuevoCliente = async (extra = {}) => {
    const c = await Cliente.create({
      nombre: `Cumple Ped ${ts}`, numero_documento: `cumple-ped-${ts}-${clientes.length}`,
      puntos: 500, fecha_nacimiento: `1990${hoyBolivia().slice(4)}`, ...extra,
    });
    clientes.push(c);
    return c;
  };
  const nuevoPedido = async (extra = {}) => {
    const p = await Pedido.create({ sucursal_id: suc.id, usuario_id: usuario.id, tipo: 'llevar', estado: 'pendiente', ...extra });
    pedidos.push(p.id);
    return p;
  };
  const lineasRegalo = (id) => DetallePedido.findAll({ where: { pedido_id: id, es_regalo: 1 } });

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

    suc = await Sucursal.create({ nombre: `Suc Cumple Ped ${ts}` });
    cat = await Categoria.create({ sucursal_id: suc.id, nombre: 'Cat Cumple Ped' });
    prodRegalo = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Postre Regalo', precio: 20, stock: 0 });
    prodNormal = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Plato Normal', precio: 30, stock: 0 });
    nivel = await CumpleNivel.create({ sucursal_id: suc.id, nombre: 'Bronce', puntos_meta: 200 });
    await CumpleNivelProducto.create({ nivel_id: nivel.id, producto_id: prodRegalo.id, cantidad: 2 });

    const rol = await Rol.findOne({ where: { nombre: 'Administrador' } });
    const hash = await bcrypt.hash('clave123', 10);
    usuario = await Usuario.create({ rol_id: rol.id, nombre: `Cumple Ped ${ts}`, email: `cumple-ped-${ts}@restaurante.com`, contrasena: hash });
    await usuario.addSucursal(suc);
    const login = await request(app).post('/api/v1/auth/login').send({ email: usuario.email, contrasena: 'clave123' });
    token = login.body.datos.token;
  });

  afterAll(async () => {
    const { CumpleRegaloCanjeado } = require('../src/models');
    await CumpleRegaloCanjeado.destroy({ where: { cliente_id: clientes.map((c) => c.id) } });
    await DetallePedido.destroy({ where: { pedido_id: pedidos } });
    await Pedido.destroy({ where: { id: pedidos } });
    await CumpleNivelProducto.destroy({ where: { nivel_id: [nivel.id, ...nivelesExtra] } });
    await CumpleNivel.destroy({ where: { id: [nivel.id, ...nivelesExtra] } });
    await Cliente.destroy({ where: { id: clientes.map((c) => c.id) } });
    await Usuario.destroy({ where: { id: usuario.id } });
    await Producto.destroy({ where: { id: [prodRegalo.id, prodNormal.id, ...productosExtra] } });
    await Categoria.destroy({ where: { sucursal_id: suc.id } });
    await Sucursal.destroy({ where: { id: suc.id } });
    for (const k of CLAVES) {
      if (previos[k] === null) await Configuracion.destroy({ where: { clave: k } });
      else await setConfig(k, previos[k]);
    }
  });

  it('asignar cliente al pedido', async () => {
    const c = await nuevoCliente();
    const p = await nuevoPedido();
    const res = await request(app).patch(`/api/v1/ventas/${p.id}/cliente`).set(auth()).send({ cliente_id: c.id });
    expect(res.status).toBe(200);
    expect(res.body.datos.cliente_id).toBe(c.id);
  });

  it('cliente inexistente → 404', async () => {
    const p = await nuevoPedido();
    const res = await request(app).patch(`/api/v1/ventas/${p.id}/cliente`).set(auth()).send({ cliente_id: 99999999 });
    expect(res.status).toBe(404);
  });

  it('aplicar sin cliente → 400', async () => {
    const p = await nuevoPedido();
    const res = await request(app).post(`/api/v1/ventas/${p.id}/regalo-cumple`).set(auth());
    expect(res.status).toBe(400);
  });

  describe('con cliente en ventana', () => {
    let c, p;
    beforeAll(async () => {
      c = await nuevoCliente();
      p = await nuevoPedido({ cliente_id: c.id });
      await request(app).post(`/api/v1/ventas/${p.id}/items`).set(auth()).send({ producto_id: prodNormal.id, cantidad: 1 });
    });

    it('aplicar crea líneas a precio 0 sin cambiar el total', async () => {
      const antes = Number((await Pedido.findByPk(p.id)).total);
      expect(antes).toBe(30);
      const res = await request(app).post(`/api/v1/ventas/${p.id}/regalo-cumple`).set(auth());
      expect(res.status).toBe(200);
      const lineas = await lineasRegalo(p.id);
      expect(lineas).toHaveLength(1);
      expect(Number(lineas[0].precio)).toBe(0);
      expect(lineas[0].cantidad).toBe(2);
      expect(lineas[0].producto_id).toBe(prodRegalo.id);
      expect(Number((await Pedido.findByPk(p.id)).total)).toBe(30);
    });

    it('aplicar dos veces → 409', async () => {
      const res = await request(app).post(`/api/v1/ventas/${p.id}/regalo-cumple`).set(auth());
      expect(res.status).toBe(409);
    });

    it('PUT y DELETE de la línea de regalo → 409', async () => {
      const [l] = await lineasRegalo(p.id);
      const put = await request(app).put(`/api/v1/ventas/${p.id}/items/${l.id}`).set(auth()).send({ cantidad: 5 });
      const del = await request(app).delete(`/api/v1/ventas/${p.id}/items/${l.id}`).set(auth());
      expect(put.status).toBe(409);
      expect(put.body.mensaje).toBe('Las líneas de regalo solo se quitan con "Quitar regalo"');
      expect(del.status).toBe(409);
      expect(await lineasRegalo(p.id)).toHaveLength(1);
    });

    it('cambiar de cliente borra el regalo', async () => {
      const otro = await nuevoCliente();
      const res = await request(app).patch(`/api/v1/ventas/${p.id}/cliente`).set(auth()).send({ cliente_id: otro.id });
      expect(res.status).toBe(200);
      expect(await lineasRegalo(p.id)).toHaveLength(0);
      expect(Number((await Pedido.findByPk(p.id)).total)).toBe(30);
    });

    it('quitar → sin líneas de regalo; sin regalo → 409', async () => {
      const c2 = await nuevoCliente();
      const p2 = await nuevoPedido({ cliente_id: c2.id });
      await request(app).post(`/api/v1/ventas/${p2.id}/regalo-cumple`).set(auth());
      expect(await lineasRegalo(p2.id)).toHaveLength(1);
      const res = await request(app).delete(`/api/v1/ventas/${p2.id}/regalo-cumple`).set(auth());
      expect(res.status).toBe(200);
      expect(await lineasRegalo(p2.id)).toHaveLength(0);
      const otra = await request(app).delete(`/api/v1/ventas/${p2.id}/regalo-cumple`).set(auth());
      expect(otra.status).toBe(409);
    });

    it('dos aplicar en paralelo → un solo regalo', async () => {
      const cp = await nuevoCliente();
      const pp = await nuevoPedido({ cliente_id: cp.id });
      const url = `/api/v1/ventas/${pp.id}/regalo-cumple`;
      const rs = await Promise.all([request(app).post(url).set(auth()), request(app).post(url).set(auth())]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await lineasRegalo(pp.id)).toHaveLength(1);
    });

    it('cliente sin puntos suficientes → 409', async () => {
      const pobre = await nuevoCliente({ puntos: 10 });
      const p3 = await nuevoPedido({ cliente_id: pobre.id });
      const res = await request(app).post(`/api/v1/ventas/${p3.id}/regalo-cumple`).set(auth());
      expect(res.status).toBe(409);
    });
  });
  describe('nivel con opciones a elegir', () => {
    let vino, cerveza, c, p;
    const aplicar = (id, body) => request(app).post(`/api/v1/ventas/${id}/regalo-cumple`).set(auth()).send(body || {});

    beforeAll(async () => {
      vino = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Vino', precio: 40, stock: 0 });
      cerveza = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Cerveza', precio: 15, stock: 0 });
      productosExtra.push(vino.id, cerveza.id);
      const n = await CumpleNivel.create({ sucursal_id: suc.id, nombre: 'Oro', puntos_meta: 1000 });
      nivelesExtra.push(n.id);
      await CumpleNivelProducto.create({ nivel_id: n.id, producto_id: prodRegalo.id, cantidad: 1 });
      await CumpleNivelProducto.create({ nivel_id: n.id, producto_id: vino.id, cantidad: 1, es_opcion: true });
      await CumpleNivelProducto.create({ nivel_id: n.id, producto_id: cerveza.id, cantidad: 2, es_opcion: true });
      c = await nuevoCliente({ puntos: 1500 });
      p = await nuevoPedido({ cliente_id: c.id });
    });

    it('aplicar sin opción → 400', async () => {
      const res = await aplicar(p.id);
      expect(res.status).toBe(400);
      expect(res.body.mensaje).toBe('Elige una opción del regalo');
      expect(await lineasRegalo(p.id)).toHaveLength(0);
    });

    it('con una opción fuera del grupo → 400', async () => {
      const res = await aplicar(p.id, { opcion_producto_id: prodNormal.id });
      expect(res.status).toBe(400);
      expect(res.body.mensaje).toBe('Esa opción no está disponible en el regalo');
      expect(await lineasRegalo(p.id)).toHaveLength(0);
    });

    it('con una opción del grupo no vendible hoy → 400', async () => {
      await Producto.update({ disponible_hoy: 0 }, { where: { id: cerveza.id } });
      try {
        const res = await aplicar(p.id, { opcion_producto_id: cerveza.id });
        expect(res.status).toBe(400);
        expect(res.body.mensaje).toBe('Esa opción no está disponible en el regalo');
      } finally {
        await Producto.update({ disponible_hoy: 1 }, { where: { id: cerveza.id } });
      }
    });

    it('con Vino → líneas fijas + Vino a Bs 0', async () => {
      const res = await aplicar(p.id, { opcion_producto_id: vino.id });
      expect(res.status).toBe(200);
      const lineas = await lineasRegalo(p.id);
      expect(lineas).toHaveLength(2);
      const porProducto = Object.fromEntries(lineas.map((l) => [l.producto_id, l]));
      expect(porProducto[prodRegalo.id].cantidad).toBe(1);
      expect(porProducto[vino.id].cantidad).toBe(1);
      expect(lineas.every((l) => Number(l.precio) === 0)).toBe(true);
      expect(porProducto[cerveza.id]).toBeUndefined();
    });

    it('nivel sin opciones: opcion_producto_id se ignora', async () => {
      const c2 = await nuevoCliente({ puntos: 500 });
      const p2 = await nuevoPedido({ cliente_id: c2.id });
      const res = await aplicar(p2.id, { opcion_producto_id: vino.id });
      expect(res.status).toBe(200);
      const lineas = await lineasRegalo(p2.id);
      expect(lineas).toHaveLength(1);
      expect(lineas[0].producto_id).toBe(prodRegalo.id);
    });
  });
});

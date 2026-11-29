const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const {
  Sucursal, Categoria, Producto, Pedido, Rol, Usuario, Cliente, Configuracion,
  CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado,
} = require('../src/models');

const CLAVES = ['cumple_activo', 'cumple_regalo_activo', 'fidelidad_activa', 'cumple_dias_anticipacion', 'cumple_vigencia_dias'];

function hoyBolivia() {
  return new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function sumarDias(iso, d) {
  const x = new Date(`${iso}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + d);
  return x.toISOString().slice(0, 10);
}
async function setConfig(clave, valor) {
  const [fila] = await Configuracion.findOrCreate({ where: { clave }, defaults: { valor } });
  if (fila.valor !== valor) await fila.update({ valor });
}

describe('API de regalo de cumpleaños por niveles', () => {
  let sucA, sucB, catA, catB, prodA, prodB, usuario, token;
  const ts = Date.now();
  const previos = {};
  const clientes = [];
  const pedidos = [];
  const extras = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const nuevoCliente = async (extra) => {
    const c = await Cliente.create({ nombre: `Cumple Api ${ts}`, numero_documento: `cumple-api-${ts}-${clientes.length}`, ...extra });
    clientes.push(c);
    return c;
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

    sucA = await Sucursal.create({ nombre: `Suc Cumple A ${ts}` });
    sucB = await Sucursal.create({ nombre: `Suc Cumple B ${ts}` });
    catA = await Categoria.create({ sucursal_id: sucA.id, nombre: 'Cat Cumple A' });
    catB = await Categoria.create({ sucursal_id: sucB.id, nombre: 'Cat Cumple B' });
    prodA = await Producto.create({ sucursal_id: sucA.id, categoria_id: catA.id, nombre: 'Postre Cumple', precio: 20, stock: 0 });
    prodB = await Producto.create({ sucursal_id: sucB.id, categoria_id: catB.id, nombre: 'Postre Otra Suc', precio: 20, stock: 0 });

    const rol = await Rol.findOne({ where: { nombre: 'Administrador' } });
    const hash = await bcrypt.hash('clave123', 10);
    usuario = await Usuario.create({ rol_id: rol.id, nombre: `Cumple Api ${ts}`, email: `cumple-api-${ts}@restaurante.com`, contrasena: hash });
    await usuario.addSucursal(sucA);
    const login = await request(app).post('/api/v1/auth/login').send({ email: usuario.email, contrasena: 'clave123' });
    token = login.body.datos.token; // única sucursal → login directo
  });

  afterAll(async () => {
    const niveles = await CumpleNivel.findAll({ where: { sucursal_id: [sucA.id, sucB.id] } });
    const ids = niveles.map((n) => n.id);
    await CumpleRegaloCanjeado.destroy({ where: { cliente_id: clientes.map((c) => c.id) } });
    await Pedido.destroy({ where: { id: pedidos } });
    await CumpleNivelProducto.destroy({ where: { nivel_id: ids } });
    await CumpleNivel.destroy({ where: { id: ids } });
    await Cliente.destroy({ where: { id: clientes.map((c) => c.id) } });
    await Usuario.destroy({ where: { id: usuario.id } });
    await Producto.destroy({ where: { id: [prodA.id, prodB.id, ...extras] } });
    await Categoria.destroy({ where: { sucursal_id: [sucA.id, sucB.id] } });
    await Sucursal.destroy({ where: { id: [sucA.id, sucB.id] } });
    for (const k of CLAVES) {
      if (previos[k] === null) await Configuracion.destroy({ where: { clave: k } });
      else await setConfig(k, previos[k]);
    }
  });

  describe('niveles', () => {
    let nivel200;

    it('sin token → 401', async () => {
      const res = await request(app).get('/api/v1/cumple-regalos/niveles');
      expect(res.status).toBe(401);
    });

    it('crea un nivel de 200 con un producto → 201', async () => {
      const res = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'Bronce', puntos_meta: 200, productos: [{ producto_id: prodA.id, cantidad: 2 }] });
      expect(res.status).toBe(201);
      expect(res.body.datos.puntos_meta).toBe(200);
      expect(res.body.datos.productos).toHaveLength(1);
      nivel200 = res.body.datos;
    });

    it('otro nivel de 200 en la sucursal → 409', async () => {
      const res = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'Repetido', puntos_meta: 200, productos: [{ producto_id: prodA.id, cantidad: 1 }] });
      expect(res.status).toBe(409);
    });

    it('un producto de otra sucursal → 400', async () => {
      const res = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'Ajeno', puntos_meta: 300, productos: [{ producto_id: prodB.id, cantidad: 1 }] });
      expect(res.status).toBe(400);
    });

    it('el mismo producto dos veces en un nivel → 400', async () => {
      const res = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'Doble', puntos_meta: 400, productos: [{ producto_id: prodA.id, cantidad: 1 }, { producto_id: prodA.id, cantidad: 2 }] });
      expect(res.status).toBe(400);
      expect(res.body.mensaje).toBe('Un producto no puede repetirse en el mismo nivel');
    });

    it('puntos_meta o cantidad inválidos → 400', async () => {
      const a = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'X', puntos_meta: 0, productos: [{ producto_id: prodA.id, cantidad: 1 }] });
      const b = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'X', puntos_meta: 50, productos: [{ producto_id: prodA.id, cantidad: 0 }] });
      expect(a.status).toBe(400);
      expect(b.status).toBe(400);
    });

    it('GET /niveles lista con productos', async () => {
      const res = await request(app).get('/api/v1/cumple-regalos/niveles').set(auth());
      expect(res.status).toBe(200);
      const n = res.body.datos.find((x) => x.id === nivel200.id);
      expect(n.productos[0].producto_id).toBe(prodA.id);
    });

    it('PUT reemplaza los productos', async () => {
      const res = await request(app).put(`/api/v1/cumple-regalos/niveles/${nivel200.id}`).set(auth())
        .send({ nombre: 'Bronce 2', productos: [{ producto_id: prodA.id, cantidad: 3 }] });
      expect(res.status).toBe(200);
      expect(res.body.datos.nombre).toBe('Bronce 2');
      expect(res.body.datos.productos).toHaveLength(1);
      expect(res.body.datos.productos[0].cantidad).toBe(3);
    });

    it('PATCH desactivar → activo false', async () => {
      const tmp = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'Temp', puntos_meta: 999, productos: [{ producto_id: prodA.id, cantidad: 1 }] });
      const res = await request(app).patch(`/api/v1/cumple-regalos/niveles/${tmp.body.datos.id}/desactivar`).set(auth());
      expect(res.status).toBe(200);
      expect(!!res.body.datos.activo).toBe(false);
    });
  });

  describe('disponible', () => {
    let cliente, nivel1000;
    const enDosDias = () => `1990${sumarDias(hoyBolivia(), 2).slice(4)}`;
    const consulta = (c, extra = '') => request(app).get(`/api/v1/cumple-regalos/disponible?cliente_id=${c.id}${extra}`).set(auth());

    beforeAll(async () => {
      // El nivel de 200 ya existe por los tests anteriores; se agrega uno de 1000.
      const r = await request(app).post('/api/v1/cumple-regalos/niveles').set(auth())
        .send({ nombre: 'Oro', puntos_meta: 1000, productos: [{ producto_id: prodA.id, cantidad: 1 }] });
      nivel1000 = r.body.datos;
      cliente = await nuevoCliente({ puntos: 700, fecha_nacimiento: enDosDias() });
    });

    it('en ventana con 700 puntos → nivel de 200', async () => {
      const res = await consulta(cliente);
      expect(res.status).toBe(200);
      expect(res.body.datos.disponible).toBe(true);
      expect(res.body.datos.nivel.puntos_meta).toBe(200);
      expect(res.body.datos.nivel.productos[0]).toMatchObject({ producto_id: prodA.id, nombre: 'Postre Cumple', cantidad: 3 });
      expect(res.body.datos.puntos_cliente).toBe(700);
    });

    it('puntos_canjear=600 → sin_nivel', async () => {
      const res = await consulta(cliente, '&puntos_canjear=600');
      expect(res.body.datos).toMatchObject({ disponible: false, motivo: 'sin_nivel' });
    });

    it('fuera de ventana → fuera_de_ventana', async () => {
      const lejos = await nuevoCliente({ puntos: 700, fecha_nacimiento: `1990${sumarDias(hoyBolivia(), 90).slice(4)}` });
      const res = await consulta(lejos);
      expect(res.body.datos).toMatchObject({ disponible: false, motivo: 'fuera_de_ventana' });
    });

    it('sin fecha de nacimiento → sin_fecha_nacimiento', async () => {
      const c = await nuevoCliente({ puntos: 700 });
      const res = await consulta(c);
      expect(res.body.datos.motivo).toBe('sin_fecha_nacimiento');
    });

    it('con canje del año registrado → ya_canjeado', async () => {
      const c = await nuevoCliente({ puntos: 700, fecha_nacimiento: enDosDias() });
      const anio = Number(sumarDias(hoyBolivia(), 2).slice(0, 4));
      const pedido = await Pedido.create({ sucursal_id: sucA.id, usuario_id: usuario.id, tipo: 'llevar' });
      pedidos.push(pedido.id);
      await CumpleRegaloCanjeado.create({ cliente_id: c.id, anio_cumple: anio, nivel_id: nivel1000.id, pedido_id: pedido.id, puntos: 200 });
      const res = await consulta(c);
      expect(res.body.datos).toMatchObject({ disponible: false, motivo: 'ya_canjeado' });
    });

    it('producto no vendible hoy → producto_no_disponible con faltantes', async () => {
      await Producto.update({ disponible_hoy: 0 }, { where: { id: prodA.id } });
      try {
        const res = await consulta(cliente);
        expect(res.body.datos).toMatchObject({ disponible: false, motivo: 'producto_no_disponible', faltantes: ['Postre Cumple'] });
        expect(res.body.datos.nivel.puntos_meta).toBe(200);
      } finally {
        await Producto.update({ disponible_hoy: 1 }, { where: { id: prodA.id } });
      }
    });

    it('cumple_regalo_activo=false → inactivo', async () => {
      await setConfig('cumple_regalo_activo', 'false');
      try {
        const res = await consulta(cliente);
        expect(res.body.datos).toMatchObject({ disponible: false, motivo: 'inactivo' });
      } finally {
        await setConfig('cumple_regalo_activo', 'true');
      }
    });
  });
  describe('opciones a elegir', () => {
    let vino, cerveza, torta, nivelOp;
    const enDosDias = () => `1990${sumarDias(hoyBolivia(), 2).slice(4)}`;
    const crear = (body) => request(app).post('/api/v1/cumple-regalos/niveles').set(auth()).send(body);

    beforeAll(async () => {
      torta = await Producto.create({ sucursal_id: sucA.id, categoria_id: catA.id, nombre: 'Torta Op', precio: 30, stock: 0 });
      vino = await Producto.create({ sucursal_id: sucA.id, categoria_id: catA.id, nombre: 'Vino Op', precio: 40, stock: 0 });
      cerveza = await Producto.create({ sucursal_id: sucA.id, categoria_id: catA.id, nombre: 'Cerveza Op', precio: 15, stock: 0 });
      extras.push(torta.id, vino.id, cerveza.id);
    });

    it('crea un nivel con opciones → 201 y GET /niveles las devuelve aparte de los fijos', async () => {
      const res = await crear({
        nombre: 'Platino', puntos_meta: 5000,
        productos: [{ producto_id: torta.id, cantidad: 1 }],
        opciones: [{ producto_id: vino.id, cantidad: 1 }, { producto_id: cerveza.id, cantidad: 2 }],
      });
      expect(res.status).toBe(201);
      expect(res.body.datos.productos.map((p) => p.producto_id)).toEqual([torta.id]);
      expect(res.body.datos.opciones.map((p) => p.producto_id).sort()).toEqual([vino.id, cerveza.id].sort());
      nivelOp = res.body.datos;

      const lista = await request(app).get('/api/v1/cumple-regalos/niveles').set(auth());
      const n = lista.body.datos.find((x) => x.id === nivelOp.id);
      expect(n.productos).toHaveLength(1);
      expect(n.productos[0].producto_id).toBe(torta.id);
      expect(n.opciones).toHaveLength(2);
      expect(n.opciones.find((o) => o.producto_id === cerveza.id).cantidad).toBe(2);
      const sinOpciones = lista.body.datos.find((x) => x.id !== nivelOp.id);
      expect(sinOpciones.opciones).toEqual([]);
    });

    it('opciones con una sola → 400', async () => {
      const res = await crear({
        nombre: 'Una', puntos_meta: 5100,
        productos: [{ producto_id: torta.id, cantidad: 1 }], opciones: [{ producto_id: vino.id, cantidad: 1 }],
      });
      expect(res.status).toBe(400);
      expect(res.body.mensaje).toBe('El grupo para elegir necesita al menos 2 opciones');
    });

    it('producto repetido entre fijo y opción → 400', async () => {
      const res = await crear({
        nombre: 'Rep', puntos_meta: 5200,
        productos: [{ producto_id: vino.id, cantidad: 1 }],
        opciones: [{ producto_id: vino.id, cantidad: 1 }, { producto_id: cerveza.id, cantidad: 1 }],
      });
      expect(res.status).toBe(400);
      expect(res.body.mensaje).toBe('Un producto no puede repetirse en el mismo nivel');
    });

    it('opción de otra sucursal → 400', async () => {
      const res = await crear({
        nombre: 'Ajena', puntos_meta: 5300,
        productos: [{ producto_id: torta.id, cantidad: 1 }],
        opciones: [{ producto_id: vino.id, cantidad: 1 }, { producto_id: prodB.id, cantidad: 1 }],
      });
      expect(res.status).toBe(400);
    });

    it('/disponible devuelve las opciones con disponible', async () => {
      const c = await nuevoCliente({ puntos: 6000, fecha_nacimiento: enDosDias() });
      await Producto.update({ disponible_hoy: 0 }, { where: { id: cerveza.id } });
      try {
        const res = await request(app).get(`/api/v1/cumple-regalos/disponible?cliente_id=${c.id}`).set(auth());
        expect(res.body.datos.disponible).toBe(true);
        expect(res.body.datos.nivel.id).toBe(nivelOp.id);
        expect(res.body.datos.nivel.productos).toEqual([{ producto_id: torta.id, nombre: 'Torta Op', cantidad: 1, precio: 30 }]);
        const porId = Object.fromEntries(res.body.datos.nivel.opciones.map((o) => [o.producto_id, o]));
        expect(porId[vino.id]).toEqual({ producto_id: vino.id, nombre: 'Vino Op', cantidad: 1, precio: 40, disponible: true });
        expect(porId[cerveza.id]).toMatchObject({ cantidad: 2, disponible: false });
      } finally {
        await Producto.update({ disponible_hoy: 1 }, { where: { id: cerveza.id } });
      }
    });

    it('ninguna opción vendible hoy → producto_no_disponible con las opciones como faltantes', async () => {
      const c = await nuevoCliente({ puntos: 6000, fecha_nacimiento: enDosDias() });
      await Producto.update({ disponible_hoy: 0 }, { where: { id: [vino.id, cerveza.id] } });
      try {
        const res = await request(app).get(`/api/v1/cumple-regalos/disponible?cliente_id=${c.id}`).set(auth());
        expect(res.body.datos).toMatchObject({ disponible: false, motivo: 'producto_no_disponible' });
        expect(res.body.datos.faltantes.sort()).toEqual(['Cerveza Op', 'Vino Op']);
      } finally {
        await Producto.update({ disponible_hoy: 1 }, { where: { id: [vino.id, cerveza.id] } });
      }
    });

    it('PUT reemplaza fijos y opciones', async () => {
      const res = await request(app).put(`/api/v1/cumple-regalos/niveles/${nivelOp.id}`).set(auth())
        .send({ productos: [], opciones: [{ producto_id: torta.id, cantidad: 1 }, { producto_id: vino.id, cantidad: 1 }] });
      expect(res.status).toBe(200);
      expect(res.body.datos.productos).toEqual([]);
      expect(res.body.datos.opciones.map((o) => o.producto_id).sort()).toEqual([torta.id, vino.id].sort());
      const sinNada = await request(app).put(`/api/v1/cumple-regalos/niveles/${nivelOp.id}`).set(auth())
        .send({ productos: [], opciones: [] });
      expect(sinNada.status).toBe(400);
    });

    describe('PUT parcial conserva la otra lista', () => {
      let nivelP;
      const put = (body) => request(app).put(`/api/v1/cumple-regalos/niveles/${nivelP.id}`).set(auth()).send(body);
      const ids = (l) => l.map((x) => x.producto_id).sort();

      beforeEach(async () => {
        const res = await crear({
          nombre: 'Parcial', puntos_meta: 5400 + Math.floor(Math.random() * 1000),
          productos: [{ producto_id: torta.id, cantidad: 1 }],
          opciones: [{ producto_id: vino.id, cantidad: 1 }, { producto_id: cerveza.id, cantidad: 2 }],
        });
        expect(res.status).toBe(201);
        nivelP = res.body.datos;
      });
      afterEach(async () => {
        await CumpleNivelProducto.destroy({ where: { nivel_id: nivelP.id } });
        await CumpleNivel.destroy({ where: { id: nivelP.id } });
      });

      it('solo productos conserva las opciones', async () => {
        const res = await put({ productos: [{ producto_id: torta.id, cantidad: 3 }] });
        expect(res.status).toBe(200);
        expect(res.body.datos.productos).toEqual([expect.objectContaining({ producto_id: torta.id, cantidad: 3 })]);
        expect(ids(res.body.datos.opciones)).toEqual([vino.id, cerveza.id].sort());
      });

      it('solo opciones conserva los fijos', async () => {
        const res = await put({ opciones: [{ producto_id: vino.id, cantidad: 1 }, { producto_id: cerveza.id, cantidad: 1 }] });
        expect(res.status).toBe(200);
        expect(ids(res.body.datos.productos)).toEqual([torta.id]);
        expect(res.body.datos.opciones.map((o) => o.cantidad)).toEqual([1, 1]);
      });

      it('solo nombre conserva ambas listas', async () => {
        const res = await put({ nombre: 'Renombrado' });
        expect(res.status).toBe(200);
        expect(res.body.datos.nombre).toBe('Renombrado');
        expect(ids(res.body.datos.productos)).toEqual([torta.id]);
        expect(ids(res.body.datos.opciones)).toEqual([vino.id, cerveza.id].sort());
      });

      it('valida el conjunto resultante (producto repetido con la lista conservada → 400)', async () => {
        const res = await put({ productos: [{ producto_id: vino.id, cantidad: 1 }] });
        expect(res.status).toBe(400);
      });
    });
  });
});

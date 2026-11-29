const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const {
  Sucursal, Categoria, Producto, Pedido, DetallePedido, Rol, Usuario, Cliente, Configuracion,
  CumpleNivel, CumpleNivelProducto, CumpleRegaloCanjeado, Caja, SesionCaja, LibroCaja,
} = require('../src/models');

const CLAVES = [
  'cumple_activo', 'cumple_regalo_activo', 'fidelidad_activa', 'cumple_dias_anticipacion', 'cumple_vigencia_dias',
  'puntos_por_bs', 'valor_punto_bs', 'fidelidad_canje_efectivo', 'qr_pos_modo',
];
const hoyBolivia = () => new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function setConfig(clave, valor) {
  const [fila] = await Configuracion.findOrCreate({ where: { clave }, defaults: { valor } });
  if (fila.valor !== valor) await fila.update({ valor });
}

// Precios: Plato 50, Torta 30, Carne 45. Niveles: 200 → Torta ×1; 1000 → Torta ×2 + Carne ×1.
// 1 punto por Bs gastado; cada punto canjeado vale Bs 0,10.
describe('Cobro con regalo de cumpleaños', () => {
  let suc, cat, plato, torta, carne, usuario, token, n200, n1000, caja, sesion;
  const ts = Date.now();
  const previos = {};
  const clientes = [];
  const productosExtra = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const anio = Number(hoyBolivia().slice(0, 4));

  const nuevoCliente = async (puntos = 1000) => {
    const c = await Cliente.create({
      nombre: `Cumple Cobro ${ts}`, numero_documento: `cumple-cobro-${ts}-${clientes.length}`,
      puntos, fecha_nacimiento: `1990${hoyBolivia().slice(4)}`,
    });
    clientes.push(c);
    return c;
  };
  // Pedido de mesa/llevar abierto con un Plato y el regalo aplicado (nivel 1000).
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
  const cobrar = (p, body) => request(app).post(`/api/v1/ventas/${p.id}/cobrar`).set(auth()).send({ metodo_pago: 'efectivo', ...body });
  const lineas = (id) => DetallePedido.findAll({ where: { pedido_id: id }, order: [['id', 'ASC']] });
  const puntosDe = async (c) => (await Cliente.findByPk(c.id)).puntos;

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

    suc = await Sucursal.create({ nombre: `Suc Cumple Cobro ${ts}` });
    cat = await Categoria.create({ sucursal_id: suc.id, nombre: 'Cat Cumple Cobro' });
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
    usuario = await Usuario.create({ rol_id: rol.id, nombre: `Cumple Cobro ${ts}`, email: `cumple-cobro-${ts}@restaurante.com`, contrasena: hash });
    await usuario.addSucursal(suc);
    const login = await request(app).post('/api/v1/auth/login').send({ email: usuario.email, contrasena: 'clave123' });
    token = login.body.datos.token;

    caja = await Caja.create({ sucursal_id: suc.id, nombre: `Caja Cumple Cobro ${ts}` });
    sesion = await SesionCaja.create({ usuario_id: usuario.id, sucursal_id: suc.id, caja_id: caja.id, monto_apertura: 0 });
  });

  afterAll(async () => {
    const ids = (await Pedido.findAll({ where: { sucursal_id: suc.id }, attributes: ['id'] })).map((p) => p.id);
    await CumpleRegaloCanjeado.destroy({ where: { cliente_id: clientes.map((c) => c.id) } });
    await DetallePedido.destroy({ where: { pedido_id: ids } });
    await LibroCaja.destroy({ where: { sesion_caja_id: sesion.id } });
    await Pedido.destroy({ where: { id: ids } });
    await SesionCaja.destroy({ where: { id: sesion.id } });
    await Caja.destroy({ where: { id: caja.id } });
    await CumpleNivelProducto.destroy({ where: { nivel_id: [n200.id, n1000.id] } });
    await CumpleNivel.destroy({ where: { id: [n200.id, n1000.id] } });
    await Cliente.destroy({ where: { id: clientes.map((c) => c.id) } });
    await Usuario.destroy({ where: { id: usuario.id } });
    await Producto.destroy({ where: { id: [plato.id, torta.id, carne.id, ...productosExtra] } });
    await Categoria.destroy({ where: { sucursal_id: suc.id } });
    await Sucursal.destroy({ where: { id: suc.id } });
    for (const k of CLAVES) {
      if (previos[k] === null) await Configuracion.destroy({ where: { clave: k } });
      else await setConfig(k, previos[k]);
    }
  });

  it('mismo nivel: descuenta la meta, registra el canje y las líneas quedan a 0 (los puntos ganados no cuentan el regalo)', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    const res = await cobrar(p, { monto_recibido: 50, total_esperado: 50 });
    expect(res.status).toBe(200);

    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('completado');
    expect(ped.puntos_regalo).toBe(1000);
    expect(Number(ped.total)).toBe(50);
    expect(ped.puntos_ganados).toBe(50);
    const ls = await lineas(p.id);
    expect(ls.filter((l) => l.es_regalo)).toHaveLength(2);
    expect(ls.filter((l) => l.es_regalo).every((l) => Number(l.precio) === 0)).toBe(true);
    const canje = await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } });
    expect(canje).not.toBeNull();
    expect(canje.nivel_id).toBe(n1000.id);
    expect(canje.puntos).toBe(1000);
    expect(canje.pedido_id).toBe(p.id);
    expect(await puntosDe(c)).toBe(1000 - 1000 + 50);
  });

  it('GET ajuste: previsualiza la baja de nivel sin escribir nada', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    const res = await request(app).get(`/api/v1/ventas/${p.id}/regalo-cumple/ajuste?puntos_canjear=300`).set(auth());
    expect(res.status).toBe(200);
    const d = res.body.datos;
    expect(d.total).toBe(125);
    expect(d.puntosRegalo).toBe(200);
    expect(d.nivel.id).toBe(n200.id);
    expect(d.ajuste).toHaveLength(2);
    const porProducto = Object.fromEntries(d.ajuste.map((a) => [a.producto_id, a]));
    expect(porProducto[torta.id]).toMatchObject({ cantidad: 1, precio: 30, nombre: 'Torta' });
    expect(porProducto[carne.id]).toMatchObject({ cantidad: 1, precio: 45, nombre: 'Carne especial' });

    const sin = await request(app).get(`/api/v1/ventas/${p.id}/regalo-cumple/ajuste`).set(auth());
    expect(sin.body.datos).toMatchObject({ ajuste: [], total: 50, puntosRegalo: 1000 });

    expect(Number((await Pedido.findByPk(p.id)).total)).toBe(50);
    expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(2);
    expect(await puntosDe(c)).toBe(1000);
  });

  it('baja de nivel: canje de 300 en Bs → nivel 200; lo que sobra se cobra a precio normal y se descuentan 300 + 200', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    // total 50 + Torta 30 + Carne 45 = 125; − 300 pts × 0,10 = 95
    const res = await cobrar(p, { monto_recibido: 95, puntos_canjear: 300, total_esperado: 125 });
    expect(res.status).toBe(200);

    const ped = await Pedido.findByPk(p.id);
    expect(Number(ped.total)).toBe(125);
    expect(ped.puntos_regalo).toBe(200);
    expect(ped.puntos_canjeados).toBe(300);
    expect(ped.puntos_ganados).toBe(95);
    const ls = await lineas(p.id);
    const regalo = ls.filter((l) => l.es_regalo);
    expect(regalo).toHaveLength(1);
    expect(regalo[0]).toMatchObject({ producto_id: torta.id, cantidad: 1 });
    expect(Number(regalo[0].precio)).toBe(0);
    const cobradas = ls.filter((l) => !l.es_regalo && l.producto_id !== plato.id);
    expect(cobradas).toHaveLength(2);
    const tortaCobrada = cobradas.find((l) => l.producto_id === torta.id);
    const carneCobrada = cobradas.find((l) => l.producto_id === carne.id);
    expect(tortaCobrada.cantidad).toBe(1);
    expect(Number(tortaCobrada.precio)).toBe(30);
    expect(tortaCobrada.nota).toContain('[regalo-ajuste]');
    expect(Number(carneCobrada.precio)).toBe(45);
    expect(carneCobrada.nota).toContain('[regalo-ajuste]');
    const canje = await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } });
    expect(canje.nivel_id).toBe(n200.id);
    expect(canje.puntos).toBe(200);
    expect(await puntosDe(c)).toBe(1000 - 300 - 200 + 95);

    // La marca interna no se imprime en el ticket.
    const impresas = res.body.datos.datos_impresion.caja.pedido.detalles;
    expect(impresas.some((d) => (d.nota || '').includes('[regalo-ajuste]'))).toBe(false);
    expect(impresas.find((d) => d.id === carneCobrada.id).nota).toBeNull();
    // puntos_regalo viaja en el pedido (detalle y ticket, spec §5.9).
    expect(res.body.datos.puntos_regalo).toBe(200);
    expect(res.body.datos.datos_impresion.caja.pedido.puntos_regalo).toBe(200);
  });

  it('subió de puntos y el nivel más alto no incluye el regalo aplicado: se mantiene el nivel del regalo', async () => {
    // Temporalmente el nivel 1000 regala solo Carne.
    const tortaDe1000 = await CumpleNivelProducto.findOne({ where: { nivel_id: n1000.id, producto_id: torta.id } });
    await tortaDe1000.destroy();
    try {
      const c = await nuevoCliente(200);
      const p = await pedidoConRegalo(c); // nivel 200: Torta ×1
      const lineasAntes = (await lineas(p.id)).filter((l) => l.es_regalo);
      expect(lineasAntes).toHaveLength(1);
      expect(lineasAntes[0].producto_id).toBe(torta.id);
      await Cliente.update({ puntos: 1200 }, { where: { id: c.id } });

      const aj = await request(app).get(`/api/v1/ventas/${p.id}/regalo-cumple/ajuste`).set(auth());
      expect(aj.status).toBe(200);
      expect(aj.body.datos.ajuste).toEqual([]);
      expect(aj.body.datos.total).toBe(50);

      const res = await cobrar(p, { monto_recibido: 50, total_esperado: 50 });
      expect(res.status).toBe(200);
      const ped = await Pedido.findByPk(p.id);
      expect(Number(ped.total)).toBe(50);
      expect(ped.puntos_regalo).toBe(200);
      const regalo = (await lineas(p.id)).filter((l) => l.es_regalo);
      expect(regalo).toHaveLength(1);
      expect(Number(regalo[0].precio)).toBe(0);
      expect((await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } })).nivel_id).toBe(n200.id);
      expect(await puntosDe(c)).toBe(1200 - 200 + 50);
    } finally {
      await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: torta.id, cantidad: 2 });
    }
  });

  it('sin nivel (150 puntos al cobrar): todo se cobra, puntos_regalo = 0 y no hay canje', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    await Cliente.update({ puntos: 150 }, { where: { id: c.id } });
    const res = await cobrar(p, { monto_recibido: 155 });
    expect(res.status).toBe(200);
    const ped = await Pedido.findByPk(p.id);
    expect(Number(ped.total)).toBe(155);
    expect(ped.puntos_regalo).toBe(0);
    expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(0);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(0);
    expect(await puntosDe(c)).toBe(150 + 155);
  });

  it('ya canjeado ese año: todo se cobra', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    await CumpleRegaloCanjeado.create({ cliente_id: c.id, anio_cumple: anio, nivel_id: n200.id, pedido_id: p.id, puntos: 200 });
    const res = await cobrar(p, { monto_recibido: 155 });
    expect(res.status).toBe(200);
    const ped = await Pedido.findByPk(p.id);
    expect(Number(ped.total)).toBe(155);
    expect(ped.puntos_regalo).toBe(0);
    expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(0);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(1);
    expect(await puntosDe(c)).toBe(1000 + 155);
  });

  it('dos cobros en paralelo del mismo cliente: un solo canje y la suma de puntos_regalo es la meta', async () => {
    const c = await nuevoCliente(1000);
    const p1 = await pedidoConRegalo(c);
    const p2 = await pedidoConRegalo(c);
    const rs = await Promise.all([cobrar(p1, { monto_recibido: 500 }), cobrar(p2, { monto_recibido: 500 })]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);

    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(1);
    const peds = await Pedido.findAll({ where: { id: [p1.id, p2.id] } });
    expect(peds.reduce((s, x) => s + x.puntos_regalo, 0)).toBe(1000);
    const perdedor = peds.find((x) => x.puntos_regalo === 0);
    expect(Number(perdedor.total)).toBe(155);
    expect((await lineas(perdedor.id)).filter((l) => l.es_regalo)).toHaveLength(0);
    expect(await puntosDe(c)).toBe(1000 - 1000 + 50 + 155);
  });

  it('dos cobros en paralelo de clientes distintos: los dos se quedan con su regalo, sin deadlock', async () => {
    const a = await nuevoCliente(1000);
    const b = await nuevoCliente(1000);
    const pa = await pedidoConRegalo(a);
    const pb = await pedidoConRegalo(b);
    const rs = await Promise.all([cobrar(pa, { monto_recibido: 50 }), cobrar(pb, { monto_recibido: 50 })]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: [a.id, b.id] } })).toBe(2);
    const peds = await Pedido.findAll({ where: { id: [pa.id, pb.id] } });
    expect(peds.map((x) => x.puntos_regalo)).toEqual([1000, 1000]);
    expect(await puntosDe(a)).toBe(50);
    expect(await puntosDe(b)).toBe(50);
  });

  it('puntos_canjear como texto: se suman como número en la validación', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    const res = await cobrar(p, { monto_recibido: 95, puntos_canjear: '300' });
    expect(res.status).toBe(200);
    expect((await Pedido.findByPk(p.id)).puntos_regalo).toBe(200);
    expect(await puntosDe(c)).toBe(1000 - 300 - 200 + 95);
  });

  it('en paralelo con efectivo justo: el que pierde el regalo recibe 409 con el ajuste y no se escribe nada', async () => {
    const c = await nuevoCliente(1000);
    const p1 = await pedidoConRegalo(c);
    const p2 = await pedidoConRegalo(c);
    const rs = await Promise.all([cobrar(p1, { monto_recibido: 50 }), cobrar(p2, { monto_recibido: 50 })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const rechazo = rs.find((r) => r.status === 409);
    expect(rechazo.body.total).toBe(155);
    expect(rechazo.body.ajuste).toHaveLength(2);

    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(1);
    const perdedorId = rs[0].status === 409 ? p1.id : p2.id;
    const perdedor = await Pedido.findByPk(perdedorId);
    expect(perdedor.estado).toBe('pendiente');
    expect((await lineas(perdedorId)).filter((l) => l.es_regalo)).toHaveLength(2);
    expect(await puntosDe(c)).toBe(50);
  });

  it('total_esperado desactualizado → 409 con el ajuste y sin tocar puntos ni pedido', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    const res = await cobrar(p, { monto_recibido: 200, puntos_canjear: 300, total_esperado: 50 });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.total).toBe(125);
    expect(res.body.ajuste).toHaveLength(2);
    expect(res.body.mensaje).toBeTruthy();

    expect(await puntosDe(c)).toBe(1000);
    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('pendiente');
    expect(Number(ped.total)).toBe(50);
    expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(2);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(0);
  });

  it('monto recibido insuficiente para el total ajustado → 400 sin escribir', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    await Cliente.update({ puntos: 150 }, { where: { id: c.id } });
    const res = await cobrar(p, { monto_recibido: 50 });
    expect(res.status).toBe(400);
    expect(await puntosDe(c)).toBe(150);
    expect((await lineas(p.id)).filter((l) => l.es_regalo)).toHaveLength(2);
  });

  it('QR manual: resuelve el regalo igual que el efectivo', async () => {
    const c = await nuevoCliente(1000);
    const p = await pedidoConRegalo(c);
    const res = await request(app).post(`/api/v1/ventas/${p.id}/cobrar`).set(auth())
      .send({ metodo_pago: 'qr', qr_confirmado: true });
    expect(res.status).toBe(200);
    const ped = await Pedido.findByPk(p.id);
    expect(ped.estado).toBe('completado');
    expect(ped.puntos_regalo).toBe(1000);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id } })).toBe(1);
    expect(await puntosDe(c)).toBe(50);
  });

  it('crearCompleta con aplicar_regalo_cumple: crea las líneas de regalo y descuenta los puntos', async () => {
    const c = await nuevoCliente(1000);
    const res = await request(app).post('/api/v1/ventas/completa').set(auth()).send({
      tipo: 'llevar', metodo_pago: 'efectivo', monto_recibido: 50, sesion_caja_id: sesion.id, cliente_id: c.id,
      items: [{ producto_id: plato.id, cantidad: 1 }], aplicar_regalo_cumple: true,
    });
    expect(res.status).toBe(201);
    const id = res.body.datos.id;
    const ped = await Pedido.findByPk(id);
    expect(ped.estado).toBe('completado');
    expect(ped.puntos_regalo).toBe(1000);
    expect(ped.puntos_ganados).toBe(50);
    const regalo = (await lineas(id)).filter((l) => l.es_regalo);
    expect(regalo).toHaveLength(2);
    expect(regalo.every((l) => Number(l.precio) === 0)).toBe(true);
    expect(regalo.find((l) => l.producto_id === torta.id).cantidad).toBe(2);
    expect(await CumpleRegaloCanjeado.count({ where: { cliente_id: c.id, pedido_id: id } })).toBe(1);
    expect(await puntosDe(c)).toBe(50);
  });

  it('crearCompleta con aplicar_regalo_cumple sin regalo disponible: se ignora el flag', async () => {
    const c = await nuevoCliente(100);
    const res = await request(app).post('/api/v1/ventas/completa').set(auth()).send({
      tipo: 'llevar', metodo_pago: 'efectivo', monto_recibido: 50, sesion_caja_id: sesion.id, cliente_id: c.id,
      items: [{ producto_id: plato.id, cantidad: 1 }], aplicar_regalo_cumple: true,
    });
    expect(res.status).toBe(201);
    const id = res.body.datos.id;
    expect((await lineas(id)).filter((l) => l.es_regalo)).toHaveLength(0);
    expect((await Pedido.findByPk(id)).puntos_regalo).toBe(0);
    expect(await puntosDe(c)).toBe(150);
  });
  // El nivel 1000 suma un grupo para elegir: Vino 40 o Cerveza 15 (×1).
  describe('nivel con opciones a elegir', () => {
    let vino, cerveza;

    beforeAll(async () => {
      vino = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Vino', precio: 40, stock: null });
      cerveza = await Producto.create({ sucursal_id: suc.id, categoria_id: cat.id, nombre: 'Cerveza', precio: 15, stock: null });
      productosExtra.push(vino.id, cerveza.id);
      await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: vino.id, cantidad: 1, es_opcion: true });
      await CumpleNivelProducto.create({ nivel_id: n1000.id, producto_id: cerveza.id, cantidad: 1, es_opcion: true });
    });

    afterAll(async () => {
      await CumpleNivelProducto.destroy({ where: { nivel_id: n1000.id, producto_id: [vino.id, cerveza.id] } });
    });

    it('Vino aplicado con el nivel vigente → canje y Vino gratis', async () => {
      const c = await nuevoCliente(1000);
      const p = await pedidoConRegalo(c, { opcion_producto_id: vino.id });
      const res = await cobrar(p, { monto_recibido: 50, total_esperado: 50 });
      expect(res.status).toBe(200);
      const ped = await Pedido.findByPk(p.id);
      expect(Number(ped.total)).toBe(50);
      expect(ped.puntos_regalo).toBe(1000);
      const regalo = (await lineas(p.id)).filter((l) => l.es_regalo);
      expect(regalo).toHaveLength(3);
      const vinoLinea = regalo.find((l) => l.producto_id === vino.id);
      expect(vinoLinea.cantidad).toBe(1);
      expect(Number(vinoLinea.precio)).toBe(0);
      expect((await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } })).nivel_id).toBe(n1000.id);
      expect(await puntosDe(c)).toBe(1000 - 1000 + 50);
    });

    it('canje en Bs que baja al nivel 200 → el Vino se cobra a precio normal', async () => {
      const c = await nuevoCliente(1000);
      const p = await pedidoConRegalo(c, { opcion_producto_id: vino.id });
      // 50 + Torta 30 + Carne 45 + Vino 40 = 165; − 300 pts × 0,10 = 135
      const res = await cobrar(p, { monto_recibido: 135, puntos_canjear: 300, total_esperado: 165 });
      expect(res.status).toBe(200);
      const ped = await Pedido.findByPk(p.id);
      expect(Number(ped.total)).toBe(165);
      expect(ped.puntos_regalo).toBe(200);
      const ls = await lineas(p.id);
      const regalo = ls.filter((l) => l.es_regalo);
      expect(regalo).toHaveLength(1);
      expect(regalo[0].producto_id).toBe(torta.id);
      const vinoCobrado = ls.find((l) => !l.es_regalo && l.producto_id === vino.id);
      expect(Number(vinoCobrado.precio)).toBe(40);
      expect(vinoCobrado.nota).toContain('[regalo-ajuste]');
      expect((await CumpleRegaloCanjeado.findOne({ where: { cliente_id: c.id, anio_cumple: anio } })).nivel_id).toBe(n200.id);
    });

    it('crearCompleta con nivel con opciones: sin opción válida ignora el regalo; con Vino lo aplica', async () => {
      const base = {
        tipo: 'llevar', metodo_pago: 'efectivo', monto_recibido: 50, sesion_caja_id: sesion.id,
        items: [{ producto_id: plato.id, cantidad: 1 }], aplicar_regalo_cumple: true,
      };
      const c1 = await nuevoCliente(1000);
      const sin = await request(app).post('/api/v1/ventas/completa').set(auth()).send({ ...base, cliente_id: c1.id });
      expect(sin.status).toBe(201);
      expect((await lineas(sin.body.datos.id)).filter((l) => l.es_regalo)).toHaveLength(0);
      const fuera = await request(app).post('/api/v1/ventas/completa').set(auth())
        .send({ ...base, cliente_id: c1.id, regalo_opcion_producto_id: plato.id });
      expect(fuera.status).toBe(201);
      expect((await lineas(fuera.body.datos.id)).filter((l) => l.es_regalo)).toHaveLength(0);

      const c2 = await nuevoCliente(1000);
      const con = await request(app).post('/api/v1/ventas/completa').set(auth())
        .send({ ...base, cliente_id: c2.id, regalo_opcion_producto_id: vino.id });
      expect(con.status).toBe(201);
      const regalo = (await lineas(con.body.datos.id)).filter((l) => l.es_regalo);
      expect(regalo).toHaveLength(3);
      expect(regalo.some((l) => l.producto_id === vino.id)).toBe(true);
      expect((await Pedido.findByPk(con.body.datos.id)).puntos_regalo).toBe(1000);
    });
  });
});

const request = require('supertest');
const app = require('../src/app');
const { Sucursal } = require('../src/models');

let adminToken;
let sucursalId;

beforeAll(async () => {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'admin@restaurante.com', contrasena: process.env.ADMIN_PASSWORD || 'admin123' });
  adminToken = res.body.datos.token;
  const s = await Sucursal.create({ nombre: 'Sucursal Baneco Codigo Test' });
  sucursalId = s.id;
});

afterAll(async () => {
  await Sucursal.destroy({ where: { id: sucursalId } });
});

const put = (body) => request(app)
  .put(`/api/v1/sucursales/${sucursalId}`)
  .set('Authorization', `Bearer ${adminToken}`)
  .send(body);

describe('Sucursales: código de sucursal Banco Económico', () => {
  it('guarda baneco_codigo', async () => {
    const res = await put({ baneco_codigo: 'E0001' });
    expect(res.status).toBe(200);
    const fila = await Sucursal.findByPk(sucursalId);
    expect(fila.baneco_codigo).toBe('E0001');
  });

  it('rechaza más de 5 caracteres', async () => {
    const res = await put({ baneco_codigo: 'E00012' });
    expect(res.status).toBe(400);
    expect(res.body.mensaje).toBe('El código de sucursal del Banco Económico admite máximo 5 caracteres');
  });

  it('cadena vacía se guarda como null', async () => {
    const res = await put({ baneco_codigo: '' });
    expect(res.status).toBe(200);
    const fila = await Sucursal.findByPk(sucursalId);
    expect(fila.baneco_codigo).toBeNull();
  });

  it('crear acepta baneco_codigo', async () => {
    const res = await request(app).post('/api/v1/sucursales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ nombre: 'Sucursal Baneco Crear Test', baneco_codigo: ' E0002 ' });
    expect(res.status).toBe(201);
    expect(res.body.datos.baneco_codigo).toBe('E0002');
    await Sucursal.destroy({ where: { id: res.body.datos.id } });
  });
});

const request = require('supertest');
const app = require('../src/app');
const { Configuracion } = require('../src/models');

describe('Configuración API', () => {
  it('GET /api/v1/configuracion sin token → 401', async () => {
    const res = await request(app).get('/api/v1/configuracion');
    expect(res.status).toBe(401);
  });
});

describe('Configuración pública incluye colores de marca', () => {
  let adminToken;
  let valoresPrevios;

  beforeAll(async () => {
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@restaurante.com', contrasena: process.env.ADMIN_PASSWORD || 'admin123' });
    adminToken = login.body.datos.token;

    const previo = await request(app)
      .get('/api/v1/configuracion')
      .set('Authorization', `Bearer ${adminToken}`);
    valoresPrevios = {
      color_primario: previo.body.datos.color_primario ?? '',
      color_secundario: previo.body.datos.color_secundario ?? '',
    };
  });

  afterAll(async () => {
    await request(app)
      .put('/api/v1/configuracion')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(valoresPrevios);
  });

  it('PUT /api/v1/configuracion con color_primario/color_secundario, luego GET /api/v1/configuracion/publica los incluye', async () => {
    await request(app)
      .put('/api/v1/configuracion')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ color_primario: '#245b62', color_secundario: '#d97706' })
      .expect(200);

    const res = await request(app).get('/api/v1/configuracion/publica');
    expect(res.status).toBe(200);
    expect(res.body.datos.color_primario).toBe('#245b62');
    expect(res.body.datos.color_secundario).toBe('#d97706');
  });
});

describe('Configuración: modo QR baneco', () => {
  const VARS = ['BANECO_API_URL', 'BANECO_USUARIO', 'BANECO_PASSWORD', 'BANECO_AES_KEY', 'BANECO_CUENTA'];
  const envPrevio = {};
  let adminToken;
  // Fila previa de qr_pos_modo (o null si no existía), leída y restaurada
  // directo en el modelo: la API rechaza 'baneco' una vez que se limpian las
  // variables BANECO_*.
  let filaPrevia;

  const poner = (modo) => request(app)
    .put('/api/v1/configuracion')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ qr_pos_modo: modo });

  beforeAll(async () => {
    VARS.forEach((v) => { envPrevio[v] = process.env[v]; });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@restaurante.com', contrasena: process.env.ADMIN_PASSWORD || 'admin123' });
    adminToken = login.body.datos.token;
    const fila = await Configuracion.findOne({ where: { clave: 'qr_pos_modo' } });
    filaPrevia = fila ? { valor: fila.valor } : null;
  });

  beforeEach(() => {
    process.env.BANECO_API_URL = 'https://banco.test';
    process.env.BANECO_USUARIO = 'u';
    process.env.BANECO_PASSWORD = 'p';
    process.env.BANECO_AES_KEY = '12345678901234567890123456789012';
    process.env.BANECO_CUENTA = '123456';
  });

  afterAll(async () => {
    VARS.forEach((v) => {
      if (envPrevio[v] === undefined) delete process.env[v]; else process.env[v] = envPrevio[v];
    });
    if (filaPrevia) await Configuracion.upsert({ clave: 'qr_pos_modo', valor: filaPrevia.valor });
    else await Configuracion.destroy({ where: { clave: 'qr_pos_modo' } });
  });

  it('con las 5 variables BANECO_* acepta qr_pos_modo baneco', async () => {
    const res = await poner('baneco');
    expect(res.status).toBe(200);
    const pub = await request(app).get('/api/v1/configuracion/publica');
    expect(pub.body.datos.qr_pos_modo).toBe('baneco');
  });

  it('sin BANECO_CUENTA rechaza baneco con 400', async () => {
    delete process.env.BANECO_CUENTA;
    const res = await poner('baneco');
    expect(res.status).toBe(400);
    expect(res.body.mensaje).toBe('El servidor no tiene configuradas las credenciales del Banco Económico');
  });

  it("valor inválido → 400 con mensaje que incluye 'baneco'", async () => {
    const res = await poner('otro');
    expect(res.status).toBe(400);
    expect(res.body.mensaje).toBe("qr_pos_modo debe ser 'codepay', 'manual' o 'baneco'");
  });
});

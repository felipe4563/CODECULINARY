const KEY = '40A318B299F245C2B697176723088629';
const ENV = {
  BANECO_API_URL: 'https://baneco.test/ApiGateway',
  BANECO_USUARIO: 'usuario_x',
  BANECO_PASSWORD: 'clave_secreta',
  BANECO_AES_KEY: KEY,
  BANECO_CUENTA: '1234567890',
};
Object.assign(process.env, ENV);

const client = require('../src/integrations/baneco/baneco.client');

function jwt(exp) {
  const p = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `h.${p}.s`;
}
function resp(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}
const tokenOk = () => resp({ token: jwt(Math.floor(Date.now() / 1000) + 3600), responseCode: 0, message: '' });

describe('baneco.client', () => {
  const originalFetch = global.fetch;
  beforeEach(() => {
    Object.assign(process.env, ENV);
    client._reiniciarToken();
    global.fetch = jest.fn();
  });
  afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

  describe('cifrado', () => {
    it('descifra el vector de prueba del banco', () => {
      expect(client.descifrar('KJAzqjmwjxIOqVo5J3IH0/7fGmNdzuyszrlqexVSeos=')).toBe('1234');
    });
    it('round-trip con caracteres no ASCII', () => {
      expect(client.descifrar(client.cifrar('hola ñ'))).toBe('hola ñ');
    });
    it('IV aleatorio: dos cifrados difieren', () => {
      expect(client.cifrar('x')).not.toBe(client.cifrar('x'));
    });
  });

  describe('estaConfigurado', () => {
    it('true con las 5 variables', () => { expect(client.estaConfigurado()).toBe(true); });
    it.each(Object.keys(ENV))('false si falta %s', (k) => {
      delete process.env[k];
      expect(client.estaConfigurado()).toBe(false);
    });
  });

  describe('generarQr', () => {
    const args = { transactionId: 'pedido_1_1', amount: 10.345, description: 'Pedido', dueDate: '2026-12-20', branchCode: null };

    it('autentica y genera el QR con el contrato del banco', async () => {
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({ qrId: 'Q1', qrImage: 'IMG', responseCode: 0, message: '' }));
      const r = await client.generarQr(args);
      expect(r).toEqual({ qrId: 'Q1', qrImage: 'IMG' });

      const [url1, opt1] = global.fetch.mock.calls[0];
      expect(url1).toBe('https://baneco.test/ApiGateway/api/authentication/authenticate');
      const b1 = JSON.parse(opt1.body);
      expect(b1.userName).toBe('usuario_x');
      expect(client.descifrar(b1.password)).toBe('clave_secreta');

      const [url2, opt2] = global.fetch.mock.calls[1];
      expect(url2).toBe('https://baneco.test/ApiGateway/api/qrsimple/generateQR');
      expect(opt2.method).toBe('POST');
      expect(opt2.headers.Authorization).toMatch(/^Bearer h\..+\.s$/);
      const b2 = JSON.parse(opt2.body);
      expect(client.descifrar(b2.accountCredit)).toBe('1234567890');
      expect(b2).toMatchObject({ transactionId: 'pedido_1_1', currency: 'BOB', singleUse: true, modifyAmount: false, amount: 10.35, dueDate: '2026-12-20' });
      expect(b2).not.toHaveProperty('branchCode');
    });

    it('incluye branchCode si llega', async () => {
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({ qrId: 'Q1', qrImage: 'IMG', responseCode: 0 }));
      await client.generarQr({ ...args, branchCode: 'E0001' });
      expect(JSON.parse(global.fetch.mock.calls[1][1].body).branchCode).toBe('E0001');
    });

    it('reutiliza el token entre llamadas', async () => {
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({ qrId: 'Q1', qrImage: 'I', responseCode: 0 }))
        .mockResolvedValueOnce(resp({ qrId: 'Q2', qrImage: 'I', responseCode: 0 }));
      await client.generarQr(args);
      await client.generarQr(args);
      const auths = global.fetch.mock.calls.filter(([u]) => u.endsWith('/authenticate'));
      expect(auths).toHaveLength(1);
    });

    it('401 → reautentica y reintenta una vez', async () => {
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({}, { ok: false, status: 401 }))
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({ qrId: 'Q9', qrImage: 'I', responseCode: 0 }));
      const r = await client.generarQr(args);
      expect(r.qrId).toBe('Q9');
      expect(global.fetch.mock.calls.filter(([u]) => u.endsWith('/authenticate'))).toHaveLength(2);
    });

    it('401 dos veces → 502', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({}, { ok: false, status: 401 }))
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({}, { ok: false, status: 401 }));
      await expect(client.generarQr(args)).rejects.toMatchObject({ status: 502 });
    });

    it('responseCode ≠ 0 → 502 con mensaje fijo', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({ responseCode: 5, message: 'cuenta inválida' }));
      await expect(client.generarQr(args)).rejects.toMatchObject({
        status: 502, message: 'No se pudo generar el QR, intenta de nuevo o cobra en efectivo',
      });
    });

    it('body JSON null → 502 con el mensaje de generar', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp(null));
      await expect(client.generarQr(args)).rejects.toMatchObject({
        status: 502, message: 'No se pudo generar el QR, intenta de nuevo o cobra en efectivo',
      });
    });
  });

  describe('body JSON que no es objeto', () => {
    it('consultarEstado con body null → 502 con el mensaje de consultar', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp(null));
      await expect(client.consultarEstado('Q')).rejects.toMatchObject({
        status: 502, message: 'No se pudo consultar el estado del pago en el Banco Económico',
      });
    });
    it('anularQr con body "texto" → 502 con el mensaje de anular', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp('texto'));
      await expect(client.anularQr('Q1')).rejects.toMatchObject({
        status: 502, message: 'No se pudo anular el QR en el banco. Intenta de nuevo en unos segundos.',
      });
    });
  });

  describe('consultarEstado', () => {
    it('normaliza el ejemplo pagado del Anexo A', async () => {
      const payment = [{ qrId: '21061401016000000006', transactionId: '1236342', amount: 1 }];
      global.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(resp({ statusQrCode: 1, payment, responseCode: 0, message: '' }));
      const r = await client.consultarEstado('21061401016000000006');
      expect(r).toEqual({ codigo: 1, pagos: payment });
      const [url, opt] = global.fetch.mock.calls[1];
      expect(url).toBe('https://baneco.test/ApiGateway/api/qrsimple/v2/statusQR/21061401016000000006');
      expect(opt.method).toBe('GET');
    });
    it('statusQRCode 0 sin payment → pagos []', async () => {
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp({ statusQRCode: 0, responseCode: 0 }));
      expect(await client.consultarEstado('Q')).toEqual({ codigo: 0, pagos: [] });
    });
    it('payment objeto → arreglo', async () => {
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp({ statusQRCode: 1, payment: { qrId: 'Q' }, responseCode: 0 }));
      expect((await client.consultarEstado('Q')).pagos).toEqual([{ qrId: 'Q' }]);
    });
    it('responseCode ≠ 0 → 502', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp({ responseCode: 2, message: 'x' }));
      await expect(client.consultarEstado('Q')).rejects.toMatchObject({
        status: 502, message: 'No se pudo consultar el estado del pago en el Banco Económico',
      });
    });
  });

  describe('anularQr', () => {
    it('DELETE cancelQR con { qrId } y ok', async () => {
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp({ responseCode: 0, message: '' }));
      const r = await client.anularQr('Q1');
      expect(r.ok).toBe(true);
      const [url, opt] = global.fetch.mock.calls[1];
      expect(url).toBe('https://baneco.test/ApiGateway/api/qrsimple/cancelQR');
      expect(opt.method).toBe('DELETE');
      expect(JSON.parse(opt.body)).toEqual({ qrId: 'Q1' });
    });
    it('responseCode ≠ 0 no lanza', async () => {
      global.fetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(resp({ responseCode: 3, message: 'QR pagado' }));
      expect(await client.anularQr('Q1')).toEqual({ ok: false, mensaje: 'QR pagado' });
    });
    it('fetch rechaza → 502', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch.mockResolvedValueOnce(tokenOk()).mockRejectedValueOnce(new Error('red'));
      await expect(client.anularQr('Q1')).rejects.toMatchObject({ status: 502 });
    });
  });
});

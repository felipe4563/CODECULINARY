const { Router } = require('express');
const ventasService = require('../modules/ventas/ventas.service');

const router = Router();

// El banco no firma el aviso: el endpoint es público y el body solo sirve de
// disparador. Lo que se confirma lo decide la consulta que hacemos al banco.
// Siempre responde 200; el banco lee `responseCode` del body.
router.post('/baneco/notifyPaymentQR', async (req, res) => {
  try {
    await ventasService.procesarAvisoPagoBaneco(req.body);
  } catch (err) {
    console.error('Error procesando aviso de pago del Banco Económico:', err);
    return res.status(200).json({ responseCode: 1, message: 'Error interno' });
  }
  res.status(200).json({ responseCode: 0, message: '' });
});

module.exports = router;

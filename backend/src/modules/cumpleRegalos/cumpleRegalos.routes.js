const { Router } = require('express');
const ctrl = require('./cumpleRegalos.controller');
const auth = require('../../middlewares/auth');
const { verificarPermiso } = require('../../middlewares/permisos');
const { requiereSucursalActiva } = require('../../middlewares/sucursalActiva');

const router = Router();
router.use(auth, requiereSucursalActiva);

router.get('/niveles', verificarPermiso('configuracion', 'ver'), ctrl.listarNiveles);
router.post('/niveles', verificarPermiso('configuracion', 'editar'), ctrl.crearNivel);
router.put('/niveles/:id', verificarPermiso('configuracion', 'editar'), ctrl.actualizarNivel);
router.patch('/niveles/:id/desactivar', verificarPermiso('configuracion', 'editar'), ctrl.desactivarNivel);
router.get('/disponible', verificarPermiso('ventas', 'cobrar'), ctrl.disponible);
router.get('/canjes', verificarPermiso('configuracion', 'ver'), ctrl.listarCanjes);

module.exports = router;

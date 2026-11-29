import api from './cliente';

export const listarNiveles = () => api.get('/cumple-regalos/niveles').then(r => r.data.datos);
export const crearNivel = (datos) => api.post('/cumple-regalos/niveles', datos).then(r => r.data.datos);
export const actualizarNivel = (id, datos) => api.put(`/cumple-regalos/niveles/${id}`, datos).then(r => r.data.datos);
export const desactivarNivel = (id) => api.patch(`/cumple-regalos/niveles/${id}/desactivar`).then(r => r.data.datos);
export const regaloDisponible = (cliente_id, puntos_canjear) =>
  api.get('/cumple-regalos/disponible', { params: { cliente_id, puntos_canjear } }).then(r => r.data.datos);
export const listarCanjes = (desde, hasta) =>
  api.get('/cumple-regalos/canjes', { params: { desde, hasta } }).then(r => r.data.datos);

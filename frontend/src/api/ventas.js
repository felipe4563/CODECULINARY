import api from './cliente';

export const getVentas = (params) =>
  api.get('/ventas', { params }).then((r) => r.data.datos);

export const crearVenta = (datos) =>
  api.post('/ventas', datos).then((r) => r.data.datos);

export const getVenta = (id) =>
  api.get(`/ventas/${id}`).then((r) => r.data.datos);

export const agregarItem = (pedido_id, datos) =>
  api.post(`/ventas/${pedido_id}/items`, datos).then((r) => r.data.datos);

export const actualizarItem = (pedido_id, item_id, datos) =>
  api.put(`/ventas/${pedido_id}/items/${item_id}`, datos).then((r) => r.data.datos);

export const eliminarItem = (pedido_id, item_id) =>
  api.delete(`/ventas/${pedido_id}/items/${item_id}`).then((r) => r.data.datos);

export const cobrarVenta = (pedido_id, datos) =>
  api.post(`/ventas/${pedido_id}/cobrar`, datos).then((r) => r.data.datos);

export const reimprimirVenta = (pedido_id) =>
  api.post(`/ventas/${pedido_id}/reimprimir`).then((r) => r.data.datos);

export const cancelarVenta = (pedido_id) =>
  api.post(`/ventas/${pedido_id}/cancelar`).then((r) => r.data.datos);

export const getCocinaOrders = () =>
  api.get('/ventas/cocina').then((r) => r.data.datos);

export const marcarListo = (pedido_id) =>
  api.patch(`/ventas/${pedido_id}/listo`).then((r) => r.data.datos);

export const marcarEntregado = (pedido_id) =>
  api.patch(`/ventas/${pedido_id}/entregado`).then((r) => r.data.datos);

export const crearVentaCompleta = (datos) =>
  api.post('/ventas/completa', datos).then((r) => r.data.datos);

// Regalo de cumpleaños (pedido de mesa)
export const asignarCliente = (pedido_id, cliente_id) =>
  api.patch(`/ventas/${pedido_id}/cliente`, { cliente_id }).then((r) => r.data.datos);

// `opcion_producto_id`: la opción elegida cuando el nivel tiene un grupo de
// opciones (si no, se omite).
export const aplicarRegaloCumple = (pedido_id, opcion_producto_id) =>
  api.post(`/ventas/${pedido_id}/regalo-cumple`, opcion_producto_id ? { opcion_producto_id } : {}).then((r) => r.data.datos);

export const quitarRegaloCumple = (pedido_id) =>
  api.delete(`/ventas/${pedido_id}/regalo-cumple`).then((r) => r.data.datos);

export const ajusteRegaloCumple = (pedido_id, puntos_canjear = 0) =>
  api.get(`/ventas/${pedido_id}/regalo-cumple/ajuste`, { params: { puntos_canjear } }).then((r) => r.data.datos);

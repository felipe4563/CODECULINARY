// Reglas puras del regalo de cumpleaños por niveles (sin acceso a la base).
// Las fechas son 'YYYY-MM-DD'; la aritmética es en UTC, sin depender de la zona del proceso.

const MS_DIA = 86400000;

function _utc(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function _esBisiesto(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function ventanaCumple(fechaNacimientoISO, hoyISO, diasAnticipacion, vigenciaDias) {
  const [, mes, dia] = String(fechaNacimientoISO).slice(0, 10).split('-').map(Number);
  const hoy = _utc(hoyISO);
  const anioHoy = Number(String(hoyISO).slice(0, 4));
  for (const anio of [anioHoy - 1, anioHoy, anioHoy + 1]) {
    if (mes === 2 && dia === 29 && !_esBisiesto(anio)) continue;
    const cumple = Date.UTC(anio, mes - 1, dia);
    const desde = cumple - Number(diasAnticipacion) * MS_DIA;
    const hasta = cumple + Number(vigenciaDias) * MS_DIA;
    if (hoy >= desde && hoy <= hasta) return { dentro: true, anio };
  }
  return { dentro: false, anio: null };
}

function elegirNivel(niveles, puntosDisponibles) {
  let mejor = null;
  for (const n of niveles || []) {
    if (!n.activo) continue;
    if (Number(n.puntos_meta) > puntosDisponibles) continue;
    if (!mejor || Number(n.puntos_meta) > Number(mejor.puntos_meta)) mejor = n;
  }
  return mejor;
}

function ajustarLineas(lineasRegalo, nivel) {
  const libre = new Map();
  for (const p of (nivel && nivel.productos) || []) {
    libre.set(p.producto_id, (libre.get(p.producto_id) || 0) + Number(p.cantidad));
  }
  return lineasRegalo.map((l) => {
    const disp = libre.get(l.producto_id) || 0;
    const cantidadGratis = Math.min(Number(l.cantidad), disp);
    libre.set(l.producto_id, disp - cantidadGratis);
    return { id: l.id, cantidadGratis, cantidadCobrar: Number(l.cantidad) - cantidadGratis };
  });
}

module.exports = { ventanaCumple, elegirNivel, ajustarLineas };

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

// Combinaciones de regalo de un nivel: los productos fijos más, si el nivel
// tiene grupo de opciones, UNA de ellas. Sin opciones hay una sola variante.
function variantes(nivel) {
  const fijos = (nivel && nivel.productos) || [];
  const opciones = (nivel && nivel.opciones) || [];
  if (!opciones.length) return [fijos];
  return opciones.map((o) => [...fijos, o]);
}

function _ajustarConProductos(lineasRegalo, productos) {
  const libre = new Map();
  for (const p of productos) {
    libre.set(p.producto_id, (libre.get(p.producto_id) || 0) + Number(p.cantidad));
  }
  return lineasRegalo.map((l) => {
    const disp = libre.get(l.producto_id) || 0;
    const cantidadGratis = Math.min(Number(l.cantidad), disp);
    libre.set(l.producto_id, disp - cantidadGratis);
    return { id: l.id, cantidadGratis, cantidadCobrar: Number(l.cantidad) - cantidadGratis };
  });
}

// Con opciones se prueba cada variante y se queda la que regala más cantidad
// en total (en empate, la primera).
function ajustarLineas(lineasRegalo, nivel) {
  let mejor = null;
  let mejorGratis = -1;
  for (const v of variantes(nivel)) {
    const r = _ajustarConProductos(lineasRegalo, v);
    const gratis = r.reduce((s, x) => s + x.cantidadGratis, 0);
    if (gratis > mejorGratis) { mejor = r; mejorGratis = gratis; }
  }
  return mejor;
}

// Nivel al cobrar un pedido que ya tiene líneas de regalo. Si el cliente
// subió de puntos, el nivel más alto puede no incluir lo que ya se sirvió
// gratis: en vez de cobrarlo, se mantiene un nivel alcanzable que cubra TODAS
// las líneas de regalo — primero el que regala exactamente esas líneas (el
// que se aplicó), si no el más alto que las cubra. Solo si ninguno alcanzable
// las cubre se usa elegirNivel (bajar de nivel / cobrar, spec §5.5).
function elegirNivelParaLineas(niveles, puntosDisponibles, lineasRegalo) {
  const pedidas = new Map();
  for (const l of lineasRegalo || []) pedidas.set(l.producto_id, (pedidas.get(l.producto_id) || 0) + Number(l.cantidad));
  let exacto = null;
  let cubre = null;
  for (const n of niveles || []) {
    if (!n.activo || Number(n.puntos_meta) > puntosDisponibles) continue;
    if (!ajustarLineas(lineasRegalo, n).every((r) => r.cantidadCobrar === 0)) continue;
    const igual = variantes(n).some((v) => {
      const regala = new Map();
      for (const p of v) regala.set(p.producto_id, (regala.get(p.producto_id) || 0) + Number(p.cantidad));
      return regala.size === pedidas.size && [...pedidas].every(([id, c]) => regala.get(id) === c);
    });
    if (igual && (!exacto || Number(n.puntos_meta) > Number(exacto.puntos_meta))) exacto = n;
    if (!cubre || Number(n.puntos_meta) > Number(cubre.puntos_meta)) cubre = n;
  }
  return exacto || cubre || elegirNivel(niveles, puntosDisponibles);
}

module.exports = { ventanaCumple, elegirNivel, ajustarLineas, elegirNivelParaLineas, variantes };

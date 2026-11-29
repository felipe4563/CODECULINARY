// Aviso del regalo de cumpleaños en la caja (spec §5.4). Presentacional: no
// consulta nada, recibe la respuesta de GET /cumple-regalos/disponible.
//
// - `disponible`: respuesta de regaloDisponible (o null mientras carga).
// - `aplicado`: el regalo ya está en el pedido / la venta → botón "Quitar".
// - `onAplicar` / `onQuitar`: acciones del botón. `cargando` lo deshabilita.
//
// Con motivos distintos de `producto_no_disponible` no muestra nada (salvo
// que el regalo ya esté aplicado, para poder quitarlo).

function textoProductosRegalo(nivel) {
  return (nivel?.productos || []).map((p) => `${p.nombre} ×${p.cantidad}`).join(', ');
}

export default function AvisoRegaloCumple({ disponible, onAplicar, onQuitar, aplicado = false, cargando = false }) {
  const nivel = disponible?.nivel;

  if (!aplicado) {
    if (!disponible) return null;
    if (!disponible.disponible) {
      if (disponible.motivo !== 'producto_no_disponible') return null;
      return (
        <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          🎂 Regalo no disponible: falta {(disponible.faltantes || []).join(', ')}
        </div>
      );
    }
  }

  return (
    <div className="rounded-xl border border-pink-300 dark:border-pink-800 bg-pink-50 dark:bg-pink-900/20 px-3 py-2 flex items-center gap-2">
      <p className="flex-1 min-w-0 text-xs text-pink-800 dark:text-pink-300">
        {nivel ? (
          <>🎂 Regalo de cumpleaños — Nivel {nivel.puntos_meta} pts: {textoProductosRegalo(nivel)} (−{nivel.puntos_meta} pts)</>
        ) : (
          <>🎂 Regalo de cumpleaños aplicado</>
        )}
      </p>
      {aplicado ? (
        onQuitar && (
          <button
            type="button"
            onClick={onQuitar}
            disabled={cargando}
            className="shrink-0 px-2.5 py-1 rounded-lg border border-pink-300 dark:border-pink-700 text-xs font-semibold text-pink-700 dark:text-pink-300 hover:bg-pink-100 dark:hover:bg-pink-900/40 transition-colors disabled:opacity-60"
          >
            Quitar
          </button>
        )
      ) : (
        onAplicar && (
          <button
            type="button"
            onClick={onAplicar}
            disabled={cargando}
            className="shrink-0 px-2.5 py-1 rounded-lg bg-pink-600 hover:bg-pink-700 text-xs font-semibold text-white transition-colors disabled:opacity-60"
          >
            Aplicar
          </button>
        )
      )}
    </div>
  );
}

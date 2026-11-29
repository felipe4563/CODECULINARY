import { useState } from 'react';

// Aviso del regalo de cumpleaños en la caja (spec §5.4). Presentacional: no
// consulta nada, recibe la respuesta de GET /cumple-regalos/disponible.
//
// - `disponible`: respuesta de regaloDisponible (o null mientras carga).
// - `aplicado`: el regalo ya está en el pedido / la venta → botón "Quitar".
// - `opcionElegida`: producto_id de la opción del grupo ya aplicada (solo
//   para mostrarla junto a los fijos cuando `aplicado`).
// - `onAplicar(opcion_producto_id)` / `onQuitar`: acciones del botón.
//   `cargando` lo deshabilita.
//
// Si el nivel tiene un grupo de opciones, pregunta "¿Qué prefiere?" y
// Aplicar queda deshabilitado hasta elegir una (las no disponibles salen
// deshabilitadas). La elección se olvida si cambia el nivel o la opción deja
// de estar disponible. Para cambiarla: Quitar y Aplicar de nuevo.
//
// Con motivos distintos de `producto_no_disponible` no muestra nada (salvo
// que el regalo ya esté aplicado, para poder quitarlo).

const textoProducto = (p) => `${p.nombre} ×${p.cantidad}`;

function textoProductosRegalo(nivel, opcionElegida) {
  const partes = (nivel?.productos || []).map(textoProducto);
  const opcion = opcionElegida != null
    ? (nivel?.opciones || []).find((o) => Number(o.producto_id) === Number(opcionElegida))
    : null;
  if (opcion) partes.push(textoProducto(opcion));
  return partes.join(', ');
}

export default function AvisoRegaloCumple({ disponible, onAplicar, onQuitar, aplicado = false, opcionElegida = null, cargando = false }) {
  const nivel = disponible?.nivel;
  const opciones = nivel?.opciones || [];
  // Elección local atada al nivel: si cambia el nivel, deja de valer.
  const [eleccion, setEleccion] = useState(null); // { nivelId, productoId } | null
  if (eleccion && nivel && eleccion.nivelId !== nivel.id) setEleccion(null);
  const elegida = eleccion && nivel && eleccion.nivelId === nivel.id
    && opciones.some((o) => o.disponible && Number(o.producto_id) === eleccion.productoId)
    ? eleccion.productoId
    : null;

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

  const conOpciones = !aplicado && opciones.length > 0;
  const fijos = textoProductosRegalo(nivel, aplicado ? opcionElegida : null);

  return (
    <div className="rounded-xl border border-pink-300 dark:border-pink-800 bg-pink-50 dark:bg-pink-900/20 px-3 py-2 space-y-1.5">
      <div className="flex items-center gap-2">
        <p className="flex-1 min-w-0 text-xs text-pink-800 dark:text-pink-300">
          {nivel ? (
            <>🎂 Regalo de cumpleaños — Nivel {nivel.puntos_meta} pts{fijos ? `: ${fijos}` : ''} (−{nivel.puntos_meta} pts)</>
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
              onClick={() => onAplicar(conOpciones ? elegida : undefined)}
              disabled={cargando || (conOpciones && elegida == null)}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-pink-600 hover:bg-pink-700 text-xs font-semibold text-white transition-colors disabled:opacity-60"
            >
              Aplicar
            </button>
          )
        )}
      </div>
      {conOpciones && (
        <fieldset className="space-y-1">
          <legend className="text-xs font-semibold text-pink-800 dark:text-pink-300">¿Qué prefiere?</legend>
          {opciones.map((o) => {
            const id = Number(o.producto_id);
            return (
              <label
                key={id}
                className={`flex items-center gap-2 text-xs ${o.disponible ? 'text-pink-800 dark:text-pink-300 cursor-pointer' : 'text-gray-400 dark:text-gray-500 cursor-not-allowed'}`}
              >
                <input
                  type="radio"
                  name={`regalo-opcion-${nivel.id}`}
                  value={id}
                  checked={elegida === id}
                  disabled={!o.disponible || cargando}
                  onChange={() => setEleccion({ nivelId: nivel.id, productoId: id })}
                  className="accent-pink-600"
                />
                {textoProducto(o)}{!o.disponible && ' (no disponible)'}
              </label>
            );
          })}
        </fieldset>
      )}
    </div>
  );
}

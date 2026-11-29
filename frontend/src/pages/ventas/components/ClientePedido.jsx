import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Star } from 'lucide-react';
import { asignarCliente, aplicarRegaloCumple, quitarRegaloCumple } from '../../../api/ventas';
import { useRegaloDisponible, tieneLineasRegalo } from '../../../hooks/useRegaloCumple';
import ClienteFidelidad from './ClienteFidelidad';
import AvisoRegaloCumple from './AvisoRegaloCumple';

// Cliente del pedido de mesa abierto, fuera del modal de cobro (spec §5.4,
// opción A): permite identificar al cliente mientras se atiende la mesa y
// aplicar o quitar su regalo de cumpleaños antes del cobro.
//
// Para buscar o dar de alta reutiliza ClienteFidelidad (solo en su estado
// "sin cliente"; con cliente se muestra una tarjeta compacta, sin el canje de
// puntos, que se decide recién al cobrar). El backend no permite desasignar:
// solo "Cambiar" por otro cliente, lo que además quita las líneas de regalo.
export default function ClientePedido({ pedidoId, pedido, puedeAsignar, puedeRegalo }) {
  const qc = useQueryClient();
  const [cambiando, setCambiando] = useState(false);
  const [error, setError] = useState(null);

  const conRegalo = tieneLineasRegalo(pedido.detalles);
  const { regalo } = useRegaloDisponible(pedido.cliente_id, 0, { enabled: puedeRegalo });
  // Opción del grupo que quedó en el pedido (para mostrarla junto a los fijos).
  const idsOpciones = new Set((regalo?.nivel?.opciones || []).map((o) => Number(o.producto_id)));
  const opcionEnPedido = (pedido.detalles || []).find((d) => Number(d.es_regalo) === 1 && idsOpciones.has(Number(d.producto_id)));

  const refrescar = () => {
    qc.invalidateQueries({ queryKey: ['venta', pedidoId] });
    qc.invalidateQueries({ queryKey: ['cumple-regalo-disponible'] });
  };
  const alError = (err) => setError(err?.response?.data?.mensaje ?? 'No se pudo completar la acción');

  const asignar = useMutation({
    mutationFn: (cliente) => asignarCliente(pedidoId, cliente.id),
    onSuccess: () => { setCambiando(false); setError(null); refrescar(); },
    onError: alError,
  });
  const aplicar = useMutation({
    mutationFn: (opcionProductoId) => aplicarRegaloCumple(pedidoId, opcionProductoId),
    onSuccess: () => { setError(null); refrescar(); },
    onError: (err) => { alError(err); refrescar(); },
  });
  const quitar = useMutation({
    mutationFn: () => quitarRegaloCumple(pedidoId),
    onSuccess: () => { setError(null); refrescar(); },
    onError: (err) => { alError(err); refrescar(); },
  });

  if (!pedido.cliente_id && !puedeAsignar) return null;

  return (
    <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-700 space-y-2 shrink-0">
      {pedido.cliente_id && !cambiando ? (
        <div className="flex items-center gap-2">
          <Star className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-gray-800 dark:text-gray-100 truncate">{pedido.cliente?.nombre ?? `Cliente #${pedido.cliente_id}`}</p>
            {pedido.cliente && <p className="text-xs text-gray-400">{pedido.cliente.puntos} puntos</p>}
          </div>
          {puedeAsignar && (
            <button
              type="button"
              onClick={() => setCambiando(true)}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline shrink-0"
            >
              Cambiar
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <ClienteFidelidad
            cliente={null}
            onCambiarCliente={(c) => { if (c) asignar.mutate(c); }}
            puntosCanjear={0}
            onCambiarPuntos={() => {}}
          />
          {cambiando && (
            <button type="button" onClick={() => setCambiando(false)} className="text-xs text-gray-400 hover:underline">
              Mantener el cliente actual
            </button>
          )}
          {cambiando && conRegalo && (
            <p className="text-xs text-amber-600 dark:text-amber-400">Al cambiar de cliente se quita el regalo de cumpleaños.</p>
          )}
        </div>
      )}

      {pedido.cliente_id && puedeRegalo && (
        <AvisoRegaloCumple
          disponible={regalo}
          aplicado={conRegalo}
          opcionElegida={opcionEnPedido?.producto_id ?? null}
          onAplicar={(opcionProductoId) => aplicar.mutate(opcionProductoId)}
          onQuitar={() => quitar.mutate()}
          cargando={aplicar.isPending || quitar.isPending}
        />
      )}

      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

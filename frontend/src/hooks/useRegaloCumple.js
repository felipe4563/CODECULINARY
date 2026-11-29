import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { regaloDisponible } from '../api/cumpleRegalos';
import { ajusteRegaloCumple } from '../api/ventas';

// Devuelve `valor` recién cuando dejó de cambiar `ms` milisegundos. Evita una
// consulta por cada tecla mientras el cajero escribe los puntos a canjear.
function useDebounced(valor, ms = 300) {
  const [debounced, setDebounced] = useState(valor);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(valor), ms);
    return () => clearTimeout(t);
  }, [valor, ms]);
  return debounced;
}

function puntosValidos(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 0;
}

// Regalo de cumpleaños disponible para un cliente (spec §5.4). Devuelve
// `{ regalo, pendiente }`: `regalo` es null mientras no hay cliente o los
// puntos no son un entero válido; `pendiente` es true mientras la respuesta
// todavía no corresponde a los puntos actuales (debounce o petición en curso,
// en la que `regalo` puede ser la de los puntos anteriores).
export function useRegaloDisponible(clienteId, puntosCanjear = 0, { enabled = true } = {}) {
  const puntos = useDebounced(puntosCanjear);
  const activo = enabled && !!clienteId && puntosValidos(puntos);
  const query = useQuery({
    queryKey: ['cumple-regalo-disponible', clienteId, Number(puntos)],
    queryFn: () => regaloDisponible(clienteId, Number(puntos)),
    enabled: activo,
    staleTime: 15_000,
    // Al cambiar solo los puntos se mantiene la respuesta anterior mientras
    // carga (sin parpadeo); al cambiar de cliente, no.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey?.[1] === clienteId ? prev : undefined),
  });
  return {
    regalo: activo ? query.data ?? null : null,
    pendiente: activo && (Number(puntos) !== Number(puntosCanjear) || query.isFetching),
  };
}

// Ajuste del regalo al cobrar un pedido con líneas de regalo (spec §5.5):
// qué líneas pasan a cobrarse y el total actualizado, con los puntos a
// canjear de este cobro. `data` es null mientras no corresponde o carga.
export function useAjusteRegaloCumple(pedidoId, puntosCanjear = 0, { enabled = true } = {}) {
  const puntos = useDebounced(puntosCanjear);
  const activo = enabled && !!pedidoId && puntosValidos(puntos);
  const query = useQuery({
    queryKey: ['cumple-regalo-ajuste', String(pedidoId), Number(puntos)],
    queryFn: () => ajusteRegaloCumple(pedidoId, Number(puntos)),
    enabled: activo,
    staleTime: 0,
    // Mientras se recalcula con otros puntos, se sigue mostrando el ajuste
    // anterior del mismo pedido (el botón de cobro queda deshabilitado).
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey?.[1] === String(pedidoId) ? prev : undefined),
  });
  return {
    ajuste: activo ? query.data ?? null : null,
    // Hay un cambio de puntos sin consultar todavía (debounce o petición en curso).
    pendiente: activo && (Number(puntos) !== Number(puntosCanjear) || query.isFetching),
    refetch: query.refetch,
  };
}

export const tieneLineasRegalo = (detalles) => (detalles || []).some((d) => Number(d.es_regalo) === 1);

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { listarCanjes } from '../../../api/cumpleRegalos';
import { SettingsSection } from '../shared';

const inputCls = 'bg-background border border-input rounded-xl px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring transition';

function fechaIso(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export default function RegalosCanjeados() {
  const hoy = new Date();
  const [desde, setDesde] = useState(fechaIso(new Date(hoy.getFullYear(), hoy.getMonth(), 1)));
  const [hasta, setHasta] = useState(fechaIso(new Date(hoy.getFullYear(), hoy.getMonth() + 1, 0)));

  const rangoValido = !!desde && !!hasta && desde <= hasta;
  const { data: canjes = [], isLoading, isFetching, error } = useQuery({
    queryKey: ['cumple-regalos-canjes', desde, hasta],
    queryFn: () => listarCanjes(desde, hasta),
    enabled: rangoValido,
  });

  return (
    <SettingsSection
      titulo="Regalos canjeados"
      descripcion="Regalos de cumpleaños entregados en el rango de fechas."
      accion={
        <div className="flex items-center gap-2 text-sm">
          <input type="date" value={desde} max={hasta || undefined} onChange={(e) => setDesde(e.target.value)} className={inputCls} />
          <span className="text-muted-foreground">a</span>
          <input type="date" value={hasta} min={desde || undefined} onChange={(e) => setHasta(e.target.value)} className={inputCls} />
        </div>
      }
    >
      {!rangoValido ? (
        <p className="text-sm text-muted-foreground">Elige un rango de fechas válido.</p>
      ) : isLoading ? (
        <div className="flex items-center gap-2 text-muted-foreground py-4">
          <RefreshCw className="w-4 h-4 animate-spin" /><span className="text-sm">Cargando...</span>
        </div>
      ) : error ? (
        <p className="text-sm text-destructive">{error?.response?.data?.mensaje ?? 'Error al cargar los regalos canjeados'}</p>
      ) : canjes.length === 0 ? (
        <p className="text-sm text-muted-foreground">No hay regalos canjeados en ese rango.</p>
      ) : (
        <div className={`overflow-x-auto ${isFetching ? 'opacity-60' : ''}`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground border-b border-border">
                <th className="py-2 pr-3 font-semibold">Fecha</th>
                <th className="py-2 pr-3 font-semibold">Cliente</th>
                <th className="py-2 pr-3 font-semibold">Nivel</th>
                <th className="py-2 pr-3 font-semibold">Productos</th>
                <th className="py-2 pr-3 font-semibold text-right">Puntos</th>
                <th className="py-2 font-semibold">Cajero</th>
              </tr>
            </thead>
            <tbody>
              {canjes.map((c) => (
                <tr key={c.id} className="border-b border-border last:border-0 align-top">
                  <td className="py-2 pr-3 whitespace-nowrap">
                    {new Date(c.creado_en).toLocaleString('es-BO', { dateStyle: 'short', timeStyle: 'short' })}
                  </td>
                  <td className="py-2 pr-3">{c.cliente?.nombre ?? '—'}</td>
                  <td className="py-2 pr-3">
                    {c.nivel ? `${c.nivel.puntos_meta} pts${c.nivel.nombre ? ` · ${c.nivel.nombre}` : ''}` : '—'}
                  </td>
                  <td className="py-2 pr-3">
                    {c.productos.length ? c.productos.map((p) => `${p.cantidad}× ${p.nombre ?? 'Producto'}`).join(', ') : '—'}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{c.puntos}</td>
                  <td className="py-2">{c.usuario?.nombre ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SettingsSection>
  );
}

import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Pencil, Ban, X, RefreshCw } from 'lucide-react';
import { listarNiveles, crearNivel, actualizarNivel, desactivarNivel } from '../../../api/cumpleRegalos';
import { getProductos } from '../../../api/productos';
import Modal from '../../../components/ui/Modal';
import { SettingsSection } from '../shared';
import RegalosCanjeados from './RegalosCanjeados';

const inputCls = 'w-full bg-background border border-input rounded-xl px-4 py-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring transition';
const labelCls = 'block text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-1.5';
const msg = (err, def) => err?.response?.data?.mensaje ?? def;

function LineasProductos({ lineas, setLineas, productos }) {
  const setLinea = (i, k, v) => setLineas((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  return (
    <>
      <div className="space-y-2">
        {lineas.map((l, i) => (
          <div key={i} className="flex items-center gap-2">
            <select value={l.producto_id} onChange={(e) => setLinea(i, 'producto_id', e.target.value)} className={inputCls}>
              <option value="">Seleccionar producto...</option>
              {productos.map((p) => (
                <option key={p.id} value={p.id}>{p.nombre} — Bs {parseFloat(p.precio).toFixed(2)}</option>
              ))}
            </select>
            <input
              type="number" min="1" step="1" value={l.cantidad}
              onChange={(e) => setLinea(i, 'cantidad', e.target.value)}
              className={`${inputCls} !w-20`} title="Cantidad"
            />
            <button
              type="button" onClick={() => setLineas((ls) => ls.filter((_, j) => j !== i))}
              className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors" title="Quitar"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>
      <button
        type="button" onClick={() => setLineas((ls) => [...ls, { producto_id: '', cantidad: '1' }])}
        className="mt-2 flex items-center gap-1.5 text-sm text-primary hover:underline"
      >
        <Plus className="w-4 h-4" /> Agregar producto
      </button>
    </>
  );
}

const aLineas = (arr) => (arr ?? []).map((p) => ({ producto_id: String(p.producto_id), cantidad: String(p.cantidad) }));
const lineaOk = (l) => l.producto_id && /^\d+$/.test(l.cantidad) && parseInt(l.cantidad, 10) >= 1;
const aPayload = (ls) => ls.map((l) => ({ producto_id: parseInt(l.producto_id, 10), cantidad: parseInt(l.cantidad, 10) }));

function ModalNivel({ nivel, onClose, onExito }) {
  const esNuevo = !nivel;
  const [nombre, setNombre] = useState(nivel?.nombre ?? '');
  const [meta, setMeta] = useState(nivel?.puntos_meta ?? '');
  const [lineas, setLineas] = useState(aLineas(nivel?.productos));
  const [opciones, setOpciones] = useState(aLineas(nivel?.opciones));
  const [error, setError] = useState(null);

  const { data: productos = [] } = useQuery({
    queryKey: ['productos-para-regalo-cumple'],
    queryFn: () => getProductos(),
  });

  const guardar = useMutation({
    mutationFn: () => {
      const datos = {
        nombre: nombre.trim() || null,
        puntos_meta: parseInt(meta, 10),
        productos: aPayload(lineas),
        opciones: aPayload(opciones),
      };
      return esNuevo ? crearNivel(datos) : actualizarNivel(nivel.id, datos);
    },
    onSuccess: onExito,
    onError: (err) => setError(msg(err, 'Error al guardar el nivel')),
  });

  const ids = [...lineas, ...opciones].map((l) => l.producto_id).filter(Boolean);
  const repetido = new Set(ids).size !== ids.length;
  const pocasOpciones = opciones.length === 1;
  const valido = /^\d+$/.test(String(meta)) && parseInt(meta, 10) > 0
    && lineas.length + opciones.length > 0
    && !pocasOpciones
    && !repetido
    && [...lineas, ...opciones].every(lineaOk);

  return (
    <Modal titulo={esNuevo ? 'Nuevo nivel de regalo' : 'Editar nivel de regalo'} onClose={onClose} ancho="max-w-lg">
      <div className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className={labelCls}>Puntos de la meta <span className="text-destructive">*</span></label>
            <input type="number" min="1" step="1" value={meta} onChange={(e) => setMeta(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Nombre (opcional)</label>
            <input value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Ej. Regalo Plata" className={inputCls} />
          </div>
        </div>

        <div>
          <label className={labelCls}>Productos del regalo <span className="text-destructive">*</span></label>
          <LineasProductos lineas={lineas} setLineas={setLineas} productos={productos} />
        </div>

        <div>
          <label className={labelCls}>El cliente elige 1 de (opcional)</label>
          <LineasProductos lineas={opciones} setLineas={setOpciones} productos={productos} />
          {pocasOpciones && <p className="mt-1 text-xs text-destructive">El grupo para elegir necesita al menos 2 opciones.</p>}
        </div>
        {repetido && <p className="text-xs text-destructive">Un producto no puede repetirse en el mismo nivel.</p>}

        {error && <p className="text-sm text-destructive">{error}</p>}

        <div className="flex justify-end gap-3">
          <button onClick={onClose} className="px-4 py-2 rounded-xl text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors">
            Cancelar
          </button>
          <button
            onClick={() => { setError(null); guardar.mutate(); }}
            disabled={!valido || guardar.isPending}
            className="px-5 py-2 rounded-xl text-sm bg-primary hover:bg-primary/90 text-primary-foreground font-semibold transition-colors disabled:opacity-60"
          >
            {guardar.isPending ? 'Guardando...' : 'Guardar'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export default function RegalosPorNivel({ puedeEditar }) {
  const qc = useQueryClient();
  const [modal, setModal] = useState(null); // null | 'nuevo' | nivel
  const [confirmar, setConfirmar] = useState(null);

  const { data: niveles = [], isLoading, error } = useQuery({
    queryKey: ['cumple-regalos-niveles'],
    queryFn: listarNiveles,
  });

  const desactivar = useMutation({
    mutationFn: (id) => desactivarNivel(id),
    onSuccess: () => {
      setConfirmar(null);
      qc.invalidateQueries({ queryKey: ['cumple-regalos-niveles'] });
    },
  });

  return (
    <>
      <SettingsSection
        titulo="Regalos por nivel de puntos"
        descripcion="Cada nivel define un regalo que el cliente puede reclamar en su cumpleaños según los puntos que tenga."
        accion={puedeEditar && (
          <button
            onClick={() => setModal('nuevo')}
            className="flex items-center gap-1.5 px-4 py-2 bg-primary hover:bg-primary/90 text-primary-foreground rounded-xl text-sm font-semibold transition-colors"
          >
            <Plus className="w-4 h-4" /> Nuevo nivel
          </button>
        )}
      >
        {isLoading ? (
          <div className="flex items-center gap-2 text-muted-foreground py-4">
            <RefreshCw className="w-4 h-4 animate-spin" /><span className="text-sm">Cargando...</span>
          </div>
        ) : error ? (
          <p className="text-sm text-destructive">{msg(error, 'Error al cargar los niveles')}</p>
        ) : niveles.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aún no hay niveles de regalo configurados.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3 font-semibold">Meta (pts)</th>
                  <th className="py-2 pr-3 font-semibold">Nombre</th>
                  <th className="py-2 pr-3 font-semibold">Productos</th>
                  <th className="py-2 pr-3 font-semibold">Estado</th>
                  {puedeEditar && <th className="py-2 font-semibold text-right">Acciones</th>}
                </tr>
              </thead>
              <tbody>
                {niveles.map((n) => (
                  <tr key={n.id} className={`border-b border-border last:border-0 ${n.activo ? '' : 'opacity-50'}`}>
                    <td className="py-2 pr-3 font-semibold tabular-nums">{n.puntos_meta}</td>
                    <td className="py-2 pr-3">{n.nombre || '—'}</td>
                    <td className="py-2 pr-3">
                      {(n.productos ?? []).map((p) => `${p.cantidad}× ${p.producto?.nombre ?? 'Producto'}`).join(', ') || (n.opciones?.length ? '' : '—')}
                      {n.opciones?.length > 0 && (
                        <span className="block text-muted-foreground">
                          + elige 1: {n.opciones.map((p) => `${p.producto?.nombre ?? 'Producto'} ×${p.cantidad}`).join(' / ')}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3">{n.activo ? 'Activo' : 'Inactivo'}</td>
                    {puedeEditar && (
                      <td className="py-2 text-right whitespace-nowrap">
                        {n.activo && (
                          <>
                            <button onClick={() => setModal(n)} className="p-1.5 rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors" title="Editar">
                              <Pencil className="w-4 h-4" />
                            </button>
                            <button onClick={() => { desactivar.reset(); setConfirmar(n); }} className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors" title="Desactivar">
                              <Ban className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SettingsSection>

      <RegalosCanjeados />

      {modal && (
        <ModalNivel
          nivel={modal === 'nuevo' ? null : modal}
          onClose={() => setModal(null)}
          onExito={() => { setModal(null); qc.invalidateQueries({ queryKey: ['cumple-regalos-niveles'] }); }}
        />
      )}

      {confirmar && (
        <Modal titulo="Desactivar nivel" onClose={() => setConfirmar(null)} ancho="max-w-sm">
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              ¿Desactivar el nivel de <span className="font-semibold text-foreground">{confirmar.puntos_meta} puntos</span>? Los clientes dejarán de poder reclamarlo.
            </p>
            {desactivar.error && <p className="text-sm text-destructive">{msg(desactivar.error, 'Error al desactivar el nivel')}</p>}
            <div className="flex justify-end gap-3">
              <button onClick={() => setConfirmar(null)} className="px-4 py-2 rounded-xl text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors">
                Cancelar
              </button>
              <button
                onClick={() => desactivar.mutate(confirmar.id)}
                disabled={desactivar.isPending}
                className="px-5 py-2 rounded-xl text-sm bg-destructive hover:bg-destructive/90 text-destructive-foreground font-semibold transition-colors disabled:opacity-60"
              >
                {desactivar.isPending ? 'Desactivando...' : 'Desactivar'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

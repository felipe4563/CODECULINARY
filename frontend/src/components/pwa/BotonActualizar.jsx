import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useRegisterSW } from 'virtual:pwa-register/react';

// Cada cuánto se pregunta al servidor si hay una versión nueva. Las cajas
// quedan abiertas todo el día, así que no basta con revisar al cargar.
const INTERVALO_MS = 60 * 1000;
let revisando = false; // StrictMode monta dos veces: un solo intervalo

function revisarPeriodicamente(registro) {
  if (!registro || revisando) return;
  revisando = true;
  const revisar = () => {
    if (registro.installing || !navigator.onLine) return;
    registro.update().catch(() => {});
  };
  setInterval(revisar, INTERVALO_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') revisar();
  });
}

// Botón flotante que aparece cuando ya se descargó una versión nueva del
// sistema. La versión anterior sigue funcionando completa hasta que el
// usuario toca "Actualizar" (así no se recarga sola en medio de un cobro).
export default function BotonActualizar() {
  const [actualizando, setActualizando] = useState(false);
  const {
    needRefresh: [hayNueva],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW: (_url, registro) => revisarPeriodicamente(registro),
  });

  if (!hayNueva) return null;

  const actualizar = () => {
    setActualizando(true);
    // Activa la versión nueva y recarga la página.
    updateServiceWorker(true);
    // Si el service worker no responde, recargar igual.
    setTimeout(() => window.location.reload(), 4000);
  };

  return (
    <button
      type="button"
      onClick={actualizar}
      disabled={actualizando}
      role="status"
      aria-live="polite"
      title="Hay una versión nueva del sistema"
      className="fixed bottom-4 left-4 z-[9999] flex items-center gap-2 rounded-full bg-amber-600 hover:bg-amber-700 disabled:opacity-80 text-white text-sm font-semibold pl-3.5 pr-4 py-2.5 shadow-xl ring-4 ring-amber-600/20 transition-colors"
    >
      <RefreshCw className={`w-4 h-4 shrink-0 ${actualizando ? 'animate-spin' : ''}`} />
      {actualizando ? 'Actualizando…' : 'Nueva versión · Actualizar'}
    </button>
  );
}

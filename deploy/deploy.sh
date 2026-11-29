#!/bin/bash
# Script de actualización (PM2 + nginx nativo, sin Docker) — mismo código se
# clona en varias carpetas del VPS, cada una con su propio proceso PM2 — por
# eso se ubica solo en vez de tener una ruta fija, así no hay que editarlo
# por instancia ni se pisa entre copias al hacer `git pull`.
# El nombre del proceso PM2 (más abajo) SÍ sigue siendo específico de cada
# instancia y hay que ajustarlo a mano en cada copia.
# Uso: bash deploy/deploy.sh (desde cualquier ubicación, el script resuelve su propia carpeta)

set -e
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Obteniendo cambios..."
# Proteger archivos de entorno locales para que el pull no falle
git update-index --skip-worktree frontend/.env 2>/dev/null || true
git update-index --skip-worktree backend/.env  2>/dev/null || true
git pull origin main

echo "==> Instalando dependencias del backend..."
cd backend && npm install --omit=dev && cd ..

echo "==> Publicando agente de impresión..."
if (cd print-agent && npm ci && npm run publicar); then echo "    agente publicado"; else echo "    AVISO: no se pudo construir el agente; se sigue ofreciendo la versión anterior"; fi

echo "==> Construyendo frontend..."
cd frontend && npm install && npm run build && cd ..

echo "==> Migraciones de la base de datos..."
# Aplica las migraciones pendientes (backend/database/scripts/migrar.js).
# Si hay alguna, antes respalda la base en ~/respaldos/. Si el respaldo o una
# migración fallan, el deploy se detiene aquí SIN reiniciar el sistema.
PENDIENTES="$(cd backend && node database/scripts/migrar.js --pendientes | tail -1)"
if ! [[ "$PENDIENTES" =~ ^[0-9]+$ ]]; then
  echo "ERROR: no se pudo consultar las migraciones pendientes (¿la base está accesible?)."
  exit 1
fi
if [ "$PENDIENTES" = "0" ]; then
  echo "    No hay migraciones pendientes."
else
  echo "    Hay ${PENDIENTES} migración(es) pendiente(s). Respaldando la base primero..."
  leer_env() { (grep -E "^$1=" backend/.env || true) | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"; }
  DB_PUERTO="$(leer_env DB_PORT)"
  mkdir -p "$HOME/respaldos"
  RESPALDO="$HOME/respaldos/$(basename "$PWD")_premigracion_$(date +%F_%H%M).sql.gz"
  if ! ( set -o pipefail; MYSQL_PWD="$(leer_env DB_PASS)" mysqldump -h "$(leer_env DB_HOST)" -P "${DB_PUERTO:-3306}" \
          -u "$(leer_env DB_USER)" --single-transaction --no-tablespaces "$(leer_env DB_NAME)" | gzip > "$RESPALDO" ) \
     || ! zcat "$RESPALDO" | tail -1 | grep -q "Dump completed"; then
    echo "ERROR: no se pudo respaldar la base; no se aplicó ninguna migración ni se reinició nada."
    exit 1
  fi
  echo "    Respaldo: $RESPALDO"
  (cd backend && node database/scripts/migrar.js)
fi

echo "==> Reiniciando servicio..."
pm2 reload salybrasas-api

echo "==> Recargando Nginx..."
sudo nginx -t && sudo systemctl reload nginx

echo ""
echo "Despliegue completado"
pm2 status salybrasas-api
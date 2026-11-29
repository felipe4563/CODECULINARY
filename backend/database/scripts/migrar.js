// Aplica las migraciones SQL pendientes (backend/database/migrations) y anota
// cada una en la tabla `migraciones_aplicadas`. Lo llaman deploy/deploy.sh y
// deploy/deploy-docker.sh en cada despliegue; también se puede correr a mano
// desde backend/:
//
//   node database/scripts/migrar.js               aplica las pendientes
//   node database/scripts/migrar.js --pendientes  solo imprime cuántas faltan
//                                                 (no escribe nada)
//
// BASE VACÍA (no existe `usuarios`): se aplican todas desde la 001.
//
// PRIMERA VEZ en una base con datos (la tabla no existe): hasta la migración LINEA_BASE
// se aplicaban a mano, así que no hay registro. Se deduce qué tiene la base:
// las que tienen sonda (SONDAS) se comprueban mirando el esquema; las demás de
// hasta LINEA_BASE se dan por aplicadas. Las posteriores a LINEA_BASE siempre
// se aplican.
//
// 053 (catálogo por sucursal): antes de aplicarla se verifica que no haya
// pedidos abiertos en las sucursales que recibirán el catálogo copiado; al
// terminar se corre migrar-catalogo-por-sucursal.js si todavía no se corrió.
//
// MySQL no deshace un ALTER TABLE: si una migración falla a la mitad, lo que
// alcanzó a ejecutarse queda hecho. Por eso los deploys respaldan la base
// antes de migrar. El proceso sale con código 1 y el deploy se detiene sin
// reiniciar el sistema.
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');

const DIR_MIGRACIONES = path.join(__dirname, '..', 'migrations');
const TABLA = 'migraciones_aplicadas';
const LINEA_BASE = 53;
const NUMERO_CATALOGO = 53;
const CLAVE_CATALOGO = 'catalogo_por_sucursal_migrado';
const ESTADOS_ABIERTOS = ['pendiente', 'listo', 'pendiente_pago'];

// Comprobación de esquema para las migraciones más recientes de antes del
// registro: son las que algunos servidores todavía no tenían.
const SONDAS = {
  50: (db) => db.hayFilas("SELECT 1 FROM permisos WHERE modulo = 'dashboard' AND accion = 'ver'"),
  51: (db) => db.existeTabla('horarios_personal'),
  52: (db) => db.existeColumna('pedidos', 'qr_tipo'),
  53: (db) => db.existeColumna('productos', 'sucursal_id'),
};

function listarMigraciones(dir = DIR_MIGRACIONES) {
  return fs.readdirSync(dir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort()
    .map((archivo) => ({
      archivo,
      nombre: archivo.replace(/\.sql$/, ''),
      numero: parseInt(archivo.slice(0, 3), 10),
    }));
}

// Decide qué migraciones ya tiene una base que nunca usó el registro.
// `sondas` es { numero: boolean } con el resultado de cada sonda.
function decidirLineaBase(migraciones, sondas, lineaBase = LINEA_BASE) {
  return migraciones
    .filter((m) => m.numero <= lineaBase && (m.numero in sondas ? sondas[m.numero] : true))
    .map((m) => m.nombre);
}

function crearDb(conn) {
  const db = {
    conn,
    async hayFilas(sql, params = []) {
      const [filas] = await conn.query(sql, params);
      return filas.length > 0;
    },
    existeTabla(tabla) {
      return db.hayFilas(
        'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
        [tabla],
      );
    },
    existeColumna(tabla, columna) {
      return db.hayFilas(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        [tabla, columna],
      );
    },
  };
  return db;
}

async function calcularEstado(db, migraciones) {
  const hayRegistro = await db.existeTabla(TABLA);
  let aplicadas;
  if (hayRegistro) {
    const [filas] = await db.conn.query(`SELECT nombre FROM ${TABLA}`);
    aplicadas = new Set(filas.map((f) => f.nombre));
  } else if (!(await db.existeTabla('usuarios'))) {
    // Base vacía (instalación nueva): no hay nada que deducir, van todas.
    aplicadas = new Set();
  } else {
    const sondas = {};
    for (const [numero, sonda] of Object.entries(SONDAS)) sondas[numero] = await sonda(db);
    aplicadas = new Set(decidirLineaBase(migraciones, sondas));
  }
  const pendientes = migraciones.filter((m) => !aplicadas.has(m.nombre));
  return { hayRegistro, aplicadas, pendientes };
}

async function crearRegistro(db, nombresAplicadas) {
  await db.conn.query(`CREATE TABLE IF NOT EXISTS ${TABLA} (
    nombre VARCHAR(191) NOT NULL PRIMARY KEY,
    aplicada_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  if (nombresAplicadas.length) {
    await db.conn.query(`INSERT IGNORE INTO ${TABLA} (nombre) VALUES ?`, [nombresAplicadas.map((n) => [n])]);
  }
}

// La copia del catálogo a otras sucursales aborta con pedidos abiertos: se
// comprueba ANTES de aplicar 053 para no dejar el esquema a medio camino.
async function verificarAntesDelCatalogo(db) {
  const [sucursales] = await db.conn.query('SELECT id FROM sucursales WHERE activo = 1 ORDER BY id');
  if (sucursales.length <= 1) return;
  const destinos = sucursales.slice(1).map((s) => s.id);
  const [abiertos] = await db.conn.query(
    'SELECT id, sucursal_id, estado FROM pedidos WHERE sucursal_id IN (?) AND estado IN (?) ORDER BY id',
    [destinos, ESTADOS_ABIERTOS],
  );
  if (abiertos.length) {
    const lista = abiertos.map((p) => `#${p.id} (sucursal ${p.sucursal_id}, ${p.estado})`).join(', ');
    throw new Error(`La migración 053 (catálogo por sucursal) necesita que no haya pedidos abiertos en las `
      + `sucursales secundarias, y hay: ${lista}. Cóbralos o cancélalos y vuelve a desplegar.`);
  }
}

async function catalogoPendiente(db) {
  if (!(await db.existeColumna('productos', 'sucursal_id'))) return false;
  return !(await db.hayFilas(
    "SELECT 1 FROM configuraciones WHERE clave = ? AND valor = 'true'",
    [CLAVE_CATALOGO],
  ));
}

async function copiarCatalogo() {
  // Se carga solo si hace falta: trae los modelos de Sequelize.
  const { migrarCatalogoPorSucursal } = require('./migrar-catalogo-por-sucursal');
  const { sequelize } = require('../../src/models');
  try {
    const r = await migrarCatalogoPorSucursal();
    console.log(`    ${r.mensaje || 'Catálogo por sucursal migrado'}`);
  } finally {
    await sequelize.close();
  }
}

async function main(args = process.argv.slice(2)) {
  const soloContar = args.includes('--pendientes');
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '3306', 10),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    charset: 'utf8mb4',
    multipleStatements: true,
  });
  const db = crearDb(conn);

  try {
    const migraciones = listarMigraciones();
    const { hayRegistro, aplicadas, pendientes } = await calcularEstado(db, migraciones);

    if (soloContar) {
      console.log(String(pendientes.length));
      return 0;
    }

    if (!hayRegistro) {
      await crearRegistro(db, [...aplicadas]);
      console.log(`    Primera vez con registro: la base ya tenía ${aplicadas.size} migraciones (hasta la `
        + `${String(LINEA_BASE).padStart(3, '0')} se dedujo mirando el esquema).`);
    }

    if (!pendientes.length) {
      console.log('    No hay migraciones pendientes.');
    }

    for (const m of pendientes) {
      if (m.numero === NUMERO_CATALOGO) await verificarAntesDelCatalogo(db);
      process.stdout.write(`    Aplicando ${m.archivo}... `);
      const sql = fs.readFileSync(path.join(DIR_MIGRACIONES, m.archivo), 'utf8');
      try {
        await conn.query(sql);
      } catch (err) {
        console.log('FALLÓ');
        throw new Error(`${m.archivo}: ${err.sqlMessage || err.message}. Lo que se alcanzó a ejecutar de `
          + 'esta migración quedó hecho: revisa la base (o restaura el respaldo) antes de reintentar.');
      }
      await conn.query(`INSERT INTO ${TABLA} (nombre) VALUES (?)`, [m.nombre]);
      console.log('OK');
    }

    if (await catalogoPendiente(db)) {
      console.log('    Copiando el catálogo a las sucursales (migrar-catalogo-por-sucursal)...');
      try {
        await copiarCatalogo();
      } catch (err) {
        // El esquema ya está al día y el sistema puede arrancar; solo las
        // sucursales secundarias quedan sin catálogo hasta resolverlo.
        console.log(`    AVISO: no se pudo copiar el catálogo: ${err.message}`);
        console.log('    Resuélvelo y corre: node database/scripts/migrar-catalogo-por-sucursal.js');
      }
    }
    return 0;
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  main()
    .then((codigo) => process.exit(codigo))
    .catch((err) => {
      console.error(`ERROR en migraciones: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { listarMigraciones, decidirLineaBase, LINEA_BASE, TABLA };

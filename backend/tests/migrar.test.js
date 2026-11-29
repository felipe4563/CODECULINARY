const fs = require('fs');
const os = require('os');
const path = require('path');
const { listarMigraciones, decidirLineaBase, LINEA_BASE } = require('../database/scripts/migrar');

const m = (numero, nombre = 'x') => ({
  numero,
  nombre: `${String(numero).padStart(3, '0')}_${nombre}`,
  archivo: `${String(numero).padStart(3, '0')}_${nombre}.sql`,
});

describe('listarMigraciones', () => {
  test('ordena por nombre e ignora lo que no es una migración', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    for (const f of ['010_b.sql', '002_a.sql', 'notas.md', 'README.sql', '011_c.sql.bak']) {
      fs.writeFileSync(path.join(dir, f), '');
    }
    expect(listarMigraciones(dir)).toEqual([
      { archivo: '002_a.sql', nombre: '002_a', numero: 2 },
      { archivo: '010_b.sql', nombre: '010_b', numero: 10 },
    ]);
  });

  test('las migraciones del repo tienen números únicos', () => {
    const numeros = listarMigraciones().map((x) => x.numero);
    expect(new Set(numeros).size).toBe(numeros.length);
    expect(Math.max(...numeros)).toBeGreaterThanOrEqual(LINEA_BASE);
  });
});

describe('decidirLineaBase', () => {
  const todas = [m(1), m(50), m(51), m(52), m(53), m(54), m(55)];

  test('base al día (sondas OK): todo hasta la línea base, nada posterior', () => {
    const r = decidirLineaBase(todas, { 50: true, 51: true, 52: true, 53: true }, 53);
    expect(r).toEqual(['001_x', '050_x', '051_x', '052_x', '053_x']);
  });

  test('base como pcarrasco (sin 052 ni 053): quedan fuera', () => {
    const r = decidirLineaBase(todas, { 50: true, 51: true, 52: false, 53: false }, 53);
    expect(r).toEqual(['001_x', '050_x', '051_x']);
  });

  test('las posteriores a la línea base nunca se dan por aplicadas', () => {
    const r = decidirLineaBase(todas, {}, 53);
    expect(r).not.toContain('054_x');
    expect(r).not.toContain('055_x');
  });

  test('sin sonda se asume aplicada (solo hasta la línea base)', () => {
    expect(decidirLineaBase([m(10), m(60)], {}, 53)).toEqual(['010_x']);
  });
});

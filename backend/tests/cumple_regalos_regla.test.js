const {
  ventanaCumple, elegirNivel, ajustarLineas, elegirNivelParaLineas,
} = require('../src/modules/cumpleRegalos/regla');

describe('ventanaCumple', () => {
  const v = (n, h) => ventanaCumple(n, h, 5, 10);
  test('dentro antes del cumple', () => expect(v('1990-03-10', '2026-03-07')).toEqual({ dentro: true, anio: 2026 }));
  test('fuera antes de anticipacion', () => expect(v('1990-03-10', '2026-03-04').dentro).toBe(false));
  test('ultimo dia inclusive', () => expect(v('1990-03-10', '2026-03-20').dentro).toBe(true));
  test('un dia despues', () => expect(v('1990-03-10', '2026-03-21').dentro).toBe(false));
  test('cruza fin de anio', () => expect(v('1990-01-02', '2026-12-29')).toEqual({ dentro: true, anio: 2027 }));
  test('anio anterior', () => expect(v('1990-12-31', '2027-01-05')).toEqual({ dentro: true, anio: 2026 }));
  test('29 feb en anio no bisiesto', () => expect(v('2000-02-29', '2027-02-28').dentro).toBe(false));
  test('29 feb en bisiesto', () => expect(v('2000-02-29', '2028-02-29')).toEqual({ dentro: true, anio: 2028 }));
});

describe('elegirNivel', () => {
  const n = [{ id: 1, puntos_meta: 200, activo: true }, { id: 2, puntos_meta: 1000, activo: true }];
  test('700 -> 1', () => expect(elegirNivel(n, 700).id).toBe(1));
  test('1000 -> 2', () => expect(elegirNivel(n, 1000).id).toBe(2));
  test('199 -> null', () => expect(elegirNivel(n, 199)).toBeNull());
  test('ignora inactivos', () => {
    const m = [...n.slice(0, 1), { id: 2, puntos_meta: 1000, activo: false }];
    expect(elegirNivel(m, 1500).id).toBe(1);
    expect(elegirNivel([{ id: 3, puntos_meta: 10, activo: 0 }], 50)).toBeNull();
  });
});

describe('ajustarLineas', () => {
  const lineas = [{ id: 10, producto_id: 1, cantidad: 1 }, { id: 11, producto_id: 2, cantidad: 1 }];
  test('solo torta en el nivel', () => {
    expect(ajustarLineas(lineas, { productos: [{ producto_id: 1, cantidad: 1 }] })).toEqual([
      { id: 10, cantidadGratis: 1, cantidadCobrar: 0 },
      { id: 11, cantidadGratis: 0, cantidadCobrar: 1 },
    ]);
  });
  test('nivel null', () => {
    expect(ajustarLineas(lineas, null)).toEqual([
      { id: 10, cantidadGratis: 0, cantidadCobrar: 1 },
      { id: 11, cantidadGratis: 0, cantidadCobrar: 1 },
    ]);
  });
  test('excedente y lineas repetidas', () => {
    const l = [{ id: 1, producto_id: 5, cantidad: 2 }, { id: 2, producto_id: 5, cantidad: 2 }];
    expect(ajustarLineas(l, { productos: [{ producto_id: 5, cantidad: 3 }] })).toEqual([
      { id: 1, cantidadGratis: 2, cantidadCobrar: 0 },
      { id: 2, cantidadGratis: 1, cantidadCobrar: 1 },
    ]);
  });
});

describe('elegirNivelParaLineas', () => {
  // 200 → Torta(1) ×1; 1000 → Carne(2) ×1; 1500 → Torta ×1 + Carne ×1.
  const niveles = [
    { id: 1, puntos_meta: 200, activo: true, productos: [{ producto_id: 1, cantidad: 1 }] },
    { id: 2, puntos_meta: 1000, activo: true, productos: [{ producto_id: 2, cantidad: 1 }] },
    { id: 3, puntos_meta: 1500, activo: true, productos: [{ producto_id: 1, cantidad: 1 }, { producto_id: 2, cantidad: 1 }] },
  ];
  const torta = [{ id: 10, producto_id: 1, cantidad: 1 }];
  test('subió de puntos y el nivel alto no incluye la torta → mantiene el de 200', () => {
    expect(elegirNivelParaLineas(niveles, 1200, torta).id).toBe(1);
  });
  test('prefiere el nivel que regala exactamente esas líneas aunque uno más alto también las cubra', () => {
    expect(elegirNivelParaLineas(niveles, 2000, torta).id).toBe(1);
  });
  test('sin nivel exacto, el más alto que las cubre', () => {
    const otros = niveles.map((n) => (n.id === 1 ? { ...n, productos: [{ producto_id: 1, cantidad: 2 }] } : n));
    expect(elegirNivelParaLineas(otros, 2000, torta).id).toBe(3);
  });
  test('ninguno alcanzable las cubre → elegirNivel (bajar de nivel)', () => {
    const ambas = [{ id: 10, producto_id: 1, cantidad: 1 }, { id: 11, producto_id: 2, cantidad: 1 }];
    expect(elegirNivelParaLineas(niveles, 1200, ambas).id).toBe(2);
    expect(elegirNivelParaLineas(niveles, 100, ambas)).toBeNull();
  });
});

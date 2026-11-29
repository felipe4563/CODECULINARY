-- backend/database/migrations/054_regalo_cumpleanos_niveles.sql
-- Regalo de cumpleaños por niveles de puntos: cada sucursal define niveles
-- (meta de puntos -> productos de regalo). El cliente canjea un nivel por año.

CREATE TABLE cumple_niveles (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  sucursal_id INT UNSIGNED NOT NULL,
  nombre VARCHAR(80) NULL,
  puntos_meta INT UNSIGNED NOT NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  creado_en DATETIME NULL,
  actualizado_en DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cumple_niveles_sucursal_meta (sucursal_id, puntos_meta),
  CONSTRAINT fk_cumple_niveles_sucursal FOREIGN KEY (sucursal_id) REFERENCES sucursales(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE cumple_nivel_productos (
  nivel_id INT UNSIGNED NOT NULL,
  producto_id INT UNSIGNED NOT NULL,
  cantidad INT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (nivel_id, producto_id),
  CONSTRAINT fk_cumple_nivel_productos_nivel FOREIGN KEY (nivel_id) REFERENCES cumple_niveles(id) ON DELETE CASCADE,
  CONSTRAINT fk_cumple_nivel_productos_producto FOREIGN KEY (producto_id) REFERENCES productos(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE cumple_regalos_canjeados (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  cliente_id INT UNSIGNED NOT NULL,
  anio_cumple SMALLINT UNSIGNED NOT NULL,
  nivel_id INT UNSIGNED NOT NULL,
  pedido_id INT UNSIGNED NOT NULL,
  puntos INT UNSIGNED NOT NULL,
  usuario_id INT UNSIGNED NULL,
  creado_en DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cumple_regalos_cliente_anio (cliente_id, anio_cumple),
  CONSTRAINT fk_cumple_regalos_cliente FOREIGN KEY (cliente_id) REFERENCES clientes(id),
  CONSTRAINT fk_cumple_regalos_nivel FOREIGN KEY (nivel_id) REFERENCES cumple_niveles(id),
  CONSTRAINT fk_cumple_regalos_pedido FOREIGN KEY (pedido_id) REFERENCES pedidos(id),
  CONSTRAINT fk_cumple_regalos_usuario FOREIGN KEY (usuario_id) REFERENCES usuarios(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE detalle_pedidos ADD COLUMN es_regalo TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE pedidos ADD COLUMN puntos_regalo INT UNSIGNED NOT NULL DEFAULT 0;

INSERT IGNORE INTO configuraciones (clave, valor) VALUES ('cumple_regalo_activo', 'false');

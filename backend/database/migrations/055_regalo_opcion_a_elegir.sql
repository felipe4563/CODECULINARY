-- backend/database/migrations/055_regalo_opcion_a_elegir.sql
-- Regalo de cumpleaños: un nivel puede tener, además de los productos fijos,
-- un grupo de opciones (es_opcion = 1) de las que el cliente elige una.

ALTER TABLE cumple_nivel_productos ADD COLUMN es_opcion TINYINT(1) NOT NULL DEFAULT 0;

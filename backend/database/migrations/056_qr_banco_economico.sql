-- backend/database/migrations/056_qr_banco_economico.sql
-- QR del Banco Económico como tercer modo de cobro QR:
--   * pagos_qr.proveedor distingue CodePay de Banco Económico
--   * pedidos.qr_tipo admite 'baneco'
--   * sucursales.baneco_codigo es el branchCode (máx. 5 caracteres) que pide el banco

ALTER TABLE pagos_qr ADD COLUMN proveedor ENUM('codepay','baneco') NOT NULL DEFAULT 'codepay' AFTER sucursal_id;

ALTER TABLE pedidos MODIFY COLUMN qr_tipo ENUM('codepay','manual','baneco') NULL;

ALTER TABLE sucursales ADD COLUMN baneco_codigo VARCHAR(5) NULL;

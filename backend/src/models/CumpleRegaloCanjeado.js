const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CumpleRegaloCanjeado = sequelize.define('CumpleRegaloCanjeado', {
  id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
  cliente_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  anio_cumple: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
  nivel_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  pedido_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  puntos: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  usuario_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
}, {
  tableName: 'cumple_regalos_canjeados',
  createdAt: 'creado_en',
  updatedAt: false,
});

module.exports = CumpleRegaloCanjeado;

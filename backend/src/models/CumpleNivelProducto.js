const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CumpleNivelProducto = sequelize.define('CumpleNivelProducto', {
  nivel_id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true },
  producto_id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true },
  cantidad: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
  es_opcion: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
}, {
  tableName: 'cumple_nivel_productos',
  timestamps: false,
});

module.exports = CumpleNivelProducto;

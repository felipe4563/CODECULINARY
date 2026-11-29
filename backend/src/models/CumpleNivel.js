const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CumpleNivel = sequelize.define('CumpleNivel', {
  id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
  sucursal_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  nombre: { type: DataTypes.STRING(80), allowNull: true },
  puntos_meta: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  activo: { type: DataTypes.TINYINT(1), defaultValue: 1 },
}, {
  tableName: 'cumple_niveles',
  createdAt: 'creado_en',
  updatedAt: 'actualizado_en',
});

module.exports = CumpleNivel;

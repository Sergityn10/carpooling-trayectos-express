-- Tablas para almacenamiento espacial nativo (LINESTRING), comparación por técnica del "Pasillo"
-- y configuración dinámica editable por Administrador.

CREATE TABLE IF NOT EXISTS `trayecto_linestrings` (
  `id` VARCHAR(36) NOT NULL,
  `id_trayecto` VARCHAR(36) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `role` VARCHAR(20) NOT NULL,
  `id_reserva` VARCHAR(36) NULL,
  `geom` LINESTRING NOT NULL,
  `geojson` LONGTEXT NOT NULL,
  `encoded_polyline` MEDIUMTEXT NOT NULL,
  `points_count` INT NOT NULL,
  `distance_km` DOUBLE NOT NULL DEFAULT 0,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_trayecto_linestring_user` (`id_trayecto`, `user_id`),
  INDEX `idx_linestrings_trayecto` (`id_trayecto`),
  INDEX `idx_linestrings_user` (`user_id`),
  SPATIAL INDEX `idx_linestrings_geom` (`geom`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `trayecto_coincidencias` (
  `id` VARCHAR(36) NOT NULL,
  `id_trayecto` VARCHAR(36) NOT NULL,
  `conductor_id` VARCHAR(36) NOT NULL,
  `pasajero_id` VARCHAR(36) NOT NULL,
  `id_reserva` VARCHAR(36) NULL,
  `driver_linestring_id` VARCHAR(36) NULL,
  `passenger_linestring_id` VARCHAR(36) NULL,
  `is_match` TINYINT(1) NOT NULL DEFAULT 0,
  `status` VARCHAR(30) NOT NULL,
  `failure_reason` TEXT NULL,
  `overlap_percentage` DOUBLE NOT NULL DEFAULT 0,
  `metros_ruta_pasajero` DOUBLE NOT NULL DEFAULT 0,
  `metros_coincidentes` DOUBLE NOT NULL DEFAULT 0,
  `metros_ruta_conductor` DOUBLE NOT NULL DEFAULT 0,
  `buffer_meters_used` DOUBLE NOT NULL,
  `min_overlap_pct_used` DOUBLE NOT NULL,
  `pasillo_geojson` LONGTEXT NULL,
  `tramo_coincidente_geojson` LONGTEXT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_coincidencia_trayecto_pasajero` (`id_trayecto`, `pasajero_id`),
  INDEX `idx_coincidencias_trayecto` (`id_trayecto`),
  INDEX `idx_coincidencias_pasajero` (`pasajero_id`),
  INDEX `idx_coincidencias_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `spatial_config` (
  `config_key` VARCHAR(100) NOT NULL,
  `value` VARCHAR(255) NOT NULL,
  `value_type` VARCHAR(20) NOT NULL,
  `description` TEXT NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`config_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `info_caes`
  ADD COLUMN IF NOT EXISTS `spatial_validation_status` VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS `spatial_validation_notes` TEXT NULL,
  ADD INDEX IF NOT EXISTS `idx_infocaes_spatial_status` (`spatial_validation_status`);

-- Trayectos de eventos privados (2026-12). Idempotente: se puede ejecutar varias veces.
-- Solo AÑADE una columna (por defecto FALSE) y un índice; no modifica ni borra datos existentes.
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trayectos' AND COLUMN_NAME = 'evento_privado');
SET @sql := IF(@exists = 0, 'ALTER TABLE `trayectos` ADD COLUMN `evento_privado` BOOLEAN NOT NULL DEFAULT FALSE', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trayectos' AND INDEX_NAME = 'idx_trayectos_evento_privado');
SET @sql := IF(@exists = 0, 'ALTER TABLE `trayectos` ADD INDEX `idx_trayectos_evento_privado` (`evento_privado`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Migration: Add id_organization to trayectos and reservas for B2B support
ALTER TABLE `trayectos` ADD COLUMN `id_organization` VARCHAR(36) NULL AFTER `evento_id`;
CREATE INDEX `idx_trayectos_organization` ON `trayectos`(`id_organization`);

ALTER TABLE `reservas` ADD COLUMN `id_organization` VARCHAR(36) NULL AFTER `id_trayecto`;
CREATE INDEX `idx_reservas_organization` ON `reservas`(`id_organization`);

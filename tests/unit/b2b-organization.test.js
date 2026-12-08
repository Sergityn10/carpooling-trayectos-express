import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TrayectosSchema } from "../../app/schemas/trayecto.js";
import { ReservaSchema } from "../../app/schemas/reserva.js";

describe("B2B - Propiedad id_organization en Trayectos y Reservas", () => {
  const baseTrayecto = {
    origen: "Madrid",
    destino: "Toledo",
    fecha: "2026-12-01",
    hora: "10:00",
    plazas: 3,
    precio: 15.5,
    conductor: "user-uuid-1234",
  };

  const baseReserva = {
    user_id: "user-pasajero-5678",
    trayecto_id: "trayecto-uuid-9999",
  };

  describe("TrayectosSchema con soporte B2B", () => {
    it("debe aceptar un trayecto CON id_organization válido (UUID o string <= 36 chars)", () => {
      const orgId = "123e4567-e89b-12d3-a456-426614174000";
      const result = TrayectosSchema.validateTrayectoSinId({
        ...baseTrayecto,
        id_organization: orgId,
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, orgId);
    });

    it("debe aceptar un trayecto SIN id_organization (retrocompatibilidad con app pública)", () => {
      const result = TrayectosSchema.validateTrayectoSinId({
        ...baseTrayecto,
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, undefined);
    });

    it("debe aceptar un trayecto con id_organization: null", () => {
      const result = TrayectosSchema.validateTrayectoSinId({
        ...baseTrayecto,
        id_organization: null,
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, null);
    });

    it("debe rechazar id_organization si supera los 36 caracteres", () => {
      const longId = "a".repeat(37);
      const result = TrayectosSchema.validateTrayectoSinId({
        ...baseTrayecto,
        id_organization: longId,
      });

      assert.equal(result.success, false);
      const errors = JSON.parse(result.error.message);
      assert.ok(errors.some((e) => e.path.includes("id_organization")));
    });

    it("debe rechazar id_organization si es un tipo no string (ej. número o boolean)", () => {
      const result = TrayectosSchema.validateTrayectoSinId({
        ...baseTrayecto,
        id_organization: 12345,
      });

      assert.equal(result.success, false);
      const errors = JSON.parse(result.error.message);
      assert.ok(errors.some((e) => e.path.includes("id_organization")));
    });

    it("debe aplicar trim() a id_organization y rechazar si queda vacío", () => {
      const result = TrayectosSchema.validateTrayectoSinId({
        ...baseTrayecto,
        id_organization: "   ",
      });

      assert.equal(result.success, false);
    });

    it("debe permitir actualización parcial de id_organization mediante validateTrayectoPartial", () => {
      const result = TrayectosSchema.validateTrayectoPartial({
        id_organization: "org-corpo-001",
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, "org-corpo-001");
    });
  });

  describe("ReservaSchema con soporte B2B", () => {
    it("debe aceptar una reserva CON id_organization válido", () => {
      const orgId = "org-b2b-company-uuid";
      const result = ReservaSchema.validateReservaSinId({
        ...baseReserva,
        id_organization: orgId,
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, orgId);
    });

    it("debe aceptar una reserva SIN id_organization (retrocompatibilidad con app pública)", () => {
      const result = ReservaSchema.validateReservaSinId({
        ...baseReserva,
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, undefined);
    });

    it("debe aceptar una reserva con id_organization: null", () => {
      const result = ReservaSchema.validateReservaSinId({
        ...baseReserva,
        id_organization: null,
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, null);
    });

    it("debe rechazar id_organization en reserva si supera los 36 caracteres", () => {
      const longId = "b".repeat(37);
      const result = ReservaSchema.validateReservaSinId({
        ...baseReserva,
        id_organization: longId,
      });

      assert.equal(result.success, false);
      const errors = JSON.parse(result.error.message);
      assert.ok(errors.some((e) => e.path.includes("id_organization")));
    });

    it("debe permitir actualización parcial de id_organization en reserva mediante validateReservaPartial", () => {
      const result = ReservaSchema.validateReservaPartial({
        id_organization: "org-empresa-tech",
      });

      assert.equal(result.success, true);
      assert.equal(result.data.id_organization, "org-empresa-tech");
    });
  });
});

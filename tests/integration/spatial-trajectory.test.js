import { describe, it, before, after, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import crypto from "node:crypto";
import express from "express";
import {
  getTestPrisma,
  setupTestDB,
  cleanTestDB,
  closeTestDB,
} from "../helpers/test-db.js";
import { TrayectosController } from "../../app/controllers/trayectos.js";
import { RecorridosController } from "../../app/controllers/recorridos.js";
import { SpatialController } from "../../app/controllers/spatial.js";
import { SpatialConfigService } from "../../app/services/spatial/spatial-config-service.js";
import {
  SPATIAL_CAE_STATUS,
  SPATIAL_MATCH_STATUS,
} from "../../app/constants/statuses.js";

let prisma;
let app;
let server;
let baseUrl;

function injectUserMiddleware(req, _res, next) {
  const userId = req.headers["x-test-user-id"];
  const role = req.headers["x-test-role"] || "user";
  if (userId) {
    req.user = {
      id: String(userId),
      userId: String(userId),
      role: String(role),
    };
  }
  next();
}

function requireAdminMiddleware(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).send({
      status: "Error",
      message: "No tienes los privilegios necesarios para realizar esta acción",
    });
  }
  next();
}

function createTestApp() {
  const testApp = express();
  testApp.use(express.json());
  testApp.use(injectUserMiddleware);

  testApp.post("/api/trayecto/:id/iniciar", (req, res) =>
    TrayectosController.iniciarTrayecto(req, res),
  );
  testApp.post("/api/trayecto/:id/recorrido", (req, res) =>
    RecorridosController.guardarUbicacion(req, res),
  );
  testApp.post("/api/trayecto/:id/finalizar", (req, res) =>
    TrayectosController.finalizarTrayecto(req, res),
  );
  testApp.get("/api/trayecto/:id/linestrings", (req, res) =>
    SpatialController.obtenerLineStringsTrayecto(req, res),
  );
  testApp.get("/api/trayecto/:id/coincidencias", (req, res) =>
    SpatialController.obtenerCoincidenciasTrayecto(req, res),
  );

  testApp.get("/api/admin/spatial-config", requireAdminMiddleware, (req, res) =>
    SpatialController.obtenerSpatialConfig(req, res),
  );
  testApp.patch(
    "/api/admin/spatial-config",
    requireAdminMiddleware,
    (req, res) => SpatialController.actualizarSpatialConfig(req, res),
  );
  testApp.get(
    "/api/admin/spatial-failures",
    requireAdminMiddleware,
    (req, res) => SpatialController.listarFallosEspaciales(req, res),
  );
  testApp.get(
    "/api/admin/trayectos/:id/spatial-review",
    requireAdminMiddleware,
    (req, res) => SpatialController.obtenerRevisionEspacialAdmin(req, res),
  );
  testApp.post(
    "/api/admin/trayectos/:id/spatial-recalculate",
    requireAdminMiddleware,
    (req, res) => SpatialController.recalcularEspacialAdmin(req, res),
  );

  return testApp;
}

describe("Integración Espacial (MariaDB 11): LineString, Pasillo ST_Buffer/ST_Intersection y Admin", () => {
  before(async () => {
    prisma = getTestPrisma();
    await setupTestDB();
    app = createTestApp();
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  beforeEach(async () => {
    await cleanTestDB();
    SpatialConfigService.invalidateCache();
    await SpatialConfigService.updateSpatialConfig(
      {
        spatial_buffer_meters: 50,
        spatial_min_overlap_percentage: 70,
        spatial_min_points: 2,
        spatial_min_shared_distance_meters: 50,
        spatial_cae_require_match: false,
      },
      { prismaClient: prisma },
    );
  });

  after(async () => {
    await cleanTestDB();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeTestDB();
  });

  it("genera LINESTRING nativo al finalizar, compara por Pasillo y permite al Admin ajustar parámetros y visualizar fallos", async () => {
    const trayectoId = crypto.randomUUID();
    const driverId = "driver-spatial-1";
    const passMatchId = "pass-match-1";
    const passDivergeId = "pass-diverge-1";

    await prisma.trayecto.create({
      data: {
        id: trayectoId,
        origen: "Puerta del Sol, Madrid",
        destino: "Avenida de América, Madrid",
        hora: new Date(),
        plazas: 3,
        disponible: 1,
        precio: 5,
        conductor: driverId,
        status: "programado",
        origen_lat: 40.4168,
        origen_lng: -3.7038,
        destino_lat: 40.438,
        destino_lng: -3.676,
      },
    });

    await prisma.reserva.createMany({
      data: [
        {
          id_reserva: crypto.randomUUID(),
          user_id: passMatchId,
          id_trayecto: trayectoId,
          status: "completed",
        },
        {
          id_reserva: crypto.randomUUID(),
          user_id: passDivergeId,
          id_trayecto: trayectoId,
          status: "completed",
        },
      ],
    });

    // 1. Iniciar trayecto
    const startRes = await fetch(`${baseUrl}/api/trayecto/${trayectoId}/iniciar`, {
      method: "POST",
      headers: { "x-test-user-id": driverId },
    });
    assert.equal(startRes.status, 200);

    // 2. Registrar puntos GPS del conductor y dos pasajeros
    const sendPoint = (userId, lat, lng, address) =>
      fetch(`${baseUrl}/api/trayecto/${trayectoId}/recorrido`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-user-id": userId,
        },
        body: JSON.stringify({ lat, lng, address }),
      });

    // Ruta conductor (~2.6 km)
    await sendPoint(driverId, 40.4168, -3.7038, "P1");
    await sendPoint(driverId, 40.427, -3.69, "P2");
    await sendPoint(driverId, 40.438, -3.676, "P3");

    // Pasajero 1: misma ruta con ~15m de desfase GPS lateral (0.00015 deg)
    await sendPoint(passMatchId, 40.41695, -3.7038, "PM1");
    await sendPoint(passMatchId, 40.42715, -3.69, "PM2");
    await sendPoint(passMatchId, 40.43815, -3.676, "PM3");

    // Pasajero 2: ruta divergente a otro punto de Madrid (~3 km fuera del pasillo)
    await sendPoint(passDivergeId, 40.4169, -3.7038, "PD1");
    await sendPoint(passDivergeId, 40.405, -3.73, "PD2");
    await sendPoint(passDivergeId, 40.395, -3.75, "PD3");

    // 3. Finalizar trayecto -> debe crear LINESTRINGs y comparar automáticamente
    const finishRes = await fetch(
      `${baseUrl}/api/trayecto/${trayectoId}/finalizar`,
      {
        method: "POST",
        headers: { "x-test-user-id": driverId },
      },
    );
    assert.equal(finishRes.status, 200);
    const finishBody = await finishRes.json();
    assert.equal(
      finishBody.spatial_validation.validation_status,
      SPATIAL_CAE_STATUS.WARNING,
    );

    // 4. Verificar que la columna geom LINESTRING nativa SRID 4326 existe en BD
    const rawSpatial = await prisma.$queryRawUnsafe(
      `SELECT user_id, role, ST_SRID(geom) AS srid, ST_GeometryType(geom) AS geom_type, ST_NumPoints(geom) AS num_pts
       FROM trayecto_linestrings WHERE id_trayecto = ?`,
      trayectoId,
    );
    assert.equal(rawSpatial.length, 3);
    for (const r of rawSpatial) {
      assert.equal(Number(r.srid), 4326);
      assert.equal(String(r.geom_type).toUpperCase(), "LINESTRING");
      assert.equal(Number(r.num_pts), 3);
    }

    // 5. Consultar LineStrings y Coincidencias como pasajero (privacidad: solo ve driver + el suyo)
    const lsPassRes = await fetch(
      `${baseUrl}/api/trayecto/${trayectoId}/linestrings`,
      { headers: { "x-test-user-id": passMatchId } },
    );
    assert.equal(lsPassRes.status, 200);
    const lsPassBody = await lsPassRes.json();
    assert.equal(lsPassBody.linestrings.length, 2);

    // 6. Consultar vista de revisión Admin y lista de fallos
    const reviewRes = await fetch(
      `${baseUrl}/api/admin/trayectos/${trayectoId}/spatial-review`,
      { headers: { "x-test-user-id": "admin-1", "x-test-role": "admin" } },
    );
    assert.equal(reviewRes.status, 200);
    const reviewBody = await reviewRes.json();
    assert.equal(reviewBody.has_failures, true);
    assert.equal(reviewBody.failures_count, 1);
    assert.equal(reviewBody.driver.linestring.geojson.type, "LineString");

    const pOk = reviewBody.passengers.find((p) => p.pasajero_id === passMatchId);
    const pBad = reviewBody.passengers.find(
      (p) => p.pasajero_id === passDivergeId,
    );
    assert.equal(pOk.status, SPATIAL_MATCH_STATUS.MATCHED);
    assert.ok(pOk.overlap_percentage >= 95);
    assert.equal(pOk.pasillo_geojson.type, "Polygon");
    assert.ok(pOk.tramo_coincidente_geojson !== null);

    assert.equal(pBad.status, SPATIAL_MATCH_STATUS.NOT_MATCHED);
    assert.ok(pBad.overlap_percentage < 20);
    assert.ok(pBad.failure_reason.length > 0);

    const failuresRes = await fetch(`${baseUrl}/api/admin/spatial-failures`, {
      headers: { "x-test-user-id": "admin-1", "x-test-role": "admin" },
    });
    assert.equal(failuresRes.status, 200);
    const failuresBody = await failuresRes.json();
    assert.equal(failuresBody.data.length, 1);
    assert.equal(failuresBody.data[0].pasajero_id, passDivergeId);

    // 7. Cambiar parámetro vía Admin: estrechar pasillo a 5m (menor al desfase de 15m) y activar modo CAE estricto
    const patchCfgRes = await fetch(`${baseUrl}/api/admin/spatial-config`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-test-user-id": "admin-1",
        "x-test-role": "admin",
      },
      body: JSON.stringify({
        spatial_buffer_meters: 5,
        spatial_cae_require_match: true,
      }),
    });
    assert.equal(patchCfgRes.status, 200);

    // Recalcular tras cambio de parámetro -> ahora passMatchId tampoco entra en el pasillo de 5m
    const recalcRes = await fetch(
      `${baseUrl}/api/admin/trayectos/${trayectoId}/spatial-recalculate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-user-id": "admin-1",
          "x-test-role": "admin",
        },
        body: JSON.stringify({ recalculate_cae: true }),
      },
    );
    assert.equal(recalcRes.status, 200);
    const recalcBody = await recalcRes.json();
    assert.equal(recalcBody.config_used.spatial_buffer_meters, 5);
    assert.equal(recalcBody.validation_status, SPATIAL_CAE_STATUS.FAILED);
    const pOkAfter = recalcBody.matches.find(
      (m) => m.pasajero_id === passMatchId,
    );
    assert.equal(pOkAfter.status, SPATIAL_MATCH_STATUS.NOT_MATCHED);

    // 8. Usuario normal no puede acceder a endpoints admin
    const forbiddenRes = await fetch(`${baseUrl}/api/admin/spatial-config`, {
      headers: { "x-test-user-id": driverId, "x-test-role": "user" },
    });
    assert.equal(forbiddenRes.status, 403);
  });
});

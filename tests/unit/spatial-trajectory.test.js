import { describe, it, beforeEach, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { SpatialSchema } from "../../app/schemas/spatial.js";
import { SpatialConfigService } from "../../app/services/spatial/spatial-config-service.js";
import { TrajectoryLineStringService } from "../../app/services/spatial/trajectory-linestring-service.js";
import { CAEUtils } from "../../app/utils/cae.js";
import {
  SPATIAL_ROLE,
  SPATIAL_MATCH_STATUS,
  SPATIAL_CAE_STATUS,
} from "../../app/constants/statuses.js";

function createSpatialPrismaMock({
  initialConfig = [],
  trayectos = [],
  reservas = [],
  recorridos = [],
  eventos = [],
  sqlHandler = null,
} = {}) {
  const configRows = initialConfig.map((c) => ({ ...c }));
  const lineStringRows = [];
  const coincidenciaRows = [];

  return {
    configRows,
    lineStringRows,
    coincidenciaRows,
    spatialConfig: {
      findMany: async () => configRows.map((r) => ({ ...r })),
      upsert: async ({ where, update, create }) => {
        const idx = configRows.findIndex(
          (r) => r.config_key === where.config_key,
        );
        if (idx >= 0) {
          configRows[idx] = {
            ...configRows[idx],
            ...update,
            updated_at: new Date(),
          };
          return { ...configRows[idx] };
        }
        const row = { ...create, updated_at: new Date() };
        configRows.push(row);
        return { ...row };
      },
    },
    trayecto: {
      findUnique: async ({ where }) =>
        trayectos.find((t) => t.id === where.id) ?? null,
    },
    reserva: {
      findMany: async ({ where }) =>
        reservas.filter((r) => {
          if (where?.id_trayecto && r.id_trayecto !== where.id_trayecto)
            return false;
          if (where?.NOT?.status && r.status === where.NOT.status) return false;
          return true;
        }),
    },
    recorrido: {
      findMany: async ({ where }) =>
        recorridos.filter((r) => {
          if (where?.id_trayecto && r.id_trayecto !== where.id_trayecto)
            return false;
          if (where?.user_id && r.user_id !== where.user_id) return false;
          return true;
        }),
    },
    eventoTrayecto: {
      findMany: async ({ where }) =>
        eventos.filter((e) => {
          if (where?.id_trayecto && e.id_trayecto !== where.id_trayecto)
            return false;
          return true;
        }),
    },
    trayectoLineString: {
      findFirst: async ({ where }) =>
        lineStringRows.find(
          (r) =>
            r.id_trayecto === where.id_trayecto && r.user_id === where.user_id,
        ) ?? null,
    },
    trayectoCoincidencia: {
      upsert: async ({ where, update, create }) => {
        const key = where.uq_coincidencia_trayecto_pasajero;
        const idx = coincidenciaRows.findIndex(
          (c) =>
            c.id_trayecto === key.id_trayecto &&
            c.pasajero_id === key.pasajero_id,
        );
        if (idx >= 0) {
          coincidenciaRows[idx] = {
            ...coincidenciaRows[idx],
            ...update,
            updated_at: new Date(),
          };
          return { ...coincidenciaRows[idx] };
        }
        const row = { ...create, updated_at: new Date() };
        coincidenciaRows.push(row);
        return { ...row };
      },
    },
    $executeRawUnsafe: async (_sql, ...params) => {
      // params: [id, id_trayecto, user_id, role, id_reserva, wkt, geojsonStr, encodedPolyline, pointsCount, distanceKm, wktUpdate]
      const [
        id,
        id_trayecto,
        user_id,
        role,
        id_reserva,
        _wkt,
        geojson,
        encoded_polyline,
        points_count,
        distance_km,
      ] = params;
      const idx = lineStringRows.findIndex(
        (r) => r.id_trayecto === id_trayecto && r.user_id === user_id,
      );
      if (idx >= 0) {
        lineStringRows[idx] = {
          ...lineStringRows[idx],
          role,
          id_reserva,
          geojson,
          encoded_polyline,
          points_count,
          distance_km,
          updated_at: new Date(),
        };
      } else {
        lineStringRows.push({
          id,
          id_trayecto,
          user_id,
          role,
          id_reserva,
          geojson,
          encoded_polyline,
          points_count,
          distance_km,
          created_at: new Date(),
          updated_at: new Date(),
        });
      }
      return 1;
    },
    $queryRawUnsafe: async (sql, ...params) => {
      if (sqlHandler) {
        return sqlHandler(sql, ...params);
      }
      return [
        {
          metros_ruta_conductor: 1000,
          metros_ruta_pasajero: 800,
          pasillo_geojson_m: JSON.stringify({
            type: "Polygon",
            coordinates: [
              [
                [-50, -50],
                [1050, -50],
                [1050, 50],
                [-50, 50],
                [-50, -50],
              ],
            ],
          }),
          tramo_coincidente_geojson_m: JSON.stringify({
            type: "LineString",
            coordinates: [
              [0, 0],
              [800, 0],
            ],
          }),
          tramo_type: "LINESTRING",
          metros_coincidentes: 800,
        },
      ];
    },
  };
}

describe("Spatial Trajectory - Schemas, Config Dinámica, LineString y Pasillo", () => {
  const savedEnv = {};

  beforeEach(() => {
    SpatialConfigService.invalidateCache();
    for (const key of [
      "SPATIAL_BUFFER_METERS",
      "SPATIAL_MIN_OVERLAP_PCT",
      "SPATIAL_MIN_POINTS",
      "SPATIAL_MIN_SHARED_DISTANCE_METERS",
      "SPATIAL_CAE_REQUIRE_MATCH",
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    SpatialConfigService.invalidateCache();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe("SpatialSchema (validación Zod)", () => {
    it("acepta actualizaciones parciales válidas", () => {
      const res = SpatialSchema.validateUpdateSpatialConfig({
        spatial_buffer_meters: 75,
        spatial_cae_require_match: true,
      });
      assert.equal(res.success, true);
      assert.deepStrictEqual(res.data, {
        spatial_buffer_meters: 75,
        spatial_cae_require_match: true,
      });
    });

    it("rechaza cuerpo vacío, rangos inválidos y claves desconocidas", () => {
      assert.equal(SpatialSchema.validateUpdateSpatialConfig({}).success, false);
      assert.equal(
        SpatialSchema.validateUpdateSpatialConfig({ spatial_buffer_meters: -5 })
          .success,
        false,
      );
      assert.equal(
        SpatialSchema.validateUpdateSpatialConfig({
          spatial_min_overlap_percentage: 120,
        }).success,
        false,
      );
      assert.equal(
        SpatialSchema.validateUpdateSpatialConfig({ spatial_min_points: 1 })
          .success,
        false,
      );
      assert.equal(
        SpatialSchema.validateUpdateSpatialConfig({ clave_inventada: 123 })
          .success,
        false,
      );
    });
  });

  describe("SpatialConfigService (BD Admin > .env > defaults)", () => {
    it("prioriza BD sobre variables .env y .env sobre defaults", async () => {
      process.env.SPATIAL_BUFFER_METERS = "120";
      process.env.SPATIAL_MIN_OVERLAP_PCT = "85";

      const mockPrisma = createSpatialPrismaMock({
        initialConfig: [
          {
            config_key: "spatial_buffer_meters",
            value: "40",
            value_type: "number",
          },
        ],
      });

      const details = await SpatialConfigService.getSpatialConfigDetails({
        bypassCache: true,
        prismaClient: mockPrisma,
      });

      assert.equal(details.values.spatial_buffer_meters, 40);
      assert.equal(details.values.spatial_min_overlap_percentage, 85);
      assert.equal(details.values.spatial_min_points, 2);
      assert.equal(details.values.spatial_cae_require_match, false);

      const bufferItem = details.items.find(
        (i) => i.config_key === "spatial_buffer_meters",
      );
      const overlapItem = details.items.find(
        (i) => i.config_key === "spatial_min_overlap_percentage",
      );
      const pointsItem = details.items.find(
        (i) => i.config_key === "spatial_min_points",
      );
      assert.equal(bufferItem.source, "db");
      assert.equal(overlapItem.source, "env");
      assert.equal(pointsItem.source, "default");
    });

    it("actualiza configuración en BD vía Admin sin sobrescribir claves existentes al hacer seed", async () => {
      const mockPrisma = createSpatialPrismaMock();
      await SpatialConfigService.seedSpatialConfig(mockPrisma);

      await SpatialConfigService.updateSpatialConfig(
        {
          spatial_buffer_meters: 95,
          spatial_cae_require_match: true,
        },
        { prismaClient: mockPrisma },
      );

      // Volver a ejecutar seed no debe revertir lo editado por el Admin
      await SpatialConfigService.seedSpatialConfig(mockPrisma);

      const cfg = await SpatialConfigService.getSpatialConfig({
        bypassCache: true,
        prismaClient: mockPrisma,
      });
      assert.equal(cfg.spatial_buffer_meters, 95);
      assert.equal(cfg.spatial_cae_require_match, true);
    });
  });

  describe("TrajectoryLineStringService - Construcción y Proyección", () => {
    it("filtra recorridos del conductor al rango [comienzo, finalizacion], ancla extremos y deduplica <1m", () => {
      const t0 = new Date("2026-05-01T10:00:00Z");
      const t1 = new Date("2026-05-01T10:05:00Z");
      const t2 = new Date("2026-05-01T10:10:00Z");
      const tBefore = new Date("2026-05-01T09:50:00Z");

      const points = TrajectoryLineStringService.buildUserTrackPoints({
        userId: "driver-1",
        role: SPATIAL_ROLE.DRIVER,
        recorridos: [
          {
            user_id: "driver-1",
            lat: 40.4,
            lng: -3.7,
            created_at: tBefore,
          },
          {
            user_id: "driver-1",
            lat: 40.42,
            lng: -3.7,
            created_at: t1,
          },
          // Duplicado consecutivo exacto (< 1m)
          {
            user_id: "driver-1",
            lat: 40.42,
            lng: -3.7,
            created_at: new Date(t1.getTime() + 5000),
          },
        ],
        eventos: [
          {
            user_id: "driver-1",
            TipoEvento: { nombre: "comienzo" },
            lat: 40.4168,
            lng: -3.7038,
            created_at: t0,
          },
          {
            user_id: "driver-1",
            TipoEvento: { nombre: "finalizacion" },
            lat: 40.43,
            lng: -3.69,
            created_at: t2,
          },
        ],
      });

      assert.equal(points.length, 3);
      assert.equal(points[0].lat, 40.4168);
      assert.equal(points[1].lat, 40.42);
      assert.equal(points[2].lat, 40.43);
    });

    it("ancla eventos recogida y llegada_destino del pasajero buscando por id_reserva", () => {
      const tPickup = new Date("2026-05-01T10:02:00Z");
      const tMid = new Date("2026-05-01T10:06:00Z");
      const tDropoff = new Date("2026-05-01T10:12:00Z");

      const points = TrajectoryLineStringService.buildUserTrackPoints({
        userId: "pass-1",
        role: SPATIAL_ROLE.PASSENGER,
        idReserva: "res-1",
        recorridos: [
          {
            user_id: "pass-1",
            lat: 40.422,
            lng: -3.698,
            created_at: tMid,
          },
        ],
        eventos: [
          // Evento recogida suele registrarlo el conductor con id_reserva del pasajero
          {
            user_id: "driver-1",
            id_reserva: "res-1",
            TipoEvento: { nombre: "recogida" },
            lat: 40.418,
            lng: -3.702,
            created_at: tPickup,
          },
          {
            user_id: "pass-1",
            id_reserva: "res-1",
            TipoEvento: { nombre: "llegada_destino" },
            lat: 40.428,
            lng: -3.692,
            created_at: tDropoff,
          },
        ],
      });

      assert.equal(points.length, 3);
      assert.equal(points[0].lat, 40.418);
      assert.equal(points[1].lat, 40.422);
      assert.equal(points[2].lat, 40.428);
    });

    it("genera WKT LINESTRING(lng lat), GeoJSON y encodedPolyline válidos", () => {
      const artifacts = TrajectoryLineStringService.buildLineStringArtifacts([
        { lat: 40.4168, lng: -3.7038 },
        { lat: 40.42, lng: -3.7 },
      ]);
      assert.equal(
        artifacts.wkt,
        "LINESTRING(-3.7038 40.4168, -3.7 40.42)",
      );
      assert.deepStrictEqual(artifacts.geojson, {
        type: "LineString",
        coordinates: [
          [-3.7038, 40.4168],
          [-3.7, 40.42],
        ],
      });
      assert.ok(artifacts.encodedPolyline.length > 0);
      assert.ok(artifacts.distanceKm > 0.3 && artifacts.distanceKm < 0.7);
    });

    it("calcula correctamente longitudes en GeometryCollection y MultiLineString", () => {
      const len = TrajectoryLineStringService.computeMetricGeoJsonLength({
        type: "GeometryCollection",
        geometries: [
          { type: "Point", coordinates: [10, 10] },
          {
            type: "LineString",
            coordinates: [
              [0, 0],
              [30, 40],
            ],
          },
          {
            type: "MultiLineString",
            coordinates: [
              [
                [0, 0],
                [100, 0],
              ],
            ],
          },
        ],
      });
      assert.equal(len, 150);
    });
  });

  describe("compararRecorridosLineString (técnica del Pasillo)", () => {
    it("invoca ST_Buffer, ST_Intersection y ST_Length con el parámetro buffer_meters y decide MATCHED/NOT_MATCHED dinámicamente", async () => {
      const capturedCalls = [];
      const mockPrisma = createSpatialPrismaMock({
        sqlHandler: (sql, wktA, wktB, wktA2, bufferMeters) => {
          capturedCalls.push({ sql, wktA, wktB, wktA2, bufferMeters });
          assert.ok(sql.includes("ST_Buffer"));
          assert.ok(sql.includes("ST_Intersection"));
          assert.ok(sql.includes("ST_Length"));
          return [
            {
              metros_ruta_conductor: 1500,
              metros_ruta_pasajero: 1000,
              pasillo_geojson_m: JSON.stringify({
                type: "Polygon",
                coordinates: [
                  [
                    [-50, -50],
                    [1550, -50],
                    [1550, 50],
                    [-50, 50],
                    [-50, -50],
                  ],
                ],
              }),
              tramo_coincidente_geojson_m: JSON.stringify({
                type: "LineString",
                coordinates: [
                  [0, 0],
                  [750, 0],
                ],
              }),
              tramo_type: "LINESTRING",
              metros_coincidentes: 750,
            },
          ];
        },
      });

      const driverPts = [
        { lat: 40.4168, lng: -3.7038 },
        { lat: 40.425, lng: -3.695 },
      ];
      const passPts = [
        { lat: 40.4169, lng: -3.7037 },
        { lat: 40.424, lng: -3.696 },
      ];

      // Con mínimo 70% -> 75% pasa (MATCHED)
      const okRes =
        await TrajectoryLineStringService.compararRecorridosLineString(
          driverPts,
          passPts,
          {
            spatial_buffer_meters: 60,
            spatial_min_overlap_percentage: 70,
            spatial_min_shared_distance_meters: 50,
          },
          { prismaClient: mockPrisma },
        );

      assert.equal(capturedCalls[0].bufferMeters, 60);
      assert.equal(okRes.is_match, true);
      assert.equal(okRes.status, SPATIAL_MATCH_STATUS.MATCHED);
      assert.equal(okRes.overlap_percentage, 75);
      assert.equal(okRes.metros_coincidentes, 750);
      assert.equal(okRes.metros_ruta_pasajero, 1000);
      assert.equal(okRes.pasillo_geojson.type, "Polygon");
      assert.equal(okRes.tramo_coincidente_geojson.type, "LineString");

      // Cambiando parámetro mínimo a 80% -> 75% falla (NOT_MATCHED)
      const failRes =
        await TrajectoryLineStringService.compararRecorridosLineString(
          driverPts,
          passPts,
          {
            spatial_buffer_meters: 60,
            spatial_min_overlap_percentage: 80,
            spatial_min_shared_distance_meters: 50,
          },
          { prismaClient: mockPrisma },
        );

      assert.equal(failRes.is_match, false);
      assert.equal(failRes.status, SPATIAL_MATCH_STATUS.NOT_MATCHED);
      assert.ok(failRes.failure_reason.includes("75%"));
      assert.ok(failRes.failure_reason.includes("80%"));
    });

    it("maneja GEOMETRYCOLLECTION cuando ST_Length SQL devuelve 0", async () => {
      const mockPrisma = createSpatialPrismaMock({
        sqlHandler: () => [
          {
            metros_ruta_conductor: 1000,
            metros_ruta_pasajero: 500,
            pasillo_geojson_m: null,
            tramo_coincidente_geojson_m: JSON.stringify({
              type: "GeometryCollection",
              geometries: [
                { type: "Point", coordinates: [10, 0] },
                {
                  type: "LineString",
                  coordinates: [
                    [0, 0],
                    [450, 0],
                  ],
                },
              ],
            }),
            tramo_type: "GEOMETRYCOLLECTION",
            metros_coincidentes: 0,
          },
        ],
      });

      const res =
        await TrajectoryLineStringService.compararRecorridosLineString(
          [
            { lat: 40.4168, lng: -3.7038 },
            { lat: 40.425, lng: -3.695 },
          ],
          [
            { lat: 40.4168, lng: -3.7038 },
            { lat: 40.421, lng: -3.699 },
          ],
          {
            spatial_buffer_meters: 50,
            spatial_min_overlap_percentage: 70,
            spatial_min_shared_distance_meters: 50,
          },
          { prismaClient: mockPrisma },
        );

      assert.equal(res.metros_coincidentes, 450);
      assert.equal(res.overlap_percentage, 90);
      assert.equal(res.is_match, true);
    });
  });

  describe("processTrayectoSpatialComparison y CAE condicionable", () => {
    it("marca INSUFFICIENT_DATA si faltan puntos GPS y WARNING/FAILED según spatial_cae_require_match", async () => {
      const tStart = new Date("2026-05-01T10:00:00Z");
      const tEnd = new Date("2026-05-01T10:20:00Z");

      const mockPrisma = createSpatialPrismaMock({
        trayectos: [
          {
            id: "tr-1",
            conductor: "drv-1",
            status: "finalizado",
            origen_lat: 40.4168,
            origen_lng: -3.7038,
            destino_lat: 40.45,
            destino_lng: -3.68,
            hora: tStart,
          },
        ],
        reservas: [
          {
            id_reserva: "res-ok",
            id_trayecto: "tr-1",
            user_id: "pas-ok",
            status: "completed",
          },
          {
            id_reserva: "res-nodata",
            id_trayecto: "tr-1",
            user_id: "pas-nodata",
            status: "completed",
          },
        ],
        recorridos: [
          {
            id: "r1",
            id_trayecto: "tr-1",
            user_id: "drv-1",
            lat: 40.4168,
            lng: -3.7038,
            created_at: tStart,
          },
          {
            id: "r2",
            id_trayecto: "tr-1",
            user_id: "drv-1",
            lat: 40.45,
            lng: -3.68,
            created_at: tEnd,
          },
          {
            id: "r3",
            id_trayecto: "tr-1",
            user_id: "pas-ok",
            lat: 40.4169,
            lng: -3.7037,
            created_at: new Date("2026-05-01T10:02:00Z"),
          },
          {
            id: "r4",
            id_trayecto: "tr-1",
            user_id: "pas-ok",
            lat: 40.449,
            lng: -3.681,
            created_at: new Date("2026-05-01T10:18:00Z"),
          },
        ],
        eventos: [
          {
            id_trayecto: "tr-1",
            user_id: "drv-1",
            id_reserva: "res-ok",
            TipoEvento: { nombre: "recogida" },
            lat: 40.4169,
            lng: -3.7037,
            created_at: new Date("2026-05-01T10:02:00Z"),
          },
          {
            id_trayecto: "tr-1",
            user_id: "pas-ok",
            id_reserva: "res-ok",
            TipoEvento: { nombre: "llegada_destino" },
            lat: 40.449,
            lng: -3.681,
            created_at: new Date("2026-05-01T10:18:00Z"),
          },
          {
            id_trayecto: "tr-1",
            user_id: "drv-1",
            id_reserva: "res-nodata",
            TipoEvento: { nombre: "recogida" },
            lat: 40.42,
            lng: -3.7,
            created_at: new Date("2026-05-01T10:04:00Z"),
          },
        ],
      });

      const resWarn =
        await TrajectoryLineStringService.processTrayectoSpatialComparison(
          "tr-1",
          {
            prismaClient: mockPrisma,
            config: {
              spatial_buffer_meters: 50,
              spatial_min_overlap_percentage: 70,
              spatial_min_points: 2,
              spatial_min_shared_distance_meters: 50,
              spatial_cae_require_match: false,
            },
          },
        );

      assert.equal(resWarn.validationStatus, SPATIAL_CAE_STATUS.WARNING);
      assert.equal(mockPrisma.lineStringRows.length, 2); // drv-1 y pas-ok
      assert.equal(mockPrisma.coincidenciaRows.length, 2);

      const mOk = resWarn.matches.find((m) => m.pasajero_id === "pas-ok");
      const mNoData = resWarn.matches.find(
        (m) => m.pasajero_id === "pas-nodata",
      );
      assert.equal(mOk.status, SPATIAL_MATCH_STATUS.MATCHED);
      assert.equal(mNoData.status, SPATIAL_MATCH_STATUS.INSUFFICIENT_DATA);

      // Evaluar CAE con spatial_cae_require_match = false -> ambos pasajeros cuentan
      const metricsNonStrict = await CAEUtils.computeCAEMetricsFromTrayecto(
        "tr-1",
        await mockPrisma.trayecto.findUnique({ where: { id: "tr-1" } }),
        resWarn,
        { prismaClient: mockPrisma },
      );

      // Evaluar CAE con spatial_cae_require_match = true -> solo pas-ok cuenta, y estado es FAILED
      const resStrict = {
        ...resWarn,
        configUsed: { ...resWarn.configUsed, spatial_cae_require_match: true },
        validationStatus: SPATIAL_CAE_STATUS.FAILED,
      };
      const metricsStrict = await CAEUtils.computeCAEMetricsFromTrayecto(
        "tr-1",
        await mockPrisma.trayecto.findUnique({ where: { id: "tr-1" } }),
        resStrict,
        { prismaClient: mockPrisma },
      );

      assert.equal(
        metricsStrict.spatial_validation_status,
        SPATIAL_CAE_STATUS.FAILED,
      );
      assert.ok(metricsNonStrict.kwh_generated > metricsStrict.kwh_generated);
      assert.ok(metricsStrict.kwh_generated > 0);
    });
  });
});

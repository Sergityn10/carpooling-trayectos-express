import { prisma } from "../database.js";
import { SpatialSchema } from "../schemas/spatial.js";
import { SpatialConfigService } from "../services/spatial/spatial-config-service.js";
import { TrajectoryLineStringService } from "../services/spatial/trajectory-linestring-service.js";
import { CAEUtils } from "../utils/cae.js";
import { PaginationUtils } from "../utils/pagination.js";
import {
  SPATIAL_CAE_STATUS,
  SPATIAL_MATCH_STATUS,
  SPATIAL_ROLE,
} from "../constants/statuses.js";

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function verifyTrayectoAccess(req, res) {
  const { id: trayectoId } = req.params;
  if (!trayectoId || trayectoId === "undefined") {
    res.status(400).send({ status: "Error", message: "id de trayecto inválido" });
    return null;
  }

  const userId = req.user?.userId || req.user?.id;
  if (!userId) {
    res.status(401).send({ status: "Error", message: "No autenticado" });
    return null;
  }

  const trayecto = await prisma.trayecto.findUnique({
    where: { id: trayectoId },
    select: {
      id: true,
      origen: true,
      destino: true,
      hora: true,
      conductor: true,
      status: true,
    },
  });

  if (!trayecto) {
    res
      .status(404)
      .send({ status: "Error", message: "Trayecto no encontrado" });
    return null;
  }

  const isAdmin = req.user?.role === "admin";
  const isConductor = String(trayecto.conductor) === String(userId);

  if (!isAdmin && !isConductor) {
    const reserva = await prisma.reserva.findFirst({
      where: {
        id_trayecto: trayectoId,
        user_id: String(userId),
        NOT: { status: "canceled" },
      },
      select: { id_reserva: true },
    });
    if (!reserva) {
      res.status(403).send({
        status: "Error",
        message: "No formas parte de este trayecto",
      });
      return null;
    }
  }

  return { trayecto, trayectoId, userId: String(userId), isAdmin, isConductor };
}

function formatLineStringRow(row) {
  return {
    id: row.id,
    id_trayecto: row.id_trayecto,
    user_id: row.user_id,
    role: row.role,
    id_reserva: row.id_reserva,
    geojson: parseJsonSafe(row.geojson),
    encoded_polyline: row.encoded_polyline,
    points_count: row.points_count,
    distance_km: row.distance_km,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatCoincidenciaRow(row, { includeGeometries = true } = {}) {
  const base = {
    id: row.id,
    id_trayecto: row.id_trayecto,
    conductor_id: row.conductor_id,
    pasajero_id: row.pasajero_id,
    id_reserva: row.id_reserva,
    driver_linestring_id: row.driver_linestring_id,
    passenger_linestring_id: row.passenger_linestring_id,
    is_match: row.is_match,
    status: row.status,
    failure_reason: row.failure_reason,
    overlap_percentage: row.overlap_percentage,
    metros_ruta_pasajero: row.metros_ruta_pasajero,
    metros_coincidentes: row.metros_coincidentes,
    metros_ruta_conductor: row.metros_ruta_conductor,
    buffer_meters_used: row.buffer_meters_used,
    min_overlap_pct_used: row.min_overlap_pct_used,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };

  if (includeGeometries) {
    base.pasillo_geojson = parseJsonSafe(row.pasillo_geojson);
    base.tramo_coincidente_geojson = parseJsonSafe(
      row.tramo_coincidente_geojson,
    );
  }

  return base;
}

/**
 * GET /api/trayecto/:id/linestrings
 * Devuelve los LineStrings generados del trayecto (conductor + pasajero autorizado/todos para conductor/admin).
 */
async function obtenerLineStringsTrayecto(req, res) {
  const ctx = await verifyTrayectoAccess(req, res);
  if (!ctx) return;

  try {
    const where = { id_trayecto: ctx.trayectoId };
    if (!ctx.isAdmin && !ctx.isConductor) {
      where.OR = [
        { role: SPATIAL_ROLE.DRIVER },
        { user_id: ctx.userId },
      ];
    }

    const rows = await prisma.trayectoLineString.findMany({
      where,
      select: {
        id: true,
        id_trayecto: true,
        user_id: true,
        role: true,
        id_reserva: true,
        geojson: true,
        encoded_polyline: true,
        points_count: true,
        distance_km: true,
        created_at: true,
        updated_at: true,
      },
      orderBy: { created_at: "asc" },
    });

    return res.status(200).json({
      status: "Success",
      linestrings: rows.map(formatLineStringRow),
    });
  } catch (error) {
    console.error("[SpatialController.obtenerLineStringsTrayecto]", error);
    return res.status(500).send({
      status: "Error",
      message: "Error obteniendo los LineStrings del trayecto",
    });
  }
}

/**
 * GET /api/trayecto/:id/coincidencias
 * Consulta los resultados de comparación espacial almacenados para el trayecto.
 */
async function obtenerCoincidenciasTrayecto(req, res) {
  const ctx = await verifyTrayectoAccess(req, res);
  if (!ctx) return;

  try {
    const where = { id_trayecto: ctx.trayectoId };
    if (!ctx.isAdmin && !ctx.isConductor) {
      where.pasajero_id = ctx.userId;
    }

    const rows = await prisma.trayectoCoincidencia.findMany({
      where,
      orderBy: { created_at: "asc" },
    });

    return res.status(200).json({
      status: "Success",
      coincidencias: rows.map((r) => formatCoincidenciaRow(r)),
    });
  } catch (error) {
    console.error("[SpatialController.obtenerCoincidenciasTrayecto]", error);
    return res.status(500).send({
      status: "Error",
      message: "Error obteniendo las coincidencias espaciales del trayecto",
    });
  }
}

/**
 * GET /api/admin/spatial-config
 */
async function obtenerSpatialConfig(_req, res) {
  try {
    const { values, items } = await SpatialConfigService.getSpatialConfigDetails({
      bypassCache: true,
    });
    return res.status(200).json({
      status: "Success",
      config: values,
      items,
    });
  } catch (error) {
    console.error("[SpatialController.obtenerSpatialConfig]", error);
    return res.status(500).send({
      status: "Error",
      message: "Error obteniendo configuración espacial",
    });
  }
}

/**
 * PATCH/PUT /api/admin/spatial-config
 */
async function actualizarSpatialConfig(req, res) {
  const validation = SpatialSchema.validateUpdateSpatialConfig(req.body);
  if (!validation.success) {
    return res.status(400).send({
      status: "Error",
      message: validation.error.issues.map((i) => i.message).join("; "),
    });
  }

  try {
    const { values, items } = await SpatialConfigService.updateSpatialConfig(
      validation.data,
    );
    return res.status(200).json({
      status: "Success",
      message: "Configuración espacial actualizada correctamente",
      config: values,
      items,
    });
  } catch (error) {
    console.error("[SpatialController.actualizarSpatialConfig]", error);
    return res.status(error.statusCode || 500).send({
      status: "Error",
      message: error.message || "Error actualizando configuración espacial",
    });
  }
}

/**
 * GET /api/admin/trayectos/:id/spatial-review
 * Vista completa de inspección visual y diagnóstico de fallos para el Admin.
 */
async function obtenerRevisionEspacialAdmin(req, res) {
  const { id: trayectoId } = req.params;
  if (!trayectoId || trayectoId === "undefined") {
    return res
      .status(400)
      .send({ status: "Error", message: "id de trayecto inválido" });
  }

  try {
    const trayecto = await prisma.trayecto.findUnique({
      where: { id: trayectoId },
      select: {
        id: true,
        origen: true,
        destino: true,
        hora: true,
        conductor: true,
        status: true,
        origen_lat: true,
        origen_lng: true,
        destino_lat: true,
        destino_lng: true,
      },
    });

    if (!trayecto) {
      return res
        .status(404)
        .send({ status: "Error", message: "Trayecto no encontrado" });
    }

    const [lineStringRows, coincidenciaRows, caeRecord, currentConfig] =
      await Promise.all([
        prisma.trayectoLineString.findMany({
          where: { id_trayecto: trayectoId },
          select: {
            id: true,
            id_trayecto: true,
            user_id: true,
            role: true,
            id_reserva: true,
            geojson: true,
            encoded_polyline: true,
            points_count: true,
            distance_km: true,
            created_at: true,
            updated_at: true,
          },
          orderBy: { created_at: "asc" },
        }),
        prisma.trayectoCoincidencia.findMany({
          where: { id_trayecto: trayectoId },
          orderBy: { created_at: "asc" },
        }),
        prisma.infoCAEs.findFirst({
          where: { id_trayecto: trayectoId },
          include: { StatusInfoCAEs: true },
        }),
        SpatialConfigService.getSpatialConfig(),
      ]);

    const driverRow = lineStringRows.find(
      (r) => r.role === SPATIAL_ROLE.DRIVER,
    );
    const passengerLineByUser = new Map(
      lineStringRows
        .filter((r) => r.role === SPATIAL_ROLE.PASSENGER)
        .map((r) => [r.user_id, formatLineStringRow(r)]),
    );

    const passengers = coincidenciaRows.map((c) => {
      const formatted = formatCoincidenciaRow(c, { includeGeometries: true });
      const passengerLs = passengerLineByUser.get(c.pasajero_id) || null;
      return {
        ...formatted,
        passenger_linestring: passengerLs,
      };
    });

    // Incluir también cualquier pasajero con LineString que aún no tenga coincidencia registrada
    const matchedUserIds = new Set(coincidenciaRows.map((c) => c.pasajero_id));
    for (const [userId, ls] of passengerLineByUser.entries()) {
      if (!matchedUserIds.has(userId)) {
        passengers.push({
          pasajero_id: userId,
          id_reserva: ls.id_reserva,
          is_match: false,
          status: SPATIAL_MATCH_STATUS.INSUFFICIENT_DATA,
          failure_reason: "Comparación pendiente o no ejecutada",
          passenger_linestring: ls,
        });
      }
    }

    const failedPassengers = passengers.filter((p) => !p.is_match);
    const hasCaeFailure =
      caeRecord &&
      [
        SPATIAL_CAE_STATUS.WARNING,
        SPATIAL_CAE_STATUS.FAILED,
        SPATIAL_CAE_STATUS.NO_DATA,
      ].includes(caeRecord.spatial_validation_status);

    return res.status(200).json({
      status: "Success",
      trayecto,
      has_failures: failedPassengers.length > 0 || Boolean(hasCaeFailure),
      failures_count: failedPassengers.length,
      current_config: currentConfig,
      cae: caeRecord
        ? {
            id: caeRecord.id,
            status: caeRecord.StatusInfoCAEs?.name ?? null,
            spatial_validation_status: caeRecord.spatial_validation_status,
            spatial_validation_notes: caeRecord.spatial_validation_notes,
            km_recorridos: caeRecord.km_recorridos,
            km_with_company: caeRecord.km_with_company,
            kwh_generated: caeRecord.kwh_generated,
            eur_generated: caeRecord.eur_generated,
          }
        : null,
      driver: {
        user_id: trayecto.conductor,
        linestring: driverRow ? formatLineStringRow(driverRow) : null,
      },
      passengers,
    });
  } catch (error) {
    console.error("[SpatialController.obtenerRevisionEspacialAdmin]", error);
    return res.status(500).send({
      status: "Error",
      message: "Error obteniendo revisión espacial del trayecto",
    });
  }
}

/**
 * POST /api/admin/trayectos/:id/spatial-recalculate
 * Recalcula los LineStrings y la comparación del Pasillo con la configuración actual de BD.
 */
async function recalcularEspacialAdmin(req, res) {
  const { id: trayectoId } = req.params;
  if (!trayectoId || trayectoId === "undefined") {
    return res
      .status(400)
      .send({ status: "Error", message: "id de trayecto inválido" });
  }

  const bodyValidation = SpatialSchema.validateRecalculateSpatial(req.body);
  if (!bodyValidation.success) {
    return res.status(400).send({
      status: "Error",
      message: bodyValidation.error.issues.map((i) => i.message).join("; "),
    });
  }

  try {
    const spatialResult =
      await TrajectoryLineStringService.processTrayectoSpatialComparison(
        trayectoId,
      );

    let caeRecalculation = null;
    if (bodyValidation.data.recalculate_cae) {
      caeRecalculation = await CAEUtils.recalculateCAESpatialValidation(
        trayectoId,
        spatialResult,
      );
    }

    return res.status(200).json({
      status: "Success",
      message: "Comparación espacial recalculada correctamente",
      config_used: spatialResult.configUsed,
      validation_status: spatialResult.validationStatus,
      summary_notes: spatialResult.summaryNotes,
      matches: spatialResult.matches.map((m) =>
        formatCoincidenciaRow(m, { includeGeometries: true }),
      ),
      cae_recalculation: caeRecalculation
        ? {
            updated: caeRecalculation.updated ?? true,
            reason: caeRecalculation.reason ?? null,
            spatial_validation_status:
              caeRecalculation.cae?.spatial_validation_status ?? null,
            km_with_company: caeRecalculation.cae?.km_with_company ?? null,
          }
        : null,
    });
  } catch (error) {
    console.error("[SpatialController.recalcularEspacialAdmin]", error);
    const httpStatus = error.message?.includes("no encontrado") ? 404 : 500;
    return res.status(httpStatus).send({
      status: httpStatus === 404 ? "Error" : "Error",
      message: error.message || "Error recalculando comparación espacial",
    });
  }
}

/**
 * GET /api/admin/spatial-failures
 * Lista paginada de incidencias/fallos espaciales para supervisión del Admin.
 */
async function listarFallosEspaciales(req, res) {
  const { page, limit, offset } = PaginationUtils.parsePaginationParams(req);
  const { status, id_trayecto } = req.query;

  const where = {
    is_match: false,
    ...(status && { status: String(status) }),
    ...(id_trayecto && { id_trayecto: String(id_trayecto) }),
  };

  try {
    const [rows, total] = await Promise.all([
      prisma.trayectoCoincidencia.findMany({
        where,
        orderBy: { updated_at: "desc" },
        skip: offset,
        take: limit,
      }),
      prisma.trayectoCoincidencia.count({ where }),
    ]);

    const trayectoIds = [...new Set(rows.map((r) => r.id_trayecto))];
    const [trayectos, caes] =
      trayectoIds.length > 0
        ? await Promise.all([
            prisma.trayecto.findMany({
              where: { id: { in: trayectoIds } },
              select: {
                id: true,
                origen: true,
                destino: true,
                hora: true,
                conductor: true,
                status: true,
              },
            }),
            prisma.infoCAEs.findMany({
              where: { id_trayecto: { in: trayectoIds } },
              select: {
                id: true,
                id_trayecto: true,
                spatial_validation_status: true,
                spatial_validation_notes: true,
              },
            }),
          ])
        : [[], []];

    const trayectoMap = new Map(trayectos.map((t) => [t.id, t]));
    const caeMap = new Map(caes.map((c) => [c.id_trayecto, c]));

    const data = rows.map((r) => ({
      ...formatCoincidenciaRow(r, { includeGeometries: false }),
      trayecto: trayectoMap.get(r.id_trayecto) || null,
      cae: caeMap.get(r.id_trayecto) || null,
    }));

    return res.status(200).json({
      status: "Success",
      data,
      pagination: PaginationUtils.buildPaginationResponse({ page, limit, total }),
    });
  } catch (error) {
    console.error("[SpatialController.listarFallosEspaciales]", error);
    return res.status(500).send({
      status: "Error",
      message: "Error listando fallos espaciales",
    });
  }
}

export const SpatialController = {
  obtenerLineStringsTrayecto,
  obtenerCoincidenciasTrayecto,
  obtenerSpatialConfig,
  actualizarSpatialConfig,
  obtenerRevisionEspacialAdmin,
  recalcularEspacialAdmin,
  listarFallosEspaciales,
};

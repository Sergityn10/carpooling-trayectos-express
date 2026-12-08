import { randomUUID } from "crypto";
import { prisma } from "../../database.js";
import { GeoMath } from "../routing/geo-math.js";
import { RouteGeometryService } from "../routing/geometry-service.js";
import { SpatialConfigService } from "./spatial-config-service.js";
import {
  SPATIAL_ROLE,
  SPATIAL_MATCH_STATUS,
  SPATIAL_CAE_STATUS,
} from "../../constants/statuses.js";

const NEAR_EVENT_TIME_MS = 30_000;
const MIN_CONSECUTIVE_DISTANCE_METERS = 1;

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function round4(value) {
  return Math.round((Number(value) || 0) * 10000) / 10000;
}

function isValidCoordPoint(p) {
  if (!p) return false;
  const lat = Number(p.lat);
  const lng = Number(p.lng);
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function isNonZeroCoordPoint(p) {
  return isValidCoordPoint(p) && !(Number(p.lat) === 0 && Number(p.lng) === 0);
}

/**
 * Elimina coordenadas inválidas y puntos consecutivos prácticamente idénticos (< 1 m)
 * para evitar geometrías LINESTRING degeneradas en MySQL/MariaDB.
 */
function deduplicateConsecutivePoints(
  points,
  minDistanceMeters = MIN_CONSECUTIVE_DISTANCE_METERS,
) {
  const cleaned = [];
  for (const raw of points || []) {
    if (!isValidCoordPoint(raw)) continue;
    const pt = {
      lat: Number(raw.lat),
      lng: Number(raw.lng),
      created_at: raw.created_at ? new Date(raw.created_at) : null,
    };

    if (cleaned.length === 0) {
      cleaned.push(pt);
      continue;
    }

    const prev = cleaned[cleaned.length - 1];
    const distMeters = GeoMath.haversineMeters(
      prev.lat,
      prev.lng,
      pt.lat,
      pt.lng,
    );
    if (distMeters >= minDistanceMeters) {
      cleaned.push(pt);
    }
  }
  return cleaned;
}

/**
 * Construye la secuencia ordenada de puntos GPS reales para el conductor o un pasajero.
 * Ancla eventos del trayecto (comienzo/finalizacion para conductor; recogida/llegada_destino para pasajero)
 * cuando faltan puntos cercanos en recorridos.
 */
function buildUserTrackPoints({
  userId,
  role,
  idReserva = null,
  recorridos = [],
  eventos = [],
}) {
  const getEventName = (e) => e?.TipoEvento?.nombre ?? e?.tipo ?? null;

  const comienzoEvent = eventos.find((e) => getEventName(e) === "comienzo");
  const finalizacionEvent = eventos.find(
    (e) => getEventName(e) === "finalizacion",
  );
  const tripStartTime = comienzoEvent?.created_at
    ? new Date(comienzoEvent.created_at)
    : null;
  const tripEndTime = finalizacionEvent?.created_at
    ? new Date(finalizacionEvent.created_at)
    : null;

  const userPointsRaw = recorridos
    .filter((r) => String(r.user_id) === String(userId))
    .map((r) => ({
      lat: Number(r.lat),
      lng: Number(r.lng),
      created_at: r.created_at ? new Date(r.created_at) : null,
    }))
    .sort((a, b) => {
      const ta = a.created_at ? a.created_at.getTime() : 0;
      const tb = b.created_at ? b.created_at.getTime() : 0;
      return ta - tb;
    });

  let filteredPoints = userPointsRaw;
  if (tripStartTime || tripEndTime) {
    filteredPoints = userPointsRaw.filter((p) => {
      if (!p.created_at) return true;
      if (tripStartTime && p.created_at < tripStartTime) return false;
      if (tripEndTime && p.created_at > tripEndTime) return false;
      return true;
    });
  }

  let trackPoints = [...filteredPoints];

  const shouldAnchorStart = (eventObj) => {
    if (!eventObj || !isNonZeroCoordPoint(eventObj)) return false;
    if (trackPoints.length === 0) return true;
    const evTime = eventObj.created_at
      ? new Date(eventObj.created_at).getTime()
      : null;
    const firstTime = trackPoints[0].created_at
      ? trackPoints[0].created_at.getTime()
      : null;
    if (evTime === null || firstTime === null) return true;
    return Math.abs(firstTime - evTime) >= NEAR_EVENT_TIME_MS;
  };

  const shouldAnchorEnd = (eventObj) => {
    if (!eventObj || !isNonZeroCoordPoint(eventObj)) return false;
    if (trackPoints.length === 0) return true;
    const evTime = eventObj.created_at
      ? new Date(eventObj.created_at).getTime()
      : null;
    const lastTime = trackPoints[trackPoints.length - 1].created_at
      ? trackPoints[trackPoints.length - 1].created_at.getTime()
      : null;
    if (evTime === null || lastTime === null) return true;
    return Math.abs(lastTime - evTime) >= NEAR_EVENT_TIME_MS;
  };

  if (role === SPATIAL_ROLE.DRIVER) {
    if (shouldAnchorStart(comienzoEvent)) {
      trackPoints = [
        {
          lat: Number(comienzoEvent.lat),
          lng: Number(comienzoEvent.lng),
          created_at: comienzoEvent.created_at
            ? new Date(comienzoEvent.created_at)
            : null,
        },
        ...trackPoints,
      ];
    }
    if (shouldAnchorEnd(finalizacionEvent)) {
      trackPoints = [
        ...trackPoints,
        {
          lat: Number(finalizacionEvent.lat),
          lng: Number(finalizacionEvent.lng),
          created_at: finalizacionEvent.created_at
            ? new Date(finalizacionEvent.created_at)
            : null,
        },
      ];
    }
  } else {
    const matchesPassengerEvent = (e) => {
      if (idReserva && e.id_reserva) {
        return String(e.id_reserva) === String(idReserva);
      }
      return String(e.user_id) === String(userId);
    };

    const recogidaEvent = eventos.find(
      (e) => getEventName(e) === "recogida" && matchesPassengerEvent(e),
    );
    const llegadaEvent = eventos.find(
      (e) =>
        getEventName(e) === "llegada_destino" && matchesPassengerEvent(e),
    );

    if (shouldAnchorStart(recogidaEvent)) {
      trackPoints = [
        {
          lat: Number(recogidaEvent.lat),
          lng: Number(recogidaEvent.lng),
          created_at: recogidaEvent.created_at
            ? new Date(recogidaEvent.created_at)
            : null,
        },
        ...trackPoints,
      ];
    }
    if (shouldAnchorEnd(llegadaEvent)) {
      trackPoints = [
        ...trackPoints,
        {
          lat: Number(llegadaEvent.lat),
          lng: Number(llegadaEvent.lng),
          created_at: llegadaEvent.created_at
            ? new Date(llegadaEvent.created_at)
            : null,
        },
      ];
    }
  }

  return deduplicateConsecutivePoints(trackPoints);
}

/**
 * Calcula un origen de proyección local métrica WGS84 alrededor del trayecto.
 * Permite ejecutar ST_Buffer, ST_Intersection y ST_Length en metros reales sobre MariaDB/MySQL.
 */
function computeMetricProjectionOrigin(points) {
  const sum = points.reduce(
    (acc, p) => {
      acc.lat += p.lat;
      acc.lng += p.lng;
      return acc;
    },
    { lat: 0, lng: 0 },
  );
  const lat0 = sum.lat / points.length;
  const lng0 = sum.lng / points.length;
  const latRad = (lat0 * Math.PI) / 180;

  const metersPerDegLat =
    111132.92 -
    559.82 * Math.cos(2 * latRad) +
    1.175 * Math.cos(4 * latRad);
  const metersPerDegLng = Math.max(
    1,
    111412.84 * Math.cos(latRad) - 93.5 * Math.cos(3 * latRad),
  );

  return { lat0, lng0, metersPerDegLat, metersPerDegLng };
}

function projectPointsToLocalMeters(points, origin) {
  return points.map((p) => ({
    x: (p.lng - origin.lng0) * origin.metersPerDegLng,
    y: (p.lat - origin.lat0) * origin.metersPerDegLat,
  }));
}

function unprojectCoordPair([x, y], origin) {
  return [
    round6(origin.lng0 + x / origin.metersPerDegLng),
    round6(origin.lat0 + y / origin.metersPerDegLat),
  ];
}

function round6(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6;
}

function unprojectCoordinatesRecursive(coords, depth, origin) {
  if (!Array.isArray(coords)) return coords;
  if (depth === 0) {
    return unprojectCoordPair(coords, origin);
  }
  return coords.map((child) =>
    unprojectCoordinatesRecursive(child, depth - 1, origin),
  );
}

function unprojectGeoJsonToWgs84(geojson, origin) {
  if (!geojson || typeof geojson !== "object") return null;

  switch (geojson.type) {
    case "Point":
      return {
        ...geojson,
        coordinates: unprojectCoordinatesRecursive(
          geojson.coordinates,
          0,
          origin,
        ),
      };
    case "MultiPoint":
    case "LineString":
      return {
        ...geojson,
        coordinates: unprojectCoordinatesRecursive(
          geojson.coordinates,
          1,
          origin,
        ),
      };
    case "MultiLineString":
    case "Polygon":
      return {
        ...geojson,
        coordinates: unprojectCoordinatesRecursive(
          geojson.coordinates,
          2,
          origin,
        ),
      };
    case "MultiPolygon":
      return {
        ...geojson,
        coordinates: unprojectCoordinatesRecursive(
          geojson.coordinates,
          3,
          origin,
        ),
      };
    case "GeometryCollection":
      return {
        ...geojson,
        geometries: (geojson.geometries || [])
          .map((g) => unprojectGeoJsonToWgs84(g, origin))
          .filter(Boolean),
      };
    default:
      return geojson;
  }
}

function lineLengthMeters(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const dx = coords[i][0] - coords[i - 1][0];
    const dy = coords[i][1] - coords[i - 1][1];
    total += Math.hypot(dx, dy);
  }
  return total;
}

/**
 * Calcula la longitud lineal total (en metros) de un GeoJSON métrico.
 * Maneja de forma segura LineString, MultiLineString, GeometryCollection y Point/Polygon.
 */
function computeMetricGeoJsonLength(geojson) {
  if (!geojson || typeof geojson !== "object") return 0;

  switch (geojson.type) {
    case "LineString":
      return lineLengthMeters(geojson.coordinates);
    case "MultiLineString":
      return (geojson.coordinates || []).reduce(
        (sum, line) => sum + lineLengthMeters(line),
        0,
      );
    case "GeometryCollection":
      return (geojson.geometries || []).reduce(
        (sum, g) => sum + computeMetricGeoJsonLength(g),
        0,
      );
    default:
      return 0;
  }
}

function parseGeoJsonRaw(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Buffer.isBuffer(raw)) return raw;
  const str = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
  if (!str.trim()) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function buildLineStringArtifacts(points) {
  const coordinates = points.map((p) => [p.lng, p.lat]);
  const wkt = `LINESTRING(${points.map((p) => `${p.lng} ${p.lat}`).join(", ")})`;
  const geojson = { type: "LineString", coordinates };
  const encodedPolyline = RouteGeometryService.encodePolyline(coordinates);
  const distanceKm = round4(GeoMath.calculatePolylineDistanceKm(points));

  return {
    wkt,
    geojson,
    encodedPolyline,
    pointsCount: points.length,
    distanceKm,
  };
}

function pointsToMetricWkt(xyPoints) {
  return `LINESTRING(${xyPoints
    .map((p) => `${p.x.toFixed(4)} ${p.y.toFixed(4)}`)
    .join(", ")})`;
}

/**
 * Persiste o actualiza un LineString en la columna espacial nativa `geom` (LINESTRING SRID 4326).
 */
async function saveLineString(
  { idTrayecto, userId, role, idReserva = null, points },
  { prismaClient = prisma } = {},
) {
  const artifacts = buildLineStringArtifacts(points);
  const geojsonStr = JSON.stringify(artifacts.geojson);
  const newId = randomUUID();

  await prismaClient.$executeRawUnsafe(
    `INSERT INTO trayecto_linestrings
      (id, id_trayecto, user_id, role, id_reserva, geom, geojson, encoded_polyline, points_count, distance_km, created_at, updated_at)
     VALUES
      (?, ?, ?, ?, ?, ST_GeomFromText(?, 4326), ?, ?, ?, ?, NOW(3), NOW(3))
     ON DUPLICATE KEY UPDATE
      role = VALUES(role),
      id_reserva = VALUES(id_reserva),
      geom = ST_GeomFromText(?, 4326),
      geojson = VALUES(geojson),
      encoded_polyline = VALUES(encoded_polyline),
      points_count = VALUES(points_count),
      distance_km = VALUES(distance_km),
      updated_at = NOW(3)`,
    newId,
    idTrayecto,
    userId,
    role,
    idReserva,
    artifacts.wkt,
    geojsonStr,
    artifacts.encodedPolyline,
    artifacts.pointsCount,
    artifacts.distanceKm,
    artifacts.wkt,
  );

  const saved = await prismaClient.trayectoLineString.findFirst({
    where: { id_trayecto: idTrayecto, user_id: userId },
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
  });

  return {
    id: saved?.id ?? newId,
    id_trayecto: idTrayecto,
    user_id: userId,
    role,
    id_reserva: idReserva,
    geojson: artifacts.geojson,
    encoded_polyline: artifacts.encodedPolyline,
    points_count: artifacts.pointsCount,
    distance_km: artifacts.distanceKm,
    created_at: saved?.created_at ?? new Date(),
    updated_at: saved?.updated_at ?? new Date(),
  };
}

/**
 * FUNCIÓN ÚNICA DE COMPARACIÓN DE RECORRIDOS MEDIANTE TÉCNICA DEL "PASILLO":
 * 1. Crea el pasillo (ST_Buffer) alrededor del LineString del conductor (metros reales).
 * 2. Recorta el LineString del pasajero con el pasillo (ST_Intersection).
 * 3. Calcula metros totales, metros coincidentes (ST_Length) y % de coincidencia.
 */
async function compararRecorridosLineString(
  driverPoints,
  passengerPoints,
  config,
  { prismaClient = prisma } = {},
) {
  const bufferMeters = Number(config.spatial_buffer_meters);
  const minOverlapPct = Number(config.spatial_min_overlap_percentage);
  const minSharedMeters = Number(config.spatial_min_shared_distance_meters);

  const origin = computeMetricProjectionOrigin(driverPoints);
  const driverMetric = projectPointsToLocalMeters(driverPoints, origin);
  const passengerMetric = projectPointsToLocalMeters(passengerPoints, origin);

  const wktDriverM = pointsToMetricWkt(driverMetric);
  const wktPassengerM = pointsToMetricWkt(passengerMetric);

  const rows = await prismaClient.$queryRawUnsafe(
    `SELECT
      ST_Length(ruta_a) AS metros_ruta_conductor,
      ST_Length(ruta_b) AS metros_ruta_pasajero,
      ST_AsGeoJSON(pasillo_a) AS pasillo_geojson_m,
      ST_AsGeoJSON(tramo_coincidente) AS tramo_coincidente_geojson_m,
      ST_GeometryType(tramo_coincidente) AS tramo_type,
      COALESCE(ST_Length(tramo_coincidente), 0) AS metros_coincidentes
    FROM (
      SELECT
        ruta_a,
        ruta_b,
        pasillo_a,
        ST_Intersection(ruta_b, pasillo_a) AS tramo_coincidente
      FROM (
        SELECT
          ST_GeomFromText(?, 0) AS ruta_a,
          ST_GeomFromText(?, 0) AS ruta_b,
          ST_Buffer(ST_GeomFromText(?, 0), ?) AS pasillo_a
      ) AS base
    ) AS calc`,
    wktDriverM,
    wktPassengerM,
    wktDriverM,
    bufferMeters,
  );

  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) {
    throw new Error("La consulta espacial no devolvió resultados");
  }

  const pasilloGeoJsonM = parseGeoJsonRaw(row.pasillo_geojson_m);
  const tramoGeoJsonM = parseGeoJsonRaw(row.tramo_coincidente_geojson_m);

  const metrosRutaConductor = round2(row.metros_ruta_conductor);
  const metrosRutaPasajero = round2(row.metros_ruta_pasajero);

  let metrosCoincidentesRaw = Number(row.metros_coincidentes);
  const tramoType = String(row.tramo_type ?? "").toUpperCase();
  if (
    tramoGeoJsonM &&
    (!Number.isFinite(metrosCoincidentesRaw) ||
      tramoType.includes("GEOMETRYCOLLECTION") ||
      (metrosCoincidentesRaw === 0 &&
        (tramoType.includes("LINESTRING") ||
          tramoType.includes("COLLECTION"))))
  ) {
    metrosCoincidentesRaw = computeMetricGeoJsonLength(tramoGeoJsonM);
  }
  if (!Number.isFinite(metrosCoincidentesRaw) || metrosCoincidentesRaw < 0) {
    metrosCoincidentesRaw = 0;
  }

  const metrosCoincidentes = round2(
    Math.min(metrosRutaPasajero, metrosCoincidentesRaw),
  );
  const overlapPercentage =
    metrosRutaPasajero > 0
      ? round2(
          Math.min(100, (metrosCoincidentes / metrosRutaPasajero) * 100),
        )
      : 0;

  const meetsOverlap = overlapPercentage >= minOverlapPct;
  const meetsMinShared = metrosCoincidentes >= minSharedMeters;
  const isMatch = meetsOverlap && meetsMinShared;

  let failureReason = null;
  if (!isMatch) {
    const reasons = [];
    if (!meetsOverlap) {
      reasons.push(
        `Porcentaje de coincidencia (${overlapPercentage}%) inferior al mínimo requerido (${minOverlapPct}%)`,
      );
    }
    if (!meetsMinShared) {
      reasons.push(
        `Distancia coincidente (${metrosCoincidentes} m) inferior al mínimo requerido (${minSharedMeters} m)`,
      );
    }
    failureReason = reasons.join(". ");
  }

  const pasilloGeoJson = unprojectGeoJsonToWgs84(pasilloGeoJsonM, origin);
  const tramoCoincidenteGeoJson = unprojectGeoJsonToWgs84(
    tramoGeoJsonM,
    origin,
  );

  return {
    is_match: isMatch,
    status: isMatch
      ? SPATIAL_MATCH_STATUS.MATCHED
      : SPATIAL_MATCH_STATUS.NOT_MATCHED,
    failure_reason: failureReason,
    overlap_percentage: overlapPercentage,
    metros_ruta_pasajero: metrosRutaPasajero,
    metros_coincidentes: metrosCoincidentes,
    metros_ruta_conductor: metrosRutaConductor,
    buffer_meters_used: bufferMeters,
    min_overlap_pct_used: minOverlapPct,
    pasillo_geojson: pasilloGeoJson,
    tramo_coincidente_geojson: tramoCoincidenteGeoJson,
  };
}

/**
 * Orquesta la generación de LineStrings (conductor y pasajeros) y su comparación espacial
 * al finalizar un trayecto o al recalcular desde Admin.
 */
async function processTrayectoSpatialComparison(
  trayectoId,
  { prismaClient = prisma, config: injectedConfig = null } = {},
) {
  const trayecto = await prismaClient.trayecto.findUnique({
    where: { id: trayectoId },
    select: {
      id: true,
      conductor: true,
      status: true,
      origen_lat: true,
      origen_lng: true,
      destino_lat: true,
      destino_lng: true,
    },
  });

  if (!trayecto) {
    throw new Error(`Trayecto ${trayectoId} no encontrado`);
  }

  const config =
    injectedConfig ||
    (await SpatialConfigService.getSpatialConfig({ prismaClient }));
  const minPoints = Math.max(2, Number(config.spatial_min_points) || 2);

  const [reservas, recorridos, eventos] = await Promise.all([
    prismaClient.reserva.findMany({
      where: {
        id_trayecto: trayectoId,
        NOT: { status: "canceled" },
      },
      select: { id_reserva: true, user_id: true, status: true },
    }),
    prismaClient.recorrido.findMany({
      where: { id_trayecto: trayectoId },
      orderBy: { created_at: "asc" },
      select: {
        id: true,
        user_id: true,
        lat: true,
        lng: true,
        created_at: true,
      },
    }),
    prismaClient.eventoTrayecto.findMany({
      where: { id_trayecto: trayectoId },
      include: { TipoEvento: { select: { nombre: true } } },
      orderBy: { created_at: "asc" },
    }),
  ]);

  const driverPoints = buildUserTrackPoints({
    userId: trayecto.conductor,
    role: SPATIAL_ROLE.DRIVER,
    recorridos,
    eventos,
  });

  let driverLineString = null;
  if (driverPoints.length >= minPoints) {
    driverLineString = await saveLineString(
      {
        idTrayecto: trayectoId,
        userId: trayecto.conductor,
        role: SPATIAL_ROLE.DRIVER,
        idReserva: null,
        points: driverPoints,
      },
      { prismaClient },
    );
  }

  const matches = [];
  for (const reserva of reservas) {
    const passengerPoints = buildUserTrackPoints({
      userId: reserva.user_id,
      role: SPATIAL_ROLE.PASSENGER,
      idReserva: reserva.id_reserva,
      recorridos,
      eventos,
    });

    let passengerLineString = null;
    if (passengerPoints.length >= minPoints) {
      passengerLineString = await saveLineString(
        {
          idTrayecto: trayectoId,
          userId: reserva.user_id,
          role: SPATIAL_ROLE.PASSENGER,
          idReserva: reserva.id_reserva,
          points: passengerPoints,
        },
        { prismaClient },
      );
    }

    let comparison;
    if (!driverLineString || !passengerLineString) {
      const missingReasons = [];
      if (!driverLineString) {
        missingReasons.push(
          `El conductor no tiene suficientes puntos GPS válidos (${driverPoints.length}/${minPoints})`,
        );
      }
      if (!passengerLineString) {
        missingReasons.push(
          `El pasajero no tiene suficientes puntos GPS válidos (${passengerPoints.length}/${minPoints})`,
        );
      }
      comparison = {
        is_match: false,
        status: SPATIAL_MATCH_STATUS.INSUFFICIENT_DATA,
        failure_reason: missingReasons.join(". "),
        overlap_percentage: 0,
        metros_ruta_pasajero: passengerLineString
          ? round2(passengerLineString.distance_km * 1000)
          : 0,
        metros_coincidentes: 0,
        metros_ruta_conductor: driverLineString
          ? round2(driverLineString.distance_km * 1000)
          : 0,
        buffer_meters_used: Number(config.spatial_buffer_meters),
        min_overlap_pct_used: Number(config.spatial_min_overlap_percentage),
        pasillo_geojson: null,
        tramo_coincidente_geojson: null,
      };
    } else {
      try {
        comparison = await compararRecorridosLineString(
          driverPoints,
          passengerPoints,
          config,
          { prismaClient },
        );
      } catch (error) {
        console.error(
          `[Spatial] Error comparando trayecto ${trayectoId} pasajero ${reserva.user_id}:`,
          error?.message ?? error,
        );
        comparison = {
          is_match: false,
          status: SPATIAL_MATCH_STATUS.ERROR,
          failure_reason: `Error ejecutando comparación espacial: ${error?.message ?? "desconocido"}`,
          overlap_percentage: 0,
          metros_ruta_pasajero: round2(passengerLineString.distance_km * 1000),
          metros_coincidentes: 0,
          metros_ruta_conductor: round2(driverLineString.distance_km * 1000),
          buffer_meters_used: Number(config.spatial_buffer_meters),
          min_overlap_pct_used: Number(config.spatial_min_overlap_percentage),
          pasillo_geojson: null,
          tramo_coincidente_geojson: null,
        };
      }
    }

    const savedMatch = await prismaClient.trayectoCoincidencia.upsert({
      where: {
        uq_coincidencia_trayecto_pasajero: {
          id_trayecto: trayectoId,
          pasajero_id: reserva.user_id,
        },
      },
      update: {
        conductor_id: trayecto.conductor,
        id_reserva: reserva.id_reserva,
        driver_linestring_id: driverLineString?.id ?? null,
        passenger_linestring_id: passengerLineString?.id ?? null,
        is_match: comparison.is_match,
        status: comparison.status,
        failure_reason: comparison.failure_reason,
        overlap_percentage: comparison.overlap_percentage,
        metros_ruta_pasajero: comparison.metros_ruta_pasajero,
        metros_coincidentes: comparison.metros_coincidentes,
        metros_ruta_conductor: comparison.metros_ruta_conductor,
        buffer_meters_used: comparison.buffer_meters_used,
        min_overlap_pct_used: comparison.min_overlap_pct_used,
        pasillo_geojson: comparison.pasillo_geojson
          ? JSON.stringify(comparison.pasillo_geojson)
          : null,
        tramo_coincidente_geojson: comparison.tramo_coincidente_geojson
          ? JSON.stringify(comparison.tramo_coincidente_geojson)
          : null,
      },
      create: {
        id: randomUUID(),
        id_trayecto: trayectoId,
        conductor_id: trayecto.conductor,
        pasajero_id: reserva.user_id,
        id_reserva: reserva.id_reserva,
        driver_linestring_id: driverLineString?.id ?? null,
        passenger_linestring_id: passengerLineString?.id ?? null,
        is_match: comparison.is_match,
        status: comparison.status,
        failure_reason: comparison.failure_reason,
        overlap_percentage: comparison.overlap_percentage,
        metros_ruta_pasajero: comparison.metros_ruta_pasajero,
        metros_coincidentes: comparison.metros_coincidentes,
        metros_ruta_conductor: comparison.metros_ruta_conductor,
        buffer_meters_used: comparison.buffer_meters_used,
        min_overlap_pct_used: comparison.min_overlap_pct_used,
        pasillo_geojson: comparison.pasillo_geojson
          ? JSON.stringify(comparison.pasillo_geojson)
          : null,
        tramo_coincidente_geojson: comparison.tramo_coincidente_geojson
          ? JSON.stringify(comparison.tramo_coincidente_geojson)
          : null,
      },
    });

    matches.push({
      ...savedMatch,
      pasillo_geojson: comparison.pasillo_geojson,
      tramo_coincidente_geojson: comparison.tramo_coincidente_geojson,
    });
  }

  const { validationStatus, summaryNotes } = summarizeValidationStatus(
    matches,
    driverLineString,
    config,
  );

  return {
    trayectoId,
    configUsed: config,
    driverLineString,
    matches,
    validationStatus,
    summaryNotes,
  };
}

function summarizeValidationStatus(matches, driverLineString, config) {
  if (!matches || matches.length === 0) {
    return {
      validationStatus: driverLineString
        ? SPATIAL_CAE_STATUS.OK
        : SPATIAL_CAE_STATUS.NO_DATA,
      summaryNotes: driverLineString
        ? "Trayecto sin pasajeros activos para comparar"
        : "Sin datos GPS suficientes del conductor",
    };
  }

  const failedMatches = matches.filter((m) => !m.is_match);
  if (failedMatches.length === 0) {
    return {
      validationStatus: SPATIAL_CAE_STATUS.OK,
      summaryNotes: `Todos los pasajeros (${matches.length}) coinciden espacialmente con la ruta del conductor`,
    };
  }

  const allInsufficient = failedMatches.every(
    (m) => m.status === SPATIAL_MATCH_STATUS.INSUFFICIENT_DATA,
  );
  const requireMatch = Boolean(config?.spatial_cae_require_match);

  let validationStatus;
  if (requireMatch) {
    validationStatus = SPATIAL_CAE_STATUS.FAILED;
  } else if (allInsufficient && failedMatches.length === matches.length) {
    validationStatus = SPATIAL_CAE_STATUS.NO_DATA;
  } else {
    validationStatus = SPATIAL_CAE_STATUS.WARNING;
  }

  const notes = failedMatches
    .map(
      (m) =>
        `Pasajero ${m.pasajero_id}: [${m.status}] ${m.failure_reason || "Sin coincidencia"} (${m.overlap_percentage}%)`,
    )
    .join(" | ");

  return {
    validationStatus,
    summaryNotes: notes,
  };
}

export const TrajectoryLineStringService = {
  deduplicateConsecutivePoints,
  buildUserTrackPoints,
  computeMetricProjectionOrigin,
  projectPointsToLocalMeters,
  unprojectGeoJsonToWgs84,
  computeMetricGeoJsonLength,
  buildLineStringArtifacts,
  saveLineString,
  compararRecorridosLineString,
  processTrayectoSpatialComparison,
  summarizeValidationStatus,
};

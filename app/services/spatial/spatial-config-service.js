import { prisma } from "../../database.js";
import { SpatialSchema } from "../../schemas/spatial.js";

const CACHE_TTL_MS = 30_000;

export const SPATIAL_CONFIG_DEFINITIONS = Object.freeze({
  spatial_buffer_meters: {
    envVar: "SPATIAL_BUFFER_METERS",
    defaultValue: "50",
    valueType: "number",
    description:
      "Radio en metros del pasillo (ST_Buffer) alrededor del LineString del conductor",
  },
  spatial_min_overlap_percentage: {
    envVar: "SPATIAL_MIN_OVERLAP_PCT",
    defaultValue: "70",
    valueType: "number",
    description:
      "Porcentaje mínimo (0-100) del LineString del pasajero que debe discurrir dentro del pasillo del conductor",
  },
  spatial_min_points: {
    envVar: "SPATIAL_MIN_POINTS",
    defaultValue: "2",
    valueType: "number",
    description:
      "Número mínimo de puntos GPS distintos requeridos para construir un LineString válido",
  },
  spatial_min_shared_distance_meters: {
    envVar: "SPATIAL_MIN_SHARED_DISTANCE_METERS",
    defaultValue: "50",
    valueType: "number",
    description:
      "Distancia mínima coincidente en metros para evitar falsos positivos en trayectos estáticos o muy cortos",
  },
  spatial_cae_require_match: {
    envVar: "SPATIAL_CAE_REQUIRE_MATCH",
    defaultValue: "false",
    valueType: "boolean",
    description:
      "Si es true, solo los pasajeros con coincidencia espacial MATCHED computan en km_with_company del CAE",
  },
});

let cachedEntry = null;

function parseConfigValue(rawValue, valueType) {
  if (rawValue === null || rawValue === undefined) return null;
  if (valueType === "boolean") {
    if (typeof rawValue === "boolean") return rawValue;
    const normalized = String(rawValue).trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
    return null;
  }
  const num = Number(rawValue);
  return Number.isFinite(num) ? num : null;
}

function resolveEnvOrDefault(key) {
  const def = SPATIAL_CONFIG_DEFINITIONS[key];
  const envRaw = process.env[def.envVar];
  const envParsed =
    envRaw !== undefined && String(envRaw).trim() !== ""
      ? parseConfigValue(envRaw, def.valueType)
      : null;

  if (envParsed !== null) {
    return {
      value: envParsed,
      rawValue: String(envParsed),
      source: "env",
    };
  }

  const defParsed = parseConfigValue(def.defaultValue, def.valueType);
  return {
    value: defParsed,
    rawValue: def.defaultValue,
    source: "default",
  };
}

function invalidateCache() {
  cachedEntry = null;
}

/**
 * Inicializa la tabla spatial_config sin sobrescribir cambios previos del Admin.
 */
async function seedSpatialConfig(prismaClient = prisma) {
  for (const [config_key, def] of Object.entries(SPATIAL_CONFIG_DEFINITIONS)) {
    const initial = resolveEnvOrDefault(config_key);
    await prismaClient.spatialConfig.upsert({
      where: { config_key },
      update: {},
      create: {
        config_key,
        value: initial.rawValue,
        value_type: def.valueType,
        description: def.description,
      },
    });
  }
}

/**
 * Resuelve la configuración espacial efectiva (BD Admin -> variables .env -> defaults).
 */
async function getSpatialConfigDetails({
  bypassCache = false,
  prismaClient = prisma,
} = {}) {
  const now = Date.now();
  if (
    !bypassCache &&
    prismaClient === prisma &&
    cachedEntry &&
    now - cachedEntry.timestamp < CACHE_TTL_MS
  ) {
    return cachedEntry.data;
  }

  let rows = [];
  try {
    rows = await prismaClient.spatialConfig.findMany();
  } catch (error) {
    console.warn(
      "[SpatialConfig] No se pudo leer spatial_config de BD, usando .env/defaults:",
      error?.message ?? error,
    );
  }

  const rowsMap = new Map(rows.map((r) => [r.config_key, r]));
  const values = {};
  const items = [];

  for (const [key, def] of Object.entries(SPATIAL_CONFIG_DEFINITIONS)) {
    const dbRow = rowsMap.get(key);
    const dbParsed = dbRow ? parseConfigValue(dbRow.value, def.valueType) : null;

    if (dbParsed !== null) {
      values[key] = dbParsed;
      items.push({
        config_key: key,
        value: dbParsed,
        value_type: def.valueType,
        source: "db",
        description: dbRow.description ?? def.description,
        updated_at: dbRow.updated_at ?? null,
      });
    } else {
      const fallback = resolveEnvOrDefault(key);
      values[key] = fallback.value;
      items.push({
        config_key: key,
        value: fallback.value,
        value_type: def.valueType,
        source: fallback.source,
        description: def.description,
        updated_at: null,
      });
    }
  }

  const result = { values, items };

  if (prismaClient === prisma) {
    cachedEntry = { timestamp: now, data: result };
  }

  return result;
}

async function getSpatialConfig(options = {}) {
  const { values } = await getSpatialConfigDetails(options);
  return values;
}

/**
 * Actualiza uno o más parámetros espaciales en BD (solo Admin) e invalida caché.
 */
async function updateSpatialConfig(updates, { prismaClient = prisma } = {}) {
  const validation = SpatialSchema.validateUpdateSpatialConfig(updates);
  if (!validation.success) {
    const err = new Error(validation.error.issues.map((i) => i.message).join("; "));
    err.statusCode = 400;
    throw err;
  }

  const validUpdates = validation.data;
  for (const [config_key, val] of Object.entries(validUpdates)) {
    const def = SPATIAL_CONFIG_DEFINITIONS[config_key];
    await prismaClient.spatialConfig.upsert({
      where: { config_key },
      update: {
        value: String(val),
        value_type: def.valueType,
      },
      create: {
        config_key,
        value: String(val),
        value_type: def.valueType,
        description: def.description,
      },
    });
  }

  invalidateCache();
  return getSpatialConfigDetails({ bypassCache: true, prismaClient });
}

export const SpatialConfigService = {
  SPATIAL_CONFIG_DEFINITIONS,
  seedSpatialConfig,
  getSpatialConfig,
  getSpatialConfigDetails,
  updateSpatialConfig,
  invalidateCache,
  parseConfigValue,
};

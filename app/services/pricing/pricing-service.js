/**
 * Servicio de precios de trayectos.
 *
 * Marco legal (España): Ley 9/2025 de Movilidad Sostenible + art. 101 LOTT.
 * El carpooling es transporte privado particular siempre que el conductor solo
 * comparta gastos y NO obtenga beneficio. Por tanto, lo que el conductor puede
 * recaudar en total (precio_conductor × plazas ofertadas) nunca debe superar el
 * coste estimado del trayecto (combustible + desgaste).
 *
 * Referencia de mercado: BlaBlaCar recomienda ~0,05 €/km por plaza, con una
 * ligera rebaja en trayectos largos.
 *
 * Todas las magnitudes "por km" son por plaza salvo las del coste del vehículo.
 */
import { OilPriceProvider } from "../../providers/precio-oil.js";

function envFloat(name, fallback) {
  const value = parseFloat(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

export const PRICING_CONFIG = Object.freeze({
  // Rango técnico por plaza (€/km)
  EUR_PER_KM_MIN: envFloat("PRICE_EUR_KM_MIN", 0.03),
  EUR_PER_KM_RECOMMENDED: envFloat("PRICE_EUR_KM_RECOMMENDED", 0.05),
  EUR_PER_KM_MAX: envFloat("PRICE_EUR_KM_MAX", 0.07),
  // Rebaja del precio recomendado para los km que exceden el umbral
  LONG_TRIP_THRESHOLD_KM: envFloat("PRICE_LONG_TRIP_THRESHOLD_KM", 400),
  LONG_TRIP_FACTOR: envFloat("PRICE_LONG_TRIP_FACTOR", 0.9),
  // Coste del vehículo
  FUEL_CONSUMPTION_L_100KM: envFloat("FUEL_CONSUMPTION_L_100KM", 6.5),
  FUEL_PRICE_FALLBACK_EUR_L: envFloat("FUEL_PRICE_FALLBACK_EUR_L", 1.5),
  WEAR_EUR_KM: envFloat("VEHICLE_WEAR_EUR_KM", 0.05),
  // Caché del precio de combustible por provincia
  FUEL_CACHE_TTL_MS: envFloat("FUEL_PRICE_CACHE_TTL_MS", 6 * 60 * 60 * 1000),
});

// Precio de combustible plausible (€/L); fuera de este rango se usa el fallback
const FUEL_PRICE_SANE_MIN = 0.5;
const FUEL_PRICE_SANE_MAX = 3;

const round2 = (n) => Math.round(n * 100) / 100;
const floor2 = (n) => Math.floor(n * 100 + 1e-9) / 100;
const ceil2 = (n) => Math.ceil(n * 100 - 1e-9) / 100;

const fuelCache = new Map();

/**
 * Precio medio del gasóleo en la provincia (€/L), con caché y fallback.
 * Se usa gasóleo por ser el combustible más barato: da un tope conservador.
 */
async function obtenerPrecioCombustible(provincia, cfg = PRICING_CONFIG) {
  const fallback = {
    precioLitro: cfg.FUEL_PRICE_FALLBACK_EUR_L,
    fuente: "fallback",
  };
  if (!provincia) return fallback;

  const key = String(provincia).trim().toUpperCase();
  const cached = fuelCache.get(key);
  if (cached && Date.now() - cached.at < cfg.FUEL_CACHE_TTL_MS) {
    return cached.value;
  }

  try {
    const precio =
      await OilPriceProvider.getGasoilAveragePriceByProvinciaNombre(provincia);
    if (
      !Number.isFinite(precio) ||
      precio < FUEL_PRICE_SANE_MIN ||
      precio > FUEL_PRICE_SANE_MAX
    ) {
      throw new Error(`Precio de combustible no plausible: ${precio}`);
    }
    const value = { precioLitro: precio, fuente: "provincia", provincia };
    fuelCache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    console.warn(
      `[pricing] No se pudo obtener el precio de combustible para ${provincia}, usando fallback:`,
      e?.message ?? e,
    );
    return fallback;
  }
}

/**
 * Calcula el rango de precio por plaza permitido para un trayecto.
 * Función pura: no hace llamadas externas.
 *
 * @param {object} p
 * @param {number} p.distanceKm  Distancia del trayecto
 * @param {number} p.plazas      Plazas ofertadas a pasajeros
 * @param {number} p.precioLitro Precio del combustible (€/L)
 * @returns {{distanceKm:number, plazas:number, coste:object, min:number, recomendado:number, max:number, maxLegalPorPlaza:number, limitadoPorLey:boolean}}
 */
function calcularRangoPrecio({ distanceKm, plazas, precioLitro }, cfg = PRICING_CONFIG) {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
    throw new Error("distanceKm debe ser un número positivo");
  }
  if (!Number.isInteger(plazas) || plazas < 1) {
    throw new Error("plazas debe ser un entero >= 1");
  }

  const litro = Number.isFinite(precioLitro) && precioLitro > 0
    ? precioLitro
    : cfg.FUEL_PRICE_FALLBACK_EUR_L;

  // Coste total del vehículo para el trayecto
  const combustible = (distanceKm * cfg.FUEL_CONSUMPTION_L_100KM * litro) / 100;
  const desgaste = distanceKm * cfg.WEAR_EUR_KM;
  const costeTotal = combustible + desgaste;

  // Tope legal: lo recaudado por todas las plazas no puede superar el coste
  const maxLegalPorPlaza = floor2(costeTotal / plazas);
  const maxTecnico = floor2(distanceKm * cfg.EUR_PER_KM_MAX);
  const max = Math.min(maxTecnico, maxLegalPorPlaza);

  const min = Math.min(ceil2(distanceKm * cfg.EUR_PER_KM_MIN), max);

  const kmNormales = Math.min(distanceKm, cfg.LONG_TRIP_THRESHOLD_KM);
  const kmLargos = Math.max(0, distanceKm - cfg.LONG_TRIP_THRESHOLD_KM);
  const recomendadoBruto =
    kmNormales * cfg.EUR_PER_KM_RECOMMENDED +
    kmLargos * cfg.EUR_PER_KM_RECOMMENDED * cfg.LONG_TRIP_FACTOR;
  const recomendado = Math.min(Math.max(round2(recomendadoBruto), min), max);

  return {
    distanceKm: round2(distanceKm),
    plazas,
    coste: {
      precioLitro: round2(litro * 1000) / 1000,
      consumoL100km: cfg.FUEL_CONSUMPTION_L_100KM,
      combustible: round2(combustible),
      desgaste: round2(desgaste),
      total: round2(costeTotal),
    },
    min,
    recomendado,
    max,
    maxLegalPorPlaza,
    limitadoPorLey: maxLegalPorPlaza < maxTecnico,
  };
}

/**
 * Valida el precio por plaza propuesto por el conductor contra un rango.
 * @returns {string|null} Mensaje de error, o null si es válido.
 */
function validarPrecio(precio, rango) {
  if (precio >= rango.min && precio <= rango.max) return null;

  const base = `El precio ${precio}€ por plaza no es válido para un trayecto de ${rango.distanceKm} km con ${rango.plazas} plaza(s). Precio aceptable entre ${rango.min}€ y ${rango.max}€ (recomendado ${rango.recomendado}€).`;
  if (precio > rango.max && rango.limitadoPorLey) {
    return `${base} El coste estimado del trayecto es ${rango.coste.total}€ y, por ley, lo recaudado entre todas las plazas no puede superarlo (compartir gastos sin ánimo de lucro).`;
  }
  return base;
}

/**
 * Obtiene el precio de combustible de la provincia y calcula el rango.
 */
async function calcularRangoPrecioTrayecto({ distanceKm, plazas, provincia }) {
  const combustible = await obtenerPrecioCombustible(provincia);
  const rango = calcularRangoPrecio({
    distanceKm,
    plazas,
    precioLitro: combustible.precioLitro,
  });
  rango.coste.fuentePrecioCombustible = combustible.fuente;
  if (combustible.provincia) rango.coste.provincia = combustible.provincia;
  return rango;
}

export const PricingService = {
  calcularRangoPrecio,
  calcularRangoPrecioTrayecto,
  validarPrecio,
  obtenerPrecioCombustible,
  _clearCache: () => fuelCache.clear(),
};

import { prisma } from "../../database.js";
import { TRAYECTO_INACTIVE_STATUSES } from "../../constants/statuses.js";

/**
 * Viajes de un evento para el widget que la organización inserta en su web.
 *
 * La respuesta ya sale con la forma mínima: sin conductor, pasajeros, vehículo,
 * polilínea ni dirección completa. El origen suele ser la casa del conductor,
 * así que solo se devuelve la localidad.
 */

export const EMBED_MAX_LIMIT = 50;
export const EMBED_DEFAULT_LIMIT = 6;
// Distancia al recinto por debajo de la cual un extremo del viaje "es" el evento
const RADIO_EVENTO_KM = 2;

const PAISES = new Set([
  "espana",
  "spain",
  "portugal",
  "francia",
  "france",
  "andorra",
  "italia",
  "italy",
]);
const PREFIJO_VIA =
  /^(c\/|calle|avda\.?|av\.?|avenida|plaza|pza\.?|paseo|p\.º|camino|carretera|ctra\.?|travesia|ronda|glorieta|urbanizacion|urb\.?|pasaje|callejon|cuesta|via|rua|carrer|passeig|placa)\b/i;

function sinTildes(texto) {
  return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function esVia(parte) {
  return PREFIJO_VIA.test(sinTildes(parte).toLowerCase());
}

/**
 * Localidad a partir de una dirección de texto libre (normalmente de Google Places):
 *  "Calle de Alcalá, 45, 28014 Madrid, España" → "Madrid"
 *  "Puerta del Sol, Madrid"                    → "Madrid"
 *  "Calle Mayor 5"                             → null (nunca se devuelve una calle)
 */
export function extraerLocalidad(direccion) {
  if (!direccion || typeof direccion !== "string") return null;
  const partes = direccion
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  while (partes.length > 1 && PAISES.has(sinTildes(partes.at(-1)).toLowerCase())) {
    partes.pop();
  }
  if (partes.length === 0) return null;

  // Con código postal: lo que lo acompaña es la localidad ("28014 Madrid")
  for (let i = partes.length - 1; i >= 0; i -= 1) {
    if (/\b\d{5}\b/.test(partes[i])) {
      const localidad = partes[i].replace(/\b\d{5}\b/, "").trim();
      if (localidad && !/\d/.test(localidad) && !esVia(localidad)) return localidad;
    }
  }

  // Sin código postal: la última parte sin números que no sea una calle
  for (let i = partes.length - 1; i >= 0; i -= 1) {
    const parte = partes[i];
    if (/\d/.test(parte) || esVia(parte)) continue;
    if (partes.length > 1 && i === 0) break; // la primera parte de varias suele ser la vía
    return parte;
  }
  return null;
}

function distanciaKm(lat1, lng1, lat2, lng2) {
  const rad = (g) => (g * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** "ida" si el viaje termina en el recinto, "vuelta" si sale de él; si no, "otro". */
export function clasificarSentido(trayecto, eventoLat, eventoLng) {
  if (eventoLat == null || eventoLng == null) return "otro";
  const cerca = (lat, lng) =>
    lat != null && lng != null && distanciaKm(lat, lng, eventoLat, eventoLng) <= RADIO_EVENTO_KM;
  if (cerca(trayecto.destino_lat, trayecto.destino_lng)) return "ida";
  if (cerca(trayecto.origen_lat, trayecto.origen_lng)) return "vuelta";
  return "otro";
}

export function aTrayectoEmbed(trayecto, eventoLat, eventoLng) {
  return {
    id: trayecto.id,
    hora: trayecto.hora,
    plazas: trayecto.plazas,
    disponible: Math.max(0, trayecto.disponible ?? 0),
    precio: trayecto.precio,
    origen_localidad: extraerLocalidad(trayecto.origen),
    destino_localidad: extraerLocalidad(trayecto.destino),
    sentido: clasificarSentido(trayecto, eventoLat, eventoLng),
  };
}

function numeroOpcional(valor) {
  if (valor === undefined || valor === null || valor === "") return null;
  const n = Number(valor);
  return Number.isFinite(n) ? n : null;
}

/**
 * Próximos viajes activos del evento (públicos o privados: el acceso ya lo ha
 * decidido quien llama, con la clave interna).
 */
export async function obtenerTrayectosEmbed(
  eventoId,
  { lat, lng, limit } = {},
  prismaClient = prisma,
) {
  const eventoLat = numeroOpcional(lat);
  const eventoLng = numeroOpcional(lng);
  const take = Math.min(
    EMBED_MAX_LIMIT,
    Math.max(1, Math.trunc(numeroOpcional(limit) ?? EMBED_DEFAULT_LIMIT)),
  );

  const where = {
    evento_id: String(eventoId),
    status: { notIn: TRAYECTO_INACTIVE_STATUSES },
    hora: { gte: new Date() },
  };

  const [rows, agregados] = await Promise.all([
    prismaClient.trayecto.findMany({
      where,
      orderBy: { hora: "asc" },
      take,
      select: {
        id: true,
        hora: true,
        plazas: true,
        disponible: true,
        precio: true,
        origen: true,
        destino: true,
        origen_lat: true,
        origen_lng: true,
        destino_lat: true,
        destino_lng: true,
      },
    }),
    prismaClient.trayecto.aggregate({
      where,
      _count: { _all: true },
      _sum: { disponible: true },
    }),
  ]);

  return {
    totales: {
      viajes: agregados._count?._all ?? rows.length,
      plazas_libres: Math.max(0, agregados._sum?.disponible ?? 0),
    },
    trayectos: rows.map((t) => aTrayectoEmbed(t, eventoLat, eventoLng)),
  };
}

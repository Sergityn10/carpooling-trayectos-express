/**
 * Vista pública (modo invitado) de los trayectos.
 *
 * Un invitado es una petición sin sesión válida (req.user no resuelto por
 * tryAuthenticate). Puede consultar información de trayectos, pero NUNCA
 * datos personales: ni del conductor, ni de los pasajeros, ni comentarios.
 *
 * El middleware intercepta res.json y, solo para invitados, elimina de forma
 * recursiva los campos personales de la respuesta, estén donde estén
 * (objeto raíz, `data`, `trayectos`, arrays anidados...). Así no hay que
 * repetir comprobaciones en cada controlador y un campo nuevo añadido a un
 * objeto anidado sigue protegido si usa uno de estos nombres.
 */

// Campos que identifican o describen a una persona, o datos internos del conductor.
const PERSONAL_KEYS = new Set([
  "conductor", // UUID del conductor, su nombre o el objeto { id, nombre, avatar, rating }
  "conductor_id",
  "conductor_nombre",
  "conductor_email",
  "img_perfil",
  "avatar",
  "email",
  "user_id",
  "user_id_commentator",
  "user_id_trayect",
  "id_reserva",
  "vehiculo_id",
  "precio_conductor",
  "id_organization",
  "driverPreferences",
  "valorado",
  "notified_15min",
]);

// Listas con información de personas: el invitado las recibe vacías.
const EMPTIED_LIST_KEYS = new Set(["pasajeros", "eventos", "comentarios"]);

function stripPersonalData(value) {
  if (Array.isArray(value)) {
    return value.map(stripPersonalData);
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }

  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (PERSONAL_KEYS.has(key)) continue;
    if (EMPTIED_LIST_KEYS.has(key) && Array.isArray(child)) {
      result[key] = [];
      continue;
    }
    result[key] = stripPersonalData(child);
  }
  return result;
}

function isGuestRequest(req) {
  return !req.user;
}

/**
 * Debe ir DESPUÉS de tryAuthenticate.
 */
function guestPublicView(req, res, next) {
  req.isGuest = isGuestRequest(req);
  if (!req.isGuest) return next();

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    // Los errores se devuelven tal cual (no contienen datos de trayectos).
    if (res.statusCode >= 400) return originalJson(body);
    // Normaliza a JSON plano (Date, Decimal, BigInt vía toJSON) antes de filtrar.
    const plain = body === undefined ? body : JSON.parse(JSON.stringify(body));
    return originalJson(stripPersonalData(plain));
  };
  next();
}

export { guestPublicView, stripPersonalData, isGuestRequest, PERSONAL_KEYS };

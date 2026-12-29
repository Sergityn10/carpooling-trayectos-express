import { prisma } from "../database.js";
import { RESERVA_STATUS, TRAYECTO_STATUS } from "../constants/statuses.js";
import { RoutingEngine } from "../services/routing/routing-engine.js";
import {
  PAYMENT_STATUS,
  PAYMENT_STATUS_VALUES,
} from "../constants/payment-status.js";
import {
  applyPaymentStatus,
  cancelReservaAndReleaseSeat,
  expirePendingCheckout,
} from "../services/reservaPagoService.js";

async function handleUserDeleted(data) {
  console.log(
    `[EventConsumer] user.deleted - Payload completo:`,
    JSON.stringify(data, null, 2),
  );

  const { user_id } = data;
  if (!user_id) {
    console.log(
      `[EventConsumer] user.deleted - ✗ No se encontró user_id en el payload`,
    );
    return;
  }

  console.log(`[EventConsumer] user.deleted - Procesando usuario ${user_id}`);

  const userStr = String(user_id);

  let reservas;
  try {
    reservas = await prisma.reserva.findMany({
      where: { user_id: userStr, status: RESERVA_STATUS.PENDING },
      select: { id_reserva: true, id_trayecto: true },
    });
    console.log(
      `[EventConsumer] user.deleted - ${reservas.length} reservas pending encontradas`,
    );
  } catch (error) {
    console.error(
      `[EventConsumer] user.deleted - ✗ Error al buscar reservas:`,
      error?.message ?? error,
    );
    return;
  }

  for (const reserva of reservas) {
    try {
      await prisma.$transaction([
        prisma.reserva.update({
          where: { id_reserva: reserva.id_reserva },
          data: { status: RESERVA_STATUS.CANCELED },
        }),
        prisma.$executeRawUnsafe(
          "UPDATE trayectos SET disponible = CASE WHEN disponible < plazas THEN disponible + 1 ELSE disponible END WHERE id = ?",
          reserva.id_trayecto,
        ),
      ]);
      console.log(
        `[EventConsumer] user.deleted - ✓ Reserva ${reserva.id_reserva} cancelada y plaza liberada`,
      );
    } catch (error) {
      console.error(
        `[EventConsumer] user.deleted - ✗ Error al cancelar reserva ${reserva.id_reserva}:`,
        error?.message ?? error,
      );
    }
  }

  try {
    const trayectosToCancel = await prisma.trayecto.findMany({
      where: {
        conductor: userStr,
        status: {
          notIn: [TRAYECTO_STATUS.FINALIZADO, TRAYECTO_STATUS.CANCELADO],
        },
      },
      select: { id: true },
    });

    const trayectosResult = await prisma.trayecto.updateMany({
      where: {
        conductor: userStr,
        status: {
          notIn: [TRAYECTO_STATUS.FINALIZADO, TRAYECTO_STATUS.CANCELADO],
        },
      },
      data: { status: TRAYECTO_STATUS.CANCELADO },
    });
    console.log(
      `[EventConsumer] user.deleted - ✓ ${trayectosResult.count} trayectos cancelados`,
    );

    // Desindexar trayectos cancelados del R-Tree en memoria
    for (const t of trayectosToCancel) {
      RoutingEngine.removeTrayecto(t.id);
    }
    console.log(
      `[EventConsumer] user.deleted - ✓ ${trayectosToCancel.length} trayectos desindexados de R-Tree.`,
    );
  } catch (error) {
    console.error(
      `[EventConsumer] user.deleted - ✗ Error al cancelar trayectos:`,
      error?.message ?? error,
    );
  }

  console.log(
    `[EventConsumer] user.deleted - Completado: ${reservas.length} reservas canceladas`,
  );
}

async function handleUserUpdated(data) {
  console.log(
    `[EventConsumer] user.updated - Payload completo:`,
    JSON.stringify(data, null, 2),
  );

  const { user_id } = data;
  if (!user_id) {
    console.log(
      `[EventConsumer] user.updated - ✗ No se encontró user_id en el payload`,
    );
    return;
  }
  console.log(
    `[EventConsumer] user.updated - Recibido para usuario ${user_id} (sin acción requerida)`,
  );
}

async function handleCarDeleted(data) {
  console.log(
    `[EventConsumer] car.deleted - Payload completo:`,
    JSON.stringify(data, null, 2),
  );

  const { car_id } = data;
  if (!car_id) {
    console.log(
      `[EventConsumer] car.deleted - ✗ No se encontró car_id en el payload`,
    );
    return;
  }

  console.log(`[EventConsumer] car.deleted - Procesando coche ${car_id}`);

  let trayectos;
  try {
    trayectos = await prisma.trayecto.findMany({
      where: {
        vehiculo_id: car_id,
        status: {
          notIn: [TRAYECTO_STATUS.FINALIZADO, TRAYECTO_STATUS.CANCELADO],
        },
      },
      select: { id: true },
    });
  } catch (error) {
    console.error(
      `[EventConsumer] car.deleted - ✗ Error al buscar trayectos:`,
      error?.message ?? error,
    );
    return;
  }

  if (trayectos.length === 0) {
    console.log(
      `[EventConsumer] car.deleted - Sin trayectos activos con ese coche`,
    );
    return;
  }

  const trayectoIds = trayectos.map((t) => t.id);
  console.log(
    `[EventConsumer] car.deleted - ${trayectos.length} trayectos a cancelar: ${trayectoIds.join(", ")}`,
  );

  try {
    await prisma.trayecto.updateMany({
      where: { id: { in: trayectoIds } },
      data: { status: TRAYECTO_STATUS.CANCELADO },
    });
    console.log(`[EventConsumer] car.deleted - ✓ Trayectos cancelados`);

    // Desindexar trayectos cancelados del R-Tree en memoria
    for (const id of trayectoIds) {
      RoutingEngine.removeTrayecto(id);
    }
    console.log(
      `[EventConsumer] car.deleted - ✓ ${trayectoIds.length} trayectos desindexados de R-Tree.`,
    );
  } catch (error) {
    console.error(
      `[EventConsumer] car.deleted - ✗ Error al cancelar trayectos:`,
      error?.message ?? error,
    );
  }

  try {
    const reservasResult = await prisma.reserva.updateMany({
      where: {
        id_trayecto: { in: trayectoIds },
        status: RESERVA_STATUS.PENDING,
      },
      data: { status: RESERVA_STATUS.CANCELED },
    });
    console.log(
      `[EventConsumer] car.deleted - ✓ ${reservasResult.count} reservas canceladas`,
    );
  } catch (error) {
    console.error(
      `[EventConsumer] car.deleted - ✗ Error al cancelar reservas:`,
      error?.message ?? error,
    );
  }

  for (const tid of trayectoIds) {
    try {
      await prisma.$executeRawUnsafe(
        "UPDATE trayectos SET disponible = plazas WHERE id = ?",
        tid,
      );
    } catch (error) {
      console.error(
        `[EventConsumer] car.deleted - ✗ Error al resetear disponible de trayecto ${tid}:`,
        error?.message ?? error,
      );
    }
  }

  console.log(
    `[EventConsumer] car.deleted - Completado: ${trayectos.length} trayectos cancelados`,
  );
}

/** Aplica a la reserva el estado de cobro que comunica carpooling-user. */
async function handlePaymentStatus(eventName, data, paymentStatus) {
  const { id_reserva, payment_intent_id } = data ?? {};
  if (!id_reserva) {
    console.log(`[EventConsumer] ${eventName} - sin id_reserva, se ignora`);
    return;
  }
  const result = await applyPaymentStatus({
    idReserva: id_reserva,
    paymentIntentId: payment_intent_id ?? null,
    paymentStatus,
  });
  console.log(
    `[EventConsumer] ${eventName} - reserva ${id_reserva} | pago ${payment_intent_id ?? "?"} | ${paymentStatus}: ${result.applied ? "aplicado" : `sin cambios (${result.reason})`}`,
  );
}

async function handlePaymentIntentCreated(data) {
  // Solo confirma la reserva cuando el checkout se ha completado.
  if (data?.mapped_status !== "completed") return;
  // Las versiones antiguas de carpooling-user no envían payment_status: en ese
  // caso solo se sabe que el dinero está retenido, no cobrado.
  const paymentStatus = PAYMENT_STATUS_VALUES.includes(data.payment_status)
    ? data.payment_status
    : PAYMENT_STATUS.AUTHORIZED;
  await handlePaymentStatus("payment_intent.created", data, paymentStatus);
}

async function handlePaymentIntentCaptured(data) {
  await handlePaymentStatus(
    "payment_intent.captured",
    data,
    PAYMENT_STATUS.CAPTURED,
  );
}

async function handlePaymentIntentSucceeded(data) {
  await handlePaymentStatus(
    "payment_intent.succeeded",
    data,
    PAYMENT_STATUS.CAPTURED,
  );
}

/**
 * Error definitivo al preparar el pago (p. ej. el conductor no puede cobrar).
 * Un rechazo de tarjeta no llega aquí: el pasajero puede reintentarlo.
 */
async function handlePaymentIntentFailed(data) {
  if (!data?.id_reserva) return;
  const reserva = await prisma.reserva.findUnique({
    where: { id_reserva: String(data.id_reserva) },
  });
  if (!reserva || reserva.status !== RESERVA_STATUS.PENDING) return;
  const canceled = await cancelReservaAndReleaseSeat(reserva);
  console.log(
    `[EventConsumer] payment_intent.failed - reserva ${data.id_reserva} ${canceled ? "cancelada" : "sin cambios"}`,
  );
}

async function handlePaymentIntentCanceled(data) {
  await handlePaymentStatus(
    "payment_intent.canceled",
    data,
    data?.mapped_status === "refunded"
      ? PAYMENT_STATUS.REFUNDED
      : PAYMENT_STATUS.CANCELED,
  );
}

async function handleCheckoutSessionExpired(data) {
  if (!data?.id_reserva) return;
  const canceled = await expirePendingCheckout({
    idReserva: data.id_reserva,
    checkoutSessionId: data.checkout_session_id ?? null,
  });
  console.log(
    `[EventConsumer] checkout_session.expired - reserva ${data.id_reserva} ${canceled ? "cancelada" : "sin cambios"}`,
  );
}

async function handlePlatformEventDeleted(data) {
  const { event_id } = data;
  if (!event_id) return;

  console.log(`[EventConsumer] Procesando platform_event.deleted: ${event_id}`);

  const trayectos = await prisma.trayecto.findMany({
    where: {
      evento_id: String(event_id),
      status: {
        notIn: [TRAYECTO_STATUS.FINALIZADO, TRAYECTO_STATUS.CANCELADO],
      },
    },
    select: { id: true },
  });

  if (trayectos.length === 0) {
    console.log(
      "[EventConsumer] platform_event.deleted: sin trayectos activos",
    );
    return;
  }

  const trayectoIds = trayectos.map((t) => t.id);

  await prisma.trayecto.updateMany({
    where: { id: { in: trayectoIds } },
    data: { status: TRAYECTO_STATUS.CANCELADO },
  });

  // Desindexar trayectos cancelados del R-Tree en memoria
  for (const id of trayectoIds) {
    RoutingEngine.removeTrayecto(id);
  }
  console.log(
    `[EventConsumer] platform_event.deleted - ✓ ${trayectoIds.length} trayectos desindexados de R-Tree.`,
  );

  await prisma.reserva.updateMany({
    where: {
      id_trayecto: { in: trayectoIds },
      status: RESERVA_STATUS.PENDING,
    },
    data: { status: RESERVA_STATUS.CANCELED },
  });

  for (const tid of trayectoIds) {
    await prisma.$executeRawUnsafe(
      "UPDATE trayectos SET disponible = plazas WHERE id = ?",
      tid,
    );
  }

  console.log(
    `[EventConsumer] platform_event.deleted procesado: ${trayectos.length} trayectos cancelados`,
  );
}

/**
 * Cambio de visibilidad de un evento de organización (público <-> privado):
 * sincroniza el flag evento_privado de sus trayectos para que las búsquedas
 * generales los incluyan o los oculten.
 */
async function handleEnterpriseServiceEventUpdated(data) {
  const { service_event_id: eventoId, visibility } = data ?? {};
  if (!eventoId || (visibility !== "PUBLIC" && visibility !== "PRIVATE")) return;

  const result = await prisma.trayecto.updateMany({
    where: { evento_id: String(eventoId) },
    data: { evento_privado: visibility === "PRIVATE" },
  });
  console.log(
    `[EventConsumer] enterprise_service_event.updated: ${result.count} trayectos del evento ${eventoId} marcados como ${visibility}`,
  );
}

const EVENT_HANDLERS = {
  "user.deleted": handleUserDeleted,
  "user.updated": handleUserUpdated,
  "car.deleted": handleCarDeleted,
  "payment_intent.created": handlePaymentIntentCreated,
  "payment_intent.captured": handlePaymentIntentCaptured,
  "payment_intent.succeeded": handlePaymentIntentSucceeded,
  "payment_intent.failed": handlePaymentIntentFailed,
  "payment_intent.canceled": handlePaymentIntentCanceled,
  "checkout_session.expired": handleCheckoutSessionExpired,
  "platform_event.deleted": handlePlatformEventDeleted,
  "enterprise_service_event.updated": handleEnterpriseServiceEventUpdated,
};

async function handleEvent(routingKey, message) {
  const timestamp = new Date().toISOString();
  console.log(`[EventConsumer] ========== EVENTO RECIBIDO ==========`);
  console.log(`[EventConsumer] Routing key: ${routingKey}`);
  console.log(`[EventConsumer] Timestamp: ${timestamp}`);
  console.log(
    `[EventConsumer] Mensaje completo:`,
    JSON.stringify(message, null, 2),
  );

  const handler = EVENT_HANDLERS[routingKey];

  if (!handler) {
    console.log(`[EventConsumer] ⚠ Sin handler para evento: ${routingKey}`);
    console.log(`[EventConsumer] ================================`);
    return;
  }

  const data = message?.data ?? message;
  console.log(`[EventConsumer] Iniciando handler para: ${routingKey}`);

  try {
    await handler(data);
    console.log(`[EventConsumer] ✓ Handler completado OK para: ${routingKey}`);
  } catch (error) {
    console.error(
      `[EventConsumer] ✗ ERROR en handler ${routingKey}:`,
      error?.message ?? error,
    );
    console.error(`[EventConsumer] Stack:`, error?.stack ?? "(sin stack)");
  }
  console.log(`[EventConsumer] ================================`);
}

const BIND_PATTERNS = [
  "user.deleted",
  "user.updated",
  "car.deleted",
  "payment_intent.created",
  "payment_intent.captured",
  "payment_intent.succeeded",
  "payment_intent.failed",
  "payment_intent.canceled",
  "checkout_session.expired",
  "platform_event.deleted",
  "enterprise_service_event.updated",
];

export const EventConsumer = {
  handleEvent,
  BIND_PATTERNS,
};

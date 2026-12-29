import { prisma } from "../database.js";
import { RESERVA_STATUS, TRAYECTO_STATUS } from "../constants/statuses.js";
import {
  LIVE_PAYMENT_STATUSES,
  PAYMENT_ISSUE_EVENT,
  PAYMENT_RELEASE_EVENT,
  PAYMENT_STATUS,
} from "../constants/payment-status.js";
import { RabbitMQ } from "../rabbitmq/connection.js";

const MAX_CAS_RETRIES = 3;
const RECONCILE_BATCH = 100;
const UNPAID_RESEND_WINDOW_MS = 48 * 60 * 60 * 1000;

const isLive = (status) => LIVE_PAYMENT_STATUSES.includes(status);
// Un cs_... guardado es provisional: el PaymentIntent aún no existe.
const realPaymentIntentId = (id) =>
  typeof id === "string" && id.startsWith("pi_") ? id : null;

/** Traduce un PaymentIntent de Stripe (latest_charge expandido) a PAYMENT_STATUS. */
export function paymentStatusFromStripe(paymentIntent) {
  switch (paymentIntent?.status) {
    case "requires_capture":
      return PAYMENT_STATUS.AUTHORIZED;
    case "succeeded":
      return paymentIntent.latest_charge?.refunded
        ? PAYMENT_STATUS.REFUNDED
        : PAYMENT_STATUS.CAPTURED;
    case "canceled":
      return PAYMENT_STATUS.CANCELED;
    default:
      return null;
  }
}

/**
 * Decide qué hacer con una reserva ante un cambio en su pago. Función pura.
 *
 * @returns {{ data?: object, releaseSeat?: boolean, issue?: string, reason?: string }}
 *   Sin `data` no hay nada que guardar. `issue` pide aviso a administración.
 */
export function decidePaymentTransition(
  reserva,
  { paymentIntentId = null, paymentStatus },
) {
  const stored = realPaymentIntentId(reserva.stripe_payment_intent_id);
  const incoming = realPaymentIntentId(paymentIntentId);
  const current = reserva.stripe_payment_intent_status ?? null;
  const samePayment = !stored || !incoming || stored === incoming;
  const positive = isLive(paymentStatus);

  if (!samePayment) {
    // Un pago antiguo que se cancela no afecta a la reserva si ya hay otro.
    if (!positive) return { reason: "stale_payment" };
    const hasOtherLivePayment =
      isLive(current) ||
      (current === null && reserva.status === RESERVA_STATUS.COMPLETED);
    if (hasOtherLivePayment) return { reason: "duplicate_payment" };
  } else {
    if (current === PAYMENT_STATUS.REFUNDED) return { reason: "terminal" };
    if (
      current === PAYMENT_STATUS.CANCELED &&
      paymentStatus !== PAYMENT_STATUS.CANCELED
    ) {
      return { reason: "terminal" };
    }
    if (
      current === PAYMENT_STATUS.CAPTURED &&
      [PAYMENT_STATUS.AUTHORIZED, PAYMENT_STATUS.CANCELED].includes(paymentStatus)
    ) {
      return { reason: "out_of_order" };
    }
  }

  const data = {};
  if (current !== paymentStatus) data.stripe_payment_intent_status = paymentStatus;
  if (incoming && incoming !== reserva.stripe_payment_intent_id) {
    data.stripe_payment_intent_id = incoming;
  }

  let releaseSeat = false;
  let issue;
  if (positive) {
    if (reserva.status === RESERVA_STATUS.PENDING) {
      data.status = RESERVA_STATUS.COMPLETED;
    } else if (reserva.status === RESERVA_STATUS.CANCELED) {
      // No se reactiva: la plaza ya se liberó. Administración debe devolverlo.
      issue = "charged_reservation_canceled";
    }
  } else if (reserva.status !== RESERVA_STATUS.CANCELED) {
    const tripStatus = String(reserva.Trayecto?.status ?? "").toLowerCase();
    const tripStarted =
      tripStatus === TRAYECTO_STATUS.EN_CURSO ||
      tripStatus === TRAYECTO_STATUS.FINALIZADO;
    // Con el viaje empezado, una reserva confirmada se conserva: el servicio se
    // prestó y el pago fallido queda como impago.
    if (reserva.status === RESERVA_STATUS.PENDING || !tripStarted) {
      data.status = RESERVA_STATUS.CANCELED;
      releaseSeat = true;
    } else if (paymentStatus === PAYMENT_STATUS.CANCELED) {
      issue = "authorization_expired";
    }
  }

  if (Object.keys(data).length === 0) return { reason: "no_change" };
  return { data, releaseSeat, issue };
}

async function releaseSeat(client, trayectoId) {
  await client.$executeRawUnsafe(
    "UPDATE trayectos SET disponible = CASE WHEN disponible < plazas THEN disponible + 1 ELSE disponible END WHERE id = ?",
    trayectoId,
  );
}

function publishChatLeave(reserva) {
  RabbitMQ.publishEvent("reserva.chat.leave", {
    id_reserva: reserva.id_reserva,
    user_id: reserva.user_id,
    trayecto_id: reserva.id_trayecto,
  });
}

/** Avisa a carpooling-user para que abra una incidencia de pago. */
export function reportPaymentIssue({ type, reserva, paymentIntentId, error }) {
  return RabbitMQ.publishEvent(PAYMENT_ISSUE_EVENT, {
    type,
    id_reserva: reserva.id_reserva,
    id_trayecto: reserva.id_trayecto,
    user_id: reserva.user_id,
    payment_intent_id: paymentIntentId ?? reserva.stripe_payment_intent_id ?? null,
    error: error ?? null,
  });
}

/** Pide a carpooling-user que transfiera al conductor un pago en custodia. */
export function requestEscrowRelease(reserva, paymentIntentId) {
  return RabbitMQ.publishEvent(PAYMENT_RELEASE_EVENT, {
    id_reserva: reserva.id_reserva,
    payment_intent_id: paymentIntentId,
  });
}

/**
 * Cancela una reserva y libera su plaza UNA sola vez, aunque se llame en
 * paralelo (petición del usuario + evento de pago).
 *
 * @returns {Promise<boolean>} true si esta llamada fue la que la canceló.
 */
export async function cancelReservaAndReleaseSeat(reserva, extraData = {}) {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.reserva.updateMany({
      where: {
        id_reserva: reserva.id_reserva,
        status: { not: RESERVA_STATUS.CANCELED },
      },
      data: { ...extraData, status: RESERVA_STATUS.CANCELED },
    });
    if (count === 0) return false;
    await releaseSeat(tx, reserva.id_trayecto);
    return true;
  });
}

/**
 * Aplica un cambio de pago a la reserva. Idempotente y seguro ante eventos
 * repetidos, desordenados o simultáneos: solo escribe si la fila sigue como se
 * leyó y, si no, vuelve a decidir.
 */
export async function applyPaymentStatus({ idReserva, paymentIntentId, paymentStatus }) {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const reserva = await prisma.reserva.findUnique({
      where: { id_reserva: String(idReserva) },
      include: { Trayecto: { select: { status: true } } },
    });
    if (!reserva) return { applied: false, reason: "not_found" };

    const decision = decidePaymentTransition(reserva, {
      paymentIntentId,
      paymentStatus,
    });
    if (!decision.data) {
      if (decision.reason === "duplicate_payment") {
        console.error(
          `[reservaPago] Reserva ${idReserva}: llega el pago ${paymentIntentId} pero ya tiene activo ${reserva.stripe_payment_intent_id}`,
        );
        reportPaymentIssue({
          type: "duplicate_payment",
          reserva,
          paymentIntentId,
          error: `La reserva ya tiene el pago ${reserva.stripe_payment_intent_id}`,
        });
      }
      return { applied: false, reason: decision.reason };
    }

    const updated = await prisma.$transaction(async (tx) => {
      const { count } = await tx.reserva.updateMany({
        where: {
          id_reserva: reserva.id_reserva,
          status: reserva.status,
          stripe_payment_intent_id: reserva.stripe_payment_intent_id,
          stripe_payment_intent_status: reserva.stripe_payment_intent_status,
        },
        data: decision.data,
      });
      if (count === 0) return false;
      if (decision.releaseSeat) await releaseSeat(tx, reserva.id_trayecto);
      return true;
    });
    if (!updated) continue;

    if (decision.releaseSeat) publishChatLeave(reserva);
    if (decision.issue) {
      reportPaymentIssue({ type: decision.issue, reserva, paymentIntentId });
    }
    return { applied: true, data: decision.data };
  }
  throw new Error(`Reserva ${idReserva}: demasiados cambios simultáneos`);
}

/** Checkout caducado sin pagar: cancela la reserva si seguía pendiente. */
export async function expirePendingCheckout({ idReserva, checkoutSessionId }) {
  const reserva = await prisma.reserva.findUnique({
    where: { id_reserva: String(idReserva) },
  });
  if (!reserva || reserva.status !== RESERVA_STATUS.PENDING) return false;
  // Caducó una sesión antigua, pero el pasajero ya abrió otra.
  if (
    checkoutSessionId &&
    reserva.stripe_checkout_session_id &&
    checkoutSessionId !== reserva.stripe_checkout_session_id
  ) {
    return false;
  }
  const canceled = await prisma.$transaction(async (tx) => {
    const { count } = await tx.reserva.updateMany({
      where: {
        id_reserva: reserva.id_reserva,
        status: RESERVA_STATUS.PENDING,
        stripe_checkout_session_id: reserva.stripe_checkout_session_id,
      },
      data: { status: RESERVA_STATUS.CANCELED },
    });
    if (count === 0) return false;
    await releaseSeat(tx, reserva.id_trayecto);
    return true;
  });
  if (canceled) publishChatLeave(reserva);
  return canceled;
}

async function reconcileReserva(stripe, reserva) {
  const expand = ["latest_charge"];
  const paymentIntentId = realPaymentIntentId(reserva.stripe_payment_intent_id);
  let paymentIntent = null;

  if (paymentIntentId && reserva.status === RESERVA_STATUS.COMPLETED) {
    paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand });
  } else if (reserva.stripe_checkout_session_id) {
    // Pendiente: manda la última sesión abierta, no un intento de pago anterior.
    const session = await stripe.checkout.sessions.retrieve(
      reserva.stripe_checkout_session_id,
      { expand: ["payment_intent.latest_charge"] },
    );
    paymentIntent = session.payment_intent;
    if (session.status === "expired" && !paymentStatusFromStripe(paymentIntent)) {
      const canceled = await expirePendingCheckout({
        idReserva: reserva.id_reserva,
        checkoutSessionId: session.id,
      });
      return { applied: canceled };
    }
  } else if (paymentIntentId) {
    paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand });
  }

  const paymentStatus = paymentStatusFromStripe(paymentIntent);
  if (!paymentStatus) return { applied: false, reason: "not_final" };
  return applyPaymentStatus({
    idReserva: reserva.id_reserva,
    paymentIntentId: paymentIntent.id,
    paymentStatus,
  });
}

/**
 * Repite el aviso de los impagos recientes, por si RabbitMQ no estaba disponible
 * cuando se detectaron. carpooling-user ignora los que ya conoce.
 */
async function resendUnpaidTrips(now = Date.now()) {
  const unpaid = await prisma.reserva.findMany({
    where: {
      status: RESERVA_STATUS.COMPLETED,
      stripe_payment_intent_status: PAYMENT_STATUS.CANCELED,
      updated_at: { gte: new Date(now - UNPAID_RESEND_WINDOW_MS) },
    },
  });
  for (const reserva of unpaid) {
    await reportPaymentIssue({ type: "authorization_expired", reserva });
  }
}

/**
 * Compara con Stripe las reservas cuyo cobro no ha terminado y corrige las
 * diferencias (webhook o evento perdido). Solo lee en Stripe: no cobra nada.
 */
export async function reconcileReservaPayments(stripe) {
  const results = { reviewed: 0, corrected: 0, errors: 0 };
  let cursor = "";

  for (;;) {
    const batch = await prisma.reserva.findMany({
      where: {
        id_reserva: { gt: cursor },
        status: { not: RESERVA_STATUS.CANCELED },
        AND: [
          {
            OR: [
              { stripe_payment_intent_status: null },
              { stripe_payment_intent_status: PAYMENT_STATUS.AUTHORIZED },
            ],
          },
          {
            OR: [
              { stripe_checkout_session_id: { not: null } },
              { stripe_payment_intent_id: { not: null } },
            ],
          },
        ],
      },
      orderBy: { id_reserva: "asc" },
      take: RECONCILE_BATCH,
    });

    for (const reserva of batch) {
      results.reviewed++;
      try {
        const { applied } = await reconcileReserva(stripe, reserva);
        if (applied) results.corrected++;
      } catch (error) {
        results.errors++;
        console.error(
          `[reservaPago] Error conciliando la reserva ${reserva.id_reserva}:`,
          error?.message ?? error,
        );
      }
    }

    if (batch.length < RECONCILE_BATCH) break;
    cursor = batch.at(-1).id_reserva;
  }

  await resendUnpaidTrips();
  return results;
}

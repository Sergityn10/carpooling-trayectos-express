/**
 * Estado del COBRO de una reserva (columna reservas.stripe_payment_intent_status).
 * No confundir con reservas.status, donde "completed" solo significa que la
 * reserva está confirmada, no que el dinero se haya cobrado.
 */
export const PAYMENT_STATUS = Object.freeze({
  AUTHORIZED: "authorized", // dinero retenido en la tarjeta, sin cobrar
  CAPTURED: "captured", // cobrado
  CANCELED: "canceled", // retención caducada o anulada: no se cobró
  REFUNDED: "refunded", // cobrado y devuelto
});

export const PAYMENT_STATUS_VALUES = Object.freeze(Object.values(PAYMENT_STATUS));

export const LIVE_PAYMENT_STATUSES = Object.freeze([
  PAYMENT_STATUS.AUTHORIZED,
  PAYMENT_STATUS.CAPTURED,
]);

/** Evento con el que se avisa a carpooling-user de un problema de cobro. */
export const PAYMENT_ISSUE_EVENT = "reserva.payment.issue";
/** Viaje terminado con el pago en custodia: ya se puede pagar al conductor. */
export const PAYMENT_RELEASE_EVENT = "reserva.payment.release";

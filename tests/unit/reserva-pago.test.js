import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../app/database.js";
import { RabbitMQ } from "../../app/rabbitmq/connection.js";
import { EventConsumer } from "../../app/rabbitmq/consumer.js";
import { parseCheckoutResponse } from "../../app/utils/payments-api.js";
import { validateAdminReservaChange } from "../../app/controllers/admin.js";
import {
  applyPaymentStatus,
  cancelReservaAndReleaseSeat,
  decidePaymentTransition,
  expirePendingCheckout,
  paymentStatusFromStripe,
  reconcileReservaPayments,
} from "../../app/services/reservaPagoService.js";

const base = {
  id_reserva: "r1",
  id_trayecto: "t1",
  user_id: "u1",
  status: "completed",
  stripe_payment_intent_id: "pi_1",
  stripe_checkout_session_id: "cs_1",
  stripe_payment_intent_status: "authorized",
  Trayecto: { status: "programado" },
};
const decide = (over, paymentStatus, paymentIntentId = "pi_1") =>
  decidePaymentTransition({ ...base, ...over }, { paymentIntentId, paymentStatus });

describe("decidePaymentTransition", () => {
  it("retener el dinero confirma la reserva sin darla por cobrada", () => {
    const d = decide(
      { status: "pending", stripe_payment_intent_id: "cs_1", stripe_payment_intent_status: null },
      "authorized",
    );
    assert.deepEqual(d.data, {
      stripe_payment_intent_status: "authorized",
      stripe_payment_intent_id: "pi_1",
      status: "completed",
    });
  });

  it("cobrar una reserva ya confirmada actualiza el estado de cobro", () => {
    assert.deepEqual(decide({}, "captured").data, {
      stripe_payment_intent_status: "captured",
    });
  });

  it("si caduca la retención antes del viaje, cancela y libera la plaza", () => {
    for (const status of ["programado", "cancelado"]) {
      const d = decide({ Trayecto: { status } }, "canceled");
      assert.equal(d.data.status, "canceled");
      assert.equal(d.releaseSeat, true);
    }
  });

  it("si caduca con el viaje en curso o finalizado, queda como impago", () => {
    for (const status of ["en curso", "finalizado"]) {
      const d = decide({ Trayecto: { status } }, "canceled");
      assert.deepEqual(d.data, { stripe_payment_intent_status: "canceled" });
      assert.equal(d.releaseSeat, false);
      assert.equal(d.issue, "authorization_expired");
      assert.equal(decide({ Trayecto: { status } }, "refunded").issue, undefined);
    }
  });

  it("ignora eventos desordenados y repetidos", () => {
    const cases = [
      ["captured", "authorized", "out_of_order"],
      ["captured", "canceled", "out_of_order"],
      ["canceled", "authorized", "terminal"],
      ["refunded", "captured", "terminal"],
      ["captured", "captured", "no_change"],
    ];
    for (const [current, incoming, reason] of cases) {
      const d = decide({ stripe_payment_intent_status: current }, incoming);
      assert.equal(d.data, undefined);
      assert.equal(d.reason, reason, `${current} -> ${incoming}`);
    }
  });

  it("la cancelación de un pago antiguo no afecta a la reserva", () => {
    assert.equal(decide({}, "canceled", "pi_viejo").reason, "stale_payment");
  });

  it("detecta un segundo pago con otro activo", () => {
    assert.equal(decide({}, "captured", "pi_2").reason, "duplicate_payment");
  });

  it("acepta el pago de recobro cuando el original se canceló", () => {
    const d = decide(
      { stripe_payment_intent_status: "canceled", Trayecto: { status: "finalizado" } },
      "captured",
      "pi_2",
    );
    assert.deepEqual(d.data, {
      stripe_payment_intent_status: "captured",
      stripe_payment_intent_id: "pi_2",
    });
  });

  it("un pago sobre una reserva cancelada no la reactiva y avisa", () => {
    const d = decide(
      { status: "canceled", stripe_payment_intent_status: null },
      "authorized",
    );
    assert.equal(d.data.status, undefined);
    assert.equal(d.issue, "charged_reservation_canceled");
  });
});

describe("parseCheckoutResponse", () => {
  it("lee el identificador de la sesión en todos los formatos de respuesta", () => {
    const url = "https://checkout.stripe.com/c/pay/cs_1";
    const cases = [
      { id: "cs_1", url, payment_intent: null }, // crear: objeto de Stripe
      { checkout_session: { id: "cs_1", url } }, // reanudar
      { checkout_session_id: "cs_1", checkout_url: url },
    ];
    for (const body of cases) {
      const r = parseCheckoutResponse(body);
      assert.equal(r.checkout_session_id, "cs_1");
      assert.equal(r.checkout_url, url);
      assert.equal(r.payment_intent_id, null);
    }
  });

  it("no confunde otros identificadores con una sesión", () => {
    assert.equal(parseCheckoutResponse({ id: "pi_1" }).checkout_session_id, null);
    assert.equal(parseCheckoutResponse(null).checkout_session_id, null);
    assert.equal(
      parseCheckoutResponse({ id: "cs_1", payment_intent: { id: "pi_1" } }).payment_intent_id,
      "pi_1",
    );
  });
});

describe("paymentStatusFromStripe", () => {
  it("distingue reembolso real de retención liberada", () => {
    const refunded = { latest_charge: { refunded: true } };
    assert.equal(paymentStatusFromStripe({ status: "succeeded", ...refunded }), "refunded");
    assert.equal(paymentStatusFromStripe({ status: "canceled", ...refunded }), "canceled");
    assert.equal(paymentStatusFromStripe({ status: "requires_capture" }), "authorized");
    assert.equal(paymentStatusFromStripe({ status: "processing" }), null);
    assert.equal(paymentStatusFromStripe(null), null);
  });
});

describe("aplicación sobre la base de datos", () => {
  const orig = {};
  let row, seats, events;

  const matches = (where) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === "object" && "not" in v ? row[k] !== v.not : row[k] === v,
    );

  beforeEach(() => {
    row = { ...base };
    seats = 0;
    events = [];
    orig.findUnique = prisma.reserva.findUnique;
    orig.findMany = prisma.reserva.findMany;
    orig.tx = prisma.$transaction;
    orig.publish = RabbitMQ.publishEvent;
    prisma.reserva.findUnique = async () => (row ? { ...row } : null);
    prisma.$transaction = async (fn) =>
      fn({
        reserva: {
          updateMany: async ({ where, data }) => {
            if (!matches(where)) return { count: 0 };
            row = { ...row, ...data };
            return { count: 1 };
          },
        },
        $executeRawUnsafe: async () => {
          seats++;
        },
      });
    RabbitMQ.publishEvent = async (key, data) => {
      events.push({ key, data });
      return true;
    };
  });

  afterEach(() => {
    prisma.reserva.findUnique = orig.findUnique;
    prisma.reserva.findMany = orig.findMany;
    prisma.$transaction = orig.tx;
    RabbitMQ.publishEvent = orig.publish;
  });

  const cancelEvent = (over = {}) =>
    EventConsumer.handleEvent("payment_intent.canceled", {
      data: { id_reserva: "r1", payment_intent_id: "pi_1", mapped_status: "canceled", ...over },
    });

  it("la plaza se libera una vez aunque coincidan usuario y evento", async () => {
    await Promise.all([cancelReservaAndReleaseSeat(row), cancelEvent(), cancelEvent()]);
    assert.equal(row.status, "canceled");
    assert.equal(seats, 1);
  });

  it("vuelve a decidir si la fila cambió entre la lectura y la escritura", async () => {
    let first = true;
    prisma.reserva.findUnique = async () => {
      const snapshot = { ...row };
      if (first) {
        first = false;
        row = { ...row, stripe_payment_intent_status: "captured" };
      }
      return snapshot;
    };
    const r = await applyPaymentStatus({
      idReserva: "r1",
      paymentIntentId: "pi_1",
      paymentStatus: "canceled",
    });
    assert.equal(r.applied, false);
    assert.equal(row.status, "completed");
    assert.equal(seats, 0);
  });

  it("el evento distingue cancelado de reembolsado", async () => {
    row.stripe_payment_intent_status = "captured";
    await cancelEvent({ mapped_status: "refunded" });
    assert.equal(row.stripe_payment_intent_status, "refunded");
    assert.equal(row.status, "canceled");
  });

  it("un evento antiguo sin payment_status se interpreta como retención", async () => {
    Object.assign(row, { status: "pending", stripe_payment_intent_status: null });
    const send = (data) =>
      EventConsumer.handleEvent("payment_intent.created", {
        data: { id_reserva: "r1", payment_intent_id: "pi_1", ...data },
      });
    await send({ mapped_status: "pending" });
    assert.equal(row.status, "pending");
    await send({ mapped_status: "completed" });
    assert.equal(row.status, "completed");
    assert.equal(row.stripe_payment_intent_status, "authorized");
  });

  it("avisa a administración de un cobro sobre reserva cancelada", async () => {
    Object.assign(row, { status: "canceled", stripe_payment_intent_status: null });
    await applyPaymentStatus({ idReserva: "r1", paymentIntentId: "pi_1", paymentStatus: "captured" });
    const issue = events.find((e) => e.key === "reserva.payment.issue");
    assert.equal(issue.data.type, "charged_reservation_canceled");
    assert.equal(row.status, "canceled");
  });

  it("una sesión caducada antigua no cancela si hay otra abierta", async () => {
    Object.assign(row, { status: "pending", stripe_checkout_session_id: "cs_nueva" });
    assert.equal(await expirePendingCheckout({ idReserva: "r1", checkoutSessionId: "cs_1" }), false);
    assert.equal(await expirePendingCheckout({ idReserva: "r1", checkoutSessionId: "cs_nueva" }), true);
    assert.equal(seats, 1);
  });

  it("la conciliación corrige un webhook perdido y sigue si una reserva falla", async () => {
    const bad = { ...base, id_reserva: "r0", stripe_payment_intent_id: "pi_err" };
    prisma.reserva.findMany = async ({ where }) =>
      where.updated_at ? [] : [bad, { ...row }];
    const stripe = {
      paymentIntents: {
        retrieve: async (id) => {
          if (id === "pi_err") throw new Error("boom");
          return { id, status: "canceled" };
        },
      },
    };
    const r = await reconcileReservaPayments(stripe);
    assert.deepEqual(r, { reviewed: 2, corrected: 1, errors: 1 });
    assert.equal(row.stripe_payment_intent_status, "canceled");
    assert.equal(row.status, "canceled");
  });
});

describe("validateAdminReservaChange", () => {
  const check = (over, change) => validateAdminReservaChange({ ...base, ...over }, change);

  it("no permite marcar como completada una reserva sin cobro", () => {
    assert.ok(check({ status: "pending", stripe_payment_intent_status: null }, { status: "completed" }));
  });
  it("no permite cancelar con dinero retenido, cobrado o desconocido", () => {
    for (const s of ["authorized", "captured", null]) {
      assert.ok(check({ stripe_payment_intent_status: s }, { status: "canceled" }));
    }
  });
  it("permite cancelar sin dinero vivo y gestionar reservas gratuitas", () => {
    assert.equal(check({ stripe_payment_intent_status: "refunded" }, { status: "canceled" }), null);
    const free = { stripe_payment_intent_id: null, stripe_checkout_session_id: null, stripe_payment_intent_status: null };
    assert.equal(check(free, { status: "canceled" }), null);
  });
  it("rechaza resultados y estados desconocidos y reactivaciones", () => {
    assert.ok(check({}, { trip_outcome: "no_show" }));
    assert.ok(check({}, { status: "paid" }));
    assert.ok(check({ status: "canceled" }, { status: "pending" }));
  });
});

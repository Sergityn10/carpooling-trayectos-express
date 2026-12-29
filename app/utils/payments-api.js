import dotenv from "dotenv";

dotenv.config();
const USUARIOS_URL = process.env.USUARIOS_URL;

/**
 * Datos del checkout en la respuesta de carpooling-user. Al crear la sesión
 * devuelve el objeto de Stripe, cuyo identificador va en `id`. Sin él, la reserva
 * no se reconocería como de pago y no se cobraría al terminar el viaje.
 */
export function parseCheckoutResponse(body) {
  const session = body?.checkout_session ?? body ?? {};
  const isSessionId = (id) => typeof id === "string" && id.startsWith("cs_");
  const paymentIntent = body?.payment_intent_id ?? session.payment_intent;
  return {
    checkout_session_id:
      body?.checkout_session_id ??
      body?.session_id ??
      (isSessionId(session.id) ? session.id : null),
    checkout_url:
      body?.checkout_url ?? body?.url ?? body?.stripe_url ?? session.url ?? null,
    payment_intent_id: paymentIntent?.id ?? paymentIntent ?? null,
    pricing: body?.pricing ?? null,
  };
}

async function createCheckoutSession(payload, { headers = {} } = {}) {
  if (!USUARIOS_URL) {
    throw new Error("USUARIOS_URL no configurado");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(
      `${USUARIOS_URL}/api/payment/payment-intent/checkout`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );

    clearTimeout(timeout);

    const body = await res.json().catch(() => null);

    if (!res.ok) {
      const msg =
        body?.message ?? body?.error ?? `Error ${res.status} en checkout`;
      throw Object.assign(new Error(msg), { code: body?.errorCode ?? body?.code });
    }

    return parseCheckoutResponse(body);
  } catch (e) {
    clearTimeout(timeout);
    if (e.name === "AbortError") {
      throw new Error("Timeout al crear sesión de checkout");
    }
    throw e;
  }
}

async function resumePaymentSession(payload, { headers = {} } = {}) {
  if (!USUARIOS_URL) {
    throw new Error("USUARIOS_URL no configurado");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(
      `${USUARIOS_URL}/api/payment/payment-intent/resume`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );

    clearTimeout(timeout);

    const body = await res.json().catch(() => null);

    console.log(`[PaymentsAPI] resume response status: ${res.status}`);

    if (!res.ok) {
      const msg =
        body?.message ?? body?.error ?? `Error ${res.status} al reanudar pago`;
      throw Object.assign(new Error(msg), { code: body?.errorCode ?? body?.code });
    }

    return parseCheckoutResponse(body);
  } catch (e) {
    clearTimeout(timeout);
    if (e.name === "AbortError") {
      throw new Error("Timeout al reanudar pago");
    }
    throw e;
  }
}

export const PaymentsAPI = {
  createCheckoutSession,
  resumePaymentSession,
};

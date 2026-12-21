import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  guestPublicView,
  stripPersonalData,
} from "../../app/middleware/guest-public-view.js";
import { utilsAuthentication } from "../../app/utils/authentication.js";

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      return this.json(body);
    },
  };
  return res;
}

function runMiddleware(req, payload, status = 200) {
  const res = mockRes();
  let nextCalled = false;
  guestPublicView(req, res, () => {
    nextCalled = true;
  });
  res.status(status).send(payload);
  return { res, nextCalled };
}

// Respuesta tipo /api/trayecto/search
const searchPayload = {
  data: [
    {
      id: "t1",
      origen: "Madrid",
      destino: "Toledo",
      hora: "2026-12-20T09:00:00.000Z",
      plazas: 4,
      disponible: 2,
      precio: 6.5,
      precio_conductor: 5.2,
      vehiculo_id: "car-1",
      id_organization: "org-1",
      conductor: { id: "u1", nombre: "Ana", avatar: "a.png", rating: 4.8 },
      conductor_id: "u1",
      conductor_nombre: "Ana",
      img_perfil: "a.png",
      encodedPolyline: "abc",
      puntosClave: [{ lat: 1, lng: 2 }],
    },
  ],
  pagination: { page: 1, total: 1 },
};

// Respuesta tipo /api/trayecto/:id/completo
const detailPayload = {
  id: "t1",
  origen: "Madrid",
  destino: "Toledo",
  conductor: "u1",
  conductor_id: "u1",
  valorado: true,
  driverPreferences: { fumar: false },
  pasajeros: [{ id_reserva: "r1", user_id: "u2", status: "confirmed" }],
  eventos: [{ id: "e1", user_id: "u2", lat: 40.1, lng: -3.2 }],
  comentarios: [{ user_id_commentator: "u2", opinion: "Genial", rating: 5 }],
  geometry: { type: "LineString", coordinates: [[1, 2]] },
};

describe("Modo invitado - vista pública de trayectos", () => {
  it("elimina todos los datos del conductor en listados", () => {
    const out = stripPersonalData(searchPayload);
    const t = out.data[0];
    for (const key of [
      "conductor",
      "conductor_id",
      "conductor_nombre",
      "img_perfil",
      "vehiculo_id",
      "precio_conductor",
      "id_organization",
    ]) {
      assert.equal(key in t, false, `no debe exponer ${key}`);
    }
    assert.equal(t.origen, "Madrid");
    assert.equal(t.precio, 6.5);
    assert.equal(t.disponible, 2);
    assert.equal(t.encodedPolyline, "abc");
    assert.deepEqual(out.pagination, { page: 1, total: 1 });
  });

  it("vacía pasajeros, eventos y comentarios en el detalle", () => {
    const out = stripPersonalData(detailPayload);
    assert.deepEqual(out.pasajeros, []);
    assert.deepEqual(out.eventos, []);
    assert.deepEqual(out.comentarios, []);
    assert.equal("valorado" in out, false);
    assert.equal("driverPreferences" in out, false);
    assert.equal("conductor" in out, false);
    assert.deepEqual(out.geometry, detailPayload.geometry);
  });

  it("filtra la respuesta cuando la petición no tiene sesión", () => {
    const req = {};
    const { res, nextCalled } = runMiddleware(req, searchPayload);
    assert.equal(nextCalled, true);
    assert.equal(req.isGuest, true);
    assert.equal(JSON.stringify(res.body).includes("Ana"), false);
    assert.equal(JSON.stringify(res.body).includes("u1"), false);
  });

  it("no toca la respuesta de un usuario autenticado", () => {
    const req = { user: { id: "u9" } };
    const { res } = runMiddleware(req, searchPayload);
    assert.equal(req.isGuest, false);
    assert.deepEqual(res.body, searchPayload);
  });

  it("no altera las respuestas de error", () => {
    const err = { status: "Error", message: "Trayecto no encontrado" };
    const { res } = runMiddleware({}, err, 404);
    assert.deepEqual(res.body, err);
  });
});

describe("Modo invitado - códigos de autenticación", () => {
  it("sin token responde 401 AUTH_REQUIRED", async () => {
    const res = mockRes();
    let nextCalled = false;
    await utilsAuthentication.authenticate(
      { headers: {}, cookies: {} },
      res,
      () => (nextCalled = true),
    );
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, "AUTH_REQUIRED");
  });

  it("con token inválido responde 401 TOKEN_INVALID", async () => {
    const res = mockRes();
    await utilsAuthentication.authenticate(
      { headers: { authorization: "Bearer null" }, cookies: {} },
      res,
      () => {},
    );
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, "TOKEN_INVALID");
  });

  it("tryAuthenticate deja pasar al invitado sin req.user", async () => {
    const req = { headers: {}, cookies: {} };
    let nextCalled = false;
    await utilsAuthentication.tryAuthenticate(req, mockRes(), () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.equal(req.user, undefined);
  });
});

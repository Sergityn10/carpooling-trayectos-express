import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../app/database.js";
import { UsersAPI } from "../../app/utils/users-api.js";
import { TrayectosController } from "../../app/controllers/trayectos.js";
import { EventConsumer } from "../../app/rabbitmq/consumer.js";

const EVENTO_ID = "11111111-aaaa-bbbb-cccc-000000000001";

function mockRes() {
  const r = { statusCode: null, body: null };
  r.status = (c) => {
    r.statusCode = c;
    return r;
  };
  r.send = (b) => {
    r.body = b;
    return r;
  };
  r.json = r.send;
  return r;
}

describe("Trayectos de eventos privados", () => {
  const orig = {};
  let fetchCalls;

  beforeEach(() => {
    orig.findFirst = prisma.trayecto.findFirst;
    orig.findMany = prisma.trayecto.findMany;
    orig.updateMany = prisma.trayecto.updateMany;
    orig.fetchEventoInfo = UsersAPI.fetchEventoInfo;
    orig.fetchUsersByIds = UsersAPI.fetchUsersByIds;

    fetchCalls = [];
    prisma.trayecto.findMany = async () => [];
    UsersAPI.fetchUsersByIds = async () => [];
    UsersAPI.fetchEventoInfo = async (id, opts) => {
      fetchCalls.push({ id, opts });
      return null;
    };
  });

  afterEach(() => {
    prisma.trayecto.findFirst = orig.findFirst;
    prisma.trayecto.findMany = orig.findMany;
    prisma.trayecto.updateMany = orig.updateMany;
    UsersAPI.fetchEventoInfo = orig.fetchEventoInfo;
    UsersAPI.fetchUsersByIds = orig.fetchUsersByIds;
  });

  after(async () => {
    await prisma.$disconnect().catch(() => {});
  });

  it("evento sin trayectos privados: lista sin consultar al servicio de usuarios", async () => {
    prisma.trayecto.findFirst = async () => null;
    const res = mockRes();
    await TrayectosController.obtenerTrayectosPorEvento(
      { params: { eventoId: EVENTO_ID }, query: {}, headers: {}, cookies: {} },
      res,
    );
    assert.notEqual(res.statusCode, 404);
    assert.equal(fetchCalls.length, 0);
  });

  it("evento privado sin sesión: 404 y no se consulta al servicio de usuarios", async () => {
    prisma.trayecto.findFirst = async () => ({ id: "t-1" });
    const res = mockRes();
    await TrayectosController.obtenerTrayectosPorEvento(
      { params: { eventoId: EVENTO_ID }, query: {}, headers: {}, cookies: {} },
      res,
    );
    assert.equal(res.statusCode, 404);
    assert.equal(fetchCalls.length, 0);
  });

  it("evento privado con sesión sin acceso: 404", async () => {
    prisma.trayecto.findFirst = async () => ({ id: "t-1" });
    const res = mockRes();
    await TrayectosController.buscarTrayectosPorEvento(
      {
        params: { eventoId: EVENTO_ID },
        query: { lat: "40.4", lng: "-3.7" },
        headers: { authorization: "Bearer token-usuario" },
        cookies: {},
      },
      res,
    );
    assert.equal(res.statusCode, 404);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].opts.headers.Authorization, "Bearer token-usuario");
  });

  it("evento privado con sesión de participante: se listan sus trayectos", async () => {
    prisma.trayecto.findFirst = async () => ({ id: "t-1" });
    UsersAPI.fetchEventoInfo = async () => ({
      event: { id: EVENTO_ID, visibility: "PRIVATE" },
    });
    const res = mockRes();
    await TrayectosController.obtenerTrayectosPorEvento(
      {
        params: { eventoId: EVENTO_ID },
        query: {},
        headers: { authorization: "Bearer token-invitado" },
        cookies: {},
      },
      res,
    );
    assert.notEqual(res.statusCode, 404);
  });

  it("listado general de trayectos excluye los de eventos privados", async () => {
    let where = null;
    prisma.trayecto.findMany = async (args) => {
      where ??= args?.where ?? null;
      return [];
    };
    const res = mockRes();
    await TrayectosController.obtenerTrayectos(
      { query: {}, headers: {}, cookies: {} },
      res,
    );
    assert.equal(where.evento_privado, false);
  });

  it("consumer: cambio de visibilidad sincroniza evento_privado de sus trayectos", async () => {
    const calls = [];
    prisma.trayecto.updateMany = async (args) => {
      calls.push(args);
      return { count: 2 };
    };

    await EventConsumer.handleEvent("enterprise_service_event.updated", {
      data: { service_event_id: EVENTO_ID, visibility: "PRIVATE" },
    });
    await EventConsumer.handleEvent("enterprise_service_event.updated", {
      data: { service_event_id: EVENTO_ID, title: "Sin cambio de visibilidad" },
    });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      where: { evento_id: EVENTO_ID },
      data: { evento_privado: true },
    });
    assert.ok(EventConsumer.BIND_PATTERNS.includes("enterprise_service_event.updated"));
  });
});

import { describe, it, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../app/database.js";
import {
  extraerLocalidad,
  clasificarSentido,
  obtenerTrayectosEmbed,
  EMBED_MAX_LIMIT,
} from "../../app/services/embed/eventoEmbedService.js";
import { requireInternalService } from "../../app/middleware/internal-service-auth.js";

const EVENTO = { lat: 39.68, lng: -3.77 }; // Finca en Mora (Toledo)

describe("Widget embebible: localidad de salida", () => {
  it("toma la localidad que acompaña al código postal", () => {
    assert.equal(extraerLocalidad("Calle de Alcalá, 45, 28014 Madrid, España"), "Madrid");
    assert.equal(extraerLocalidad("Av. de la Constitución, 12, 45400 Mora, Toledo, Spain"), "Mora");
  });

  it("sin código postal, la última parte que no sea calle ni número", () => {
    assert.equal(extraerLocalidad("Puerta del Sol, Madrid"), "Madrid");
    assert.equal(extraerLocalidad("Sevilla"), "Sevilla");
    assert.equal(extraerLocalidad("Toledo, España"), "Toledo");
  });

  it("nunca devuelve una calle ni un número", () => {
    assert.equal(extraerLocalidad("Calle Mayor 5"), null);
    assert.equal(extraerLocalidad("Calle Mayor, 5"), null);
    assert.equal(extraerLocalidad("C/ Falsa 123, 3ºB"), null);
    assert.equal(extraerLocalidad(""), null);
    assert.equal(extraerLocalidad(null), null);
  });
});

describe("Widget embebible: sentido del viaje", () => {
  it("ida si termina en el recinto, vuelta si sale de él", () => {
    assert.equal(
      clasificarSentido({ destino_lat: 39.681, destino_lng: -3.771, origen_lat: 40.4, origen_lng: -3.7 }, EVENTO.lat, EVENTO.lng),
      "ida",
    );
    assert.equal(
      clasificarSentido({ origen_lat: 39.68, origen_lng: -3.77, destino_lat: 40.4, destino_lng: -3.7 }, EVENTO.lat, EVENTO.lng),
      "vuelta",
    );
    assert.equal(
      clasificarSentido({ origen_lat: 41, origen_lng: 2, destino_lat: 40.4, destino_lng: -3.7 }, EVENTO.lat, EVENTO.lng),
      "otro",
    );
    assert.equal(clasificarSentido({ destino_lat: 39.68, destino_lng: -3.77 }, null, null), "otro");
  });
});

describe("Widget embebible: consulta de trayectos", () => {
  const orig = {
    findMany: prisma.trayecto.findMany,
    aggregate: prisma.trayecto.aggregate,
  };
  afterEach(() => {
    prisma.trayecto.findMany = orig.findMany;
    prisma.trayecto.aggregate = orig.aggregate;
  });

  it("devuelve solo la forma mínima, sin datos personales ni dirección completa", async () => {
    let args;
    prisma.trayecto.findMany = async (a) => {
      args = a;
      return [
        {
          id: "t1",
          hora: new Date("2027-06-12T14:00:00Z"),
          plazas: 4,
          disponible: 2,
          precio: 5.5,
          origen: "Calle de Alcalá, 45, 28014 Madrid, España",
          destino: "Finca Edennia, 45400 Mora, Toledo, España",
          origen_lat: 40.42,
          origen_lng: -3.69,
          destino_lat: 39.68,
          destino_lng: -3.77,
        },
      ];
    };
    prisma.trayecto.aggregate = async () => ({ _count: { _all: 3 }, _sum: { disponible: 7 } });

    const data = await obtenerTrayectosEmbed("ev-1", { lat: "39.68", lng: "-3.77", limit: "999" });

    // La consulta no pide campos personales y limita el número de filas
    assert.equal(args.take, EMBED_MAX_LIMIT);
    for (const campo of ["conductor", "vehiculo_id", "overview_polyline", "id_organization"]) {
      assert.equal(args.select[campo], undefined, `no debe pedir ${campo}`);
    }
    assert.ok(args.where.hora.gte instanceof Date, "solo viajes futuros");

    assert.deepEqual(data.totales, { viajes: 3, plazas_libres: 7 });
    assert.deepEqual(data.trayectos[0], {
      id: "t1",
      hora: new Date("2027-06-12T14:00:00Z"),
      plazas: 4,
      disponible: 2,
      precio: 5.5,
      origen_localidad: "Madrid",
      destino_localidad: "Mora",
      sentido: "ida",
    });
    assert.ok(!JSON.stringify(data).includes("Alcalá"));
  });
});

describe("Widget embebible: clave interna", () => {
  const original = process.env.INTERNAL_SERVICE_API_KEY;
  const res = () => {
    const r = { statusCode: null };
    r.status = (c) => ((r.statusCode = c), r);
    r.send = () => r;
    return r;
  };
  afterEach(() => {
    process.env.INTERNAL_SERVICE_API_KEY = original;
  });

  it("sin clave configurada 503; incorrecta 401; correcta pasa", () => {
    process.env.INTERNAL_SERVICE_API_KEY = "";
    const r1 = res();
    requireInternalService({ headers: { "x-service-api-key": "a" } }, r1, () => {});
    assert.equal(r1.statusCode, 503);

    process.env.INTERNAL_SERVICE_API_KEY = "buena";
    const r2 = res();
    requireInternalService({ headers: {} }, r2, () => {});
    assert.equal(r2.statusCode, 401);

    let pasa = false;
    requireInternalService({ headers: { "x-service-api-key": "buena" } }, res(), () => {
      pasa = true;
    });
    assert.ok(pasa);
  });
});

after(async () => {
  await prisma.$disconnect().catch(() => {});
});

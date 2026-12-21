import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  PricingService,
  PRICING_CONFIG,
} from "../../app/services/pricing/pricing-service.js";

// Config fija para que los tests no dependan de variables de entorno
const CFG = {
  ...PRICING_CONFIG,
  EUR_PER_KM_MIN: 0.03,
  EUR_PER_KM_RECOMMENDED: 0.05,
  EUR_PER_KM_MAX: 0.07,
  LONG_TRIP_THRESHOLD_KM: 400,
  LONG_TRIP_FACTOR: 0.9,
  FUEL_CONSUMPTION_L_100KM: 6.5,
  FUEL_PRICE_FALLBACK_EUR_L: 1.5,
  WEAR_EUR_KM: 0.05,
};

const calc = (p) => PricingService.calcularRangoPrecio(p, CFG);

describe("PricingService.calcularRangoPrecio", () => {
  it("con 1 plaza manda el tope técnico (0,07 €/km)", () => {
    const r = calc({ distanceKm: 100, plazas: 1, precioLitro: 1.5 });
    // coste = 100*6.5*1.5/100 + 100*0.05 = 9.75 + 5 = 14.75
    assert.equal(r.coste.total, 14.75);
    assert.equal(r.max, 7);
    assert.equal(r.min, 3);
    assert.equal(r.recomendado, 5);
    assert.equal(r.limitadoPorLey, false);
  });

  it("con 4 plazas el tope legal limita el máximo por plaza", () => {
    const r = calc({ distanceKm: 100, plazas: 4, precioLitro: 1.5 });
    // 14.75 / 4 = 3.6875 -> 3.68 (redondeo hacia abajo)
    assert.equal(r.maxLegalPorPlaza, 3.68);
    assert.equal(r.max, 3.68);
    assert.equal(r.limitadoPorLey, true);
    assert.equal(r.recomendado, 3.68);
  });

  it("lo recaudado con todas las plazas al máximo nunca supera el coste", () => {
    for (const km of [5, 37, 120, 355, 620, 1000]) {
      for (let plazas = 1; plazas <= 7; plazas++) {
        for (const litro of [1.2, 1.5, 1.9]) {
          const r = calc({ distanceKm: km, plazas, precioLitro: litro });
          const costeExacto =
            (km * CFG.FUEL_CONSUMPTION_L_100KM * litro) / 100 +
            km * CFG.WEAR_EUR_KM;
          assert.ok(
            r.max * plazas <= costeExacto + 1e-9,
            `km=${km} plazas=${plazas} litro=${litro}: ${r.max}*${plazas} > ${costeExacto}`,
          );
          assert.ok(r.min <= r.recomendado && r.recomendado <= r.max);
        }
      }
    }
  });

  it("aplica rebaja al recomendado en los km que exceden 400", () => {
    const r = calc({ distanceKm: 600, plazas: 1, precioLitro: 1.5 });
    // 400*0.05 + 200*0.05*0.9 = 20 + 9 = 29
    assert.equal(r.recomendado, 29);
  });

  it("si el mínimo técnico supera el tope legal, el mínimo se ajusta al tope", () => {
    // Combustible muy barato y 7 plazas: coste/plaza por debajo de 0,03 €/km
    const r = calc({ distanceKm: 100, plazas: 7, precioLitro: 0.1 });
    assert.ok(r.max < 3);
    assert.equal(r.min, r.max);
  });

  it("usa el precio de combustible de fallback si no es válido", () => {
    const r = calc({ distanceKm: 100, plazas: 1, precioLitro: undefined });
    assert.equal(r.coste.precioLitro, 1.5);
  });

  it("rechaza entradas inválidas", () => {
    assert.throws(() => calc({ distanceKm: 0, plazas: 1, precioLitro: 1.5 }));
    assert.throws(() => calc({ distanceKm: 10, plazas: 0, precioLitro: 1.5 }));
    assert.throws(() => calc({ distanceKm: 10, plazas: 1.5, precioLitro: 1.5 }));
  });
});

describe("PricingService.validarPrecio", () => {
  const rango = calc({ distanceKm: 100, plazas: 4, precioLitro: 1.5 });

  it("acepta precios dentro del rango, incluidos los extremos", () => {
    assert.equal(PricingService.validarPrecio(rango.min, rango), null);
    assert.equal(PricingService.validarPrecio(rango.max, rango), null);
  });

  it("rechaza por debajo del mínimo", () => {
    const msg = PricingService.validarPrecio(rango.min - 0.01, rango);
    assert.match(msg, /no es válido/);
  });

  it("al superar el tope legal explica el motivo", () => {
    const msg = PricingService.validarPrecio(rango.max + 0.01, rango);
    assert.match(msg, /sin ánimo de lucro/);
  });
});

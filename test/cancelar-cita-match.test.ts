import { describe, it, expect } from "vitest";
import { senalesDe, eligeCita, normalizaCual } from "../src/tools/servicios";

// Construye una cita viva como la arma cancelarCitaTool (señales + texto de búsqueda).
function cita(id: string, texto: string, empresa = "", nombre = "") {
  return { id, sen: senalesDe(texto), hayAlpha: normalizaCual(`${empresa} ${nombre} ${texto}`) };
}

// Caso real de Sebas: varias citas, algunas el mismo día, distinta hora.
const vivas = [
  cita("nov2", "Cita · Llamada de descubrimiento · 2026-11-02 10am", "Icatronics", "Raúl Gómez"),
  cita("oct30-10", "Cita · Llamada de descubrimiento · 2026-10-30 10am", "Delta SA", "Pedro Ruiz"),
  cita("oct30-230", "Cita · Llamada de descubrimiento · 2026-10-30 2:30pm", "Omega", "Ana Díaz"),
];

describe("eligeCita — cancelar sin bucle", () => {
  it("identifica por fecha y hora en lenguaje natural", () => {
    expect(eligeCita("la del 2 de noviembre a las 10am", vivas).objetivo?.id).toBe("nov2");
  });
  it("identifica por fecha ISO", () => {
    expect(eligeCita("2026-11-02 10:00", vivas).objetivo?.id).toBe("nov2");
  });
  it("identifica por nombre de empresa", () => {
    expect(eligeCita("la de Icatronics", vivas).objetivo?.id).toBe("nov2");
  });
  it("identifica por nombre de la persona", () => {
    expect(eligeCita("Raúl Gómez", vivas).objetivo?.id).toBe("nov2");
  });
  it("distingue dos citas del mismo día por la hora", () => {
    expect(eligeCita("la del 30 de octubre a las 2:30pm", vivas).objetivo?.id).toBe("oct30-230");
    expect(eligeCita("30 de octubre 10am", vivas).objetivo?.id).toBe("oct30-10");
  });
  it("sin pista clara → ambiguo (el bot pregunta UNA vez)", () => {
    expect(eligeCita("", vivas).ambiguo).toBe(true);
  });
  it("nunca cancela la equivocada: un día que no existe → ambiguo", () => {
    expect(eligeCita("la del 5 de diciembre", vivas).ambiguo).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { makeLocalityResolver } from "../src/swarm/locality";

describe("makeLocalityResolver", () => {
  it("a local session row is local", async () => {
    const resolve = makeLocalityResolver({
      hasLocalSession: (id) => id === "gse_1",
    });
    expect(await resolve("gse_1")).toBe("local");
  });

  it("an unknown session id is remote", async () => {
    const resolve = makeLocalityResolver({
      hasLocalSession: () => false,
    });
    expect(await resolve("gse_missing")).toBe("remote");
    expect(await resolve("ses_missing")).toBe("remote");
  });
});

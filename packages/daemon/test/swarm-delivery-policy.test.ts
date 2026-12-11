import { describe, expect, it } from "vitest";
import {
  isOutageFailure,
  TargetUnavailableError,
} from "../src/swarm/delivery-policy";
import { PermanentDeliveryError } from "../src/swarm/envelope";

describe("isOutageFailure classifier", () => {
  it("classifies TargetUnavailableError as uncounted outage (true)", () => {
    const err = new TargetUnavailableError("goose delivery unavailable");
    expect(isOutageFailure(err)).toBe(true);
  });

  it("classifies PermanentDeliveryError as counted/not-outage (false)", () => {
    expect(isOutageFailure(new PermanentDeliveryError("bad payload"))).toBe(false);
  });

  it("classifies generic Error or unknown throwables as counted (false, fail safe)", () => {
    expect(isOutageFailure(new Error("unexpected error"))).toBe(false);
    expect(isOutageFailure("string error")).toBe(false);
    expect(isOutageFailure(null)).toBe(false);
  });
});

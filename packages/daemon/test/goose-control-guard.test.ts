import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { gooseControlVerdict } from "../src/goose/control-guard.js";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind.js";

const lookup = (kind: string | null | undefined) => ({
  backendKindOf: () => kind,
  gooseBackendKind: GOOSE_BACKEND_KIND,
});

describe("gooseControlVerdict", () => {
  it("refuses every command for non-goose sessions with an honest reply", () => {
    for (const kind of [undefined, null, "opencode-plugin-direct", "goose-pull"] as const) {
      for (const cmd of ["kill", "interrupt", "compact", "mcp", "model"] as const) {
        const v = gooseControlVerdict(cmd, "s", lookup(kind));
        expect(v.kind, `${String(kind)}/${cmd}`).toBe("refuse");
        const reply = (v as { reply: string }).reply;
        expect(reply, cmd).toContain(`/${cmd}`);
        expect(reply, cmd).toMatch(/no backend pigeon can control/i);
      }
    }
  });

  it("routes /kill to the goose teardown", () => {
    expect(gooseControlVerdict("kill", "s", lookup(GOOSE_BACKEND_KIND)).kind).toBe("kill");
  });

  it("refuses /interrupt with honest steering explanation for goose", () => {
    const v = gooseControlVerdict("interrupt", "s", lookup(GOOSE_BACKEND_KIND));
    expect(v.kind).toBe("refuse");
    expect((v as { reply: string }).reply).toMatch(/cannot stop/i);
  });

  it("routes /model to the goose model handler", () => {
    expect(gooseControlVerdict("model", "s", lookup(GOOSE_BACKEND_KIND)).kind).toBe("model");
  });

  it("refuses the commands goose has no equivalent for", () => {
    for (const cmd of ["compact", "mcp"] as const) {
      const v = gooseControlVerdict(cmd, "s", lookup(GOOSE_BACKEND_KIND));
      expect(v.kind).toBe("refuse");
      expect((v as { reply: string }).reply).toMatch(/not supported/i);
    }
  });
});

describe("index.ts control-path wiring", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

  it("routes all control handlers through handleControlCommand", () => {
    for (const handler of ["onKill", "onInterrupt", "onCompact", "onMcpList", "onMcpEnable", "onMcpDisable", "onModelList", "onModelSet"]) {
      const at = src.indexOf(`${handler}: async (msg) => {`);
      expect(at, `${handler} not found`).toBeGreaterThan(-1);
      const head = src.slice(at, at + 200);
      expect(head, `${handler} does not consult handleControlCommand`).toMatch(/handleControlCommand\(/);
    }
  });

  it("keeps the goose registry out of the picture entirely when goose is unconfigured", () => {
    expect(src).toMatch(/config\.gooseAcpUrl\s*\n?\s*\?\s*new GooseRunnerRegistry/);
  });
});

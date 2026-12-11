import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  "packages/daemon",
  "packages/worker",
]);

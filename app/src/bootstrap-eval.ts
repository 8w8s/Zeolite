import { applyEvalShim, installIEval, installRuntimeEvalHooks } from "./bootstrap/evalshim";
import { applyPerfStackShim } from "./bootstrap/perfstack";
import { applySCTextShim } from "./bootstrap/sctextshim";
import { runShim } from "./bootstrap/apply";
import { EVAL_BRIDGE, EVAL_SUB } from "./bootstrap/native";

const w = window as unknown as Record<string, unknown>;
const ZL = (w.__ZL as {
  locationOrigin?: "virtual";
  evalShim?: "on";
  evalProxy?: "on";
  evalShimRenamer?: "on";
  evalRewrite?: "on";
  evalSentinel?: "on";
  ancPath?: string;
  noEval?: "on";
} | undefined) ?? {};

runShim(
  "evalshim",
  applyEvalShim,
  w,
  ZL.locationOrigin,
  ZL.evalShim,
  ZL.evalProxy,
  undefined,
  ZL.evalShimRenamer,
  ZL.evalRewrite,
  ZL.evalSentinel,
  ZL.ancPath,
  ZL.noEval,
);
runShim("sctext", applySCTextShim, w, ZL.locationOrigin, ZL.evalShim, ZL.evalRewrite);
try {
  Object.defineProperty(w, EVAL_SUB, {
    value: { installIEval, installRuntimeEvalHooks, applyPerfStackShim },
    configurable: true,
    enumerable: false,
  });
} catch {
}

try {
  delete (w as Record<symbol, unknown>)[EVAL_BRIDGE];
} catch {
}
if (ZL.locationOrigin === "virtual") {
  try {
    document.currentScript?.remove();
  } catch {
  }
}

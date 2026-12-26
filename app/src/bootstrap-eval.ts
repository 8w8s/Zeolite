import { applyEvalShim } from "./bootstrap/evalshim";
import { applySCTextShim } from "./bootstrap/sctextshim";
import { runShim } from "./bootstrap/apply";
import { EVAL_BRIDGE } from "./bootstrap/native";

const w = window as unknown as Record<string, unknown>;
const ZL = (w.__ZL as {
  locationOrigin?: "virtual";
  evalShim?: "on";
  evalProxy?: "on";
  evalShimRenamer?: "on";
  evalRewrite?: "on";
  evalSentinel?: "on";
  ancPath?: string;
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
);
runShim("sctext", applySCTextShim, w, ZL.locationOrigin, ZL.evalShim);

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

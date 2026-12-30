import { legacyRouteShaped } from "./codec";
import { coiEnabled } from "./swstate";

export function withCorp(r: Response, pathname = "", skipCoi = false, dest = ""): Response {
  if (!r || (r.type !== "default" && r.type !== "cors")) return r;
  try {
    const embeddedNav = dest === "iframe" || dest === "frame" || dest === "worker" || dest === "sharedworker";
    const needCoep = coiEnabled() && !skipCoi && (embeddedNav || !legacyRouteShaped(pathname));
    const needCoop = needCoep && !embeddedNav;
    if (
      r.headers.get("cross-origin-resource-policy") === "cross-origin" &&
      (!needCoep || r.headers.get("cross-origin-embedder-policy") === "credentialless") &&
      (!needCoop || r.headers.get("cross-origin-opener-policy") === "same-origin")
    ) {
      return r;
    }
    const h = new Headers(r.headers);
    h.set("cross-origin-resource-policy", "cross-origin");
    if (needCoep) {
      h.set("cross-origin-embedder-policy", "credentialless");
      if (needCoop) h.set("cross-origin-opener-policy", "same-origin");
    }
    return new Response(r.body, {
      status: r.status,
      statusText: r.statusText,
      headers: h,
    });
  } catch {
    return r;
  }
}

export function withBuildId(base: string, buildId: string | null | undefined): string {
  const b = (buildId ?? "").trim();
  return b ? base + " (build " + b + ")" : base;
}
export const ZEOLITE_BUILD_ID =
  ((import.meta.env?.VITE_ZEOLITE_BUILD_ID as string | undefined) || "").trim();
export const ZEOLITE_BASE_VERSION = "3.4.33 Thomsonite";
export const ZEOLITE_VERSION = withBuildId(ZEOLITE_BASE_VERSION, ZEOLITE_BUILD_ID);

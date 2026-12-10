declare const __FARM_VERSION__: string | undefined;
declare const __FARM_GIT_SHA__: string | undefined;

export const FARM_VERSION: string =
  typeof __FARM_VERSION__ === "string" && __FARM_VERSION__.length > 0 ? __FARM_VERSION__ : "0.5.0";

export const FARM_GIT_SHA: string =
  typeof __FARM_GIT_SHA__ === "string" && __FARM_GIT_SHA__.length > 0 ? __FARM_GIT_SHA__ : "dev";

export const formatFarmVersion = (): string =>
  FARM_GIT_SHA !== "dev" && !FARM_VERSION.includes(FARM_GIT_SHA)
    ? `${FARM_VERSION} (${FARM_GIT_SHA})`
    : FARM_VERSION;

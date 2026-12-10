/** CoreSimulator reads per-device launchd overrides from here. */
export const DEFAULT_OVERRIDES_ROOT = "/private/var/tmp";
const OVERRIDES_PREFIX = "com.apple.CoreSimulator.SimDevice.";
const OVERRIDES_FILE = "disabled.plist";

export interface SlimCategory {
  readonly name: string;
  readonly description: string;
  readonly labels: ReadonlyArray<string>;
}

/** Simulator boot and UI depend on these, so no category disables them. */
export const NEVER_DISABLE_LABELS: ReadonlyArray<string> = [
  "com.apple.assistantd",
  "com.apple.gamed",
  "com.apple.sharingd",
];

/** Category names and labels from the MIT-licensed `simslim` project (github.com/mobai-app/simslim). */
export const SLIM_CATEGORIES: ReadonlyArray<SlimCategory> = [
  {
    name: "widgets",
    description: "Home and lock screen posters, widgets, and Live Activities.",
    labels: [
      "com.apple.PosterBoard",
      "com.apple.chronod",
      "com.apple.liveactivitiesd",
      "com.apple.navd",
    ],
  },
  {
    name: "siri",
    description: "Siri, Apple Intelligence, speech, and on-device ML model services.",
    labels: [
      "com.apple.assistant_cdmd",
      "com.apple.assistant_service",
      "com.apple.siriactionsd",
      "com.apple.siriinferenced",
      "com.apple.siriknowledged",
      "com.apple.sirittsd",
      "com.apple.siri.context.service",
      "com.apple.siri.acousticsignature",
      "com.apple.corespeechd",
      "com.apple.voiced",
      "com.apple.voicebankingd",
      "com.apple.speechmodeltrainingd",
      "com.apple.intelligenceplatformd",
      "com.apple.intelligencecontextd",
      "com.apple.intelligenceflowd",
      "com.apple.intelligencetasksd",
      "com.apple.generativeexperiencesd",
      "com.apple.knowledgeconstructiond",
      "com.apple.naturallanguaged",
      "com.apple.textunderstandingd",
      "com.apple.modelcatalogd",
      "com.apple.modelmanagerd",
      "com.apple.mlhostd",
      "com.apple.mlruntimed",
      "com.apple.suggestd",
      "com.apple.parsecd",
      "com.apple.parsec-fbf",
      "com.apple.proactiveeventtrackerd",
    ],
  },
  {
    name: "search",
    description: "On-device Spotlight and in-Settings search services.",
    labels: [
      "com.apple.searchd",
      "com.apple.searchtoold",
      "com.apple.spotlightknowledged",
      "com.apple.spotlightknowledged.updater",
      "com.apple.corespotlightservice",
    ],
  },
  {
    name: "icloud",
    description: "iCloud sync, Apple Account, keychain, and backup services.",
    labels: [
      "com.apple.appleaccountd",
      "com.apple.appleaccounttransparencyd",
      "com.apple.appleidsetupd",
      "com.apple.akd",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.cloudd",
      "com.apple.cloudphotod",
      "com.apple.ckdiscretionaryd",
      "com.apple.cloudsettingssyncagent",
      "com.apple.bird",
      "com.apple.syncdefaultsd",
      "com.apple.cdpd",
      "com.apple.sosd",
      "com.apple.SecureBackupDaemon",
      "com.apple.TrustedPeersHelper",
      "com.apple.protectedcloudstorage.protectedcloudkeysyncing",
      "com.apple.icloudmailagent",
      "com.apple.icloudsubscriptionoptimizerd",
      "com.apple.communicationtrustd",
    ],
  },
  {
    name: "store",
    description: "App Store, push notification, StoreKit, and media services.",
    labels: [
      "com.apple.appstored",
      "com.apple.appstorecomponentsd",
      "com.apple.apsd",
      "com.apple.itunescloudd",
      "com.apple.itunesstored",
      "com.apple.storekitd",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.passd",
      "com.apple.financed",
      "com.apple.videosubscriptionsd",
      "com.apple.assetsubscriptiond",
      "com.apple.musicd",
    ],
  },
  {
    name: "pim",
    description: "Mail, Calendar, Contacts, Reminders, and related sync services.",
    labels: [
      "com.apple.email.maild",
      "com.apple.exchangesyncd",
      "com.apple.dataaccess.dataaccessd",
      "com.apple.calaccessd",
      "com.apple.remindd",
      "com.apple.contactsd",
      "com.apple.contacts.postersyncd",
      "com.apple.peopled",
    ],
  },
  {
    name: "web",
    description: "Safari sync, web push, privacy, and universal-link services.",
    labels: [
      "com.apple.SafariBookmarksSyncAgent",
      "com.apple.Safari.History",
      "com.apple.Safari.passwordbreachd",
      "com.apple.Safari.SafeBrowsing.Service",
      "com.apple.safarifetcherd",
      "com.apple.WebBookmarks.webbookmarksd",
      "com.apple.webkit.adattributiond",
      "com.apple.webkit.webpushd",
      "com.apple.webprivacyd",
      "com.apple.swcd",
    ],
  },
  {
    name: "family",
    description: "Family Sharing, Screen Time, and usage tracking.",
    labels: [
      "com.apple.familycircled",
      "com.apple.FamilyControlsAgent",
      "com.apple.familynotification",
      "com.apple.askpermissiond",
      "com.apple.asktod",
      "com.apple.ScreenTimeAgent",
      "com.apple.ScreenTimeSettingsAgent",
      "com.apple.UsageTrackingAgent",
    ],
  },
  {
    name: "health",
    description: "HealthKit, HomeKit, and Fitness services.",
    labels: [
      "com.apple.healthd",
      "com.apple.healthappd",
      "com.apple.healthcontentd",
      "com.apple.healtheventsd",
      "com.apple.healthrecordsd",
      "com.apple.finhealthd",
      "com.apple.homed",
      "com.apple.homeeventsd",
      "com.apple.fitcore",
      "com.apple.fitcore.session",
      "com.apple.fitnesscoachingd",
      "com.apple.fitnessintelligenced",
      "com.apple.activityawardsd",
      "com.apple.activitysharingd",
    ],
  },
  {
    name: "photos",
    description: "Photos library, photo analysis, and media analysis services.",
    labels: [
      "com.apple.photoanalysisd",
      "com.apple.photosface",
      "com.apple.mediaanalysisd",
      "com.apple.mediaanalysisd.service",
      "com.apple.mediastream.mstreamd",
      "com.apple.medialibraryd",
      "com.apple.assetsd",
      "com.apple.assetsd.nebulad",
    ],
  },
  {
    name: "apps",
    description: "News, Weather, Maps, Tips, and game services.",
    labels: [
      "com.apple.newsd",
      "com.apple.weatherd",
      "com.apple.Maps.mapssyncd",
      "com.apple.Maps.mapspushd",
      "com.apple.Maps.geocorrectiond",
      "com.apple.maps.destinationd",
      "com.apple.MapKit.SnapshotService",
      "com.apple.jetpackassetd",
      "com.apple.tipsd",
      "com.apple.gamesaved",
      "com.apple.GameController.gamecontrollerd",
    ],
  },
  {
    name: "messaging",
    description: "iMessage, FaceTime, call, and identity services.",
    labels: [
      "com.apple.identityservicesd",
      "com.apple.ids_simd",
      "com.apple.imautomatichistorydeletionagent",
      "com.apple.imcore.imtransferagent",
      "com.apple.imdpersistence.IMDPersistenceAgent",
      "com.apple.facetimemessagestored",
      "com.apple.telephonyutilities.callservicesd",
    ],
  },
  {
    name: "connectivity",
    description: "AirDrop, Continuity, CarPlay, Watch, and Find My services.",
    labels: [
      "com.apple.rapportd",
      "com.apple.companiond",
      "com.apple.carkitd",
      "com.apple.wcd",
      "com.apple.tvremoted",
      "com.apple.avatarsd",
      "com.apple.stickersd",
      "com.apple.sociallayerd",
      "com.apple.announced",
      "com.apple.navd",
      "com.apple.findmy.findmylocated",
    ],
  },
  {
    name: "telemetry",
    description: "DeviceCheck, ad privacy, analytics, diagnostics, and feedback services.",
    labels: [
      "com.apple.ap.adprivacyd",
      "com.apple.ap.promotedcontentd",
      "com.apple.diagnosticextensionsd",
      "com.apple.feedbackd",
      "com.apple.rtcreportingd",
      "com.apple.securityuploadd",
      "com.apple.geoanalyticsd",
      "com.apple.triald",
      "com.apple.followupd",
      "com.apple.purplebuddy.budd",
      "com.apple.devicecheckd",
    ],
  },
  {
    name: "mdm",
    description: "Declarative device management and managed asset services.",
    labels: [
      "com.apple.remotemanagementd",
      "com.apple.RemoteManagementAgent",
      "com.apple.managedassetsd",
    ],
  },
  {
    name: "other",
    description:
      "Wallet, App Clips, business services, assets, and miscellaneous background daemons.",
    labels: [
      "com.apple.financed",
      "com.apple.passd",
      "com.apple.merchantd",
      "com.apple.coreidvd",
      "com.apple.businessservicesd",
      "com.apple.deviceaccessd",
      "com.apple.replicatord",
      "com.apple.linkd",
      "com.apple.ind",
      "com.apple.storagedatad",
      "com.apple.StatusKitAgent",
      "com.apple.countryd",
      "com.apple.mobileassetd",
      "com.apple.managedconfiguration.passcodenagd",
      "com.apple.accessibility.axassetsd",
      "com.apple.ClipServices.clipserviced",
    ],
  },
];

const asciiLower = (text: string) => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

const parseIosMajorMinor = (raw: string): readonly [number, number] | undefined => {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf("iOS-");
  const tail = at >= 0 ? trimmed.slice(at + 4) : trimmed;
  const numbers = tail
    .split(/[^0-9]/)
    .filter((part) => part !== "")
    .map(Number)
    .filter((value) => Number.isSafeInteger(value) && value <= 0xffffffff);
  const [major, minor = 0] = numbers;
  return major === undefined ? undefined : [major, minor];
};

/** Persistent launchd overrides need iOS 18.5 or later. */
export const supportsSlim = (osVersion: string): boolean => {
  const parsed = parseIosMajorMinor(osVersion);
  if (parsed === undefined) return false;
  const [major, minor] = parsed;
  return major > 18 || (major === 18 && minor >= 5);
};

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * The `label -> disabled` map for a slim boot, later rules winning: every known label enabled,
 * then configured categories (all when empty) disabled except `NEVER_DISABLE_LABELS`, then
 * `exclude` disabled, `include` enabled, and categories named in `except` enabled again.
 */
export const disabledLabelsFor = (
  configuredCategories: ReadonlyArray<string>,
  except: ReadonlyArray<string>,
  include: ReadonlyArray<string>,
  exclude: ReadonlyArray<string>,
): ReadonlyMap<string, boolean> => {
  const map = new Map<string, boolean>();
  for (const category of SLIM_CATEGORIES)
    for (const label of category.labels) map.set(label, false);
  for (const label of NEVER_DISABLE_LABELS) map.set(label, false);
  for (const label of [...include, ...exclude]) map.set(label, false);

  const wanted = new Set(
    configuredCategories.length === 0
      ? SLIM_CATEGORIES.map((category) => category.name)
      : configuredCategories.map(asciiLower),
  );
  for (const category of SLIM_CATEGORIES) {
    if (!wanted.has(category.name)) continue;
    for (const label of category.labels) {
      if (!NEVER_DISABLE_LABELS.includes(label)) map.set(label, true);
    }
  }
  for (const label of exclude) map.set(label, true);
  for (const label of include) map.set(label, false);

  const excepted = new Set(except.map(asciiLower));
  for (const category of SLIM_CATEGORIES) {
    if (!excepted.has(category.name)) continue;
    for (const label of category.labels) map.set(label, false);
  }
  return new Map([...map].sort(([left], [right]) => byCodeUnit(left, right)));
};

const xmlEscape = (text: string) =>
  text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });

/** The CoreSimulator launchd `disabled.plist` for `overrides`, keys in code-unit order. */
export const buildDisabledPlistXml = (overrides: ReadonlyMap<string, boolean>): string => {
  const entries = [...overrides]
    .sort(([left], [right]) => byCodeUnit(left, right))
    .map(
      ([label, disabled]) =>
        `\t<key>${xmlEscape(label)}</key>\n\t<${disabled ? "true" : "false"}/>\n`,
    )
    .join("");
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    "<dict>\n" +
    entries +
    "</dict>\n</plist>\n"
  );
};

const joinPath = (root: string, ...parts: ReadonlyArray<string>) =>
  [root.replace(/\/+$/, ""), ...parts].join("/");

export const overridesDir = (overridesRoot: string, udid: string): string =>
  joinPath(overridesRoot, `${OVERRIDES_PREFIX}${udid}`);

export const overridesPlistPath = (overridesRoot: string, udid: string): string =>
  joinPath(overridesDir(overridesRoot, udid), OVERRIDES_FILE);

/** `simctl spawn <udid> launchctl print-disabled system` as `label -> disabled`. */
export const parseLaunchctlPrintDisabled = (stdout: string): ReadonlyMap<string, boolean> => {
  const map = new Map<string, boolean>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    const at = trimmed.indexOf("=>");
    if (at < 0) continue;
    const label = trimmed
      .slice(0, at)
      .trim()
      .replace(/^"+|"+$/g, "");
    if (label === "") continue;
    const value = asciiLower(trimmed.slice(at + 2).trim());
    if (value === "disabled" || value === "true") map.set(label, true);
    else if (value === "enabled" || value === "false") map.set(label, false);
  }
  return new Map([...map].sort(([left], [right]) => byCodeUnit(left, right)));
};

/** Labels whose read-back state differs from `wanted`; a missing label reads as enabled. */
export const slimReadbackMismatches = (
  wanted: ReadonlyMap<string, boolean>,
  actual: ReadonlyMap<string, boolean>,
): ReadonlyArray<string> =>
  [...wanted].flatMap(([label, expected]) =>
    (actual.get(label) ?? false) === expected ? [] : [label],
  );

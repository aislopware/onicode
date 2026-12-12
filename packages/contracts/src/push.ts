import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import {
  PushActivityPhase,
  PushEnvironmentKey,
  PushPlatform,
  PushSealedToken,
} from "./pushGateway.ts";

/** The installation id a mobile client generates once and keeps. */
export const PushDeviceId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{8,128}$/));
export type PushDeviceId = typeof PushDeviceId.Type;

const EpochMillis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A gateway-sealed push token. The environment can deliver through it but never reads the token. */
export const PushGrant = Schema.Struct({
  grant: PushSealedToken,
  expiresAt: EpochMillis,
});
export type PushGrant = typeof PushGrant.Type;

export const PushDevicePreferences = Schema.Struct({
  notifyOnApproval: Schema.Boolean,
  notifyOnInput: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnFailure: Schema.Boolean,
  /** The Live Activity on iOS, the ongoing notification on Android. */
  activity: Schema.Boolean,
  /**
   * The environment whose card shows every linked environment's agents on this device. Absent
   * for one card per environment.
   */
  activityHub: Schema.optionalKey(EnvironmentId),
});
export type PushDevicePreferences = typeof PushDevicePreferences.Type;

/** What a device needs before it can ask its gateway for grants this environment can use. */
export const PushRegistrationInfo = Schema.Struct({
  environmentKey: PushEnvironmentKey,
  /** The gateways this environment delivers through. A device on another gateway cannot register. */
  gatewayUrls: Schema.Array(Schema.String),
  /** Whether this environment acts on `liveActivityLost`. One too old to sends no such key. */
  acceptsLiveActivityLost: Schema.optionalKey(Schema.Boolean),
});
export type PushRegistrationInfo = typeof PushRegistrationInfo.Type;

export const PushRegisterDeviceRequest = Schema.Struct({
  platform: PushPlatform,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  gatewayUrl: Schema.String.check(Schema.isMaxLength(512)),
  /** Null when the device may not show alerts. */
  notification: Schema.NullOr(PushGrant),
  /** iOS only: lets the environment start the Live Activity while the app is closed. */
  liveActivityStart: Schema.NullOr(PushGrant),
  /**
   * iOS only: the device shows no card of this environment and nothing here ended one, as after
   * an app update. Work under way may start one again.
   */
  liveActivityLost: Schema.optionalKey(Schema.Boolean),
  preferences: PushDevicePreferences,
});
export type PushRegisterDeviceRequest = typeof PushRegisterDeviceRequest.Type;

export const PushDevice = Schema.Struct({
  deviceId: PushDeviceId,
  platform: PushPlatform,
  label: Schema.String,
  preferences: PushDevicePreferences,
  alerts: Schema.Boolean,
  registeredAt: Schema.DateTimeUtcFromString,
  lastDeliveredAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** Why the latest delivery failed, cleared by the next one that works. */
  lastFailure: Schema.NullOr(Schema.String),
  /** Registered by the session asking. */
  current: Schema.Boolean,
});
export type PushDevice = typeof PushDevice.Type;

export const PushDeviceList = Schema.Struct({ devices: Schema.Array(PushDevice) });
export type PushDeviceList = typeof PushDeviceList.Type;

export const PushTestResult = Schema.Struct({
  outcome: Schema.Literals(["delivered", "unregistered", "failed"]),
  detail: Schema.optionalKey(Schema.String),
});
export type PushTestResult = typeof PushTestResult.Type;

const relayText = (maxLength: number) => Schema.String.check(Schema.isMaxLength(maxLength));

/** A thread a linked environment's card shows for this one. */
export const PushRelayedThread = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: relayText(512),
  threadTitle: relayText(512),
  phase: PushActivityPhase,
  headline: relayText(512),
  detail: Schema.optionalKey(relayText(2048)),
  modelTitle: relayText(512),
  updatedAt: relayText(40),
  deepLink: relayText(1024),
});
export type PushRelayedThread = typeof PushRelayedThread.Type;

/** An environment's agents, handed over its link to the environment its devices show them on. */
export const PushActivityRelayRequest = Schema.Struct({
  /** Sender's environment id, so a rotated session can evict older sessions even when `threads` is empty. */
  environmentId: Schema.optionalKey(EnvironmentId),
  label: relayText(120),
  /** The devices that chose the receiving environment for their card. */
  deviceIds: Schema.Array(PushDeviceId).check(Schema.isMaxLength(32)),
  /** What the sender's own card would show; empty when it has nothing. */
  threads: Schema.Array(PushRelayedThread).check(Schema.isMaxLength(200)),
});
export type PushActivityRelayRequest = typeof PushActivityRelayRequest.Type;

export const PushActivityRelayResult = Schema.Struct({
  /** The devices whose card now shows the sender's threads; the sender shows its own on the rest. */
  covered: Schema.Array(PushDeviceId),
});
export type PushActivityRelayResult = typeof PushActivityRelayResult.Type;

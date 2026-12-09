import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopProfilePipe from "../../profileSync/DesktopProfilePipe.ts";
import {
  DesktopClientSyncShadowSchema,
  readClientSyncShadow,
  writeClientSyncShadow,
} from "../../settings/DesktopClientSyncShadow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const DesktopSyncPolicyResultSchema = Schema.Struct({
  enabled: Schema.Boolean,
  allowRelay: Schema.Boolean,
  allowSkillAutoAccept: Schema.Boolean,
  organization: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const getClientSyncShadow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLIENT_SYNC_SHADOW_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopClientSyncShadowSchema),
  handler: Effect.fn("desktop.ipc.profileSync.getClientSyncShadow")(function* () {
    return yield* readClientSyncShadow();
  }),
});

export const setClientSyncShadow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CLIENT_SYNC_SHADOW_CHANNEL,
  payload: DesktopClientSyncShadowSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.profileSync.setClientSyncShadow")(function* (shadow) {
    yield* writeClientSyncShadow(shadow);
  }),
});

export const getSyncPolicy = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SYNC_POLICY_CHANNEL,
  payload: Schema.Void,
  result: DesktopSyncPolicyResultSchema,
  handler: Effect.fn("desktop.ipc.profileSync.getSyncPolicy")(function* () {
    const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
    const policyExit = yield* Effect.exit(managedPolicy.read);
    if (Exit.isFailure(policyExit)) {
      return {
        enabled: false,
        allowRelay: false,
        allowSkillAutoAccept: false,
        reason: "Managed policy file is unreadable.",
      };
    }
    const found = policyExit.value;
    const limits = found?.document.limits;
    const remoteDisabled = limits?.clients !== undefined && !limits.clients.includes("remote");
    const enabled = !remoteDisabled && limits?.sync?.enabled !== false;
    return {
      enabled,
      allowRelay: enabled && limits?.sync?.allowRelay !== false,
      allowSkillAutoAccept: enabled && limits?.sync?.allowSkillAutoAccept !== false,
      ...(found?.document.organization ? { organization: found.document.organization } : {}),
    };
  }),
});

export const connectProfilePipe = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROFILE_PIPE_CONNECT_CHANNEL,
  payload: DesktopProfilePipe.DesktopProfilePipeConnectInputSchema,
  result: DesktopProfilePipe.DesktopProfilePipeStatusSchema,
  handler: Effect.fn("desktop.ipc.profileSync.connectProfilePipe")(function* (input) {
    const pipe = yield* DesktopProfilePipe.DesktopProfilePipe;
    return yield* pipe.connect(input);
  }),
});

export const disconnectProfilePipe = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROFILE_PIPE_DISCONNECT_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.profileSync.disconnectProfilePipe")(function* (pipeId) {
    const pipe = yield* DesktopProfilePipe.DesktopProfilePipe;
    yield* pipe.disconnect(pipeId);
  }),
});

export const listProfilePipes = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROFILE_PIPE_LIST_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopProfilePipe.DesktopProfilePipeStatusSchema),
  handler: Effect.fn("desktop.ipc.profileSync.listProfilePipes")(function* () {
    const pipe = yield* DesktopProfilePipe.DesktopProfilePipe;
    return yield* pipe.list;
  }),
});

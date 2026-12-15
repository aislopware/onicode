import * as NodeOS from "node:os";

import {
  type SecretBrokerAdminActionResult,
  type SecretBrokerApproverAdminActionInput,
  type SecretBrokerApproverApproveInput,
  type SecretBrokerApproverApproveResult,
  type SecretBrokerApproverOvernightPassInput,
  type SecretBrokerApproverPairInput,
  type SecretBrokerApproverPairResult,
  type SecretBrokerApproverProbeResult,
  type SecretBrokerApproverSyncInput,
  type SecretBrokerApproverSyncResult,
  type SecretBrokerBitwardenAuthInput,
  type SecretBrokerCatalogListResult,
  type SecretBrokerOvernightPassResult,
  SecretBrokerRpcError,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as BrokerClient from "./BrokerClient.ts";
import * as SecretBrokerBinary from "./SecretBrokerBinary.ts";
import * as SecretRequests from "./SecretRequests.ts";

const PROBE_TIMEOUT_MS = 10_000;
const INTERACTIVE_APPROVER_TIMEOUT_MS = 180_000;
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const encodeUnknownJson = Schema.encodeUnknownEffect(UnknownJson);
const decodeUnknownJson = Schema.decodeUnknownEffect(UnknownJson);

interface RawApproverSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

interface RawApproverFailure {
  readonly ok: false;
  readonly code?: string;
  readonly error?: string;
  readonly two_factor_providers?: ReadonlyArray<number>;
}

type RawApproverEnvelope<T> = RawApproverSuccess<T> | RawApproverFailure;

interface RawProbeData {
  readonly availability?: string;
  readonly key_protection?: string;
  readonly approver_key_id_b64?: string | null;
  readonly pinned_brokers?: ReadonlyArray<{
    readonly brokerIdHex?: string;
    readonly broker_id_hex?: string;
  }>;
  readonly has_synced_scope?: boolean;
  readonly scope_item_count?: number;
  readonly server_url?: string | null;
  readonly last_synced_at?: number | null;
}

interface RawPairData {
  readonly broker_id_hex: string;
  readonly pairing_sas: string;
  readonly signed_registration_b64: string;
  readonly approver_key_id_b64: string;
}

interface RawSyncData {
  readonly server_url: string;
  readonly synced_at: number;
  readonly catalog_items?: ReadonlyArray<unknown>;
  readonly warnings?: ReadonlyArray<string>;
  readonly signed_catalog_publish_b64?: string | null;
  readonly publish_status?: string;
}

interface RawApproveData {
  readonly verdict: number;
  readonly signed_decision_b64: string;
  readonly resolved_item_name: string;
}

interface RawSignedEnvelopeData {
  readonly signed_cbor_b64: string;
}

interface RawCatalogItemData {
  readonly itemId: string;
  readonly name: string;
  readonly folderName?: string | null;
  readonly orgName?: string | null;
  readonly tier: string;
  readonly hosts: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly secret: boolean }>;
  readonly pinned: boolean;
  readonly changedSincePin?: boolean;
}

function encodeBitwardenAuthForApprover(
  auth: SecretBrokerBitwardenAuthInput,
): Record<string, unknown> {
  if (auth.kind === "password") {
    return {
      Password: {
        email: auth.email,
        master_password: auth.masterPassword,
        two_factor:
          auth.twoFactor === undefined
            ? null
            : { provider: auth.twoFactor.provider, token: auth.twoFactor.token },
      },
    };
  }
  if (auth.kind === "api_key") {
    return {
      ApiKey: {
        email: auth.email,
        client_id: auth.clientId,
        client_secret: auth.clientSecret,
        master_password: auth.masterPassword,
      },
    };
  }
  return {
    RefreshToken: {
      email: auth.email,
      refresh_token: auth.refreshToken,
    },
  };
}

export class ApproverClient extends Context.Service<
  ApproverClient,
  {
    readonly probe: Effect.Effect<SecretBrokerApproverProbeResult>;
    readonly pair: (
      input: SecretBrokerApproverPairInput,
    ) => Effect.Effect<SecretBrokerApproverPairResult, SecretBrokerRpcError>;
    readonly syncVault: (
      input: SecretBrokerApproverSyncInput,
    ) => Effect.Effect<SecretBrokerApproverSyncResult, SecretBrokerRpcError>;
    readonly listScope: Effect.Effect<SecretBrokerCatalogListResult, SecretBrokerRpcError>;
    readonly approve: (
      input: SecretBrokerApproverApproveInput,
    ) => Effect.Effect<SecretBrokerApproverApproveResult, SecretBrokerRpcError>;
    readonly createOvernightPass: (
      input: SecretBrokerApproverOvernightPassInput,
    ) => Effect.Effect<SecretBrokerOvernightPassResult, SecretBrokerRpcError>;
    readonly adminAction: (
      input: SecretBrokerApproverAdminActionInput,
    ) => Effect.Effect<SecretBrokerAdminActionResult, SecretBrokerRpcError>;
    readonly authorizePairing: (pairingId: string) => Effect.Effect<string, SecretBrokerRpcError>;
  }
>()("onicode/secrets/ApproverClient") {}

const make = Effect.fn("ApproverClient.make")(function* () {
  const binaries = yield* SecretBrokerBinary.SecretBrokerBinary;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const broker = yield* BrokerClient.BrokerClient;
  const secretRequestsOpt = yield* Effect.serviceOption(SecretRequests.SecretRequests);

  const runApproverCommand = Effect.fn("ApproverClient.runCommand")(function* <T>(
    args: ReadonlyArray<string>,
    stdinPayload?: Record<string, unknown>,
    timeoutMs: number = INTERACTIVE_APPROVER_TIMEOUT_MS,
  ): Effect.fn.Return<T, SecretBrokerRpcError> {
    const approverBin = yield* binaries.resolveApprover.pipe(
      Effect.mapError(
        (err) =>
          new SecretBrokerRpcError({
            code: "approver_unavailable",
            detail: err.message,
          }),
      ),
    );
    const stdinBytes =
      stdinPayload === undefined
        ? undefined
        : new TextEncoder().encode(
            yield* encodeUnknownJson(stdinPayload).pipe(
              Effect.tapError((cause) =>
                Effect.logDebug("Failed to encode Onicode Approver request payload", { cause }),
              ),
              Effect.mapError(
                () =>
                  new SecretBrokerRpcError({
                    code: "protocol_error",
                    detail: "Failed to encode Onicode Approver request payload.",
                  }),
              ),
            ),
          );

    const output = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(approverBin, [...args], {
            stdin: stdinBytes === undefined ? "ignore" : Stream.make(stdinBytes),
            stdout: "pipe",
            stderr: "pipe",
            killSignal: "SIGTERM",
            forceKillAfter: Duration.seconds(3),
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode: Number(exitCode) };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new SecretBrokerRpcError({
            code: "approver_exec_failed",
            detail: `Failed to launch Onicode Approver: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      ),
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new SecretBrokerRpcError({
              code: "timeout",
              detail: `Onicode Approver timed out running '${args[0] ?? "command"}'.`,
            }),
          ),
      }),
    );

    if (output.stdout.length === 0) {
      return yield* new SecretBrokerRpcError({
        code: output.exitCode === 0 ? "protocol_error" : "approver_error",
        detail:
          output.stderr ||
          `Onicode Approver exited with status ${output.exitCode} without returning JSON.`,
      });
    }

    const parsed = yield* decodeUnknownJson(output.stdout).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("Onicode Approver returned non-JSON output", {
          cause,
          exitCode: output.exitCode,
        }),
      ),
      Effect.mapError(
        () =>
          new SecretBrokerRpcError({
            code: "protocol_error",
            detail: `Onicode Approver returned non-JSON output (exit ${output.exitCode}).`,
          }),
      ),
    );

    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "ok" in parsed &&
      (parsed as { readonly ok: unknown }).ok === false
    ) {
      const failure = parsed as RawApproverFailure;
      const providers =
        failure.two_factor_providers && failure.two_factor_providers.length > 0
          ? ` [two_factor_providers=[${failure.two_factor_providers.join(",")}]]`
          : "";
      return yield* new SecretBrokerRpcError({
        code: failure.code ?? "approver_error",
        detail: `${failure.error ?? "Onicode Approver rejected the request."}${providers}`,
      });
    }

    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "ok" in parsed &&
      (parsed as { readonly ok: unknown }).ok === true &&
      "data" in parsed
    ) {
      return (parsed as RawApproverEnvelope<T> & { readonly ok: true }).data;
    }

    // `probe` returns raw JSON without `{ ok, data }` envelope.
    return parsed as T;
  });

  const probe: ApproverClient["Service"]["probe"] = runApproverCommand<RawProbeData>(
    ["probe", "--no-keys"],
    undefined,
    PROBE_TIMEOUT_MS,
  ).pipe(
    Effect.map((data): SecretBrokerApproverProbeResult => {
      const biometryType = data.availability ?? "unavailable";
      const biometryAvailable = biometryType === "touch_id" || biometryType === "companion_watch";
      const secureEnclave =
        data.key_protection === "secure_enclave" ||
        data.key_protection === "secure_enclave_login_keychain";
      return {
        available: true,
        biometryAvailable,
        biometryType,
        secureEnclave,
        ...(data.approver_key_id_b64 ? { approverKeyIdB64: data.approver_key_id_b64 } : {}),
        pinnedBrokerIds: (data.pinned_brokers ?? [])
          .map((b) => b.brokerIdHex ?? b.broker_id_hex)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
        hasSyncedScope: data.has_synced_scope === true,
        scopeItemCount: data.scope_item_count ?? 0,
        ...(data.server_url ? { serverUrl: data.server_url } : {}),
        ...(typeof data.last_synced_at === "number" ? { lastSyncedAt: data.last_synced_at } : {}),
      };
    }),
    Effect.catch((error) =>
      Effect.succeed({
        available: false,
        biometryAvailable: false,
        biometryType: "unavailable",
        secureEnclave: false,
        pinnedBrokerIds: [],
        hasSyncedScope: false,
        scopeItemCount: 0,
        detail: error.detail,
      } satisfies SecretBrokerApproverProbeResult),
    ),
  );

  const pair: ApproverClient["Service"]["pair"] = Effect.fn("ApproverClient.pair")(
    function* (input) {
      yield* broker.ensureReady;
      const status = yield* broker.status;
      if (!status.available) {
        return yield* new SecretBrokerRpcError({
          code: "broker_unavailable",
          detail: status.detail ?? "Secret broker is offline.",
        });
      }
      const mode = status.mode ?? "unavailable";
      const session = yield* broker.pairStart;
      const label = input.deviceLabel ?? `Onicode Desktop (${NodeOS.hostname()})`;
      const paired = yield* runApproverCommand<RawPairData>(["pair"], {
        uri: session.uri,
        device_label: label,
      }).pipe(
        Effect.tapError(() =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "approver_pair",
            outcome: "failed",
            mode,
          }),
        ),
      );
      const submitted = yield* broker.pairSubmit({
        pairingId: session.pairingId,
        signedRegistrationB64: paired.signed_registration_b64,
      });

      // In Managed / Dev mode with no existing approvers, confirm automatically using the hardware
      // approver's freshly computed SAS. In Isolated mode (or when adding a 2nd approver), return
      // the SAS so the user can confirm via `sudo onicode-broker pair` or an existing approver.
      const confirmed = yield* broker
        .pairConfirm({
          pairingId: session.pairingId,
          sas: paired.pairing_sas,
        })
        .pipe(
          Effect.map((res) => ({ ok: true as const, res })),
          Effect.catchIf(
            (err) => err.code === "unauthorized",
            (err) => Effect.succeed({ ok: false as const, err }),
          ),
        );

      yield* FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
        op: "approver_pair",
        outcome: "ok",
        mode,
      });

      return {
        pairingId: session.pairingId,
        brokerIdHex: paired.broker_id_hex,
        pairingSas: paired.pairing_sas,
        paired: confirmed.ok && confirmed.res.paired,
        requiresSudoConfirm: !confirmed.ok,
        apprKeyIdB64: submitted.apprKeyIdB64,
        deviceLabel: submitted.deviceLabel,
      };
    },
  );

  const syncVault: ApproverClient["Service"]["syncVault"] = Effect.fn("ApproverClient.syncVault")(
    function* (input) {
      yield* broker.ensureReady;
      const status = yield* broker.status;
      const mode = status.mode ?? "unavailable";
      const shouldPublish = input.publishToBroker !== false && status.available && status.brokerId;
      const syncData = yield* runApproverCommand<RawSyncData>(["sync-vault"], {
        server_url: input.serverUrl,
        auth: encodeBitwardenAuthForApprover(input.auth),
        ...(input.deviceName === undefined ? {} : { device_name: input.deviceName }),
        ...(input.extraCaPem === undefined ? {} : { extra_ca_pem: input.extraCaPem }),
        ...(shouldPublish ? { publish_to_broker_id_hex: status.brokerId } : {}),
      }).pipe(
        Effect.tapError(() =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "approver_sync",
            outcome: "failed",
            mode,
          }),
        ),
      );

      let published = false;
      const warnings = [...(syncData.warnings ?? [])];
      if (syncData.signed_catalog_publish_b64) {
        const pubResult = yield* broker
          .publishCatalogSigned(syncData.signed_catalog_publish_b64)
          .pipe(
            Effect.map((r) => r.saved),
            Effect.catch((err) => {
              warnings.push(`Synced locally, but broker catalog publish failed: ${err.detail}`);
              return Effect.succeed(false);
            }),
          );
        published = pubResult;
      }

      yield* FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
        op: "approver_sync",
        outcome: "ok",
        mode,
      });

      return {
        serverUrl: syncData.server_url,
        syncedAt: syncData.synced_at,
        catalogItemCount: syncData.catalog_items?.length ?? 0,
        warnings,
        published,
        publishStatus: published ? "published" : (syncData.publish_status ?? "skipped"),
      };
    },
  );

  const listScope: ApproverClient["Service"]["listScope"] = runApproverCommand<
    ReadonlyArray<RawCatalogItemData>
  >(["list-scope"], undefined, PROBE_TIMEOUT_MS).pipe(
    Effect.map((items) => ({
      items: items.map((item) => ({
        itemId: item.itemId,
        name: item.name,
        ...(item.folderName ? { folderName: item.folderName } : {}),
        ...(item.orgName ? { orgName: item.orgName } : {}),
        tier:
          item.tier === "tier_a" || item.tier === "TierA"
            ? ("tier_a" as const)
            : ("tier_b" as const),
        hosts: [...item.hosts],
        fields: item.fields.map((f) => ({ name: f.name, secret: f.secret })),
        pinned: item.pinned,
        ...(item.changedSincePin === undefined ? {} : { changedSincePin: item.changedSincePin }),
      })),
    })),
  );

  const approve: ApproverClient["Service"]["approve"] = Effect.fn("ApproverClient.approve")(
    function* (input) {
      const status = yield* broker.status;
      const verdictLabel = input.verdict === 1 ? "approve" : "decline";
      const args = input.verdict === 1 ? ["approve", "--ui"] : ["approve"];
      const approved = yield* runApproverCommand<RawApproveData>(args, {
        ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
        signed_descriptor_b64: input.signedDescriptorB64,
        verdict: input.verdict,
        ...(input.selectedCipherId === undefined
          ? {}
          : { selected_cipher_id: input.selectedCipherId }),
        ...(input.selectedFieldNames === undefined
          ? {}
          : { selected_field_names: [...input.selectedFieldNames] }),
        ...(input.acknowledgeChanged === undefined
          ? {}
          : { acknowledge_changed: input.acknowledgeChanged }),
      }).pipe(
        Effect.tapError((err) =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerApprovals, {
            surface: "desktop_touch_id",
            verdict: verdictLabel,
            outcome: err.code === "user_cancelled" ? "cancelled" : "failed",
          }),
        ),
      );

      if (Option.isNone(secretRequestsOpt)) {
        return yield* new SecretBrokerRpcError({
          code: "server_error",
          detail: "SecretRequests service is unavailable on this server.",
        });
      }

      yield* secretRequestsOpt.value
        .answer(
          {
            threadId: input.threadId,
            turnItemId: input.turnItemId,
            answer: {
              type: "sealed_lease",
              brokerRequestId: input.brokerRequestId,
              signedDecisionB64: approved.signed_decision_b64,
              itemLabel: approved.resolved_item_name || undefined,
            },
          },
          { surface: "desktop_touch_id" },
        )
        .pipe(
          Effect.mapError(
            (err) =>
              new SecretBrokerRpcError({
                code: "broker_error",
                detail: err.message,
              }),
          ),
        );

      const saved = yield* secretRequestsOpt.value.savedLease({
        threadId: input.threadId,
        turnItemId: input.turnItemId,
      });
      const granted = approved.verdict === 1 && Option.isSome(saved);

      return {
        status: granted ? ("granted" as const) : ("declined" as const),
        resolvedItemName: approved.resolved_item_name,
        ...(Option.isSome(saved) ? { grantId: saved.value.grantId } : {}),
      };
    },
  );

  const createOvernightPass: ApproverClient["Service"]["createOvernightPass"] = Effect.fn(
    "ApproverClient.createOvernightPass",
  )(function* (input) {
    const status = yield* broker.status;
    const envelope = yield* runApproverCommand<RawSignedEnvelopeData>(["create-overnight-pass"], {
      ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
      max_secs: input.maxSecs,
    });
    return yield* broker.createOvernightPassSigned(envelope.signed_cbor_b64);
  });

  const adminAction: ApproverClient["Service"]["adminAction"] = Effect.fn(
    "ApproverClient.adminAction",
  )(function* (input) {
    const status = yield* broker.status;
    const envelope = yield* runApproverCommand<RawSignedEnvelopeData>(["sign-admin"], {
      ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
      action: input.action,
      ...(input.target === undefined ? {} : { target_id: input.target }),
      ...(input.useRevokeKey === undefined ? {} : { use_revoke_key: input.useRevokeKey }),
    });
    return yield* broker.adminActionSigned(envelope.signed_cbor_b64);
  });

  const authorizePairing: ApproverClient["Service"]["authorizePairing"] = Effect.fn(
    "ApproverClient.authorizePairing",
  )(function* (pairingId) {
    const status = yield* broker.status;
    const envelope = yield* runApproverCommand<RawSignedEnvelopeData>(["sign-admin"], {
      ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
      action: "authorize_pairing",
      target_id: pairingId,
      use_revoke_key: false,
    });
    return envelope.signed_cbor_b64;
  });

  return ApproverClient.of({
    probe,
    pair,
    syncVault,
    listScope,
    approve,
    createOvernightPass,
    adminAction,
    authorizePairing,
  });
});

export const layer = Layer.effect(ApproverClient, make());

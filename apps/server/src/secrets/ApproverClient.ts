import * as NodeOS from "node:os";

import {
  type SecretBrokerAdminActionResult,
  type SecretBrokerApproverAdminActionInput,
  type SecretBrokerApproverApproveInput,
  type SecretBrokerApproverApproveResult,
  type SecretBrokerApproverOvernightPassInput,
  type SecretBrokerApproverPairInput,
  type SecretBrokerApproverPairResult,
  type SecretBrokerApproverPreviewInput,
  type SecretBrokerApproverPreviewResult,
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
import * as Semaphore from "effect/Semaphore";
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
  readonly orgId?: string | null;
  readonly orgName?: string | null;
  readonly tier: string;
  readonly hosts: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly secret: boolean }>;
  readonly pinned: boolean;
  readonly changedSincePin?: boolean;
}

interface RawVerifyDescriptorData {
  readonly desc_hash_hex: string;
  readonly broker_mode: string;
  readonly compact_reason: string;
  readonly verified_items: ReadonlyArray<string>;
  readonly verified_hosts: ReadonlyArray<string>;
  readonly exposure_label: string;
  readonly lifetime_label: string;
  readonly unverified_agent_note?: string | null;
  readonly descriptor?: {
    readonly items?: ReadonlyArray<{
      readonly cipher_id?: ReadonlyArray<number>;
    }>;
  };
}

function cipherBytesToBoundUuid(bytes: ReadonlyArray<number> | undefined): string | null {
  if (!bytes || bytes.length !== 16 || bytes.every((b) => b === 0)) return null;
  const hex = bytes.map((b) => (b & 0xff).toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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
        ...(auth.email === undefined ? {} : { email: auth.email }),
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
    readonly preview: (
      input: SecretBrokerApproverPreviewInput,
    ) => Effect.Effect<SecretBrokerApproverPreviewResult, SecretBrokerRpcError>;
    readonly approve: (
      input: SecretBrokerApproverApproveInput,
    ) => Effect.Effect<SecretBrokerApproverApproveResult, SecretBrokerRpcError>;
    readonly createOvernightPass: (
      input: SecretBrokerApproverOvernightPassInput,
    ) => Effect.Effect<SecretBrokerOvernightPassResult, SecretBrokerRpcError>;
    readonly adminAction: (
      input: SecretBrokerApproverAdminActionInput,
    ) => Effect.Effect<SecretBrokerAdminActionResult, SecretBrokerRpcError>;
    readonly authorizePairing: (input: {
      readonly pairingId: string;
      readonly apprKeyIdB64: string;
      readonly sas: string;
      readonly deviceLabel?: string | undefined;
    }) => Effect.Effect<string, SecretBrokerRpcError>;
  }
>()("onicode/secrets/ApproverClient") {}

const make = Effect.fn("ApproverClient.make")(function* () {
  const binaries = yield* SecretBrokerBinary.SecretBrokerBinary;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const broker = yield* BrokerClient.BrokerClient;
  const secretRequestsOpt = yield* Effect.serviceOption(SecretRequests.SecretRequests);
  // Serialize all state-mutating / counter-incrementing approver invocations so concurrent calls
  // never emit out-of-order replay counters that the broker rejects.
  const approverLock = yield* Semaphore.make(1);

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
          ? [...failure.two_factor_providers]
          : undefined;
      const suffix = providers ? ` [two_factor_providers=[${providers.join(",")}]]` : "";
      return yield* new SecretBrokerRpcError({
        code: failure.code ?? "approver_error",
        detail: `${failure.error ?? "Onicode Approver rejected the request."}${suffix}`,
        ...(providers === undefined ? {} : { twoFactorProviders: providers }),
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

  const isLocalApproverEnrolledOnBroker = Effect.fn("ApproverClient.isEnrolled")(function* (
    brokerId: string | undefined,
  ) {
    if (!brokerId) return false;
    const [probeRes, approversOpt] = yield* Effect.all([
      probe,
      broker.listApprovers.pipe(Effect.option),
    ]);
    const pinnedLocally =
      probeRes.available &&
      probeRes.pinnedBrokerIds.some((id) => id.toLowerCase() === brokerId.toLowerCase());
    if (!pinnedLocally) return false;
    if (Option.isNone(approversOpt)) return false;
    if (!probeRes.approverKeyIdB64) return false;
    return approversOpt.value.approvers.some(
      (a) => !a.revoked && a.apprKeyIdB64 === probeRes.approverKeyIdB64,
    );
  });

  const pair: ApproverClient["Service"]["pair"] = Effect.fn("ApproverClient.pair")(
    function* (input) {
      return yield* approverLock.withPermits(1)(
        Effect.gen(function* () {
          yield* broker.ensureReady;
          const status = yield* broker.status;
          if (!status.available) {
            return yield* new SecretBrokerRpcError({
              code: "broker_unavailable",
              detail: status.detail ?? "Secret broker is offline.",
            });
          }
          const mode = status.mode ?? "unavailable";
          const runPair = Effect.gen(function* () {
            const session = yield* broker.pairStart;
            const label = input.deviceLabel ?? `Onicode Desktop (${NodeOS.hostname()})`;
            const paired = yield* runApproverCommand<RawPairData>(["pair"], {
              uri: session.uri,
              device_label: label,
            });
            const submitted = yield* broker.pairSubmit({
              pairingId: session.pairingId,
              signedRegistrationB64: paired.signed_registration_b64,
            });

            // Auto-confirm only for first-time Managed/Dev bootstrap; never relay `pairing_sas`
            // for Isolated sudo confirmation or add a 2nd approver without explicit authorization.
            const canAutoConfirm =
              (mode === "managed" && status.approverCount === 0) || mode === "dev";
            if (!canAutoConfirm) {
              return {
                pairingId: session.pairingId,
                brokerIdHex: paired.broker_id_hex,
                paired: false,
                requiresSudoConfirm: mode === "isolated" || status.approverCount > 0,
                requiresExistingApprover: status.approverCount > 0,
                ...(status.socketPath ? { socketPath: status.socketPath } : {}),
                apprKeyIdB64: submitted.apprKeyIdB64,
                deviceLabel: submitted.deviceLabel,
              } satisfies SecretBrokerApproverPairResult;
            }

            const confirmed = yield* broker.pairConfirm({
              pairingId: session.pairingId,
              sas: paired.pairing_sas,
            });

            return {
              pairingId: session.pairingId,
              brokerIdHex: paired.broker_id_hex,
              pairingSas: paired.pairing_sas,
              paired: confirmed.paired,
              requiresSudoConfirm: false,
              requiresExistingApprover: false,
              ...(status.socketPath ? { socketPath: status.socketPath } : {}),
              apprKeyIdB64: submitted.apprKeyIdB64,
              deviceLabel: submitted.deviceLabel,
            } satisfies SecretBrokerApproverPairResult;
          });

          return yield* runPair.pipe(
            Effect.tap((res) =>
              FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
                op: "approver_pair",
                outcome: res.paired ? "ok" : "denied",
                mode,
              }),
            ),
            Effect.tapError(() =>
              FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
                op: "approver_pair",
                outcome: "failed",
                mode,
              }),
            ),
          );
        }),
      );
    },
  );

  const syncVault: ApproverClient["Service"]["syncVault"] = Effect.fn("ApproverClient.syncVault")(
    function* (input) {
      return yield* approverLock.withPermits(1)(
        Effect.gen(function* () {
          yield* broker.ensureReady;
          const status = yield* broker.status;
          const mode = status.mode ?? "unavailable";
          const enrolled =
            input.publishToBroker !== false && status.available && status.brokerId
              ? yield* isLocalApproverEnrolledOnBroker(status.brokerId)
              : false;
          const warnings: Array<string> = [];
          if (input.publishToBroker !== false && status.available && !enrolled) {
            warnings.push(
              "Vault synced locally to Onicode Approver; pair this Mac with the broker to publish the signed catalog.",
            );
          }

          const syncData = yield* runApproverCommand<RawSyncData>(["sync-vault"], {
            server_url: input.serverUrl,
            auth: encodeBitwardenAuthForApprover(input.auth),
            ...(input.deviceName === undefined ? {} : { device_name: input.deviceName }),
            ...(input.extraCaPem === undefined ? {} : { extra_ca_pem: input.extraCaPem }),
            ...(enrolled && status.brokerId ? { publish_to_broker_id_hex: status.brokerId } : {}),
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
          warnings.push(...(syncData.warnings ?? []));
          const attemptedPublish = Boolean(syncData.signed_catalog_publish_b64);
          if (syncData.signed_catalog_publish_b64) {
            const pubResult = yield* broker
              .publishCatalogSigned(syncData.signed_catalog_publish_b64)
              .pipe(
                Effect.map((r) => {
                  if (!r.saved) {
                    warnings.push(
                      "Synced locally, but the broker declined to save the signed catalog.",
                    );
                  }
                  return r.saved;
                }),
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

          const publishStatus = published
            ? "published"
            : attemptedPublish
              ? "failed"
              : syncData.publish_status === "published"
                ? "skipped"
                : (syncData.publish_status ?? "skipped");

          return {
            serverUrl: syncData.server_url,
            syncedAt: syncData.synced_at,
            catalogItemCount: syncData.catalog_items?.length ?? 0,
            warnings,
            published,
            publishStatus,
          };
        }),
      );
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
        ...(item.orgId ? { orgId: item.orgId } : {}),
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

  const preview: ApproverClient["Service"]["preview"] = Effect.fn("ApproverClient.preview")(
    function* (input) {
      yield* broker.ensureReady;
      const status = yield* broker.status;
      const verified = yield* runApproverCommand<RawVerifyDescriptorData>(
        ["verify"],
        {
          ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
          signed_descriptor_b64: input.signedDescriptorB64,
          ...(status.mode === "dev" ? { allow_dev_tag: true } : {}),
        },
        PROBE_TIMEOUT_MS,
      );
      const boundCipherIds = (verified.descriptor?.items ?? [])
        .map((item) => cipherBytesToBoundUuid(item.cipher_id))
        .filter((uuid): uuid is string => uuid !== null);
      return {
        descHashHex: verified.desc_hash_hex,
        brokerMode: verified.broker_mode,
        compactReason: verified.compact_reason,
        verifiedItems: [...verified.verified_items],
        verifiedHosts: [...verified.verified_hosts],
        exposureLabel: verified.exposure_label,
        lifetimeLabel: verified.lifetime_label,
        ...(verified.unverified_agent_note
          ? { unverifiedAgentNote: verified.unverified_agent_note }
          : {}),
        hasBoundItems: boundCipherIds.length > 0,
        boundCipherIds,
      };
    },
  );

  const approve: ApproverClient["Service"]["approve"] = Effect.fn("ApproverClient.approve")(
    function* (input) {
      return yield* approverLock.withPermits(1)(
        Effect.gen(function* () {
          if (Option.isNone(secretRequestsOpt)) {
            return yield* new SecretBrokerRpcError({
              code: "server_error",
              detail: "SecretRequests service is unavailable on this server.",
            });
          }
          // Pre-validate card state BEFORE triggering Touch ID so stale/answered cards never
          // burn a biometric gesture or increment the approver replay counter.
          const isPending = yield* secretRequestsOpt.value.isCardPending({
            threadId: input.threadId,
            turnItemId: input.turnItemId,
          });
          if (!isPending) {
            return yield* new SecretBrokerRpcError({
              code: "already_answered",
              detail: "This secret request is no longer pending.",
            });
          }

          yield* broker.ensureReady;
          const status = yield* broker.status;
          const verdictLabel = input.verdict === 1 ? "approve" : "decline";
          const args = input.verdict === 1 ? ["approve", "--ui"] : ["approve"];
          const approved = yield* runApproverCommand<RawApproveData>(args, {
            ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
            signed_descriptor_b64: input.signedDescriptorB64,
            verdict: input.verdict,
            ...(status.mode === "dev" ? { allow_dev_tag: true } : {}),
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
              Effect.tapError(() =>
                FeatureMetrics.count(FeatureMetrics.vaultBrokerApprovals, {
                  surface: "desktop_touch_id",
                  verdict: verdictLabel,
                  outcome: "failed",
                }),
              ),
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
        }),
      );
    },
  );

  const createOvernightPass: ApproverClient["Service"]["createOvernightPass"] = Effect.fn(
    "ApproverClient.createOvernightPass",
  )(function* (input) {
    return yield* approverLock.withPermits(1)(
      Effect.gen(function* () {
        yield* broker.ensureReady;
        const status = yield* broker.status;
        const envelope = yield* runApproverCommand<RawSignedEnvelopeData>(
          ["create-overnight-pass"],
          {
            ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
            max_secs: input.maxSecs,
          },
        );
        return yield* broker.createOvernightPassSigned(envelope.signed_cbor_b64);
      }),
    );
  });

  const adminAction: ApproverClient["Service"]["adminAction"] = Effect.fn(
    "ApproverClient.adminAction",
  )(function* (input) {
    return yield* approverLock.withPermits(1)(
      Effect.gen(function* () {
        yield* broker.ensureReady;
        const status = yield* broker.status;
        const envelope = yield* runApproverCommand<RawSignedEnvelopeData>(["sign-admin"], {
          ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
          action: input.action,
          ...(input.target === undefined ? {} : { target_id: input.target }),
          ...(input.useRevokeKey === undefined ? {} : { use_revoke_key: input.useRevokeKey }),
        });
        return yield* broker.adminActionSigned(envelope.signed_cbor_b64);
      }),
    );
  });

  const authorizePairing: ApproverClient["Service"]["authorizePairing"] = Effect.fn(
    "ApproverClient.authorizePairing",
  )(function* (input) {
    return yield* approverLock.withPermits(1)(
      Effect.gen(function* () {
        yield* broker.ensureReady;
        const status = yield* broker.status;
        const boundTarget = `${input.pairingId}:${input.apprKeyIdB64}:${input.sas.trim()}`;
        const envelope = yield* runApproverCommand<RawSignedEnvelopeData>(["sign-admin"], {
          ...(status.brokerId ? { broker_id_hex: status.brokerId } : {}),
          action: "authorize_pairing",
          target_id: boundTarget,
          use_revoke_key: false,
          ...(input.deviceLabel === undefined ? {} : { display_label: input.deviceLabel }),
        });
        return envelope.signed_cbor_b64;
      }),
    );
  });

  return ApproverClient.of({
    probe,
    pair,
    syncVault,
    listScope,
    preview,
    approve,
    createOvernightPass,
    adminAction,
    authorizePairing,
  });
});

export const layer = Layer.effect(ApproverClient, make());

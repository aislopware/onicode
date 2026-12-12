import { requireOptionalNativeModule } from "expo";

export interface BiometryProbeResult {
  readonly available: boolean;
  readonly biometryType: "face_id" | "touch_id" | "optic_id" | "biometric_strong" | "unavailable";
  readonly secureEnclave: boolean;
}

export interface SignedBiometricApproval {
  readonly requestId: string;
  /** 64-byte raw low-S `r || s` P-256 ECDSA signature encoded as URL_SAFE_NO_PAD Base64URL. */
  readonly signatureRawLowSB64Url: string;
  /** 65-byte uncompressed SEC1 public key (`0x04 || X || Y`) encoded as URL_SAFE_NO_PAD Base64URL. */
  readonly publicKeySec1B64Url: string;
  /** 16-byte approver key ID (`SHA-256(pk_sec1)[..16]`) encoded as URL_SAFE_NO_PAD Base64URL. */
  readonly approverKeyIdB64Url: string;
  /** Canonical CBOR `SignedDecision` with HPKE-sealed Bitwarden fields (populated when `liboni_vault_core` is linked). */
  readonly signedDecisionB64?: string;
  readonly biometryType: string;
}

interface OniBiometricVaultNativeModule {
  probeBiometry(): Promise<BiometryProbeResult>;
  verifyBrokerEd25519?(
    brokerPkB64Url: string,
    domainTag: string,
    payloadB64Url: string,
    sigB64Url: string,
  ): Promise<boolean>;
  signApprovalDecision(
    requestId: string,
    verifiedSummary: string,
    messageB64Url: string,
  ): Promise<SignedBiometricApproval>;
}

const nativeModule =
  requireOptionalNativeModule<OniBiometricVaultNativeModule>("OniBiometricVault");

export async function probeBiometricVault(): Promise<BiometryProbeResult> {
  if (!nativeModule) {
    return { available: false, biometryType: "unavailable", secureEnclave: false };
  }
  return nativeModule.probeBiometry();
}

export async function signBiometricApproval(input: {
  readonly requestId: string;
  readonly verifiedSummary: string;
  readonly messageB64Url: string;
}): Promise<SignedBiometricApproval> {
  if (!nativeModule) {
    throw new Error("OniBiometricVault native module is not available in this build.");
  }
  return nativeModule.signApprovalDecision(
    input.requestId,
    input.verifiedSummary,
    input.messageB64Url,
  );
}

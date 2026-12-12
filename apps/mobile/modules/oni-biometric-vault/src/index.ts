import { requireOptionalNativeModule } from "expo";

export interface BiometryProbeResult {
  readonly available: boolean;
  readonly biometryType: "face_id" | "touch_id" | "optic_id" | "biometric_strong" | "unavailable";
  readonly secureEnclave: boolean;
}

export interface SignedBiometricApproval {
  readonly requestId: string;
  readonly signatureDerB64: string;
  readonly publicKeyX963B64: string;
  readonly biometryType: string;
}

interface OniBiometricVaultNativeModule {
  probeBiometry(): Promise<BiometryProbeResult>;
  signApprovalDecision(
    requestId: string,
    verifiedSummary: string,
    digestB64: string,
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
  readonly digestB64: string;
}): Promise<SignedBiometricApproval> {
  if (!nativeModule) {
    throw new Error("OniBiometricVault native module is not available in this build.");
  }
  return nativeModule.signApprovalDecision(input.requestId, input.verifiedSummary, input.digestB64);
}

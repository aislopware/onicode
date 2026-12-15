//! Android JNI bridge (`liboni_vault_core.so`) exporting a single panic-safe entry point
//! `Java_expo_modules_onibiometricvault_OniVaultCoreBridge_nativeCall` backed by
//! `crate::ffi::dispatch_json_op`.
//!
//! Safety guarantees:
//! - Entire body wrapped in `std::panic::catch_unwind` (with `panic = "unwind"` in release profile).
//! - Clears any pending JNI exception via `env.exception_clear()` before allocating fallback strings.
//! - Zeroizes request & response `String` buffers containing sensitive credentials/keys on drop.

use std::panic::AssertUnwindSafe;

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use zeroize::Zeroizing;

#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_onibiometricvault_OniVaultCoreBridge_nativeCall<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    op: JString<'local>,
    req_json: JString<'local>,
) -> jstring {
    let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let op_str: String = match env.get_string(&op) {
            Ok(s) => s.into(),
            Err(_) => {
                let _ = env.exception_clear();
                return env
                    .new_string(
                        "{\"ok\":false,\"code\":\"jni_error\",\"error\":\"invalid JNI op string\"}",
                    )
                    .map(|s| s.into_raw())
                    .unwrap_or(std::ptr::null_mut());
            }
        };
        let req_str: Zeroizing<String> = match env.get_string(&req_json) {
            Ok(s) => Zeroizing::new(s.into()),
            Err(_) => {
                let _ = env.exception_clear();
                return env
                    .new_string("{\"ok\":false,\"code\":\"jni_error\",\"error\":\"invalid JNI req_json string\"}")
                    .map(|s| s.into_raw())
                    .unwrap_or(std::ptr::null_mut());
            }
        };

        let response_json = Zeroizing::new(crate::ffi::dispatch_json_op(&op_str, &req_str));
        env.new_string(response_json.as_str())
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }));

    match result {
        Ok(ptr) => ptr,
        Err(_) => {
            let _ = env.exception_clear();
            env.new_string(
                "{\"ok\":false,\"code\":\"internal_panic\",\"error\":\"internal rust panic in JNI bridge\"}",
            )
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut())
        }
    }
}

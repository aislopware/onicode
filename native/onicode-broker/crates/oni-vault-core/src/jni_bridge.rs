//! Android JNI bridge (`liboni_vault_core.so`) exporting a single panic-safe entry point
//! `Java_expo_modules_onibiometricvault_OniVaultCoreBridge_nativeCall` backed by
//! `crate::ffi::dispatch_json_op`.

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;

#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_onibiometricvault_OniVaultCoreBridge_nativeCall<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    op: JString<'local>,
    req_json: JString<'local>,
) -> jstring {
    let op_str: String = match env.get_string(&op) {
        Ok(s) => s.into(),
        Err(_) => {
            return env
                .new_string("{\"ok\":false,\"error\":\"invalid JNI op string\"}")
                .map(|s| s.into_raw())
                .unwrap_or(std::ptr::null_mut());
        }
    };
    let req_str: String = match env.get_string(&req_json) {
        Ok(s) => s.into(),
        Err(_) => {
            return env
                .new_string("{\"ok\":false,\"error\":\"invalid JNI req_json string\"}")
                .map(|s| s.into_raw())
                .unwrap_or(std::ptr::null_mut());
        }
    };

    let response_json = crate::ffi::dispatch_json_op(&op_str, &req_str);
    env.new_string(response_json)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

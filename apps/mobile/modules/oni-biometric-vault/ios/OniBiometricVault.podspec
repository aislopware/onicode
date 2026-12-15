Pod::Spec.new do |s|
  s.name = 'OniBiometricVault'
  s.version = '1.0.0'
  s.summary = 'Hardware-backed biometric signing and zero-exposure Bitwarden vault approval for Onicode.'
  s.author = 'Onicode Tools'
  s.homepage = 'https://onicode.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.vendored_frameworks = 'Vendor/liboni_vault_core.xcframework'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64',
  }
  s.user_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.frameworks = 'CryptoKit', 'LocalAuthentication', 'Security'
  s.swift_version = '5.9'
end

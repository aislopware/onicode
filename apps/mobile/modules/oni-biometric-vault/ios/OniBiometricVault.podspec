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
  s.frameworks = 'CryptoKit', 'LocalAuthentication', 'Security'
end

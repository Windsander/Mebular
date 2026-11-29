Pod::Spec.new do |s|
  s.name           = 'MebularControllerKeys'
  s.version        = '0.1.0'
  s.summary        = 'Hardware-backed P-256 controller keys for Mebular.'
  s.description    = 'Secure Enclave P-256 signing and ECDH keys with optional biometric access control.'
  s.author         = 'Mebular'
  s.homepage       = 'https://mebular.ai'
  s.license        = { :type => 'MIT' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :path => '.' }
  s.static_framework = true
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end

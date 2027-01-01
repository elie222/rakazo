Pod::Spec.new do |s|
  s.name           = 'RakazoTinyAsr'
  s.version        = '0.1.0'
  s.summary        = 'On-device speech recognition backed by TinyASR (INT4 Zipformer)'
  s.author         = ''
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.libraries = 'z'

  xcframework = File.join(__dir__, 'Frameworks', 'TinyAsrCore.xcframework')
  if File.exist?(xcframework)
    s.vendored_frameworks = 'Frameworks/TinyAsrCore.xcframework'
    s.pod_target_xcconfig = {
      'DEFINES_MODULE' => 'YES',
      'SWIFT_ACTIVE_COMPILATION_CONDITIONS' => '$(inherited) TINYASR_NATIVE_LINKED',
    }
  else
    s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  end

  s.source_files = '**/*.swift'
end

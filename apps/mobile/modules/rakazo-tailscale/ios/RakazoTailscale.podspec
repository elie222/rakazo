Pod::Spec.new do |s|
  s.name           = 'RakazoTailscale'
  s.version        = '0.1.0'
  s.summary        = 'Joins a tailnet from inside the app (libtailscale)'
  s.author         = ''
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.license        = { :type => 'BSD-3-Clause (libtailscale)' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'Expo'
  s.dependency 'React-Core'

  # scripts/build-libtailscale.sh writes both during prebuild.
  s.vendored_frameworks = 'Frameworks/RakazoTailscale.xcframework'
  s.resource_bundles = { 'RakazoTailscaleNotices' => ['Frameworks/THIRD_PARTY_NOTICES.txt'] }
  s.frameworks = 'Network', 'Security', 'WebKit', 'SystemConfiguration'
  s.libraries = 'resolv'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.swift'
end

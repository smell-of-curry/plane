# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

# Only the disposable, prebuilt simulator project has this UI test target.
require 'xcodeproj'

project = Xcodeproj::Project.open(Dir['ios/*.xcodeproj'].fetch(0))
app = project.targets.find { |target| target.symbol_type == :application }
tests = project.new_target(:ui_test_bundle, 'PlaneUITests', :ios, '16.4')
tests.add_dependency(app)
tests.add_file_references([project.main_group.new_file(File.join(__dir__, 'NavigationTests.swift'))])
tests.build_configurations.each do |config|
  config.build_settings.merge!(
    'TEST_TARGET_NAME' => app.name,
    'PRODUCT_NAME' => '$(TARGET_NAME)',
    'ONLY_ACTIVE_ARCH' => 'YES',
    'SWIFT_VERSION' => '5.0',
    'GENERATE_INFOPLIST_FILE' => 'YES',
    'PRODUCT_BUNDLE_IDENTIFIER' => 'com.example.plane.navigation-tests',
    'INFOPLIST_KEY_NSAppTransportSecurity_NSAllowsLocalNetworking' => 'YES'
  )
end
project.save
scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(app)
scheme.add_test_target(tests)
scheme.set_launch_target(app)
scheme.save_as(project.path, 'PlaneSmoke', true)

# iOS device test build

This branch is for testing iCloud saves on real devices. It isn't meant to be merged. It contains:

- current `master`
- [#11151](https://github.com/wesnoth/wesnoth/pull/11151) by landarwasright: saves in iCloud Drive
- three follow-ups to #11151: fix the iCloud container key, bring local saves into iCloud, and a simulator-only test switch
- [#11908](https://github.com/wesnoth/wesnoth/pull/11908): dependency script fixes
- [#11909](https://github.com/wesnoth/wesnoth/pull/11909): keep the game inside the horizontal safe area

You need a Mac with Xcode, a paid Apple Developer team, and an iPhone and iPad on iOS 15 or later.

## Build

Use a checkout path without spaces.

```sh
brew install cmake autoconf autoconf-archive automake libtool gettext scons
git clone --branch ios/device-test --recurse-submodules https://github.com/albarago/wesnoth-web.git wesnoth-ios-test
cd wesnoth-ios-test
IOS_BUILD_SIMULATOR_DEPS=0 ./projectfiles/Xcode/ios/build_ios_deps
```

Then archive with your own team and a test bundle ID:

```sh
xcodebuild archive \
  -project "projectfiles/Xcode/The Battle for Wesnoth.xcodeproj" \
  -scheme "The Battle for Wesnoth" \
  -configuration SignedRelease \
  -destination "generic/platform=iOS" \
  -archivePath build/Wesnoth.xcarchive \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM=YOUR_TEAM_ID \
  APP_BUNDLE_ID=com.example.WesnothTest
```

Open `build/Wesnoth.xcarchive` in Xcode's Organizer to distribute it through TestFlight or as an ad hoc or development build.

Two things to watch for:

- **Use `SignedRelease`.** It is the only configuration with the iCloud entitlements. A Debug build runs, but always falls back to local saves.
- **Pass the team on the command line.** `SignedRelease` sets Wesnoth's own team in the project file, which overrides `DEVELOPMENT_TEAM` in `local.xcconfig`.

The App ID needs the iCloud capability with iCloud Documents and a container named `iCloud.` followed by the bundle ID. If automatic signing doesn't create them, add them under Certificates, Identifiers & Profiles.

## Test plan

Sign in to the same iCloud account on both devices, with iCloud Drive on.

1. On the phone, start a campaign, play to turn 2 and save as `sync-test`.
2. On the iPad, open **Load Game** in Wesnoth and load `sync-test` at turn 2. Seeing the file in the Files app isn't enough. Note how long it took to appear.
3. On the iPad, play to turn 3 and save over it.
4. On the phone, load it in the game. It should open at turn 3.
5. Turn on airplane mode on the phone, save, turn it off, and check what the iPad sees.
6. Turn off iCloud Drive for Wesnoth, save, turn it back on, and check that the save appears in the Load dialog.
7. On the phone, check in both landscape directions that **Menu**, **Actions** and the minimap are clear of the notch and respond to taps.

## Not tested yet

Signing, real iCloud syncing, and running on a device.

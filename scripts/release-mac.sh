#!/bin/bash
set -euo pipefail
if ! security find-identity -v -p codesigning | grep -q '"Developer ID Application:'; then
  echo '缺少 Developer ID Application 证书及对应私钥。' >&2
  exit 1
fi
export APPLE_KEYCHAIN_PROFILE="${APPLE_KEYCHAIN_PROFILE:-tk-replica-notary}"
xcrun notarytool history --keychain-profile "$APPLE_KEYCHAIN_PROFILE" >/dev/null
bash scripts/model.sh
npm run typecheck
npm run test:core
npm run build
version=$(node -p "require('./package.json').version")
dmg="release/TK Replica Studio-$version-arm64.dmg"
app="release/mac-arm64/TK Replica Studio.app"
./node_modules/.bin/electron-builder --mac dmg --arm64 --publish never -c.forceCodeSigning=true -c.dmg.sign=true
codesign --verify --deep --strict --verbose=2 "$app"
xcrun stapler validate "$app"
spctl --assess --type execute -vv "$app"
xcrun notarytool submit "$dmg" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --wait
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature -vv "$dmg"
(cd release && shasum -a 256 "$(basename "$dmg")" > SHA256SUMS)

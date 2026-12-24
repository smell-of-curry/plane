#!/usr/bin/env bash
set -euo pipefail
umask 077
mkdir "$RUNNER_TEMP/source"
cp -R apps/mobile/. "$RUNNER_TEMP/source/"
cd "$RUNNER_TEMP/source"
printf '%s' "$PLANE_IDENTITY" > app.private.json
printf '%s\n' "$RECIPIENT_CERT" > "$RUNNER_TEMP/recipient.pem"
unset PLANE_IDENTITY RECIPIENT_CERT
openssl x509 -checkend 0 -noout -in "$RUNNER_TEMP/recipient.pem"
bash "$GITHUB_WORKSPACE/.github/mobile-release/build.sh" "$1" "$BUILD_NUMBER" "$RUNNER_TEMP/output"
cd "$RUNNER_TEMP/output"
shasum -a 256 unsigned.tar.gz
openssl cms -encrypt -binary -aes-256-cbc -outform DER -in unsigned.tar.gz \
  -out unsigned.cms "$RUNNER_TEMP/recipient.pem"

#!/bin/sh
set -eu

# Verifies and bundles the macOS pi-env daemon (arm64 + x64 universal binary) into Rei Link.app/Contents/Helpers/pi-env.
MANIFEST="${SRCROOT}/Scripts/pi-env.sha256"
PKG_DIR="${SRCROOT}/../../node_modules/@earendil-works/pi-env"

if [ ! -d "${PKG_DIR}/bin" ]; then
  echo "error: @earendil-works/pi-env is missing at ${PKG_DIR}. Run npm ci at the repository root." >&2
  exit 1
fi

EXPECTED_VERSION=$(awk '$1 == "version" { print $2 }' "${MANIFEST}")
EXPECTED_ARM64=$(awk '$1 == "arm64" { print $2 }' "${MANIFEST}")
EXPECTED_X64=$(awk '$1 == "x64" { print $2 }' "${MANIFEST}")

ACTUAL_VERSION=$(/usr/bin/python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "${PKG_DIR}/package.json")
if [ "${ACTUAL_VERSION}" != "${EXPECTED_VERSION}" ]; then
  echo "error: pi-env version mismatch: expected ${EXPECTED_VERSION}, got ${ACTUAL_VERSION}" >&2
  exit 1
fi

ARM64_BIN="${PKG_DIR}/bin/pi-env-darwin-arm64/pi-env"
X64_BIN="${PKG_DIR}/bin/pi-env-darwin-x64/pi-env"

ACTUAL_ARM64=$(/usr/bin/shasum -a 256 "${ARM64_BIN}" | awk '{ print $1 }')
ACTUAL_X64=$(/usr/bin/shasum -a 256 "${X64_BIN}" | awk '{ print $1 }')

if [ "${ACTUAL_ARM64}" != "${EXPECTED_ARM64}" ]; then
  echo "error: pi-env arm64 SHA-256 mismatch: expected ${EXPECTED_ARM64}, got ${ACTUAL_ARM64}" >&2
  exit 1
fi
if [ "${ACTUAL_X64}" != "${EXPECTED_X64}" ]; then
  echo "error: pi-env x64 SHA-256 mismatch: expected ${EXPECTED_X64}, got ${ACTUAL_X64}" >&2
  exit 1
fi

HELPERS_DIR="${TARGET_BUILD_DIR}/${CONTENTS_FOLDER_PATH}/Helpers"
RESOURCES_DIR="${TARGET_BUILD_DIR}/${CONTENTS_FOLDER_PATH}/Resources"
OUT_BIN="${HELPERS_DIR}/pi-env"
OUT_VERSION="${RESOURCES_DIR}/pi-env.version"

mkdir -p "${HELPERS_DIR}" "${RESOURCES_DIR}"
rm -f "${HELPERS_DIR}/pi-env.version"
/usr/bin/lipo -create "${ARM64_BIN}" "${X64_BIN}" -output "${OUT_BIN}"
chmod 0755 "${OUT_BIN}"
printf '%s\n' "${EXPECTED_VERSION}" > "${OUT_VERSION}"

SIGN_ID="${EXPANDED_CODE_SIGN_IDENTITY:-${CODE_SIGN_IDENTITY:--}}"
if [ -n "${SIGN_ID}" ] && [ "${SIGN_ID}" != "-" ]; then
  /usr/bin/codesign --force --sign "${SIGN_ID}" --options runtime "${OUT_BIN}"
else
  /usr/bin/codesign --force --sign - "${OUT_BIN}"
fi

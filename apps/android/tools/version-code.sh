#!/usr/bin/env bash
# Print the Android versionCode for a release version: tools/version-code.sh X.Y.Z or X.Y.Z-suffix (no leading "v").
#
# versionCode = (major*10000 + minor*100 + patch) * 100 + stage. Android and the in-app update check both compare only this
# number, so a pre-release has to count lower than its final release. The stage is 99 for the final release, 60 + N for
# -rc.N, 30 + N for -beta.N, N for -alpha.N (N up to 29) and 0 for any other suffix. Releases up to 0.3.1 used the part in
# brackets alone, which is lower than any code made here.
set -euo pipefail

die() { printf 'version-code: %s\n' "$*" >&2; exit 1; }

[ "$#" -eq 1 ] || die "give one version."
VERSION=$1
version_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$'
[[ $VERSION =~ $version_re ]] || die "version \"$VERSION\" is not X.Y.Z or X.Y.Z-suffix (no leading v)."
major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]} suffix=${BASH_REMATCH[4]}
# Check the length first so that the arithmetic below can never overflow.
[ "${#major}" -le 4 ] && [ "${#minor}" -le 2 ] && [ "${#patch}" -le 2 ] && [ "$major" -le 2099 ] \
  || die "version $VERSION does not fit: minor and patch must be below 100 and major at most 2099."

stage_re='^-(alpha|beta|rc)(\.?(0|[1-9][0-9]?))?$'
if [ -z "$suffix" ]; then
  stage=99
elif [[ $suffix =~ $stage_re ]]; then
  n=${BASH_REMATCH[3]:-0}
  [ "$n" -le 29 ] || die "pre-release number $n in $VERSION is above 29."
  case "${BASH_REMATCH[1]}" in alpha) stage=$n ;; beta) stage=$((30 + n)) ;; rc) stage=$((60 + n)) ;; esac
elif [[ $suffix =~ ^-(alpha|beta|rc)([.-]?[0-9]|$) ]]; then
  die "write the pre-release number of $VERSION as -rc.1, from 0 to 29."
else
  stage=0
fi

base=$((major * 10000 + minor * 100 + patch))
[ "$base" -ge 1 ] || die "version $VERSION gives no versionCode above 0."
printf '%s\n' "$((base * 100 + stage))"

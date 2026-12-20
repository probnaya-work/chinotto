#!/usr/bin/env bash
# Only a public X.509 recipient certificate is supplied to the runner.
set -euo pipefail
test -s "$1"
test -n "$RECIPIENT_CERT"
cert=$(mktemp)
trap 'rm -f "$cert"' EXIT
printf '%s' "$RECIPIENT_CERT" | openssl base64 -d -A > "$cert"
openssl x509 -in "$cert" -checkend 0 -noout
openssl cms -encrypt -binary -aes-256-gcm -outform DER -in "$1" -out "$2" "$cert"
test -s "$2"

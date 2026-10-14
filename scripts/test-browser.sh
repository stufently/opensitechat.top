#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
osc_browser_tls=$(mktemp -d /var/tmp/osc-browser-tls.XXXXXXXX)
trap 'rm -rf -- "$osc_browser_tls"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout "$osc_browser_tls/key.pem" -out "$osc_browser_tls/cert.pem" -subj '/CN=localhost' -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' > "$osc_browser_tls/openssl.log" 2>&1
export OSC_TEST_SMTP_KEY="$osc_browser_tls/key.pem"
export OSC_TEST_SMTP_CERT="$osc_browser_tls/cert.pem"
cat "$osc_browser_tls/cert.pem" > "$osc_browser_tls/trusted.pem"
if [[ -n "${NODE_EXTRA_CA_CERTS:-}" ]]; then cat "$NODE_EXTRA_CA_CERTS" >> "$osc_browser_tls/trusted.pem"; fi
export NODE_EXTRA_CA_CERTS="$osc_browser_tls/trusted.pem"
node_modules/.bin/playwright test "$@"

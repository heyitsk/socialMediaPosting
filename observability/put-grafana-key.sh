#!/usr/bin/env bash
# Stores the Grafana Cloud OTLP ingest credentials in SSM for production.
# Run in your own terminal, then redeploy with deploy/deploy.sh on the server.
# The token is never displayed or put on a command line.
set -euo pipefail
umask 077
export AWS_PROFILE="${AWS_PROFILE:-smposting-admin}" AWS_REGION="${AWS_REGION:-ap-south-1}"
request="$(mktemp)"
trap 'rm -f "$request"' EXIT

put() {
  printf '%s' "$2" | jq -Rs --arg n "/smposting/prod/backend/$1" \
    '{Name: $n, Value: ., Type: "SecureString", Overwrite: true}' >"$request"
  aws ssm put-parameter --cli-input-json "file://$request" >/dev/null
  echo "saved $1"
}

read -r -p "OTLP endpoint (https://otlp-gateway-....grafana.net/otlp): " url
read -r -p "Instance ID (number): " id
read -r -s -p "Token (hidden): " token
echo
[[ "$url" =~ ^https://[^[:space:]\']+/otlp$ ]] || { echo "Endpoint must start with https:// and end in /otlp" >&2; exit 1; }
[[ "$id" =~ ^[0-9]+$ && -n "$token" ]] || { echo "Instance ID must be a number and the token can't be empty" >&2; exit 1; }

put OTEL_EXPORTER_OTLP_HEADERS "Authorization=Basic $(printf '%s:%s' "$id" "$token" | base64 | tr -d '\n')"
put OTEL_EXPORTER_OTLP_ENDPOINT "$url"

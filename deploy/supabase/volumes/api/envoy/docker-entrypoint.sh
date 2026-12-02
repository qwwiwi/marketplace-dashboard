#!/bin/sh
set -e

# mpdash change to the upstream file (deploy/supabase/UPSTREAM.md): secrets never go into
# the argv of a child process (argv is readable by every user of a shared host through
# /proc), so the template is rendered by awk reading the values from ENVIRON, not by
# `sed -e s|...|<secret>|`. The rendered file is readable only by the container user.
umask 077

# Generate SHA1 base64 hash for Envoy basic auth user list (password via stdin only)
PASSWORD_HASH=$(printf '%s' "${DASHBOARD_PASSWORD}" | openssl sha1 -binary | openssl base64)
DASHBOARD_BASIC_AUTH="${DASHBOARD_USERNAME}:{SHA}${PASSWORD_HASH}"
export DASHBOARD_BASIC_AUTH

echo "Generating Envoy configuration..."

# Literal replacement of ${NAME} for the names below; longest names first, so
# ${ANON_KEY} never matches the start of ${ANON_KEY_ASYMMETRIC}.
awk '
BEGIN {
  n = split("SERVICE_ROLE_KEY_ASYMMETRIC SUPABASE_PUBLISHABLE_KEY DASHBOARD_BASIC_AUTH ANON_KEY_ASYMMETRIC SUPABASE_SECRET_KEY SUPABASE_PUBLIC_URL SERVICE_ROLE_KEY ANON_KEY", names, " ")
}
{
  line = $0
  for (i = 1; i <= n; i++) {
    pat = "${" names[i] "}"
    val = ENVIRON[names[i]]
    out = ""
    while ((p = index(line, pat)) > 0) {
      out = out substr(line, 1, p - 1) val
      line = substr(line, p + length(pat))
    }
    line = out line
  }
  print line
}
' /etc/envoy/lds.template.yaml > /etc/envoy/lds.yaml.render

# mpdash change: a second copy of the HTTP listener, `mpdash_public` on the
# container's own loopback 127.0.0.1:8001, for the public unix socket (envoy.yaml:
# gw.sock -> tcp_proxy -> 127.0.0.1:8001). Its only client is Caddy, which sets exactly one
# verified client IP in X-Forwarded-For and the proto: xff_num_trusted_hops 1 keeps them,
# skip_xff_append keeps loopback out of XFF. The internal :8000 listener stays untrusted.
# Same routes as :8000 by construction; if the template changed and a line is not found,
# the entrypoint fails and Envoy does not start (fail closed).
awk '
BEGIN {
  swap["    name: supabase"] = "    name: mpdash_public"
  swap["        address: 0.0.0.0"] = "        address: 127.0.0.1"
  swap["        port_value: 8000"] = "        port_value: 8001"
  swap["              stat_prefix: ingress_http"] = "              stat_prefix: mpdash_public_http"
}
{ print }
NR > 1 { copy[++n] = $0 }
END {
  for (i = 1; i <= n; i++) {
    line = copy[i]
    if ((line in swap) && !(line in done)) { done[line] = 1; found++; print swap[line]; continue }
    if (line == "              use_remote_address: true" && !xff) {
      xff = 1; found++
      print line
      print "              xff_num_trusted_hops: 1"
      print "              skip_xff_append: true"
      continue
    }
    print line
  }
  if (found != 5) { print "mpdash_public listener: template changed, " found " of 5 lines found" > "/dev/stderr"; exit 1 }
}
' /etc/envoy/lds.yaml.render > /etc/envoy/lds.yaml.tmp
rm -f /etc/envoy/lds.yaml.render
mv /etc/envoy/lds.yaml.tmp /etc/envoy/lds.yaml

if [ -n "$SUPABASE_SECRET_KEY" ] && \
   [ -n "$SUPABASE_PUBLISHABLE_KEY" ] && \
   [ -n "$SERVICE_ROLE_KEY_ASYMMETRIC" ] && \
   [ -n "$ANON_KEY_ASYMMETRIC" ]; then
  echo "Envoy sb_ key translation enabled"
else
  echo "Envoy running in legacy API key mode (sb_ keys disabled)"
fi

echo "Envoy configuration generated successfully"
echo "Starting Envoy..."

# Start Envoy
exec envoy -c /etc/envoy/envoy.yaml "$@"

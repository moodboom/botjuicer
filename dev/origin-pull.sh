#!/usr/bin/env bash
# dev/origin-pull.sh: authenticated origin pulls for the AWS deploy - Cloudflare shows OUR client certificate when it fetches from the
# origin, and the origin's nginx (deploy/compose/nginx.conf) answers nobody else. The security group already admits only Cloudflare's
# addresses; without this, any Cloudflare customer could point a zone of their own at our address and reach the origin.
#
#   dev/origin-pull.sh status           # what Cloudflare has for the zone, and what a request through it shows
#   dev/origin-pull.sh setup            # make the CA + client certificate (once), store the CA in SSM, upload the pair to the zone, switch it on
#   dev/origin-pull.sh off              # switch it off at Cloudflare (ONLY after the origin stopped requiring it: nginx would answer 403)
#
# Files: $MAM_ORIGIN_PULL_DIR (default ~/.config/my-ai-mind/origin-pull): ca.crt ca.key client.crt client.key. The CA certificate goes to
# SSM <MAM_SSM_PREFIX>certs/origin-pull-ca.pem (dev/app-deploy.sh writes it beside the origin certificate). The client pair goes to Cloudflare only
# (zone-level "origin_tls_client_auth"); a lost pair is replaced by running setup again with an empty directory, then a deploy.
# The client certificate is valid 10 years: its end date is printed by `status`. An expired one takes the site down (403 at the origin).
# Cloudflare's key is not on this machine: the API calls run over ssh on the host that holds it, the script on stdin. The site's values
# (environment, else the site file: dev/aws-site.sh): MAM_CF_ZONE (the zone, e.g. example.com), MAM_CF_SSH (that host), MAM_CF_SETTINGS
# (the path there of a JSON file with accountEmail and accountAPIKey). None is built in.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/dev/aws-site.sh"   # PROFILE, REGION, AWS: the site's own values
SSM="$(mam_ssm_prefix)" || exit 2
ZONE="${MAM_CF_ZONE:-}"; CFHOST="${MAM_CF_SSH:-}"; CFSET="${MAM_CF_SETTINGS:-}"
for k in MAM_CF_ZONE MAM_CF_SSH MAM_CF_SETTINGS; do [ -n "${!k:-}" ] || { echo "origin-pull: $k is not set (environment or the site file)" >&2; exit 2; }; done
DIR="${MAM_ORIGIN_PULL_DIR:-$HOME/.config/my-ai-mind/origin-pull}"
SITE="${MAM_DEPLOY_PROBE_URL:-https://$ZONE/healthz}"

cf() { # python source for CALLS on stdin-free form: $1 = a python list literal of (method, path, body)
	python3 - "$ZONE" "$1" "$CFSET" <<'PY' | timeout 60s ssh -o BatchMode=yes "$CFHOST" python3 -
import sys
print('ZONE = %r\nCALLS = %s\nSETTINGS = %r' % (sys.argv[1], sys.argv[2], sys.argv[3]))
print(r'''
import json, sys, urllib.request, urllib.error
d = json.load(open(SETTINGS))
H = {'X-Auth-Email': d['accountEmail'], 'X-Auth-Key': d['accountAPIKey'], 'Content-Type': 'application/json', 'User-Agent': 'curl/8'}
def call(method, url, body=None):
    r = urllib.request.Request('https://api.cloudflare.com/client/v4' + url, method=method, headers=H, data=json.dumps(body).encode() if body is not None else None)
    try:
        return json.load(urllib.request.urlopen(r, timeout=20))
    except urllib.error.HTTPError as e:
        return json.load(e)
z = call('GET', '/zones?name=' + ZONE)['result'][0]
hide = lambda x: {k: v for k, v in x.items() if k not in ('certificate', 'private_key')} if isinstance(x, dict) else x
ok = True
for method, path, body in CALLS:
    out = call(method, '/zones/' + z['id'] + path, body)
    res = out.get('result')
    res = [hide(x) for x in res] if isinstance(res, list) else hide(res)
    ok = ok and bool(out.get('success'))
    print(method, path, 'ok' if out.get('success') else 'FAILED ' + json.dumps(out.get('errors'))[:300], json.dumps(res)[:400])
sys.exit(0 if ok else 1)
''')
PY
}

case "${1:-}" in
status)
	cf '[("GET", "/origin_tls_client_auth", None), ("GET", "/origin_tls_client_auth/settings", None)]'
	[ ! -s "$DIR/client.crt" ] || openssl x509 -in "$DIR/client.crt" -noout -enddate | sed 's/^notAfter=/client certificate here valid until: /'
	echo "through Cloudflare: $SITE -> HTTP $(curl -s -o /dev/null -m 10 -w '%{http_code}' "$SITE")$(curl -s -o /dev/null -m 10 -D - "$SITE" | tr -d '\r' | sed -n 's/^x-mam-origin-pull: */, the origin saw client certificate: /Ip')"
	;;
setup)
	mkdir -p "$DIR"; chmod 700 "$DIR"
	if [ ! -s "$DIR/client.key" ]; then
		( cd "$DIR"; umask 077
			openssl genrsa -out ca.key 2048 2>/dev/null
			openssl req -x509 -new -key ca.key -sha256 -days 3650 -subj "/CN=mam origin pull CA" \
				-addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca.crt
			openssl genrsa -out client.key 2048 2>/dev/null
			openssl req -new -key client.key -subj "/CN=$ZONE origin pull" -out client.csr
			printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n' > client.ext
			openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -sha256 -days 3650 -extfile client.ext -out client.crt 2>/dev/null
			rm -f client.csr client.ext; chmod 600 ./*.key; chmod 644 ./*.crt )
		echo "new CA + client certificate in $DIR"
	fi
	openssl verify -CAfile "$DIR/ca.crt" "$DIR/client.crt" >/dev/null
	timeout 20s $AWS ssm put-parameter --name "${SSM}certs/origin-pull-ca.pem" --type SecureString --overwrite --value "file://$DIR/ca.crt" --query Version --output text | sed "s|^|SSM ${SSM}certs/origin-pull-ca.pem version |"
	serial="$(python3 -c 'import sys; print(int(sys.argv[1], 16))' "$(openssl x509 -in "$DIR/client.crt" -noout -serial | cut -d= -f2)")"   # Cloudflare lists it in decimal
	if cf '[("GET", "/origin_tls_client_auth", None)]' | grep -q "\"$serial\""; then
		echo "Cloudflare already has this client certificate"
	else
		cf "$(python3 -c 'import json,sys; print(repr([("POST", "/origin_tls_client_auth", {"certificate": open(sys.argv[1]).read(), "private_key": open(sys.argv[2]).read()})]))' "$DIR/client.crt" "$DIR/client.key")"
	fi
	cf '[("PUT", "/origin_tls_client_auth/settings", {"enabled": True}), ("GET", "/origin_tls_client_auth", None)]'
	echo "next: dev/app-deploy.sh (nginx gets the CA), then dev/origin-pull.sh status until the origin sees SUCCESS"
	;;
off)
	cf '[("PUT", "/origin_tls_client_auth/settings", {"enabled": False})]'
	;;
*) sed -n '2,8p' "$0" >&2; exit 2 ;;
esac

#!/usr/bin/env bash
# sandbox-host-certs.sh: the certificates for the app <-> sandbox host docker proxy (docs/design/sandbox-host.md step 2). Our own CA,
# one SERVER certificate naming the sandbox host's private address, one CLIENT certificate for the app. No public CA is involved.
#
#   dev/sandbox-host-certs.sh <out-dir> <sandbox-host-address> [more names or addresses ...]
#
# Writes into <out-dir> (created 0700; an existing ca.key is REUSED, so a server or client certificate can be renewed alone):
#   ca.crt ca.key          the CA. ca.key signs new certificates: keep it with the operator, on neither host.
#   server.crt server.key  the sandbox host:  MAM_DOCKERPROXY_TLS_CERT / _KEY, with ca.crt as MAM_DOCKERPROXY_TLS_CA
#   client.crt client.key  the app host:      MAM_DOCKER_TLS_CERT / _KEY,      with ca.crt as MAM_DOCKER_TLS_CA
# The server certificate is for serverAuth only and the client one for clientAuth only: neither can stand in for the other.
set -euo pipefail
[ $# -ge 2 ] || { sed -n '2,5p' "$0" >&2; exit 2; }
out="$1"; shift
days="${MAM_CERT_DAYS:-825}"
mkdir -p "$out"; chmod 700 "$out"; cd "$out"
umask 077
san=""
for n in "$@"; do
	if [[ "$n" =~ ^[0-9.]+$ || "$n" == *:* ]]; then san+="${san:+,}IP:$n"; else san+="${san:+,}DNS:$n"; fi
done
if [ ! -s ca.key ]; then
	openssl ecparam -name prime256v1 -genkey -noout -out ca.key
	openssl req -x509 -new -key ca.key -sha256 -days 3650 -subj "/CN=mam sandbox host CA" \
		-addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca.crt
fi
leaf() { # name, CN, extendedKeyUsage, [subjectAltName]
	openssl ecparam -name prime256v1 -genkey -noout -out "$1.key"
	openssl req -new -key "$1.key" -subj "/CN=$2" -out "$1.csr"
	{
		echo "basicConstraints=critical,CA:FALSE"
		echo "keyUsage=critical,digitalSignature"
		echo "extendedKeyUsage=$3"
		[ -z "${4:-}" ] || echo "subjectAltName=$4"
	} > "$1.ext"
	openssl x509 -req -in "$1.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -sha256 -days "$days" -extfile "$1.ext" -out "$1.crt" 2>/dev/null
	rm -f "$1.csr" "$1.ext"
}
leaf server "mam sandbox host" serverAuth "$san"
leaf client "mam app" clientAuth
chmod 600 ./*.key; chmod 644 ./*.crt
echo "certificates in $out (server: $san; valid $days days)"

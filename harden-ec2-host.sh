#!/usr/bin/env bash
# ==============================================================================
# DUNLIN EC2 HOST HARDENING SCRIPT (Standard AWS EC2 Ubuntu/Debian)
# ==============================================================================
# Configures native-speed sandbox isolation without KVM or gVisor:
#   1. Installs custom Seccomp & AppArmor profiles for all agent/preview sandboxes
#   2. Enables Docker userns-remap ("default") so spawned containers run as host UID 100000+
#      (Core Compose services opt out via userns_mode: "host")
#   3. Creates isolated preview ingress bridge (enable_icc=false, 172.29.0.0/16)
#   4. Installs DOCKER-USER iptables egress rules blocking EC2 metadata (169.254.0.0/16),
#      RFC1918 private networks, and outbound SMTP (25/465/587)
#   5. Verifies AWS EC2 IMDSv2 HopLimit=1 guidance
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

SECCOMP_SRC="${REPO_ROOT}/docker/security/sandbox-seccomp.json"
SECCOMP_DEST="/etc/docker/seccomp/dunlin-sandbox.json"
APPARMOR_SRC="${REPO_ROOT}/docker/security/sandbox-apparmor"
APPARMOR_DEST="/etc/apparmor.d/dunlin-sandbox"
PREVIEW_SUBNET="${PREVIEW_DOCKER_SUBNET:-172.29.0.0/16}"
PREVIEW_NET_NAME="${PREVIEW_DOCKER_NETWORK:-dunlin-preview-ingress}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "[harden-ec2-host] Please run as root (sudo bash scripts/harden-ec2-host.sh)"
  exit 1
fi

echo "[1/5] Installing Seccomp profile to ${SECCOMP_DEST}..."
mkdir -p /etc/docker/seccomp
cp "${SECCOMP_SRC}" "${SECCOMP_DEST}"
chmod 0644 "${SECCOMP_DEST}"

echo "[2/5] Installing and loading AppArmor profile..."
if command -v apparmor_parser >/dev/null 2>&1; then
  cp "${APPARMOR_SRC}" "${APPARMOR_DEST}"
  chmod 0644 "${APPARMOR_DEST}"
  apparmor_parser -r -W "${APPARMOR_DEST}"
  echo "  -> AppArmor profile 'dunlin-sandbox' loaded."
else
  echo "  -> WARNING: apparmor_parser not found; install apparmor-utils if enforcing AppArmor."
fi

echo "[3/5] Enabling userns-remap in /etc/docker/daemon.json..."
mkdir -p /etc/docker
python3 - <<'PY'
import json, os

path = "/etc/docker/daemon.json"
data = {}
if os.path.exists(path):
    with open(path, "r", encoding="utf-8") as f:
        content = f.read().strip()
        if content:
            data = json.loads(content)

changed = False
if data.get("userns-remap") != "default":
    data["userns-remap"] = "default"
    changed = True
if data.get("live-restore") is not True:
    data["live-restore"] = True
    changed = True

if changed or not os.path.exists(path):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    print("  -> Updated /etc/docker/daemon.json (restart docker daemon to apply).")
else:
    print("  -> /etc/docker/daemon.json already configured.")
PY

systemctl restart docker

echo "[4/5] Ensuring isolated preview ingress network (${PREVIEW_NET_NAME}, ICC=false)..."
if ! docker network inspect "${PREVIEW_NET_NAME}" >/dev/null 2>&1; then
  docker network create \
    --driver bridge \
    --subnet "${PREVIEW_SUBNET}" \
    --opt com.docker.network.bridge.enable_icc=false \
    --opt com.docker.network.bridge.name=br-dunlin-prev \
    --label dunlin.preview.ingress=true \
    "${PREVIEW_NET_NAME}"
  echo "  -> Created ${PREVIEW_NET_NAME} (${PREVIEW_SUBNET}, ICC=false)."
else
  echo "  -> Network ${PREVIEW_NET_NAME} already exists."
fi

echo "[5/5] Applying DOCKER-USER egress isolation rules..."
ensure_rule() {
  local rule=("$@")
  if ! iptables -C DOCKER-USER "${rule[@]}" 2>/dev/null; then
    iptables -I DOCKER-USER 1 "${rule[@]}"
  fi
}

# Allow established/related return traffic first
ensure_rule -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN

# Block preview bridge (br-dunlin-prev) from metadata, RFC1918 private CIDRs, and outbound SMTP
for cidr in "169.254.0.0/16" "10.0.0.0/8" "172.16.0.0/12" "192.168.0.0/16"; do
  ensure_rule -i br-dunlin-prev -d "${cidr}" -j DROP
done
for port in 25 465 587; do
  ensure_rule -i br-dunlin-prev -p tcp --dport "${port}" -j DROP
done

# Also block metadata 169.254.0.0/16 for any Docker bridge (protects Forge/Warden sandboxes too)
ensure_rule -s 172.16.0.0/12 -d 169.254.0.0/16 -j DROP

if command -v netfilter-persistent >/dev/null 2>&1; then
  netfilter-persistent save
fi

echo "============================================================================"
echo "EC2 Hardening Complete."
echo "IMPORTANT AWS CLI CHECK (run from an admin terminal with AWS credentials):"
echo "  aws ec2 modify-instance-metadata-options \\"
echo "    --instance-id <YOUR_EC2_INSTANCE_ID> \\"
echo "    --http-tokens required \\"
echo "    --http-put-response-hop-limit 1"
echo "============================================================================"

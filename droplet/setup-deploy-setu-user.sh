#!/bin/bash
# Usage: sudo bash /opt/setu/setup-deploy-setu-user.sh
# Makes deploy-setu: the login GitHub uses to put a new Creator Setu image on the Droplet. Its key can do exactly one thing,
# run /opt/setu/deploy-setu.sh <image-tag>. No shell, no password, nothing of R-one, Flowmerce, RidhiHR360 or any other project.
# The new public key must be in /opt/setu/deploy-key.pub first (one line, ending in the label setu-ci).
# Safe to run again: it rewrites the same things each time.
set -euo pipefail

user=deploy-setu
base=/opt/setu
pub="$(tr -d '\r' < $base/deploy-key.pub)"
[[ "$pub" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+\ setu-ci$ ]] || { echo "deploy-key.pub doesn't look like the setu-ci key"; exit 1; }
[ -f "$base/deploy-setu.sh" ] || { echo "$base/deploy-setu.sh is missing"; exit 1; }

# 1. The user: no password, so it can only log in with the key below.
id "$user" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$user"
passwd -l "$user" >/dev/null

# 2. The key, locked to one command. "restrict" turns off terminals, forwarding and everything else.
opts='restrict,command="sudo -n /opt/setu/deploy-setu.sh \"$SSH_ORIGINAL_COMMAND\""'
install -d -m 700 -o "$user" -g "$user" "/home/$user/.ssh"
printf '%s %s\n' "$opts" "$pub" > "/home/$user/.ssh/authorized_keys"
chown "$user:$user" "/home/$user/.ssh/authorized_keys"
chmod 600 "/home/$user/.ssh/authorized_keys"

# 3. Permission to run Setu's deploy script as root, and nothing else. The script is owned by root, so the deploy user
#    can run it but never change it. The same for the other server files it reads.
chown root:root "$base/deploy-setu.sh" "$base/docker-compose.yml"
chmod 755 "$base/deploy-setu.sh"
chmod 644 "$base/docker-compose.yml"
if [ -f "$base/setu-ticks.mjs" ]; then chown root:root "$base/setu-ticks.mjs"; chmod 644 "$base/setu-ticks.mjs"; fi
rule=/etc/sudoers.d/setu-deploy
echo "$user ALL=(root) NOPASSWD: $base/deploy-setu.sh" > "$rule.new"
chmod 440 "$rule.new"
visudo -cf "$rule.new" >/dev/null
mv "$rule.new" "$rule"

rm -f "$base/deploy-key.pub"
echo "DONE: $user can only run $base/deploy-setu.sh <image-tag>."
sshd -T 2>/dev/null | grep -iE '^(allowusers|allowgroups|denyusers) ' || echo "ssh: no user allow-list, deploy-setu can log in"

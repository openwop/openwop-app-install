# Remote gate on a Windows PC (WSL2): setup guide

This guide turns a Windows PC into a **remote gate worker** for merge trains
(ADR 0863 D9, "static host"). The worker runs inside WSL2 Ubuntu 24.04 with
systemd. It runs the same code as the GCE VM. The Macs reach it over plain SSH
with a pinned host key. There is no GCE, no budget function, and nothing for the
Macs to start or stop: the PC is always on.

If the PC is unreachable, a train falls back to a local gate within 30 seconds.
It never stalls and never reds.

Allow about an hour. Steps 1–6 are on the PC. Step 7 is on each Mac.

---

## 0. What you need

- Windows 11 (or Windows 10 22H2), with virtualization enabled in the BIOS/UEFI.
- At least 16 cores and 48 GB of RAM is a good target. The GCE gate VM was 16
  vCPU and 64 GB, and a full gate used most of it.
- About 150 GB free on a fast SSD for the WSL disk.
- Admin rights on the PC.

## 1. Install WSL and Ubuntu 24.04

In an **elevated** PowerShell:

```powershell
wsl --install -d Ubuntu-24.04
wsl --update
wsl --version          # WSL version 2.x is required for systemd and mirrored networking
```

Reboot if asked. Open "Ubuntu 24.04" from the Start menu once, and create your
own Linux user when it asks. This is your admin login. The gate runs as a
separate `ci` user that the provisioning script creates.

## 2. Turn on systemd

Inside Ubuntu:

```bash
sudo tee /etc/wsl.conf >/dev/null <<'EOF'
[boot]
systemd=true
EOF
```

Then, in PowerShell: `wsl --shutdown`. Reopen Ubuntu and check:

```bash
ps -p 1 -o comm=       # must print: systemd
```

The provisioning script refuses to run until this prints `systemd`, and prints
this same fix.

## 3. Give WSL memory and CPU (`.wslconfig`)

Create `C:\Users\<you>\.wslconfig` (in Notepad, for example). Size it to the
PC: leave Windows about 8 GB and 2 cores.

```ini
[wsl2]
memory=48GB
processors=14
swap=16GB
# Only for the LAN option in step 5B; leave it out if you use Tailscale (5A).
# networkingMode=mirrored

[experimental]
# Hand freed memory back to Windows between gates.
autoMemoryReclaim=gradual
sparseVhd=true
```

Apply it with `wsl --shutdown`, then reopen Ubuntu. Check with `nproc` and
`free -g`.

## 4. Keep the PC and WSL awake

A gate takes 30–45 minutes, and a sleeping PC loses it (the Mac then falls back
to a local gate).

**Power** (elevated PowerShell, while on AC power):

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change disk-timeout-ac 0
```

**Windows Update:** under Settings → Windows Update → Advanced options, set
**Active hours** to cover the hours you run trains, or choose "Notify to
schedule restart". A forced reboot mid-gate is a fallback, not a red. After a
reboot, the task below brings the worker back.

**Start WSL at boot and keep it running.** WSL stops a distro when nothing is
using it, and it does not start at boot on its own. Create a scheduled task
(elevated PowerShell, with your Windows user):

```powershell
$a = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d Ubuntu-24.04 --exec /bin/sleep infinity"
$t = New-ScheduledTaskTrigger -AtStartup
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "openwop-gate-wsl" -Action $a -Trigger $t -Settings $s -User "$env:USERDOMAIN\$env:USERNAME" -Password (Read-Host "Windows password") -RunLevel Highest
```

"Run whether user is logged on or not" is what the `-Password` form sets up.
Check after a reboot, without logging in: `wsl -l -v` (from another session)
shows Ubuntu-24.04 as **Running**.

## 5. Make the PC reachable over SSH

Choose **one**.

### 5A. Tailscale inside WSL (recommended)

The worker gets its own Tailscale address. This works the same at home, on
another network, or with the Macs away. No Windows firewall or port forwarding
is needed.

Inside Ubuntu, install Tailscale from its apt repository (see
tailscale.com/download/linux/ubuntu-2404), then:

```bash
sudo tailscale up --hostname=openwop-gate-wsl
tailscale ip -4        # e.g. 100.101.102.103
```

In the Tailscale admin console:

- Turn off key expiry for this machine, or it drops off the tailnet after 180 days.
- Write an ACL so only the Macs can reach this machine on the SSH port. Tag it
  `tag:openwop-gate`, and allow just the Macs' tags or users to `tcp:22` on it.

Use `CLIENT_FROM` (step 6) to list the Macs' own Tailscale IPs, e.g.
`100.64.1.2/32,100.64.1.3/32`. The default, `100.64.0.0/10`, accepts any
tailnet address.

The host for the Macs is the MagicDNS name (e.g.
`openwop-gate-wsl.<tailnet>.ts.net`) or the 100.x address. Port 22.

### 5B. Plain LAN SSH (mirrored networking)

Use this only if the Macs and the PC always share a LAN.

1. In `.wslconfig`, uncomment `networkingMode=mirrored`, then run `wsl --shutdown`.
2. Use **port 2222** (`SSH_PORT=2222` in step 6), so the worker never collides
   with a Windows OpenSSH server on 22.
3. Allow the port through the Hyper-V firewall (elevated PowerShell):

   ```powershell
   New-NetFirewallHyperVRule -Name openwop-gate-ssh -DisplayName "openwop gate SSH (WSL)" `
     -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' `
     -Protocol TCP -LocalPorts 2222
   ```

4. Give the PC a fixed address: set a DHCP reservation in the router.
5. Set `CLIENT_FROM` to the Macs' LAN addresses (e.g. `192.168.1.20/32,192.168.1.21/32`)
   or your LAN range (e.g. `192.168.1.0/24`).

## 6. Exclude the WSL disk from Windows Defender

Real-time scanning of the WSL virtual disk slows every file operation in a gate
(npm installs, vitest) a lot. Exclude the disk file. The trade-off: Defender no
longer scans files inside the WSL disk. Malware there could not then be caught
by Defender, though the gate only runs reviewed code.

Find the disk (elevated PowerShell):

```powershell
$d = Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss |
     Get-ItemProperty | Where-Object DistributionName -eq 'Ubuntu-24.04'
"$($d.BasePath)\ext4.vhdx"
```

Exclude it, plus the WSL VM process:

```powershell
Add-MpPreference -ExclusionPath "$($d.BasePath)\ext4.vhdx"
Add-MpPreference -ExclusionProcess "vmmem", "vmmemWSL"
Get-MpPreference | Select-Object -ExpandProperty ExclusionPath   # check
```

## 7. Provision the worker (inside Ubuntu)

Keep the checkout in the Linux filesystem (`~`), never under `/mnt/c`: the
Windows drive is many times slower from WSL. The clone needs read access to the
repository. If the PC has none, skip the clone, copy the two scripts
(`scripts/remote-gate-wsl-provision.sh`, `scripts/remote-gate-vm-startup.sh`) into
one directory, and use `PAYLOAD_TGZ` (below).

```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/openwop/openwop-app.git ~/openwop-app
cd ~/openwop-app && git checkout <commit>
```

`<commit>` is the commit the Macs install their controller from. The worker and
controller must be the same code. On a Mac, in a checkout of this repo:

```bash
. scripts/lib/remote-gate-payload.sh
remote_gate_payload "$PWD" <commit> /tmp/owci-payload.tgz    # prints the sha256: the policy pin
cat frontend/react/e2e/pinned-browser.json                    # the image digest + Playwright version
cat ~/.config/openwop-ci/id_ed25519.pub                       # the gate client's PUBLIC key
```

On the PC, write `~/openwop-ci-wsl.conf` from those values (none of them are
secrets):

```bash
RUNNER_ID=openwop-ci-wsl
PAYLOAD_SHA256=<the sha256 printed above>
PAYLOAD_COMMIT=<commit>
CLIENT_KEY="ssh-ed25519 AAAA… openwop-ci"
CLIENT_FROM=100.64.0.0/10          # 5A: the Macs' tailnet IPs; 5B: their LAN IPs
SSH_PORT=22                        # 5B: 2222
PINNED_IMAGE=<image>@sha256:<digest>
PINNED_PLAYWRIGHT=<version>
```

Then run:

```bash
sudo ~/openwop-app/scripts/remote-gate-wsl-provision.sh ~/openwop-ci-wsl.conf
```

The script builds the payload from the checkout at `PAYLOAD_COMMIT` and refuses
it if its sha256 is not `PAYLOAD_SHA256`. It then installs:

- the pinned Node and npm 10.9.8;
- Chromium's OS libraries;
- the `ci` user, with linger;
- Docker and the pinned Playwright browser server;
- the worker;
- sshd, locked to one key, one forced command and `CLIENT_FROM`.

It ends by printing the PC's **host key**. Write it down.

To install from a payload file instead of building one, copy
`/tmp/owci-payload.tgz` to the PC and set `PAYLOAD_TGZ=/path/to/it` in place of
`PAYLOAD_COMMIT`.

The script is safe to re-run. With the same config it only re-asserts sshd. When
the pin moves (a new `<commit>` and sha), update the two lines and re-run. Use
`--force` to redo every step.

## 8. On each Mac

1. **Verify the host key out of band.** Compare the key the script printed on
   the PC's screen with what the network shows:

   ```bash
   ssh-keyscan -t ed25519 -p <port> <host> 2>/dev/null
   ```

   They must match exactly. Never pin a key you have only seen over the network.

2. **Edit `~/.config/openwop-ci/runner.json`.** Keep a copy of the GCE version so
   you can switch back.

   ```json
   {
     "runnerId": "openwop-ci-wsl",
     "policySha256": "<PAYLOAD_SHA256>",
     "publicHostKey": "ssh-ed25519 AAAA…",
     "identityFile": "/Users/<you>/.config/openwop-ci/id_ed25519",
     "staticHost": "ci@openwop-gate-wsl.<tailnet>.ts.net:22"
   }
   ```

   `staticHost` switches this Mac to the PC. While it is set, no `gcloud` command
   runs. The environment variable `OPENWOP_REMOTE_GATE_HOST=ci@host:port`
   overrides it for one shell. Remove `staticHost` (and restore the GCE fields
   `project`, `zone` and `instance`) to go back to the VM.

3. **Install the pinned controller** from the same commit:

   ```bash
   scripts/remote-gate-install-controller.sh <commit>
   ```

4. **Smoke-test the path** without running a gate. A worker that refuses an empty
   frame with exit 65 shows that the key, the pin and the forced command all work:

   ```bash
   printf '%s\n' "openwop-ci-openwop-ci-wsl $(jq -r .publicHostKey ~/.config/openwop-ci/runner.json)" > /tmp/owci-kh
   ssh -F /dev/null -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/owci-kh \
       -o HostKeyAlias=openwop-ci-openwop-ci-wsl -o IdentitiesOnly=yes \
       -i ~/.config/openwop-ci/id_ed25519 -p <port> ci@<host> </dev/null; echo "exit $?"
   # exit 65 = good. 255 = SSH failed (host key, network or client key; ssh says which).
   ```

5. Trains use it with `OPENWOP_REMOTE_GATE=1`, as for the VM. The train log says
   `gate ran on: remote openwop-ci-wsl`.

## Troubleshooting

| Symptom (in the train log) | Meaning | Fix |
|---|---|---|
| `remote fallback: remote gate host unreachable (host:port: …)` | No TCP connection within 30 s. | Is the PC on and awake? Run `wsl -l -v` (Running?) and `tailscale status`. |
| `remote fallback: remote gate host did not answer SSH in time` | TCP works but SSH does not finish. | On the PC: `systemctl status ssh`. Is `CLIENT_FROM` right for this Mac's address? Check the Mac's client key too. |
| `remote fallback: remote gate host key mismatch` | The PC presented a different host key. | Treat it as a security signal. If you rebuilt the distro on purpose, re-verify and re-pin (step 8.1). Otherwise investigate. |
| `remote fallback: worker busy` | Another Mac's gate is running. | Expected. This Mac gates locally. |
| Gates are very slow | Defender is scanning, or WSL is short of memory. | Check step 6 and the `.wslconfig` sizes. |

Logs on the PC: `journalctl -u ssh`, `journalctl -u openwop-ci-pwserver`, and
`/home/ci/gate/logs/`.

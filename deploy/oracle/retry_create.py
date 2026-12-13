"""Tries once to create the bot's free Oracle server; run every 10 minutes.

Jerusalem is often "Out of host capacity" for free Ampere servers, and the only
free way around it is to keep asking. The Windows scheduled task
OracleFreeServerRetry (see schedule-retry.ps1) runs this file until a server
exists, then this script turns the task off and shows a notification.

Free only: one VM.Standard.A1.Flex, at most 1 OCPU and 6 GB (the Always Free
limit is 2 OCPU and 12 GB), the default boot disk, one network. If any server
already exists in the account, nothing is created.

Reads ~/.oci/config and ~/.ssh/oracle-agent.key.pub.
Writes ~/.oci/retry.log and, on success, ~/.oci/server-ip.txt.

  ~/.oci/venv/Scripts/python deploy/oracle/retry_create.py            one attempt
  ~/.oci/venv/Scripts/python deploy/oracle/retry_create.py --network  network only
"""

import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import oci
from oci.core import models as m

NAME = "whatsapp-agent"
SHAPE = "VM.Standard.A1.Flex"
# (OCPU, GB), tried in this order. A smaller server sometimes fits where the
# bigger one doesn't. Both are Always Free.
SIZES = [(1, 6), (1, 4)]
TASK = "OracleFreeServerRetry"

OCI_DIR = Path.home() / ".oci"
LOG = OCI_DIR / "retry.log"
IP_FILE = OCI_DIR / "server-ip.txt"
PUBLIC_KEY = Path.home() / ".ssh" / "oracle-agent.key.pub"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

assert all(ocpu <= 2 and gb <= 12 for ocpu, gb in SIZES), "above the Always Free limit"


def log(text):
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S} {text}"
    with LOG.open("a", encoding="utf-8") as f:
        f.write(line + "\n")
    if sys.stdout:  # None under pythonw
        print(line)


def notify(title, text):
    """Windows notification. Best effort: the log and server-ip.txt are the record."""
    script = f"""
Add-Type -AssemblyName System.Windows.Forms
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.Visible = $true
$n.ShowBalloonTip(20000, '{title}', '{text}', 'Info')
Start-Sleep 20
$n.Dispose()
"""
    subprocess.Popen(["powershell", "-NoProfile", "-Command", script], creationflags=NO_WINDOW)


def stop_task():
    subprocess.run(["schtasks", "/Change", "/TN", TASK, "/DISABLE"], capture_output=True, creationflags=NO_WINDOW)


def ensure_network(net, compartment):
    """The subnet the server goes in. Each piece is created only if it is missing."""
    cidr = "10.0.0.0/16"
    vcns = [v for v in net.list_vcns(compartment, display_name=f"{NAME}-vcn").data if v.lifecycle_state == "AVAILABLE"]
    if vcns:
        vcn = vcns[0]
    else:
        vcn = net.create_vcn(m.CreateVcnDetails(
            compartment_id=compartment, display_name=f"{NAME}-vcn", cidr_blocks=[cidr], dns_label="agent",
        )).data
        vcn = oci.wait_until(net, net.get_vcn(vcn.id), "lifecycle_state", "AVAILABLE").data
        log("network created")

    gateways = net.list_internet_gateways(compartment, vcn_id=vcn.id).data
    gateway = gateways[0] if gateways else net.create_internet_gateway(m.CreateInternetGatewayDetails(
        compartment_id=compartment, vcn_id=vcn.id, is_enabled=True, display_name=f"{NAME}-internet",
    )).data

    table = net.get_route_table(vcn.default_route_table_id).data
    if not any(r.network_entity_id == gateway.id for r in table.route_rules):
        net.update_route_table(table.id, m.UpdateRouteTableDetails(route_rules=[
            *table.route_rules,
            m.RouteRule(destination="0.0.0.0/0", destination_type="CIDR_BLOCK", network_entity_id=gateway.id),
        ]))

    subnets = [s for s in net.list_subnets(compartment, vcn_id=vcn.id).data if s.lifecycle_state == "AVAILABLE"]
    if subnets:
        return subnets[0]
    subnet = net.create_subnet(m.CreateSubnetDetails(
        compartment_id=compartment, vcn_id=vcn.id, cidr_block="10.0.0.0/24",
        display_name=f"{NAME}-subnet", dns_label="bot", prohibit_public_ip_on_vnic=False,
    )).data
    return oci.wait_until(net, net.get_subnet(subnet.id), "lifecycle_state", "AVAILABLE").data


def ubuntu_image(compute, compartment):
    images = compute.list_images(
        compartment, operating_system="Canonical Ubuntu", operating_system_version="24.04",
        shape=SHAPE, sort_by="TIMECREATED", sort_order="DESC",
    ).data
    images = [i for i in images if "minimal" not in i.display_name.lower()]
    if not images:
        raise RuntimeError("no Ubuntu 24.04 image for " + SHAPE)
    return images[0]


def live_instances(compute, compartment):
    found = oci.pagination.list_call_get_all_results(compute.list_instances, compartment).data
    return [i for i in found if i.lifecycle_state not in ("TERMINATED", "TERMINATING")]


def public_ip(compute, net, compartment, instance_id):
    for a in compute.list_vnic_attachments(compartment, instance_id=instance_id).data:
        if a.lifecycle_state == "ATTACHED":
            ip = net.get_vnic(a.vnic_id).data.public_ip
            if ip:
                return ip
    return None


def finish(compute, net, compartment, instance):
    """Waits for the server to run, records its address and stops the retries."""
    for _ in range(40):
        state = compute.get_instance(instance.id).data.lifecycle_state
        if state in ("TERMINATED", "TERMINATING"):
            log("Oracle accepted the server and then dropped it; will try again")
            return False
        ip = public_ip(compute, net, compartment, instance.id) if state == "RUNNING" else None
        if ip:
            IP_FILE.write_text(ip + "\n", encoding="utf-8")
            log(f"SERVER READY {instance.display_name} {ip}")
            stop_task()
            notify("שרת Oracle מוכן", f"השרת החינמי נוצר. כתובת: {ip}")
            return True
        time.sleep(15)
    log("the server exists but has no public address yet; will check again")
    return False


def main():
    config = oci.config.from_file()
    compartment = config["tenancy"]
    compute = oci.core.ComputeClient(config)
    net = oci.core.VirtualNetworkClient(config)

    existing = live_instances(compute, compartment)
    ours = [i for i in existing if i.display_name == NAME]
    if ours:
        finish(compute, net, compartment, ours[0])
        return
    if existing:
        # Creating next to a server someone made by hand could pass the free limit.
        log(f"another server exists ({existing[0].display_name}); not creating one")
        stop_task()
        return

    subnet = ensure_network(net, compartment)
    if "--network" in sys.argv:
        log("network ready")
        return

    domain = oci.identity.IdentityClient(config).list_availability_domains(compartment).data[0].name
    image = ubuntu_image(compute, compartment)
    for n, (ocpus, gb) in enumerate(SIZES):
        if n:
            time.sleep(240)  # 70 seconds apart still got a 429 most of the time
        try:
            instance = compute.launch_instance(
                m.LaunchInstanceDetails(
                    availability_domain=domain,
                    compartment_id=compartment,
                    display_name=NAME,
                    shape=SHAPE,
                    shape_config=m.LaunchInstanceShapeConfigDetails(ocpus=ocpus, memory_in_gbs=gb),
                    source_details=m.InstanceSourceViaImageDetails(image_id=image.id),
                    create_vnic_details=m.CreateVnicDetails(subnet_id=subnet.id, assign_public_ip=True),
                    metadata={"ssh_authorized_keys": PUBLIC_KEY.read_text(encoding="utf-8").strip()},
                    is_pv_encryption_in_transit_enabled=True,
                ),
                # The scheduled task is the retry; don't hammer the API as well.
                retry_strategy=oci.retry.NoneRetryStrategy(),
            ).data
        except oci.exceptions.ServiceError as e:
            if "capacity" in (e.message or "").lower():
                log(f"{ocpus} OCPU / {gb} GB: out of capacity")
                continue
            if e.status == 429:
                log("Oracle asked to slow down; waiting for the next round")
                return
            raise
        log(f"{ocpus} OCPU / {gb} GB: accepted, waiting for it to start")
        finish(compute, net, compartment, instance)
        return


if __name__ == "__main__":
    try:
        main()
    except oci.exceptions.ServiceError as e:
        log(f"Oracle error {e.status} {e.code}: {e.message}")
        sys.exit(1)
    except Exception as e:  # no internet, PC just woke up, and so on
        log(f"failed: {type(e).__name__}: {str(e)[:300]}")
        sys.exit(1)

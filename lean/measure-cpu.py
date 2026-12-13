#!/usr/bin/env python3
"""Measure a local Lite Compose project using Linux cgroup v2 counters."""
import argparse
import csv
from pathlib import Path
import statistics
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.request import urlopen


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def cgroup(service):
    container = docker("compose", "ps", "-q", service)
    pid = docker("inspect", "--format", "{{.State.Pid}}", container)
    for line in Path(f"/proc/{pid}/cgroup").read_text().splitlines():
        if line.startswith("0::/"):
            return Path("/sys/fs/cgroup") / line[4:]
    sys.exit("Run on the local Docker host with cgroup v2 enabled.")


def counter(path, key):
    for line in path.read_text().splitlines():
        name, value = line.split()
        if name == key:
            return int(value)
    raise ValueError(f"{key} missing from {path}")


def sample(groups):
    usage = {}
    for name, group in groups.items():
        cpu = counter(group / "cpu.stat", "usage_usec")
        memory = int((group / "memory.current").read_text())
        memory -= counter(group / "memory.stat", "inactive_file")
        usage[name] = (cpu, round(memory / 2**20, 2))
    return usage


def request(origin, path, expected=200):
    started = time.monotonic()
    try:
        with urlopen(origin + path, timeout=15) as response:
            response.read()
            status = response.status
    except HTTPError as error:
        status = error.code
        error.close()
    if status != expected:
        sys.exit(f"{path} returned {status}, expected {expected}")
    return round((time.monotonic() - started) * 1000, 2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--traffic", action="store_true", help="exercise the UI and API")
    parser.add_argument("--label", default="lite", help="build name for the CSV")
    args = parser.parse_args()
    groups = {name: cgroup(name) for name in ("postiz", "postgres")}
    if args.traffic:
        origin = "http://" + docker("compose", "port", "postiz", "5000")
        request(origin, "/api/integrations")
        request(origin, "/api/mcp", 401)
        request(origin, "/api/.well-known/oauth-authorization-server/mcp-oauth-dynamic")
        time.sleep(10)
    out = csv.writer(sys.stdout, lineterminator="\n")
    out.writerow(["sample", "variant", "service", "cpu_percent", "memory_mib"])
    totals = []
    before = sample(groups)
    start = last = time.monotonic()
    for i in range(1, 7):
        if args.traffic:
            page = request(origin, "/auth")
            api = request(origin, "/api/auth/can-register")
            print(f"{i},/auth,{page}\n{i},/api/auth/can-register,{api}", file=sys.stderr)
        time.sleep(max(0, start + 10 * i - time.monotonic()))
        now = time.monotonic()
        current = sample(groups)
        total = 0
        for service, (cpu, memory) in current.items():
            percent = (cpu - before[service][0]) / (10000 * (now - last))
            total += percent
            out.writerow([i, args.label, service, round(percent, 4), memory])
        sys.stdout.flush()
        totals.append(total)
        last, before = now, current
    if groups != {name: cgroup(name) for name in groups}:
        sys.exit("Container changed. Discard these results.")
    print(f"Median project CPU {statistics.median(totals):.3f}% of one core", file=sys.stderr)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Sample the running Compose project. Write CSV to stdout and medians to stderr."""
import csv
import json
import statistics
import subprocess
import sys
import time


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).splitlines()


def memory(value):
    units = {"B": 1 / 1048576, "KiB": 1 / 1024, "MiB": 1, "GiB": 1024, "TiB": 1048576}
    amount = value.split()[0]
    for unit in sorted(units, key=len, reverse=True):
        if amount.endswith(unit):
            return float(amount[:-len(unit)]) * units[unit]
    raise ValueError(f"Unknown memory unit in {value}")


def main():
    ids = docker("compose", "ps", "-q")
    services = docker("compose", "config", "--services")
    if not ids or len(ids) != len(services):
        sys.exit("Start all services with one container per service before sampling.")
    fmt = '{{.Name}} {{index .Config.Labels "com.docker.compose.service"}} {{.RestartCount}}'
    initial = docker("inspect", "--format", fmt, *ids)
    labels = {row.split()[0].lstrip("/"): row.split()[1] for row in initial}
    if set(labels.values()) != set(services):
        sys.exit("The running containers do not match the Compose configuration.")
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["sample", "service", "memory_mib", "cpu_percent"])
    ram, cpu = [], []
    for sample in range(1, 6):
        start = time.monotonic()
        rows = [json.loads(row) for row in docker("stats", "--no-stream", "--format", "{{json .}}", *ids)]
        if {row["Name"] for row in rows} != labels.keys():
            sys.exit("Missing container statistics.")
        values = []
        for row in sorted(rows, key=lambda x: labels[x["Name"]]):
            mib = round(memory(row["MemUsage"]), 3)
            percent = float(row["CPUPerc"].rstrip("%"))
            values.append((mib, percent))
            writer.writerow([sample, labels[row["Name"]], mib, percent])
        sys.stdout.flush()
        ram.append(sum(m for m, _ in values))
        cpu.append(sum(c for _, c in values))
        if sample < 5:
            time.sleep(max(0, 10 - (time.monotonic() - start)))
    if sorted(ids) != sorted(docker("compose", "ps", "-q")) or initial != docker("inspect", "--format", fmt, *ids):
        sys.exit("Containers changed or restarted during sampling. Discard these results.")
    print(f"Median total {statistics.median(ram):.1f} MiB, {statistics.median(cpu):.2f}% CPU", file=sys.stderr)


if __name__ == "__main__":
    main()

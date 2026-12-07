export const remoteBootIdentity = String.raw`
def boot_identity():
    return hashlib.sha256(('thermal-colab-cpu-v1\n' + Path('/proc/sys/kernel/random/boot_id').read_text().strip() + '\n' + os.uname().nodename).encode()).hexdigest()

`;

/** Shared Linux capacity, boot identity and OpenCFD checks for settings and jobs. */
export const remoteRuntime = String.raw`
import hashlib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

CONTENT = Path('/content')
FOAM_RC = Path('/usr/lib/openfoam/openfoam2512/etc/bashrc')
ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8'}

def cgroup_locations(controller):
    for row in Path('/proc/self/cgroup').read_text().splitlines():
        _, controllers, member = row.split(':', 2)
        group = Path('/sys/fs/cgroup')
        unified = not controllers and group.joinpath('cgroup.controllers').is_file()
        if not unified:
            if controller not in controllers.split(','):
                continue
            group = group / controllers
            if not group.is_dir():
                group = group.parent / controller
        location = group / member.lstrip('/')
        while location != group and group in location.parents:
            yield location, unified
            location = location.parent
        yield group, unified
        return

def cgroup_read(folder, name):
    try:
        return (folder / name).read_text().strip()
    except (FileNotFoundError, PermissionError, NotADirectoryError):
        return None

def effective_cpu_capacity():
    capacity = float(len(os.sched_getaffinity(0)))
    for path, unified in cgroup_locations('cpu'):
        if unified:
            quota, period = (cgroup_read(path, 'cpu.max') or 'max 0').split()
        else:
            quota = cgroup_read(path, 'cpu.cfs_quota_us') or '-1'
            period = cgroup_read(path, 'cpu.cfs_period_us') or '0'
        if quota not in ('max', '-1') and int(period) > 0:
            capacity = min(capacity, int(quota) / int(period))
    return capacity

def cpu_count():
    return max(1, int(effective_cpu_capacity()))

def memory_gib():
    values = dict(re.findall(r'^(MemTotal|MemAvailable):\s+(\d+) kB$', Path('/proc/meminfo').read_text(), re.M))
    total, available = int(values['MemTotal']) * 1024, int(values['MemAvailable']) * 1024
    for path, unified in cgroup_locations('memory'):
        limit = cgroup_read(path, 'memory.max' if unified else 'memory.limit_in_bytes')
        used = cgroup_read(path, 'memory.current' if unified else 'memory.usage_in_bytes')
        if limit and limit != 'max' and used:
            limit = int(limit)
            total = min(total, limit)
            available = max(0, min(available, limit - int(used)))
    return total / 1024 ** 3, available / 1024 ** 3

` + remoteBootIdentity + String.raw`
def mpi_capacity():
    cpu = effective_cpu_capacity()
    return {'destinationIdentity': boot_identity(), 'cores': max(1, int(cpu)), 'cpuQuotaCores': cpu,
            'memoryAvailableGiB': memory_gib()[1], 'diskFreeBytes': shutil.disk_usage(CONTENT).free}

def foundation():
    if sys.version_info < (3, 9) or not CONTENT.is_dir() or not FOAM_RC.is_file():
        raise Refused('openfoam-missing')
    proc = subprocess.run(['/bin/bash', '--noprofile', '--norc', '-c',
        'thermal_rc=$1; set --; source "$thermal_rc" && { test "$WM_PROJECT_VERSION" = 2512 || test "$WM_PROJECT_VERSION" = v2512; } && command -v checkMesh && chtMultiRegionSimpleFoam -help',
        'thermal-colab', str(FOAM_RC)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        timeout=20, env={**ENV, 'HOME': '/tmp'})
    versions = re.findall(r'(?:OpenFOAM[- ]v?|OPENFOAM=|version=v?)(\d{4})\b', proc.stdout, re.I)
    if proc.returncode != 0 or 'openfoam.com' not in proc.stdout.lower() or not versions or set(versions) != {'2512'}:
        raise Refused('openfoam-missing')

`;

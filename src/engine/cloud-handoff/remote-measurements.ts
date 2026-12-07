/** Python included in the self-contained compute package. Measurements are optional on non-Linux targets. */
export const remoteMeasurements = String.raw`
def solver_tree_rss(pid):
    """Sample just this solver's process tree. Shared resident pages can appear in more than one process."""
    if not Path('/proc/self/statm').is_file():
        return None
    pages, seen, pending = 0, set(), [pid]
    while pending:
        ident = pending.pop()
        if ident in seen:
            continue
        seen.add(ident)
        proc = Path('/proc') / str(ident)
        try:
            resident = int((proc / 'statm').read_text().split()[1])
            for task in (proc / 'task').iterdir():
                pending.extend(int(child) for child in (task / 'children').read_text().split())
        except FileNotFoundError:
            # A rank may have exited between enumeration and inspection.
            if ident == pid:
                return None
            continue
        except (OSError, ValueError, IndexError):
            return None
        pages += resident
    return pages * os.sysconf('SC_PAGE_SIZE') if pages else None

def working_allocated_bytes(directory):
    """Filesystem-allocated blocks for ordinary files in this work Case, counting hard links once."""
    seen, total = set(), 0
    try:
        for base, _, files in os.walk(directory, onerror=raise_walk_error):
            for name in files:
                try:
                    item = os.stat(os.path.join(base, name), follow_symlinks=False)
                except FileNotFoundError:
                    continue
                key = (item.st_dev, item.st_ino)
                if key not in seen and stat.S_ISREG(item.st_mode):
                    total += item.st_blocks * 512
                    seen.add(key)
        return total
    except (OSError, AttributeError):
        return None

def raise_walk_error(error):
    raise error

class SolverMeasurements:
    def __init__(self):
        self.started = time.monotonic()
        self.next_disk = self.started
        self.peak_rss, self.peak_disk = None, None
        self.rss_samples, self.disk_samples = 0, 0

    def disk_sample(self):
        value = working_allocated_bytes(WORK)
        if value is not None:
            self.peak_disk = max(self.peak_disk or 0, value)
            self.disk_samples += 1
        self.next_disk = time.monotonic() + 15

    def sample(self, pid):
        value = solver_tree_rss(pid)
        if value is not None:
            self.peak_rss = max(self.peak_rss or 0, value)
            self.rss_samples += 1
        if time.monotonic() >= self.next_disk:
            self.disk_sample()

    def finish(self):
        elapsed = time.monotonic() - self.started
        self.disk_sample()
        return {'version': 1, 'solverWallMs': round(elapsed * 1000),
                'peakSampledSolverTreeRssBytes': self.peak_rss, 'rssSamples': self.rss_samples,
                'peakSampledWorkCaseAllocatedBytes': self.peak_disk, 'diskSamples': self.disk_samples}
`;

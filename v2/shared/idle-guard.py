"""Last resort for a stalled component host. The private stdin pipe is its lease."""
import os
import select
import signal
import stat
import subprocess
import sys
import time


def direct_worker(pid, host):
    # Never signal by executable name, socket owner, or process group. Only a
    # registered child still parented by this exact live host is eligible.
    if pid <= 1 or pid == os.getpid():
        return False
    try:
        result = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'ppid='],
                                stdout=subprocess.PIPE, timeout=1, check=True)
        return int(result.stdout) == host and os.getppid() == host
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def main():
    host = int(sys.argv[1])
    if host <= 1 or os.getppid() != host:
        return
    # Normal host cleanup gets two seconds to drain its workers first.
    limit = float(sys.argv[2]) / 1000 + 2.5
    socket, dev, ino = sys.argv[3:]
    workers = set()
    children = []
    buf = b''
    deadline = time.monotonic() + limit
    while os.getppid() == host:
        ready = select.select([0], [], [], max(0, deadline - time.monotonic()))[0]
        if not ready:
            # A call can arrive while ps is checking child ownership.
            children = [pid for pid in workers if direct_worker(pid, host)]
            if not select.select([0], [], [], 0)[0]:
                break
        block = os.read(0, 4096)
        if not block:
            return  # Host exited normally. No global service or PID file.
        buf += block
        while b'\n' in buf:
            line, buf = buf.split(b'\n', 1)
            if line == b'use':
                deadline = time.monotonic() + limit
            elif line.startswith(b'+'):
                workers.add(int(line[1:]))
            elif line.startswith(b'-'):
                workers.discard(int(line[1:]))

    if os.getppid() != host:
        return
    for pid in children + [host]:
        if os.getppid() != host:
            return
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        current = os.lstat(socket)
        if stat.S_ISSOCK(current.st_mode) and (str(current.st_dev), str(current.st_ino)) == (dev, ino):
            os.unlink(socket)
    except FileNotFoundError:
        pass


if __name__ == '__main__':
    main()

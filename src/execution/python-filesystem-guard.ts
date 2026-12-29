/** Trusted supervisor code, evaluated before the untrusted Python worker starts. */
export const PYTHON_FILESYSTEM_GUARD = String.raw`
def protect_workspace_instructions(workspace, read_paths, writable_null):
    import array
    import fcntl
    import select
    import signal
    import socket
    import stat as stat_module
    import time

    class Filter(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                    ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class Program(ctypes.Structure):
        _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.POINTER(Filter))]

    class Data(ctypes.Structure):
        _fields_ = [("nr", ctypes.c_int32), ("arch", ctypes.c_uint32),
                    ("ip", ctypes.c_uint64), ("args", ctypes.c_uint64 * 6)]

    class Notification(ctypes.Structure):
        _fields_ = [("id", ctypes.c_uint64), ("pid", ctypes.c_uint32),
                    ("flags", ctypes.c_uint32), ("data", Data)]

    class Response(ctypes.Structure):
        _fields_ = [("id", ctypes.c_uint64), ("val", ctypes.c_int64),
                    ("error", ctypes.c_int32), ("flags", ctypes.c_uint32)]

    class AddFd(ctypes.Structure):
        _fields_ = [("id", ctypes.c_uint64), ("flags", ctypes.c_uint32),
                    ("srcfd", ctypes.c_uint32), ("newfd", ctypes.c_uint32),
                    ("newfd_flags", ctypes.c_uint32)]

    class OpenHow(ctypes.Structure):
        _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64),
                    ("resolve", ctypes.c_uint64)]

    class Iovec(ctypes.Structure):
        _fields_ = [("base", ctypes.c_void_p), ("length", ctypes.c_size_t)]

    def ioctl_number(direction, number, structure):
        return (direction << 30) | (ctypes.sizeof(structure) << 16) | (ord("!") << 8) | number

    receive = ioctl_number(3, 0, Notification)
    respond = ioctl_number(3, 1, Response)
    valid_id = ioctl_number(1, 2, ctypes.c_uint64)
    add_fd = ioctl_number(1, 3, AddFd)

    def ioctl(fd, request, value):
        while True:
            rc = libc.ioctl(fd, ctypes.c_ulong(request), ctypes.byref(value))
            if rc >= 0:
                return rc
            err = ctypes.get_errno()
            if err != errno.EINTR or request == receive:
                raise OSError(err, os.strerror(err))

    def remote_bytes(pid, address, length):
        buffer = ctypes.create_string_buffer(length)
        local = Iovec(ctypes.cast(buffer, ctypes.c_void_p), length)
        remote = Iovec(ctypes.c_void_p(address), length)
        copied = libc.process_vm_readv(pid, ctypes.byref(local), 1,
                                      ctypes.byref(remote), 1, 0)
        if copied < 0:
            err = ctypes.get_errno()
            raise OSError(err, os.strerror(err))
        return buffer.raw[:copied]

    def pathname(pid, address):
        if not address:
            raise OSError(errno.EFAULT, "null pathname")
        parts = []
        remaining = 4096
        while remaining:
            # Do not read across a page before checking for its terminating NUL.
            length = min(remaining, 4096 - address % 4096)
            data = remote_bytes(pid, address, length)
            end = data.find(b"\0")
            if end >= 0:
                value = os.fsdecode(b"".join(parts) + data[:end])
                if not value:
                    raise OSError(errno.ENOENT, "empty pathname")
                return value
            if len(data) != length:
                raise OSError(errno.EFAULT, "incomplete pathname")
            parts.append(data)
            address += length
            remaining -= length
        raise OSError(errno.ENAMETOOLONG, "pathname exceeds the kernel limit")

    def absolute(pid, dirfd, value):
        if os.path.isabs(value):
            return value
        fd = ctypes.c_int32(dirfd).value
        base = os.readlink("/proc/" + str(pid) + ("/cwd" if fd == -100 else "/fd/" + str(fd)))
        if not os.path.isabs(base) or base.endswith(" (deleted)"):
            raise OSError(errno.ENOENT, "directory is no longer reachable")
        return os.path.join(base, value)

    def worker_umask(pid):
        with open("/proc/" + str(pid) + "/status", encoding="ascii") as status:
            for line in status:
                if line.startswith("Umask:"):
                    return int(line.split()[1], 8)
        raise OSError(errno.ENOTSUP, "worker umask is unavailable")

    def inside(parent, candidate):
        return candidate == parent or candidate.startswith(parent + os.sep)

    class Filesystem:
        def __init__(self):
            self.instructions = os.path.join(workspace, "AGENTS.md")
            self.roots = []
            candidates = {workspace, *read_paths}
            for candidate in sorted(candidates, key=len, reverse=True):
                # The bootstrap already canonicalized every allowed root.
                canonical = candidate
                try:
                    mode = os.stat(canonical).st_mode
                except FileNotFoundError:
                    continue
                is_directory = stat_module.S_ISDIR(mode)
                anchor = canonical if is_directory else os.path.dirname(canonical)
                fd = os.open(anchor, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
                self.roots.append((canonical, is_directory, fd, anchor))

        def close(self):
            for _root, _directory, fd, _anchor in self.roots:
                os.close(fd)

        def instructions_target(self):
            if os.path.islink(self.instructions):
                return os.path.realpath(self.instructions)
            return self.instructions

        def instructions_stat(self):
            try:
                return os.stat(self.instructions)
            except FileNotFoundError:
                return None

        def check(self, lexical, canonical, writing):
            # A project AGENTS.md symlink must not expose a home/system file.
            normalized = os.path.normpath(lexical)
            if normalized == self.instructions and not inside(workspace, canonical):
                raise PermissionError(errno.EACCES, "AGENTS.md must resolve inside the connected workspace")
            if ((os.path.basename(normalized) == "AGENTS.md" and not inside(workspace, normalized))
                    or (os.path.basename(canonical) == "AGENTS.md" and not inside(workspace, canonical))):
                raise PermissionError(errno.EACCES, "AGENTS.md outside the connected workspace is not readable")
            if writing and (canonical == self.instructions or canonical == self.instructions_target()):
                raise PermissionError(errno.EPERM, "workspace AGENTS.md is read-only")

        def root(self, canonical, writing):
            for candidate, directory, fd, anchor in self.roots:
                matches = inside(candidate, canonical) if directory else candidate == canonical
                if matches and (not writing or candidate == workspace):
                    return fd, os.path.relpath(canonical, anchor)
            raise PermissionError(errno.EACCES, "path is outside the sandbox allow-list")

        def pinned_open(self, canonical, flags, mode=0, writing=False):
            fd, relative = self.root(canonical, writing)
            # Resolve against a pinned allowed directory, refusing symlinks which
            # appeared after canonicalization. Never CONTINUE a pathname syscall.
            how = OpenHow(flags, mode, 0x08 | 0x04)
            opened = libc.syscall(437, fd, os.fsencode(relative),
                                  ctypes.byref(how), ctypes.sizeof(how))
            if opened < 0:
                err = ctypes.get_errno()
                raise OSError(err, os.strerror(err))
            return opened

        def check_inode(self, fd, current=None):
            protected = self.instructions_stat()
            if current is None:
                current = os.fstat(fd)
            if protected and (protected.st_dev, protected.st_ino) == (current.st_dev, current.st_ino):
                raise PermissionError(errno.EPERM, "workspace AGENTS.md and its aliases are read-only")

        def open(self, lexical, flags, mode, pid):
            creating = bool(flags & os.O_CREAT) or (flags & os.O_TMPFILE) == os.O_TMPFILE
            writing = bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_TRUNC)) or creating
            if creating:
                mode &= ~worker_umask(pid)
            if flags & os.O_NOFOLLOW and os.path.islink(lexical):
                raise OSError(errno.ELOOP, "refusing to follow a symbolic link")
            if flags & os.O_CREAT and flags & os.O_EXCL and os.path.lexists(lexical):
                raise FileExistsError(errno.EEXIST, "file already exists")
            # Kernel resolution is the common fast path. Only aliases and paths
            # with dot segments need a separate realpath walk, avoiding repeated
            # NFS metadata walks for Python imports and ordinary workspace I/O.
            candidates = [lexical] if lexical == os.path.normpath(lexical) else []
            candidates.append(None)
            opened_flags = flags & ~os.O_TRUNC
            if not flags & os.O_PATH:
                opened_flags |= os.O_NONBLOCK
            for candidate in candidates:
                canonical = os.path.realpath(lexical) if candidate is None else candidate
                self.check(lexical, canonical, writing)
                null_write = writing and canonical == writable_null
                try:
                    fd = self.pinned_open(canonical, opened_flags,
                                          mode if creating else 0, writing and not null_write)
                    break
                except OSError as exc:
                    if candidate is None or exc.errno not in (errno.ELOOP, errno.EACCES, errno.EXDEV):
                        raise
            try:
                current = os.fstat(fd)
                if stat_module.S_ISFIFO(current.st_mode) and not flags & os.O_PATH:
                    raise OSError(errno.ENOTSUP, "named pipes are not supported by the filesystem supervisor")
                if not flags & (os.O_NONBLOCK | os.O_PATH):
                    status = fcntl.fcntl(fd, fcntl.F_GETFL)
                    fcntl.fcntl(fd, fcntl.F_SETFL, status & ~os.O_NONBLOCK)
                if writing:
                    self.check_inode(fd, current)
                if flags & os.O_TRUNC and stat_module.S_ISREG(current.st_mode):
                    if flags & os.O_ACCMODE == os.O_RDONLY:
                        truncate_fd = self.pinned_open(canonical, os.O_WRONLY | os.O_CLOEXEC, writing=True)
                        try:
                            self.check_inode(truncate_fd)
                            os.ftruncate(truncate_fd, 0)
                        finally:
                            os.close(truncate_fd)
                    else:
                        os.ftruncate(fd, 0)
                return fd
            except BaseException:
                os.close(fd)
                raise

        def parent(self, lexical):
            parent = os.path.realpath(os.path.dirname(lexical))
            canonical = os.path.join(parent, os.path.basename(lexical))
            self.check(lexical, canonical, True)
            fd = self.pinned_open(parent, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC, writing=True)
            return fd, os.path.basename(lexical), canonical

        def check_entry(self, fd, name, canonical):
            protected = self.instructions_target()
            # Moving an ancestor of an in-workspace AGENTS.md symlink target
            # would otherwise break or replace that protected file indirectly.
            if inside(canonical, protected):
                raise PermissionError(errno.EPERM, "workspace AGENTS.md is read-only")
            try:
                current = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                return
            protected_stat = self.instructions_stat()
            if protected_stat and (current.st_dev, current.st_ino) == (protected_stat.st_dev, protected_stat.st_ino):
                raise PermissionError(errno.EPERM, "workspace AGENTS.md is read-only")

        def mutate(self, number, pid, args):
            if number in (83, 84, 87):
                first = absolute(pid, -100, pathname(pid, args[0]))
            elif number in (258, 263):
                first = absolute(pid, args[0], pathname(pid, args[1]))
            elif number in (82, 86):
                first = absolute(pid, -100, pathname(pid, args[0]))
                second = absolute(pid, -100, pathname(pid, args[1]))
            elif number in (264, 265, 316):
                first = absolute(pid, args[0], pathname(pid, args[1]))
                second = absolute(pid, args[2], pathname(pid, args[3]))
            elif number in (88, 266):
                target = pathname(pid, args[0])
                first = absolute(pid, -100 if number == 88 else args[1],
                                 pathname(pid, args[1] if number == 88 else args[2]))
            else:
                raise OSError(errno.ENOSYS, "unsupported filesystem operation")

            if number in (83, 258):
                self.check(first, os.path.realpath(first), True)
                if os.path.lexists(first):
                    raise FileExistsError(errno.EEXIST, "directory already exists")
            first_fd, first_name, first_path = self.parent(first)
            try:
                self.check_entry(first_fd, first_name, first_path)
                if number in (83, 258):
                    mode = (args[1] if number == 83 else args[2]) & ~worker_umask(pid)
                    os.mkdir(first_name, mode, dir_fd=first_fd)
                elif number in (84, 87, 263):
                    flags = args[2] if number == 263 else 0
                    if flags & ~0x200:
                        raise OSError(errno.EINVAL, "unsupported unlink flags")
                    if number == 84 or flags & 0x200:
                        os.rmdir(first_name, dir_fd=first_fd)
                    else:
                        os.unlink(first_name, dir_fd=first_fd)
                elif number in (88, 266):
                    os.symlink(target, first_name, dir_fd=first_fd)
                else:
                    second_fd, second_name, second_path = self.parent(second)
                    try:
                        self.check_entry(second_fd, second_name, second_path)
                        if number in (86, 265):
                            flags = args[4] if number == 265 else 0
                            if flags & ~0x400:
                                raise OSError(errno.ENOTSUP, "unsupported hard-link flags")
                            if flags & 0x400:
                                source_path = os.path.realpath(first)
                                self.check(first, source_path, True)
                                source_fd = self.pinned_open(source_path, os.O_PATH | os.O_CLOEXEC, writing=True)
                                try:
                                    self.check_inode(source_fd)
                                    os.link("/proc/self/fd/" + str(source_fd), second_name,
                                            dst_dir_fd=second_fd, follow_symlinks=True)
                                finally:
                                    os.close(source_fd)
                            else:
                                os.link(first_name, second_name, src_dir_fd=first_fd,
                                        dst_dir_fd=second_fd, follow_symlinks=False)
                        elif number == 316:
                            flags = args[4]
                            if flags & ~3:
                                raise OSError(errno.EPERM, "unsupported rename flags")
                            rc = libc.syscall(316, first_fd, os.fsencode(first_name),
                                              second_fd, os.fsencode(second_name), flags)
                            if rc < 0:
                                err = ctypes.get_errno()
                                raise OSError(err, os.strerror(err))
                        else:
                            os.rename(first_name, second_name, src_dir_fd=first_fd, dst_dir_fd=second_fd)
                    finally:
                        os.close(second_fd)
            finally:
                os.close(first_fd)
            return 0

    # All opens are mediated so read-only runtime directories cannot expose a
    # global AGENTS.md. FD-returning operations use ADDFD, with no path TOCTOU.
    filesystem_calls = {2, 76, 82, 83, 84, 85, 86, 87, 88, 257, 258, 263, 264, 265, 266, 316, 437}
    clone_calls = {56, 57, 58, 435}
    watched = filesystem_calls | clone_calls
    parent_socket, child_socket = socket.socketpair()
    # Reap workers' descendants as well as the immediate worker.
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        fail("cannot enable filesystem-supervisor child cleanup")
    worker = os.fork()
    if worker == 0:
        parent_socket.close()
        program = [Filter(0x20, 0, 0, 4),
                   Filter(0x15, 1, 0, 0xC000003E),
                   Filter(0x06, 0, 0, 0x80000000),
                   Filter(0x20, 0, 0, 0),
                   Filter(0x45, 0, 1, 0x40000000),
                   Filter(0x06, 0, 0, 0x00050000 | errno.ENOSYS)]
        for number in sorted(watched):
            program.extend([Filter(0x15, 0, 1, number), Filter(0x06, 0, 0, 0x7FC00000)])
        program.append(Filter(0x06, 0, 0, 0x7FFF0000))
        instructions = (Filter * len(program))(*program)
        filter_program = Program(len(program), instructions)
        listener = libc.syscall(317, 1, 8, ctypes.byref(filter_program))
        if listener < 0:
            fail("cannot install AGENTS.md filesystem supervision: " + os.strerror(ctypes.get_errno()))
        child_socket.sendmsg([b"guard"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [listener]))])
        os.close(listener)
        child_socket.close()
        return

    child_socket.close()
    # Apply the requesting worker's umask explicitly for every creation.
    os.umask(0)
    os.close(3)
    # RECV can otherwise remain blocked after a poll/worker-exit race.
    signal.signal(signal.SIGCHLD, lambda _signal, _frame: None)
    signal.siginterrupt(signal.SIGCHLD, True)
    signal.signal(signal.SIGALRM, lambda _signal, _frame: None)
    signal.siginterrupt(signal.SIGALRM, True)
    wake_read, wake_write = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    signal.set_wakeup_fd(wake_write)
    listener = None
    filesystem = None
    outcome = FAIL_EXIT
    try:
        _data, controls, _flags, _address = parent_socket.recvmsg(16, socket.CMSG_SPACE(array.array("i").itemsize))
        for level, kind, values in controls:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                received = array.array("i")
                received.frombytes(values[:len(values) - len(values) % received.itemsize])
                if received:
                    listener = received[0]
                    for extra in received[1:]:
                        os.close(extra)
        parent_socket.close()
        if listener is None:
            raise OSError(errno.EPERM, "worker did not establish filesystem supervision")
        filesystem = Filesystem()
        poller = select.poll()
        poller.register(listener, select.POLLIN)
        poller.register(wake_read, select.POLLIN)
        while True:
            done, status = os.waitpid(worker, os.WNOHANG)
            if done:
                outcome = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
                break
            events = poller.poll(100)
            if any(fd == wake_read for fd, _flags in events):
                try:
                    while os.read(wake_read, 4096):
                        pass
                except BlockingIOError:
                    pass
                continue
            if not events or any(flags & select.POLLHUP for _fd, flags in events):
                continue
            if not any(flags & select.POLLIN for _fd, flags in events):
                continue
            notification = Notification()
            try:
                # Bound only RECV, not the actual filesystem operation. A worker
                # can exit after poll/after SIGCHLD but before RECV begins.
                signal.setitimer(signal.ITIMER_REAL, 0.1)
                try:
                    ioctl(listener, receive, notification)
                finally:
                    signal.setitimer(signal.ITIMER_REAL, 0)
            except OSError as exc:
                if exc.errno in (errno.EINTR, errno.ENOENT):
                    continue
                raise
            answer = Response(notification.id, 0, 0, 0)
            opened = None
            injected = False
            try:
                ioctl(listener, valid_id, ctypes.c_uint64(notification.id))
                number = notification.data.nr
                args = notification.data.args
                pid = notification.pid
                if number in clone_calls:
                    # No pointer-dependent security decision is made for clone;
                    # inherited Landlock/seccomp and rlimits enforce its bounds.
                    answer.flags = 1
                elif number in (2, 85, 257, 437):
                    if number == 2:
                        lexical = absolute(pid, -100, pathname(pid, args[0]))
                        flags, mode = args[1], args[2]
                    elif number == 85:
                        lexical = absolute(pid, -100, pathname(pid, args[0]))
                        flags, mode = os.O_CREAT | os.O_WRONLY | os.O_TRUNC, args[1]
                    elif number == 257:
                        lexical = absolute(pid, args[0], pathname(pid, args[1]))
                        flags, mode = args[2], args[3]
                    else:
                        if args[3] != ctypes.sizeof(OpenHow):
                            raise OSError(errno.EINVAL, "unsupported openat2 structure")
                        raw = remote_bytes(pid, args[2], ctypes.sizeof(OpenHow))
                        if len(raw) != ctypes.sizeof(OpenHow):
                            raise OSError(errno.EFAULT, "incomplete openat2 structure")
                        how = OpenHow.from_buffer_copy(raw)
                        if how.resolve:
                            raise OSError(errno.ENOTSUP, "caller-specified openat2 resolution is unsupported")
                        lexical = absolute(pid, args[0], pathname(pid, args[1]))
                        flags, mode = how.flags, how.mode
                    opened = filesystem.open(lexical, flags, mode, pid)
                    ioctl(listener, add_fd, AddFd(notification.id, 2, opened, 0, flags & os.O_CLOEXEC))
                    injected = True
                elif number == 76:
                    lexical = absolute(pid, -100, pathname(pid, args[0]))
                    opened = filesystem.open(lexical, os.O_WRONLY | os.O_CLOEXEC, 0, pid)
                    os.ftruncate(opened, args[1])
                else:
                    filesystem.mutate(number, pid, args)
            except OSError as exc:
                answer.error = -(exc.errno or errno.EPERM)
            finally:
                if opened is not None:
                    os.close(opened)
            if not injected:
                try:
                    ioctl(listener, respond, answer)
                except OSError as exc:
                    if exc.errno not in (errno.ENOENT, errno.EINTR):
                        raise
    except BaseException as exc:
        os.write(2, ("[c2c-sandbox] filesystem supervisor failed: " + str(exc) + "\n").encode("utf-8", "replace"))
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.set_wakeup_fd(-1)
        os.close(wake_read)
        os.close(wake_write)
        if listener is not None:
            os.close(listener)
        parent_socket.close()
        if filesystem is not None:
            filesystem.close()
        # A subreaper adopts orphaned descendants. Inspect only our child list,
        # avoiding a server-wide /proc scan after every execution.
        # Closing the listener prevents further forks while cleanup runs.
        children_path = "/proc/self/task/" + str(os.getpid()) + "/children"
        for _attempt in range(132):
            while True:
                try:
                    if os.waitpid(-1, os.WNOHANG)[0] == 0:
                        break
                except ChildProcessError:
                    break
            with open(children_path, encoding="ascii") as children:
                remaining = [int(pid) for pid in children.read().split()]
            if not remaining:
                break
            for pid in remaining:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            time.sleep(0.001)
    os._exit(outcome)
`;

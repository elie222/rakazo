// Linux-only, unprivileged launcher. Never parse a clip before both policies are active.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static void require(int ok) {
    if (!ok) _exit(125);
}

static void limit(int resource, rlim_t value) {
    struct rlimit r = {value, value};
    require(setrlimit(resource, &r) == 0);
}

static void allow_path(int rules, const char *path, int directory, int executable) {
    int fd = open(path, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    struct stat st;
    require(fd >= 0 && fstat(fd, &st) == 0);
    require(directory ? S_ISDIR(st.st_mode) : S_ISREG(st.st_mode));
    struct landlock_path_beneath_attr rule = {
        .parent_fd = fd,
        .allowed_access = LANDLOCK_ACCESS_FS_READ_FILE |
                          (executable ? LANDLOCK_ACCESS_FS_EXECUTE : 0),
    };
    require(syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) == 0);
    close(fd);
}

static void filesystem(const char *tool, const char *clip) {
    // Require ABI 3: bits 0..14 include REFER and TRUNCATE even with older build headers.
    struct landlock_ruleset_attr attr = {.handled_access_fs = (1ULL << 15) - 1};
    int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    require(rules >= 0);
    allow_path(rules, "/usr/lib", 1, 1);
    allow_path(rules, "/etc/ld.so.cache", 0, 0);
    allow_path(rules, tool, 0, 1);
    allow_path(rules, clip, 0, 0);
    require(syscall(SYS_landlock_restrict_self, rules, 0) == 0);
    close(rules);
}

#if defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#else
#error Unsupported media sandbox architecture
#endif

// No sockets, process creation, signalling, ptrace, io_uring or filesystem mutations.
// Landlock mediates openat and execve. Stdout/stderr are bounded by the parent.
#define ALLOW(name) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##name, 0, 1), \
                    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
static void syscalls(void) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        ALLOW(execve), ALLOW(exit), ALLOW(exit_group), ALLOW(close), ALLOW(openat),
        ALLOW(read), ALLOW(pread64), ALLOW(write), ALLOW(writev), ALLOW(lseek),
        ALLOW(fstat), ALLOW(newfstatat), ALLOW(fcntl), ALLOW(readlinkat),
        ALLOW(brk), ALLOW(mmap), ALLOW(munmap), ALLOW(mremap), ALLOW(mprotect),
        ALLOW(madvise), ALLOW(futex), ALLOW(set_tid_address), ALLOW(set_robust_list),
        ALLOW(rseq), ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn),
        ALLOW(sigaltstack), ALLOW(getpid), ALLOW(gettid), ALLOW(getuid), ALLOW(geteuid),
        ALLOW(getgid), ALLOW(getegid), ALLOW(sched_getaffinity), ALLOW(getrandom),
        ALLOW(clock_gettime), ALLOW(gettimeofday), ALLOW(getrusage), ALLOW(uname),
#ifdef __x86_64__
        ALLOW(arch_prctl), ALLOW(readlink),
#endif
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    };
    struct sock_fprog program = {sizeof(filter) / sizeof(*filter), filter};
    require(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0);
}

int main(int argc, char **argv) {
    require(argc >= 4 && getuid() != 0 && geteuid() != 0);
    const char *tool = argv[2];
    require(!strcmp(tool, "/usr/bin/ffprobe") || !strcmp(tool, "/usr/bin/ffmpeg"));
    require(chdir("/") == 0 && close_range(3, ~0U, 0) == 0);
    limit(RLIMIT_CORE, 0);
    limit(RLIMIT_AS, 768 * 1024 * 1024);
    limit(RLIMIT_CPU, 8);
    limit(RLIMIT_NOFILE, 64);
    require(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0);
    filesystem(tool, argv[1]);
    syscalls();
    char *env[] = {NULL};
    execve(tool, argv + 2, env);
    return 126;
}
